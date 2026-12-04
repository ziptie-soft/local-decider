/** The Models tab: the gateway's default model and the models it can run. */
import {
  Button,
  Callout,
  Card,
  KeyValue,
  Link,
  read,
  Row,
  set,
  shell,
  Stack,
  Table,
  Text,
  type OrcaNode,
} from 'orca';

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
  canUseAsDefault,
  canUseAutomatic,
  defaultModelItems,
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

export default function ModelsTab(): OrcaNode {
  const answer = read(modelsAtom);
  if (answer === null) return <Text muted>Loading the gateway's models.</Text>;
  if (isUnavailable(answer)) return <Callout>{answer.unavailable}</Callout>;
  return (
    <Stack gap="md">
      <Card title="Default model" description={MODELS_DESCRIPTION}>
        <KeyValue items={defaultModelItems(answer)} />
      </Card>
      <Card title="Models on this gateway">
        <Stack gap="sm">
          <ModelsTable view={answer} />
          <ChooseButtons view={answer} />
        </Stack>
      </Card>
      <Link onPress={() => shell.openExternal(MODELS_URL)}>What are these models?</Link>
    </Stack>
  );
}
