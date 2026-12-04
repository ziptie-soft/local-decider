/**
 * The local-decider panel: a thin renderer of what the worker reports. Every gateway call goes
 * through `plugin.request`, and the panel never calls `fetch`. The only secret it handles is a
 * token the person types into Gateway token: it goes straight to Orca's secret store
 * (`secrets.set`), is never read back, and never travels in a request.
 */
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  plugin,
  RadioGroup,
  read,
  Row,
  set,
  shell,
  secrets,
  Stack,
  Text,
  type OrcaNode,
  type PanelContext,
} from 'orca';

import type { PolicyMode } from '../gateway.ts';
import {
  PANEL_CHANGED,
  TOKEN_MAX_CHARS,
  PANEL_REQUESTS,
  isRecentStats,
  type ActionResult,
  type CommandRiskStats,
  type PanelState,
  type RecentStats,
} from '../panel-protocol.ts';
import {
  actionReason,
  gatewayRows,
  healthBadge,
  modeLine,
  modeOptions,
  offlineStart,
  pickedMode,
  pluginRows,
  statsRows,
  tokenView,
} from './model.ts';
import { modeSummary, recentEmpty, recentTitle, statCells } from './popup-model.ts';
import { removeToken, saveToken, type TokenDeps, type TokenOutcome } from './token-actions.ts';

const GUIDE_URL =
  'https://github.com/ziptie-soft/local-decider/blob/master/packages/orca-plugin/README.md';
const START_TIMEOUT_MS = 60_000;
const RECENT_REFRESH_MS = 60_000;

const stateAtom = atom<PanelState | null>(null);
const busyAtom = atom<string | null>(null);
const noticeAtom = atom<ActionResult | null>(null);
const statsAtom = atom<CommandRiskStats | null>(null);
const recentAtom = atom<RecentStats | null>(null);
const pickedAtom = atom<PolicyMode | null>(null);
const tokenDraftAtom = atom('');

async function ask(name: string, input?: Record<string, string | boolean>): Promise<unknown> {
  return plugin.request(name, input, { timeoutMs: START_TIMEOUT_MS });
}

/** Run one request with the buttons disabled; a failure becomes the notice. */
async function run(label: string, action: () => Promise<void>): Promise<void> {
  if (read(busyAtom) !== null) return;
  set(busyAtom, label);
  try {
    await action();
  } catch (error) {
    set(noticeAtom, { ok: false, message: String(error) });
  } finally {
    set(busyAtom, null);
  }
}

async function refreshState(name: string): Promise<void> {
  set(stateAtom, (await ask(name)) as PanelState);
}

async function act(name: string, input: Record<string, string>): Promise<void> {
  set(noticeAtom, (await ask(name, input)) as ActionResult);
  await refreshState(PANEL_REQUESTS.state);
}

const tokenDeps: TokenDeps = { secrets, request: (name) => ask(name) };

/** Show the outcome; the draft is cleared on every Save, valid or not. */
async function applyToken(outcome: Promise<TokenOutcome>): Promise<void> {
  set(tokenDraftAtom, '');
  const result = await outcome;
  set(noticeAtom, result.notice);
  if (result.state !== undefined) set(stateAtom, result.state);
}

function loadStats(): Promise<void> {
  return run('stats', async () => {
    set(statsAtom, (await ask(PANEL_REQUESTS.stats)) as CommandRiskStats | null);
  });
}

/** The 24-hour counts; a failure leaves the last value, and the worker caches the window. */
async function loadRecent(force: boolean): Promise<void> {
  try {
    const answer = await ask(PANEL_REQUESTS.recent, force ? { force: true } : {});
    set(recentAtom, isRecentStats(answer) ? answer : null);
  } catch {
    // keep the last counts; the next refresh retries
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on(PANEL_CHANGED, (payload) => set(stateAtom, payload as never)));
  void run('refresh', () => refreshState(PANEL_REQUESTS.state));
  void loadRecent(false);
  const timer = setInterval(() => {
    if (read(ctx.visible)) void loadRecent(false);
  }, RECENT_REFRESH_MS);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
}

