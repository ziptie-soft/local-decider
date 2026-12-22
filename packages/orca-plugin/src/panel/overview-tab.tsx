/** The Overview tab: the gateway, command risk and the 7-day statistics. */
import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  Grid,
  KeyValue,
  RadioGroup,
  read,
  Row,
  set,
  Stack,
  Text,
  type OrcaNode,
} from 'orca';

import type { PolicyMode } from '../gateway.ts';
import { PANEL_REQUESTS, type PanelState, type StatsBundle } from '../panel-protocol.ts';
import {
  act,
  applyFix,
  ask,
  doctorAtom,
  loadDoctor,
  pickedAtom,
  recentAtom,
  run,
  statsAtom,
} from './actions.ts';
import {
  actionReason,
  doctorView,
  engineNotice,
  gatewayRows,
  modeLine,
  modeOptions,
  pickedMode,
  statsRows,
  type DoctorView,
  type FixButton,
} from './model.ts';
import { modeSummary, recentEmpty, recentTitle, statCells } from './popup-model.ts';

function loadStats(): Promise<void> {
  return run('stats', async () => {
    set(statsAtom, (await ask(PANEL_REQUESTS.stats)) as StatsBundle | null);
  });
}

function FixButtons(props: { actions: readonly FixButton[]; busy: boolean }): OrcaNode {
  if (props.actions.length === 0) return null;
  return (
    <Row gap="sm">
      {props.actions.map((action) => (
        <Button
          disabled={props.busy || action.disabled}
          {...(action.tooltip === undefined ? {} : { tooltip: action.tooltip })}
          onPress={() => run('engine', () => applyFix(action.id))}
        >
          {action.label}
        </Button>
      ))}
    </Row>
  );
}

function EngineCallout(props: { state: PanelState; busy: boolean }): OrcaNode {
  const notice = engineNotice(props.state);
  if (notice === undefined) return null;
  return (
    <Callout tone={notice.tone} title={notice.title}>
      <Stack gap="xs">
        <Text>{notice.reason}</Text>
        {notice.hint === undefined ? null : <Text size="sm">Fix: {notice.hint}</Text>}
        {notice.command === undefined ? null : <Code block>{notice.command}</Code>}
        {notice.upgradeStatus === undefined ? null : (
          <Text size="sm" muted>
            {notice.upgradeStatus}
          </Text>
        )}
        <FixButtons actions={notice.actions ?? []} busy={props.busy} />
      </Stack>
    </Callout>
  );
}

function DoctorFindings(props: { view: DoctorView }): OrcaNode {
  const { view } = props;
  return (
    <Stack gap="xs">
      {view.ok === undefined ? null : <Text tone="success">{view.ok}</Text>}
      {view.findings.map((finding) => (
        <Stack gap="none">
          <Text tone={finding.tone}>{finding.text}</Text>
          {finding.fix === undefined ? null : (
            <Text size="sm" muted>
              Fix: {finding.fix}
            </Text>
          )}
        </Stack>
      ))}
    </Stack>
  );
}

function DoctorResult(props: { state: PanelState; busy: boolean }): OrcaNode {
  const answer = read(doctorAtom);
  if (answer === null) return null;
  const view = doctorView(props.state, answer);
  if (view.unavailable !== undefined) return <Text muted>{view.unavailable}</Text>;
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">
        Diagnostics
      </Text>
      <DoctorFindings view={view} />
      {view.logTitle === undefined ? null : (
        <Collapsible title={view.logTitle}>
          <Code block>{view.log}</Code>
        </Collapsible>
      )}
      <FixButtons actions={view.actions} busy={props.busy} />
    </Stack>
  );
}

function GatewayCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const reason = actionReason(props.state);
  const off = props.busy || reason !== undefined;
  return (
    <Card title="Gateway">
      <Stack gap="sm">
        <KeyValue items={gatewayRows(props.state)} />
        <EngineCallout state={props.state} busy={props.busy} />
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
          {props.state.control === 'ok' ? (
            <Button
              disabled={off}
              tooltip="What local-decider doctor reports: engine problems, their fixes and the engine log"
              onPress={() => run('doctor', loadDoctor)}
            >
              Run diagnostics
            </Button>
          ) : null}
        </Row>
        <DoctorResult state={props.state} busy={props.busy} />
        {reason === undefined ? null : <Text muted>{reason}</Text>}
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
  const picked = pickedMode(state, read(pickedAtom)['command-risk'] ?? null);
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
          onChange={(value) =>
            set(pickedAtom, { ...read(pickedAtom), 'command-risk': value as PolicyMode })
          }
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
                : run('mode', () =>
                    act(PANEL_REQUESTS.policyMode, { policy: 'command-risk', mode: picked }),
                  )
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
        {view.empty === undefined ? null : <Text muted>{view.empty}</Text>}
        {view.groups.map((group) => (
          <Stack key={group.title} gap="xs">
            <Text weight="semibold">{group.title}</Text>
            {group.empty === undefined ? (
              <KeyValue items={group.rows} />
            ) : (
              <Text muted>{group.empty}</Text>
            )}
          </Stack>
        ))}
        <Row gap="sm">
          <Button disabled={props.busy} onPress={() => loadStats()}>
            Load stats
          </Button>
        </Row>
      </Stack>
    </Card>
  );
}

export default function OverviewTab(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="md">
      <GatewayCard state={props.state} busy={props.busy} />
      <CommandRiskCard state={props.state} busy={props.busy} />
      <StatsCard busy={props.busy} />
    </Stack>
  );
}
