/** The Decisions tab: the mode of each decision Orca uses, besides command risk. */
import {
  Button,
  Callout,
  Card,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Stack,
  Text,
  type OrcaNode,
} from 'orca';

import type { PolicyMode } from '../gateway.ts';
import {
  PANEL_REQUESTS,
  type ActionResult,
  type DecisionPolicy,
  type PanelState,
  type VariantPolicy,
} from '../panel-protocol.ts';
import {
  act,
  ask,
  loadModels,
  modelsAtom,
  noticeAtom,
  pickedAtom,
  policyModelPickedAtom,
  refreshState,
  run,
  variantPickedAtom,
} from './actions.ts';
import {
  DECISIONS_NOTE,
  decisionModeOptions,
  decisionPicked,
  policyModelChoice,
  policyModelNote,
  policyModelOptions,
  policyModelPicked,
  policyModelStatus,
  sendsNothing,
  variantHint,
  variantOptions,
  variantPicked,
  type ModeCardPolicy,
} from './decisions-model.ts';
import { actionReason } from './model.ts';
import PresetsEditor from './presets-editor.tsx';

function VariantSelect(props: {
  policy: VariantPolicy;
  label: string;
  state: PanelState;
  busy: boolean;
}): OrcaNode {
  const { policy, state } = props;
  const options = variantOptions(state, policy);
  if (options.length === 0) return null;
  const reason = actionReason(state);
  const picked = variantPicked(state, policy, read(variantPickedAtom)[policy]);
  const hint = variantHint(state, policy, picked);
  return (
    <Stack gap="sm">
      <Select
        label={props.label}
        {...(picked === undefined ? {} : { value: picked })}
        options={options}
        disabled={state.control !== 'ok'}
        onChange={(value) =>
          set(variantPickedAtom, { ...read(variantPickedAtom), [policy]: value })
        }
      />
      {hint === undefined ? null : <Text muted>{hint}</Text>}
      <Row gap="sm">
        <Button
          disabled={props.busy || reason !== undefined || picked === undefined}
          onPress={() =>
            picked === undefined
              ? undefined
              : run('variant', () => act(PANEL_REQUESTS.variant, { policy, variant: picked }))
          }
        >
          Use
        </Button>
      </Row>
    </Stack>
  );
}

function applyModel(policy: DecisionPolicy, value: string): Promise<void> {
  return run('policy-model', async () => {
    const answer = read(modelsAtom);
    const model =
      answer === null || 'unavailable' in answer ? undefined : policyModelChoice(answer, value);
    if (model === undefined) return;
    set(
      noticeAtom,
      (await ask(PANEL_REQUESTS.policyModel, {
        policy,
        model,
      })) as ActionResult,
    );
    await refreshState(PANEL_REQUESTS.state);
    await loadModels(true);
  });
}

function ModelSelect(props: {
  policy: DecisionPolicy;
  state: PanelState;
  busy: boolean;
}): OrcaNode {
  const { policy, state } = props;
  const answer = read(modelsAtom);
  const decision = state.decisions.find((d) => d.id === policy);
  const reason = actionReason(state);
  const note = reason ?? policyModelNote(answer);
  if (note !== undefined || answer === null || 'unavailable' in answer) {
    return <Text muted>{note}</Text>;
  }
  const picked = policyModelPicked(decision, read(policyModelPickedAtom)[policy]);
  const status = policyModelStatus(decision);
  return (
    <Stack gap="sm">
      <Select
        label="Model"
        value={picked}
        options={policyModelOptions(answer, decision?.selection ?? null)}
        onChange={(value) =>
          set(policyModelPickedAtom, {
            ...read(policyModelPickedAtom),
            [policy]: value,
          })
        }
      />
      {status === undefined ? null : <Text muted>{status}</Text>}
      <Row gap="sm">
        <Button disabled={props.busy} onPress={() => applyModel(policy, picked)}>
          Use
        </Button>
      </Row>
    </Stack>
  );
}

function ModeCard(props: {
  policy: ModeCardPolicy;
  title: string;
  state: PanelState;
  busy: boolean;
}): OrcaNode {
  const { policy, state } = props;
  const reason = actionReason(state);
  const picked = decisionPicked(state, policy, read(pickedAtom)[policy]);
  const quiet = sendsNothing(state, policy);
  return (
    <Card title={props.title}>
      <Stack gap="sm">
        <RadioGroup
          label="Mode"
          orientation="horizontal"
          {...(picked === undefined ? {} : { value: picked })}
          options={decisionModeOptions(policy)}
          disabled={state.control !== 'ok'}
          onChange={(value) =>
            set(pickedAtom, { ...read(pickedAtom), [policy]: value as PolicyMode })
          }
        />
        <Row gap="sm">
          <Button
            disabled={props.busy || reason !== undefined || picked === undefined}
            onPress={() =>
              picked === undefined
                ? undefined
                : run('mode', () => act(PANEL_REQUESTS.policyMode, { policy, mode: picked }))
            }
          >
            Apply
          </Button>
        </Row>
        {policy === 'routing' ? (
          <VariantSelect policy="routing" label="Routing policy" state={state} busy={props.busy} />
        ) : null}
        <ModelSelect policy={policy} state={state} busy={props.busy} />
        {policy === 'routing' ? <PresetsEditor state={state} busy={props.busy} /> : null}
        {quiet === undefined ? null : <Text muted>{quiet}</Text>}
      </Stack>
    </Card>
  );
}

export default function DecisionsTab(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="md">
      <Callout>{DECISIONS_NOTE}</Callout>
      <Card title="Command risk">
        <Stack gap="sm">
          <VariantSelect
            policy="command-risk"
            label="Rules"
            state={props.state}
            busy={props.busy}
          />
          <ModelSelect policy="command-risk" state={props.state} busy={props.busy} />
          <Text muted>Change its mode on the Overview tab.</Text>
        </Stack>
      </Card>
      <ModeCard policy="routing" title="Routing" state={props.state} busy={props.busy} />
      <ModeCard policy="turn-outcome" title="End of turn" state={props.state} busy={props.busy} />
    </Stack>
  );
}
