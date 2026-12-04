/** The Routing card's "Preset models for Orca": which Claude Code and Codex model a preset starts. */
import {
  Button,
  Collapsible,
  Input,
  read,
  Row,
  Select,
  set,
  Stack,
  Table,
  Text,
  type OrcaNode,
} from 'orca';

import type { PanelState, PresetRow, PresetsView } from '../panel-protocol.ts';
import {
  presetClaudeAtom,
  presetCodexAtom,
  presetEffortAtom,
  presetPickedAtom,
  presetsAtom,
  run,
  savePreset,
} from './actions.ts';
import { actionReason } from './model.ts';
import {
  CLAUDE_PLACEHOLDER,
  CODEX_PLACEHOLDER,
  EFFORT_OPTIONS,
  presetError,
  presetFields,
  presetOptions,
  presetPicked,
  PRESETS_HELP,
  PRESETS_TITLE,
  presetReadOnlyNote,
  presetTableRows,
} from './presets-model.ts';

const COLUMNS = [
  { key: 'preset', label: 'Preset' },
  { key: 'claude', label: 'Claude Code' },
  { key: 'codex', label: 'Codex', hideBelow: 'sm' },
  { key: 'effort', label: 'Effort' },
] as const;

function selectPreset(value: string): void {
  set(presetPickedAtom, value);
  set(presetClaudeAtom, null);
  set(presetCodexAtom, null);
  set(presetEffortAtom, null);
}

function Editor(props: {
  view: PresetsView;
  row: PresetRow;
  blocked: boolean;
  cli: string | undefined;
}): OrcaNode {
  const { row } = props;
  const fields = presetFields(row, {
    claude: read(presetClaudeAtom),
    codex: read(presetCodexAtom),
    effort: read(presetEffortAtom),
  });
  const error = presetError(fields);
  const input = {
    preset: fields.preset,
    claude: fields.claude,
    codex: fields.codex,
    thinking: fields.thinking,
  };
  const disabled = props.blocked || !row.editable;
  return (
    <Stack gap="sm">
      <Select
        label="Preset"
        value={row.preset}
        options={presetOptions(props.view)}
        onChange={selectPreset}
      />
      {row.editable ? null : <Text muted>{presetReadOnlyNote(props.cli)}</Text>}
      <Input
        label="Claude Code model"
        value={fields.claude}
        placeholder={CLAUDE_PLACEHOLDER}
        invalid={error !== undefined}
        disabled={disabled}
        onChange={(value) => set(presetClaudeAtom, value)}
      />
      <Input
        label="Codex model"
        value={fields.codex}
        placeholder={CODEX_PLACEHOLDER}
        invalid={error !== undefined}
        disabled={disabled}
        onChange={(value) => set(presetCodexAtom, value)}
      />
      <Select
        label="Effort"
        value={fields.effort}
        options={EFFORT_OPTIONS}
        disabled={disabled}
        onChange={(value) => set(presetEffortAtom, value)}
      />
      {error === undefined ? null : <Text muted>{error}</Text>}
      <Row gap="sm">
        <Button
          disabled={disabled || error !== undefined}
          onPress={() => run('preset', () => savePreset(input))}
        >
          Save preset
        </Button>
        <Button
          disabled={disabled}
          onPress={() =>
            run('preset', () =>
              savePreset({ preset: row.preset, claude: '', codex: '', thinking: '' }),
            )
          }
        >
          Remove preset
        </Button>
      </Row>
    </Stack>
  );
}

function Body(props: { state: PanelState; busy: boolean }): OrcaNode {
  const reason = actionReason(props.state);
  const answer = read(presetsAtom);
  if (answer === null) return <Text muted>Loading the routing presets.</Text>;
  if ('unavailable' in answer) return <Text muted>{answer.unavailable}</Text>;
  const row = presetPicked(answer, read(presetPickedAtom));
  return (
    <Stack gap="sm">
      <Table
        label="Preset models for Orca"
        columns={COLUMNS}
        rows={presetTableRows(answer)}
        emptyText="No presets yet."
        maxHeight="md"
      />
      {row === undefined ? null : (
        <Editor
          view={answer}
          row={row}
          blocked={props.busy || reason !== undefined}
          cli={'command' in props.state.cli ? props.state.cli.command : undefined}
        />
      )}
      {reason === undefined ? null : <Text muted>{reason}</Text>}
      <Text muted>{PRESETS_HELP}</Text>
    </Stack>
  );
}

export default function PresetsEditor(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Collapsible title={PRESETS_TITLE}>
      <Body state={props.state} busy={props.busy} />
    </Collapsible>
  );
}
