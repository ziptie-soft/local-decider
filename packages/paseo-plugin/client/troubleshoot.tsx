/**
 * Quick troubleshooting rows: one button per fix the gateway offers, and Run diagnostics, which
 * shows `local-decider doctor`'s findings, the engine log tail and the fixes. Rows for a
 * `SettingsCard`; shared by the settings and status screens.
 */
import { useRpc } from '@getpaseo/plugin/client';
import { SettingsAction, SettingsRow } from '@getpaseo/plugin/client/ui';
import { useState, type ReactNode } from 'react';
import { Text, View } from 'react-native';

import { doctorRpc, engineFixRpc } from '../shared/rpc.ts';
import {
  doctorLines,
  type DoctorResult,
  type EngineAction,
  fixLine,
  logTail,
  NO_CONTROL,
} from '../shared/troubleshoot.ts';
import { type Status, useAction } from './hooks.ts';
import { Button, InlineMessage, Mono, type Theme } from './ui.tsx';

type Action = ReturnType<typeof useAction>;

function FixRow({
  theme,
  fix,
  action,
  control,
  onDone,
}: {
  theme: Theme;
  fix: EngineAction;
  action: Action;
  control: boolean;
  onDone: () => void;
}): ReactNode {
  const apply = useRpc(engineFixRpc);
  const busy = action.busy === fix.id;
  return (
    <SettingsRow label="Suggested fix" hint={fix.description ?? fix.label}>
      <Button
        theme={theme}
        variant="secondary"
        icon="Wrench"
        label={busy ? `${fix.label}…` : fix.label}
        hint={control ? (fix.description ?? null) : NO_CONTROL}
        disabled={!control || action.busy !== null}
        onPress={() => {
          void action.run(fix.id, async () => {
            const line = fixLine(await apply({ action: fix.id }));
            onDone();
            return line;
          });
        }}
      />
    </SettingsRow>
  );
}

function FixRows({
  theme,
  fixes,
  action,
  control,
  onDone,
}: {
  theme: Theme;
  fixes: readonly EngineAction[];
  action: Action;
  control: boolean;
  onDone: () => void;
}): ReactNode {
  return fixes.map((fix) => (
    <FixRow
      key={fix.id}
      theme={theme}
      fix={fix}
      action={action}
      control={control}
      onDone={onDone}
    />
  ));
}

/** The findings, then the engine log tail. */
function DoctorReport({ theme, result }: { theme: Theme; result: DoctorResult }): ReactNode {
  const tail = logTail(result.log);
  return (
    <>
      {doctorLines(result).map((line, index) => (
        <InlineMessage key={String(index)} theme={theme} tone={line.tone} text={line.text} />
      ))}
      {tail === null ? null : (
        <View style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
          <Mono theme={theme} lines={12}>
            {tail}
          </Mono>
        </View>
      )}
    </>
  );
}

/** The offered fixes (from the latest diagnostics when run, else `/health`) and Run diagnostics. */
export function TroubleshootRows({
  theme,
  status,
}: {
  theme: Theme;
  status: Status | undefined;
}): ReactNode {
  const doctor = useRpc(doctorRpc);
  const action = useAction();
  const [report, setReport] = useState<DoctorResult | null>(null);
  if (status?.up !== true) return null;
  const control = status.control;
  const fixes = report?.ok === true ? report.actions : status.engineActions;
  const run = (): void => {
    void action.run('doctor', async () => {
      const result = await doctor({});
      setReport(result);
      return { tone: 'success', text: '' };
    });
  };
  return (
    <>
      {/* A fix changes what the gateway offers: drop the report so `/health`'s list shows. */}
      <FixRows
        theme={theme}
        fixes={fixes}
        action={action}
        control={control}
        onDone={() => setReport(null)}
      />
      <SettingsAction
        label="Troubleshoot"
        hint={control ? 'Check the engine setup and show its recent log.' : NO_CONTROL}
        actionLabel={action.busy === 'doctor' ? 'Running…' : 'Run diagnostics'}
        disabled={!control || action.busy !== null}
        onPress={run}
      />
      {report === null ? null : <DoctorReport theme={theme} result={report} />}
      {action.outcome === null || action.outcome.text === '' ? null : (
        <InlineMessage theme={theme} tone={action.outcome.tone} text={action.outcome.text} />
      )}
    </>
  );
}

/** The popover's fix buttons, shown only while the gateway offers one and holds the token. */
export function QuickFixes({
  theme,
  status,
}: {
  theme: Theme;
  status: Status | undefined;
}): ReactNode {
  const apply = useRpc(engineFixRpc);
  const action = useAction();
  if (status?.up !== true || !status.control || status.engineActions.length === 0) return null;
  return (
    <View style={{ paddingHorizontal: 16, gap: 6 }}>
      {status.engineActions.map((fix) => (
        <Button
          key={fix.id}
          theme={theme}
          grow
          icon="Wrench"
          label={action.busy === fix.id ? `${fix.label}…` : fix.label}
          hint={fix.description ?? null}
          disabled={action.busy !== null}
          onPress={() => {
            void action.run(fix.id, async () => fixLine(await apply({ action: fix.id })));
          }}
        />
      ))}
      {action.outcome === null ? null : (
        <Text
          numberOfLines={3}
          style={{
            fontSize: 11,
            lineHeight: 16,
            color:
              action.outcome.tone === 'error'
                ? theme.colors.statusDanger
                : theme.colors.foregroundMuted,
          }}
        >
          {action.outcome.text}
        </Text>
      )}
    </View>
  );
}
