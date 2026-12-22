/** The sidebar status popover: health at a glance, policy modes, and a way to the details. */
import type { PluginPopoverProps } from '@getpaseo/plugin/client';
import { useMemo, type ReactNode } from 'react';
import { Text, type TextStyle, View, type ViewStyle } from 'react-native';

import {
  DEFAULT_GATEWAY_URL,
  GATEWAY_POLICIES,
  type GatewayPolicy,
  INSTALL_SERVICE_COMMAND,
  SETTINGS_PAGE_ID,
  STATUS_SCREEN_ID,
} from '../shared/constants.ts';
import { DECISION_KINDS } from '../shared/decision-kinds.ts';
import { activeNames, popoverModel, popoverRowLabelWith } from '../shared/decision-models.ts';
import { engineTag } from '../shared/engines.ts';
import { engineStateNote } from '../shared/lifecycle.ts';
import { mismatchLabel, modeMismatch, popoverRowLabel } from '../shared/policies.ts';
import {
  type Status,
  useDeciderValues,
  useEngines,
  useGatewayStatus,
  useServiceInfo,
} from './hooks.ts';
import { type GatewayModes, useGatewayModes } from './policy-modes.ts';
import { ReviewPopoverSection } from './review.tsx';
import { useServiceRun } from './service.tsx';
import { QuickFixes } from './troubleshoot.tsx';
import { Button, type Theme } from './ui.tsx';

export function healthColor(theme: Theme, data: Status | undefined): string {
  if (data === undefined) {
    return theme.colors.foregroundMuted;
  }
  if (!data.up) {
    return theme.colors.statusDanger;
  }
  return data.status === 'ok' ? theme.colors.statusSuccess : theme.colors.statusWarning;
}

const STATE_LABELS: Record<string, string> = {
  ready: 'Ready',
  starting: 'Loading model',
  failed: 'Engine failed',
  stopped: 'Engine stopped',
};

export function headline(data: Status | undefined): string {
  if (data === undefined) {
    return 'Checking…';
  }
  if (!data.up) {
    return 'Gateway unreachable';
  }
  const state = data.engineState ?? (data.status === 'ok' ? 'ready' : 'starting');
  return STATE_LABELS[state] ?? state;
}

const MODE_LABELS = { off: 'Off', shadow: 'Shadow', act: 'Act' } as const;

