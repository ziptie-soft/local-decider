/** The Decisions tab: the mode of each decision Orca uses, besides command risk. */
import {
  Button,
  Callout,
  Card,
  RadioGroup,
  read,
  Row,
  set,
  Stack,
  Text,
  type OrcaNode,
} from 'orca';

import type { PolicyMode } from '../gateway.ts';
import { PANEL_REQUESTS, type PanelState } from '../panel-protocol.ts';
import { act, pickedAtom, run } from './actions.ts';
import {
  DECISIONS_NOTE,
  decisionModeOptions,
  decisionPicked,
  sendsNothing,
  type ModeCardPolicy,
} from './decisions-model.ts';
import { actionReason } from './model.ts';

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
        {reason === undefined ? null : <Text muted>{reason}</Text>}
        {quiet === undefined ? null : <Text muted>{quiet}</Text>}
      </Stack>
    </Card>
  );
}

export default function DecisionsTab(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="md">
      <Callout>{DECISIONS_NOTE}</Callout>
      <ModeCard policy="routing" title="Routing" state={props.state} busy={props.busy} />
      <ModeCard policy="turn-outcome" title="End of turn" state={props.state} busy={props.busy} />
    </Stack>
  );
}
