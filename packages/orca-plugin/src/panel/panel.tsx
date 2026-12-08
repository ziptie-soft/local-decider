/**
 * The local-decider panel: a thin renderer of what the worker reports. Every gateway call goes
 * through `plugin.request`, and the panel never calls `fetch`. The only secret it handles is a
 * token the person types into Gateway token: it goes straight to Orca's secret store
 * (`secrets.set`), is never read back, and never travels in a request.
 */
import {
  Badge,
  Button,
  Callout,
  Code,
  EmptyState,
  Heading,
  IconButton,
  Link,
  plugin,
  read,
  Row,
  set,
  shell,
  Stack,
  Tab,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext,
} from 'orca';

import { PANEL_CHANGED, PANEL_REQUESTS, type PanelState } from '../panel-protocol.ts';
import {
  act,
  benchmarkAtom,
  busyAtom,
  GUIDE_URL,
  loadBenchmark,
  loadModels,
  loadRecent,
  modelsAtom,
  loadTabData,
  noticeAtom,
  refreshState,
  run,
  stateAtom,
  tabAtom,
} from './actions.ts';
import { isBenchmarkRunning } from './benchmark-model.ts';
import DecisionsTab from './decisions-tab.tsx';
import { skipWhileInFlight } from './in-flight.ts';
import {
  healthBadge,
  offlineStart,
  outdatedNotice,
  YOUNG_RELEASE_TEXT,
  YOUNG_RELEASE_TITLE,
  youngRelease,
} from './model.ts';
import { hasRunningDownload } from './models-model.ts';
import ModelsTab from './models-tab.tsx';
import OverviewTab from './overview-tab.tsx';
import PluginTab from './plugin-tab.tsx';

const RECENT_REFRESH_MS = 60_000;
const DOWNLOAD_POLL_MS = 2_000;

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on(PANEL_CHANGED, (payload) => set(stateAtom, payload as never)));
  void run('refresh', () => refreshState(PANEL_REQUESTS.state));
  void loadRecent(false);
  void loadTabData(read(tabAtom), false);
  const timer = setInterval(() => {
    if (read(ctx.visible)) void loadRecent(false);
  }, RECENT_REFRESH_MS);
  const pollModels = skipWhileInFlight(() => loadModels(true));
  const downloads = setInterval(() => {
    if (read(ctx.visible) && read(tabAtom) === 'models' && hasRunningDownload(read(modelsAtom))) {
      pollModels();
    }
  }, DOWNLOAD_POLL_MS);
  const pollBenchmark = skipWhileInFlight(loadBenchmark);
  const benchmark = setInterval(() => {
    if (
      read(ctx.visible) &&
      read(tabAtom) === 'models' &&
      isBenchmarkRunning(read(benchmarkAtom))
    ) {
      pollBenchmark();
    }
  }, DOWNLOAD_POLL_MS);
  ctx.subscriptions.push({
    dispose: () => {
      clearInterval(timer);
      clearInterval(downloads);
      clearInterval(benchmark);
    },
  });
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
              await loadTabData(read(tabAtom), true);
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

function OutdatedNotice(props: { state: PanelState }): OrcaNode {
  const notice = outdatedNotice(props.state);
  if (notice === undefined) return null;
  return (
    <Callout tone="warning" title="The gateway is too old for Orca">
      <Stack gap="sm">
        <Text>{notice.text}</Text>
        {notice.commands.map((command) => (
          <Code block>{command}</Code>
        ))}
      </Stack>
    </Callout>
  );
}

function YoungReleaseNotice(props: { state: PanelState; busy: boolean }): OrcaNode {
  if (!youngRelease(props.state)) return null;
  return (
    <Callout tone="warning" title={YOUNG_RELEASE_TITLE}>
      <Stack gap="sm">
        <Text>{YOUNG_RELEASE_TEXT}</Text>
        <Row gap="sm">
          <Button
            disabled={props.busy}
            onPress={() => run('install-young', () => act(PANEL_REQUESTS.installYoung, {}))}
          >
            Install now anyway
          </Button>
        </Row>
      </Stack>
    </Callout>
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
      <OutdatedNotice state={state} />
      <YoungReleaseNotice state={state} busy={busy} />
      {notice === null ? null : (
        <Callout tone={notice.ok ? 'success' : 'danger'}>{notice.message}</Callout>
      )}
      <Tabs
        label="local-decider sections"
        value={read(tabAtom)}
        onChange={(value) => {
          set(tabAtom, value);
          void loadTabData(value, false);
        }}
      >
        <Tab value="overview" label="Overview">
          <OverviewTab state={state} busy={busy} />
        </Tab>
        <Tab value="decisions" label="Decisions">
          <DecisionsTab state={state} busy={busy} />
        </Tab>
        <Tab value="models" label="Models">
          <ModelsTab />
        </Tab>
        <Tab value="plugin" label="Plugin">
          <PluginTab state={state} busy={busy} />
        </Tab>
      </Tabs>
    </Stack>
  );
}
