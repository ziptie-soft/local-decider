/** The Models tab: the gateway's default model and the models it can run. */
import {
  Button,
  Callout,
  Card,
  KeyValue,
  Link,
  Progress,
  read,
  Row,
  Select,
  set,
  shell,
  Stack,
  Table,
  Text,
  type OrcaNode,
} from 'orca';

import type { ModelRow } from '../core/engine-summary.ts';
import { PANEL_REQUESTS, type ActionResult, type ModelsView } from '../panel-protocol.ts';
import {
  ask,
  busyAtom,
  loadModels,
  modelSelectedAtom,
  modelsAtom,
  noticeAtom,
  run,
} from './actions.ts';
import {
  canDownload,
  canRemove,
  canUseAsDefault,
  canUseAutomatic,
  idleMinutes,
  idleOptions,
  idleValue,
  IDLE_HINT,
  defaultModelItems,
  downloadBars,
  isUnavailable,
  MODELS_DESCRIPTION,
  MODELS_URL,
  modelTableRows,
  NOT_SWITCHABLE_NOTE,
  selectedModel,
} from './models-model.ts';

const COLUMNS = [
  { key: 'model', label: 'Model' },
  { key: 'runtime', label: 'Runtime', hideBelow: 'sm' },
  { key: 'size', label: 'Size', align: 'end' },
  { key: 'state', label: 'State' },
] as const;

function ModelsTable(props: { view: ModelsView }): OrcaNode {
  return (
    <Table
      label="Models on this gateway"
      columns={COLUMNS}
      rows={modelTableRows(props.view)}
      selectionMode="single"
      selected={read(modelSelectedAtom)}
      onSelectionChange={(selection) => set(modelSelectedAtom, selection.keys)}
      emptyText="The gateway lists no models."
      maxHeight="md"
    />
  );
}

function choose(input: Record<string, string | boolean>): Promise<void> {
  return run('default-model', async () => {
    set(noticeAtom, (await ask(PANEL_REQUESTS.defaultModel, input)) as ActionResult);
    await loadModels(true);
  });
}

function ChooseButtons(props: { view: ModelsView }): OrcaNode {
  const { view } = props;
  const busy = read(busyAtom) !== null;
  const row = selectedModel(view, read(modelSelectedAtom));
  return (
    <Stack gap="sm">
      {view.switchable ? null : <Text muted>{NOT_SWITCHABLE_NOTE}</Text>}
      <Row gap="sm">
        <Button
          disabled={busy || !canUseAsDefault(view, row)}
          onPress={() =>
            canUseAsDefault(view, row) ? choose({ engine: row.engine, model: row.id }) : undefined
          }
        >
          Use as default
        </Button>
        {canUseAutomatic(view) ? (
          <Button disabled={busy} onPress={() => choose({ auto: true })}>
            Use automatic
          </Button>
        ) : null}
      </Row>
    </Stack>
  );
}

function changeFile(action: 'download' | 'remove', row: ModelRow): Promise<void> {
  return run('model-file', async () => {
    const input = { action, engine: row.engine, model: row.id };
    set(noticeAtom, (await ask(PANEL_REQUESTS.modelFile, input)) as ActionResult);
    await loadModels(true);
  });
}

function FileButtons(props: { view: ModelsView }): OrcaNode {
  const { view } = props;
  const busy = read(busyAtom) !== null;
  const row = selectedModel(view, read(modelSelectedAtom));
  return (
    <Stack gap="sm">
      {downloadBars(view).map((bar) => (
        <Progress
          key={bar.key}
          label={bar.label}
          {...(bar.value === undefined ? {} : { value: bar.value })}
        />
      ))}
      <Row gap="sm">
        <Button
          disabled={busy || !canDownload(view, row)}
          onPress={() => (canDownload(view, row) ? changeFile('download', row) : undefined)}
        >
          Download
        </Button>
        <Button
          disabled={busy || !canRemove(view, row)}
          onPress={() => (canRemove(view, row) ? changeFile('remove', row) : undefined)}
        >
          Remove
        </Button>
      </Row>
    </Stack>
  );
}

function setIdle(value: string): Promise<void> {
  return run('lifecycle', async () => {
    set(
      noticeAtom,
      (await ask(PANEL_REQUESTS.lifecycle, { minutes: idleMinutes(value) })) as ActionResult,
    );
    await loadModels(true);
  });
}

function IdleSelect(props: { view: ModelsView }): OrcaNode {
  const { view } = props;
  const value = idleValue(view);
  return (
    <Stack gap="sm">
      <Select
        label="Unload when idle"
        {...(value === undefined ? {} : { value })}
        options={idleOptions(view)}
        disabled={read(busyAtom) !== null}
        onChange={(next) => setIdle(next)}
      />
      <Text muted>{IDLE_HINT}</Text>
    </Stack>
  );
}

export default function ModelsTab(): OrcaNode {
  const answer = read(modelsAtom);
  if (answer === null) return <Text muted>Loading the gateway's models.</Text>;
  if (isUnavailable(answer)) return <Callout>{answer.unavailable}</Callout>;
  return (
    <Stack gap="md">
      <Card title="Default model" description={MODELS_DESCRIPTION}>
        <Stack gap="sm">
          <KeyValue items={defaultModelItems(answer)} />
          <IdleSelect view={answer} />
        </Stack>
      </Card>
      <Card title="Models on this gateway">
        <Stack gap="sm">
          <ModelsTable view={answer} />
          <ChooseButtons view={answer} />
          <FileButtons view={answer} />
        </Stack>
      </Card>
      <Link onPress={() => shell.openExternal(MODELS_URL)}>What are these models?</Link>
    </Stack>
  );
}
