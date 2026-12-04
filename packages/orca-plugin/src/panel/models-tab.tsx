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

import type { BenchmarkTarget } from '../core/benchmark-summary.ts';
import type { ModelRow } from '../core/engine-summary.ts';
import {
  PANEL_REQUESTS,
  type ActionResult,
  type BenchmarkView,
  type ModelsView,
} from '../panel-protocol.ts';
import {
  ask,
  benchmarkAtom,
  benchmarkSelectedAtom,
  busyAtom,
  defaultModelPickedAtom,
  loadBenchmark,
  loadModels,
  modelSelectedAtom,
  modelsAtom,
  noticeAtom,
  run,
} from './actions.ts';
import {
  BENCHMARK_COLUMNS,
  BENCHMARK_DESCRIPTION,
  BENCHMARK_WARNING,
  benchmarkLines,
  benchmarkRows,
  canRun,
  canUseTarget,
  etaLine,
  isBenchmarkRunning,
  progressLabel,
  progressValue,
  selectedTarget,
  useInput,
} from './benchmark-model.ts';
import {
  canDownload,
  canRemove,
  canUseDefaultPick,
  DEFAULT_MODEL_HINT,
  defaultModelChoice,
  defaultModelOptions,
  defaultModelValue,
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
  { key: 'model', label: 'Model', minWidth: 'md' },
  { key: 'runtime', label: 'Runtime', hideBelow: 'md' },
  { key: 'size', label: 'Size', align: 'end', width: 'xs', hideBelow: 'sm' },
  { key: 'state', label: 'State', width: 'sm' },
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

function DefaultModelSelect(props: { view: ModelsView }): OrcaNode {
  const { view } = props;
  const value = defaultModelValue(view, read(defaultModelPickedAtom));
  const input = value === undefined ? undefined : defaultModelChoice(view, value);
  return (
    <Stack gap="sm">
      {view.switchable ? null : <Text muted>{NOT_SWITCHABLE_NOTE}</Text>}
      <Select
        label="Model"
        {...(value === undefined ? {} : { value })}
        options={defaultModelOptions(view)}
        onChange={(next) => set(defaultModelPickedAtom, next)}
      />
      <Row gap="sm">
        <Button
          disabled={
            read(busyAtom) !== null || input === undefined || !canUseDefaultPick(view, value)
          }
          onPress={() => (input === undefined ? undefined : choose(input))}
        >
          Use
        </Button>
      </Row>
      <Text muted>{DEFAULT_MODEL_HINT}</Text>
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

function runBenchmark(action: 'start' | 'cancel'): Promise<void> {
  return run('benchmark', async () => {
    set(noticeAtom, (await ask(PANEL_REQUESTS.benchmarkRun, { action })) as ActionResult);
    await loadBenchmark();
  });
}

function useTarget(target: BenchmarkTarget): Promise<void> {
  return run('default-model', async () => {
    set(noticeAtom, (await ask(PANEL_REQUESTS.defaultModel, useInput(target))) as ActionResult);
    await loadModels(true);
  });
}

function BenchmarkResults(props: { view: BenchmarkView; models: ModelsView }): OrcaNode {
  const { view, models } = props;
  const target = selectedTarget(view, read(benchmarkSelectedAtom));
  return (
    <Stack gap="sm">
      <Table
        label="Benchmark results"
        columns={BENCHMARK_COLUMNS}
        rows={benchmarkRows(view, models)}
        selectionMode="single"
        selected={read(benchmarkSelectedAtom)}
        onSelectionChange={(selection) => set(benchmarkSelectedAtom, selection.keys)}
        maxHeight="md"
      />
      <Button
        disabled={read(busyAtom) !== null || !canUseTarget(models, view, target)}
        onPress={() => (canUseTarget(models, view, target) ? useTarget(target) : undefined)}
      >
        Use selected as default
      </Button>
      {benchmarkLines(view, models).map((line) => (
        <Text key={line}>{line}</Text>
      ))}
    </Stack>
  );
}

function BenchmarkCard(props: { models: ModelsView }): OrcaNode {
  const answer = read(benchmarkAtom);
  if (answer === null) return null;
  if ('unavailable' in answer) {
    return (
      <Card title="Benchmark this machine">
        <Callout>{answer.unavailable}</Callout>
      </Card>
    );
  }
  const running = isBenchmarkRunning(answer);
  const busy = read(busyAtom) !== null;
  const eta = etaLine(answer);
  const value = progressValue(answer);
  return (
    <Card title="Benchmark this machine" description={BENCHMARK_DESCRIPTION}>
      <Stack gap="sm">
        {running ? <Callout tone="warning">{BENCHMARK_WARNING}</Callout> : null}
        {eta === undefined ? null : <Text muted>{eta}</Text>}
        {running ? (
          <Progress label={progressLabel(answer)} {...(value === undefined ? {} : { value })} />
        ) : null}
        <Row gap="sm">
          <Button disabled={busy || !canRun(answer)} onPress={() => runBenchmark('start')}>
            Run benchmark
          </Button>
          <Button disabled={busy || !running} onPress={() => runBenchmark('cancel')}>
            Cancel benchmark
          </Button>
        </Row>
        <BenchmarkResults view={answer} models={props.models} />
      </Stack>
    </Card>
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
          <DefaultModelSelect view={answer} />
          <KeyValue items={defaultModelItems(answer)} />
          <IdleSelect view={answer} />
        </Stack>
      </Card>
      <Card title="Models on this gateway">
        <Stack gap="sm">
          <ModelsTable view={answer} />
          <FileButtons view={answer} />
        </Stack>
      </Card>
      <BenchmarkCard models={answer} />
      <Link onPress={() => shell.openExternal(MODELS_URL)}>What are these models?</Link>
    </Stack>
  );
}
