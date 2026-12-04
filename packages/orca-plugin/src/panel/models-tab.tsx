/** The Models tab: the gateway's default model and the models it can run. */
import {
  Callout,
  Card,
  KeyValue,
  Link,
  read,
  set,
  shell,
  Stack,
  Table,
  Text,
  type OrcaNode,
} from 'orca';

import type { ModelsView } from '../panel-protocol.ts';
import { modelSelectedAtom, modelsAtom } from './actions.ts';
import {
  defaultModelItems,
  isUnavailable,
  MODELS_DESCRIPTION,
  MODELS_URL,
  modelTableRows,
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
        <ModelsTable view={answer} />
      </Card>
      <Link onPress={() => shell.openExternal(MODELS_URL)}>What are these models?</Link>
    </Stack>
  );
}