function Header(props: { state: PanelState; busy: boolean }): OrcaNode {
  const badge = healthBadge(props.state);
  return (
    <Row justify="between" align="center">
      <Heading level={2}>local-decider</Heading>
      <Row gap="sm" align="center">
        <Badge tone={badge.tone}>{badge.text}</Badge>
        <IconButton
          icon="refresh"
          label="Refresh"
          disabled={props.busy}
          onPress={() =>
            run('refresh', async () => {
              await refreshState(PANEL_REQUESTS.refresh);
              await loadRecent(true);
            })
          }
        />
      </Row>
    </Row>
  );
}

function OfflineNotice(props: { state: PanelState; busy: boolean }): OrcaNode {
  if (props.state.health !== 'offline') return null;
  const start = offlineStart(props.state);
  return (
    <Callout tone="warning" title="The gateway is not running">
      <Stack gap="sm">
        {props.state.launch === undefined ? null : <Text>{props.state.launch}</Text>}
        {start.note === undefined ? null : <Text>{start.note}</Text>}
        <Row gap="sm">
          {start.canStart ? (
            <Button
              icon="play"
              disabled={props.busy}
              onPress={() => run('start', () => refreshState(PANEL_REQUESTS.start))}
            >
              Start the gateway
            </Button>
          ) : null}
          <Link onPress={() => shell.openExternal(GUIDE_URL)}>Install guide</Link>
        </Row>
      </Stack>
    </Callout>
  );
}

function GatewayCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const reason = actionReason(props.state);
  const off = props.busy || reason !== undefined;
  return (
    <Card title="Gateway">
      <Stack gap="sm">
        <KeyValue items={gatewayRows(props.state)} />
        <Row gap="sm">
          <Button
            disabled={off}
            onPress={() => run('engine', () => act(PANEL_REQUESTS.engine, { action: 'load' }))}
          >
            Load model
          </Button>
          <Button
            disabled={off}
            onPress={() => run('engine', () => act(PANEL_REQUESTS.engine, { action: 'unload' }))}
          >
            Unload model
          </Button>
        </Row>
        {reason === undefined ? null : <Text muted>{reason}</Text>}
      </Stack>
    </Card>
  );
}

function TokenCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const view = tokenView(props.state);
  const off = props.busy || !view.canSave;
  const save = (): Promise<void> =>
    run('token', () => applyToken(saveToken(tokenDeps, read(tokenDraftAtom))));
  return (
    <Card title="Gateway token" description="Only for a gateway started with LOCAL_DECIDER_TOKEN">
      <Stack gap="sm">
        <KeyValue items={view.rows} />
        <Input
          label="New token"
          type="password"
          value={read(tokenDraftAtom)}
          maxLength={TOKEN_MAX_CHARS}
          disabled={off}
          onChange={(value) => set(tokenDraftAtom, value)}
          onSubmit={() => void save()}
        />
        <Row gap="sm">
          <Button disabled={off} onPress={save}>
            Save token
          </Button>
          <Button
            disabled={props.busy || !view.canClear}
            onPress={() => run('token', () => applyToken(removeToken(tokenDeps)))}
          >
            Remove token
          </Button>
        </Row>
        {view.note === undefined ? null : <Text muted>{view.note}</Text>}
      </Stack>
    </Card>
  );
}

function RecentCounts(props: { mode: PolicyMode | 'unknown' }): OrcaNode {
  const recent = read(recentAtom);
  const empty = recentEmpty(recent);
  return (
    <Stack gap="sm">
      {recent === null ? null : (
        <Text size="sm" weight="medium">
          {recentTitle(recent.window)}
        </Text>
      )}
      {empty === undefined ? (
        <Grid columns={3} gap="sm">
          {statCells(recent, props.mode).map((cell) => (
            <Stack gap="none">
              <Text weight="semibold">{cell.value}</Text>
              <Text size="sm" muted>
                {cell.label}
              </Text>
            </Stack>
          ))}
        </Grid>
      ) : (
        <Text muted>{empty}</Text>
      )}
    </Stack>
  );
}

function CommandRiskCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const { state } = props;
  const reason = actionReason(state);
  const picked = pickedMode(state, read(pickedAtom));
  return (
    <Card title="Command risk">
      <Stack gap="sm">
        <Row gap="sm" align="center">
          <Text>Gateway mode</Text>
          <Badge>{modeLine(state.gatewayMode)}</Badge>
        </Row>
        <Text size="sm" muted>
          {modeSummary(state.gatewayMode)}
        </Text>
        <RecentCounts mode={state.gatewayMode} />
        <RadioGroup
          label="Mode"
          {...(picked === undefined ? {} : { value: picked })}
          options={modeOptions()}
          disabled={state.control !== 'ok'}
          onChange={(value) => set(pickedAtom, value as PolicyMode)}
        />
        <Callout tone="warning">
          This changes command-risk for every client of this gateway: Claude Code hooks, Codex, pi
          and Paseo.
        </Callout>
        <Row gap="sm">
          <Button
            disabled={props.busy || reason !== undefined || picked === undefined}
            onPress={() =>
              picked === undefined
                ? undefined
                : run('mode', () => act(PANEL_REQUESTS.policyMode, { mode: picked }))
            }
          >
            Apply
          </Button>
        </Row>
        {reason === undefined ? null : <Text muted>{reason}</Text>}
        <Text muted>The "When unsure" setting applies only in act mode.</Text>
      </Stack>
    </Card>
  );
}

function StatsCard(props: { busy: boolean }): OrcaNode {
  const view = statsRows(read(statsAtom));
  return (
    <Card title="Last 7 days" description="All clients of this gateway">
      <Stack gap="sm">
        {view.empty === undefined ? (
          <KeyValue items={view.rows} />
        ) : (
          <Text muted>{view.empty}</Text>
        )}
        <Row gap="sm">
          <Button disabled={props.busy} onPress={() => loadStats()}>
            Load stats
          </Button>
        </Row>
      </Stack>
    </Card>
  );
}

function PluginCard(props: { state: PanelState }): OrcaNode {
  return (
    <Card title="This plugin" description="Change these in Settings → Plugins → local-decider">
      <KeyValue items={pluginRows(props.state)} />
    </Card>
  );
}

const CLI_COMMANDS = [
  'local-decider engine list',
  'local-decider engine use <id>',
  'local-decider bench',
  'local-decider policies use command-risk command-risk-binary',
  'local-decider stats',
  'local-decider config path',
];

function MoreSettings(): OrcaNode {
  return (
    <Collapsible title="More settings">
      <Stack gap="sm">
        <Text muted>The rest is set from a terminal with the local-decider CLI:</Text>
        {CLI_COMMANDS.map((command) => (
          <Code block>{command}</Code>
        ))}
        <Link onPress={() => shell.openExternal(GUIDE_URL)}>Plugin guide</Link>
      </Stack>
    </Collapsible>
  );
}

export default function Panel(): OrcaNode {
  const state = read(stateAtom);
  const busy = read(busyAtom) !== null;
  const notice = read(noticeAtom);
  if (state === null) return <EmptyState title="Checking the gateway" />;
  return (
    <Stack gap="md">
      <Header state={state} busy={busy} />
      <OfflineNotice state={state} busy={busy} />
      {notice === null ? null : (
        <Callout tone={notice.ok ? 'success' : 'danger'}>{notice.message}</Callout>
      )}
      <GatewayCard state={state} busy={busy} />
      <TokenCard state={state} busy={busy} />
      <CommandRiskCard state={state} busy={busy} />
      <StatsCard busy={busy} />
      <PluginCard state={state} />
      <MoreSettings />
    </Stack>
  );
}