function ModePill({
  mode,
  gatewayMode,
  theme,
}: {
  mode: keyof typeof MODE_LABELS;
  gatewayMode: keyof typeof MODE_LABELS | undefined;
  theme: Theme;
}): ReactNode {
  const act = mode === 'act';
  const mismatch = modeMismatch(mode, gatewayMode);
  const label =
    mismatch && gatewayMode !== undefined ? mismatchLabel(gatewayMode) : MODE_LABELS[mode];
  return (
    <View
      accessibilityLabel={
        mismatch
          ? `Plugin mode act, but the gateway runs this policy in ${String(gatewayMode)}: decisions are not enforced`
          : `Mode ${MODE_LABELS[mode]}`
      }
      style={{
        paddingHorizontal: 8,
        paddingVertical: 1,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: mismatch || act ? theme.colors.statusWarning : theme.colors.border,
        opacity: mode === 'off' ? 0.6 : 1,
      }}
    >
      <Text
        style={{
          color: mismatch || act ? theme.colors.statusWarning : theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 16,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

/** One decision row: the plugin mode for hook kinds, the gateway mode for command risk. */
function DecisionRow({
  policy,
  values,
  gatewayModes,
  engines,
  theme,
  styles,
}: {
  policy: GatewayPolicy;
  values: ReturnType<typeof useDeciderValues>;
  gatewayModes: GatewayModes;
  engines: Status['policyEngines'];
  theme: Theme;
  styles: Styles;
}): ReactNode {
  const { title, pluginMode } = DECISION_KINDS[policy];
  const gatewayMode = gatewayModes[policy];
  const hook = pluginMode && values !== null && policy !== 'command-risk';
  const mode = hook ? values.modes[policy] : pluginMode ? undefined : gatewayMode;
  const model = popoverModel(engines, policy);
  return (
    <View
      accessibilityLabel={popoverRowLabelWith(popoverRowLabel(policy, mode, gatewayMode), model)}
    >
      <View style={styles.row}>
        <Text style={styles.label}>{title}</Text>
        {mode === undefined ? (
          <Text style={styles.caption}>…</Text>
        ) : (
          <ModePill mode={mode} gatewayMode={pluginMode ? gatewayMode : undefined} theme={theme} />
        )}
      </View>
      {model.line === null ? null : (
        <Text
          style={[
            styles.caption,
            model.line.tone === 'warning' ? { color: theme.colors.statusWarning } : null,
          ]}
          numberOfLines={1}
        >
          {model.line.text}
        </Text>
      )}
    </View>
  );
}

interface Styles {
  readonly root: ViewStyle;
  readonly section: ViewStyle;
  readonly divider: ViewStyle;
  readonly headerRow: ViewStyle;
  readonly dot: ViewStyle;
  readonly title: TextStyle;
  readonly latency: TextStyle;
  readonly sub: TextStyle;
  readonly row: ViewStyle;
  readonly label: TextStyle;
  readonly caption: TextStyle;
  readonly buttons: ViewStyle;
}

function useStyles(theme: Theme): Styles {
  return useMemo(
    () => ({
      root: { width: 280, paddingVertical: 12, gap: 12 },
      section: { paddingHorizontal: 16, gap: 6 },
      divider: { height: 1, backgroundColor: theme.colors.border },
      headerRow: { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 },
      dot: { width: 8, height: 8, borderRadius: 4 },
      title: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600' as const,
      },
      latency: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 20 },
      sub: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16, paddingLeft: 16 },
      row: {
        flexDirection: 'row' as const,
        alignItems: 'center' as const,
        justifyContent: 'space-between' as const,
        minHeight: 22,
      },
      label: { color: theme.colors.foreground, fontSize: 13, lineHeight: 18 },
      caption: { color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 },
      buttons: { flexDirection: 'row' as const, gap: 8 },
    }),
    [theme],
  );
}

/** `Loaded · d3:nano · NPU`, `Unloaded · loads automatically…`, or how to start the gateway. */
function subtitle(
  data: Status | undefined,
  hasService: boolean,
  names: ReturnType<typeof activeNames>,
): string | null {
  if (data === undefined) {
    return null;
  }
  if (!data.up) {
    return hasService
      ? 'The gateway is not running.'
      : `Install and start it with ${INSTALL_SERVICE_COMMAND} on the daemon machine.`;
  }
  return engineStateNote({
    state: data.engineState ?? (data.status === 'ok' ? 'ready' : 'starting'),
    detail: data.detail,
    model: names?.model ?? data.model,
    engineTag: names?.runtime ?? engineTag(data.engine, data.engineTag),
    benchmark: data.benchmark,
  });
}

/** Start, shown only while the gateway is down and a user service can start it. */
function StartRow({ theme, styles }: { theme: Theme; styles: Styles }): ReactNode {
  const svc = useServiceRun();
  return (
    <View style={[styles.section, { gap: 6 }]}>
      <Button
        theme={theme}
        grow
        icon="Play"
        label={svc.busy === null ? 'Start gateway' : 'Starting…'}
        disabled={svc.busy !== null}
        onPress={() => void svc.start('start')}
      />
      {svc.outcome === null ? null : (
        <Text
          style={[
            styles.caption,
            svc.outcome.tone === 'error' ? { color: theme.colors.statusDanger } : null,
          ]}
          numberOfLines={3}
        >
          {svc.outcome.text}
        </Text>
      )}
    </View>
  );
}

function useActiveNames(gatewayUrl: string | undefined): ReturnType<typeof activeNames> {
  return activeNames(useEngines(gatewayUrl ?? DEFAULT_GATEWAY_URL).data);
}

export function QuickStatus(props: PluginPopoverProps): ReactNode {
  const { theme } = props;
  const styles = useStyles(theme);
  const { data, isFetching, refetch } = useGatewayStatus();
  const values = useDeciderValues();
  const gatewayModes = useGatewayModes();
  const service = useServiceInfo();
  const hasService = service.data?.commands != null;
  const names = useActiveNames(values?.gatewayUrl);
  const sub = subtitle(data, hasService, names);
  return (
    <View style={styles.root}>
      <View style={styles.section}>
        <View style={styles.headerRow}>
          <View style={[styles.dot, { backgroundColor: healthColor(theme, data) }]} />
          <Text style={styles.title} numberOfLines={1}>
            {headline(data)}
          </Text>
          {data?.up === true && data.p50Ms !== null ? (
            <Text style={styles.latency}>{`p50 ${Math.round(data.p50Ms)} ms`}</Text>
          ) : null}
        </View>
        {sub === null ? null : (
          <Text style={styles.sub} numberOfLines={2} accessibilityLabel={data?.model ?? sub}>
            {sub}
          </Text>
        )}
      </View>
      {data?.up === false && hasService ? <StartRow theme={theme} styles={styles} /> : null}
      <QuickFixes theme={theme} status={data} />
      <View style={styles.divider} />
      <View style={styles.section}>
        {GATEWAY_POLICIES.map((policy) => (
          <DecisionRow
            key={policy}
            policy={policy}
            values={values}
            gatewayModes={gatewayModes}
            engines={data?.policyEngines}
            theme={theme}
            styles={styles}
          />
        ))}
      </View>
      <ReviewPopoverSection theme={theme} />
      <View style={styles.divider} />
      <View style={[styles.section, { gap: 10 }]}>
        <Text style={styles.caption} numberOfLines={1}>
          {data?.gatewayUrl ?? ' '}
        </Text>
        <View style={styles.buttons}>
          <Button
            theme={theme}
            variant="secondary"
            grow
            icon="RefreshCw"
            label={isFetching ? 'Checking…' : 'Refresh'}
            disabled={isFetching}
            onPress={() => void refetch()}
          />
          <Button
            theme={theme}
            variant="secondary"
            grow
            icon="Activity"
            label="Details"
            onPress={() => {
              props.close();
              props.openScreen({ screenId: STATUS_SCREEN_ID });
            }}
          />
          <Button
            theme={theme}
            variant="secondary"
            grow
            icon="Settings"
            label="Settings"
            onPress={() => {
              props.close();
              props.openScreen({ screenId: SETTINGS_PAGE_ID });
            }}
          />
        </View>
      </View>
    </View>
  );
}
