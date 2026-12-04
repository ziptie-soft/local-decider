/** The Plugin tab: this plugin's settings, the gateway token and the CLI commands. */
import {
  Button,
  Card,
  Code,
  Collapsible,
  Input,
  KeyValue,
  Link,
  read,
  Row,
  secrets,
  set,
  shell,
  Stack,
  Text,
  type OrcaNode,
} from 'orca';

import { TOKEN_MAX_CHARS, type PanelState } from '../panel-protocol.ts';
import { ask, GUIDE_URL, noticeAtom, run, stateAtom, tokenDraftAtom } from './actions.ts';
import { pluginRows, tokenView } from './model.ts';
import { removeToken, saveToken, type TokenDeps, type TokenOutcome } from './token-actions.ts';

const tokenDeps: TokenDeps = { secrets, request: (name) => ask(name) };

/** Show the outcome; the draft is cleared on every Save, valid or not. */
async function applyToken(outcome: Promise<TokenOutcome>): Promise<void> {
  set(tokenDraftAtom, '');
  const result = await outcome;
  set(noticeAtom, result.notice);
  if (result.state !== undefined) set(stateAtom, result.state);
}

const save = (): Promise<void> =>
  run('token', () => applyToken(saveToken(tokenDeps, read(tokenDraftAtom))));

function TokenCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const view = tokenView(props.state);
  const off = props.busy || !view.canSave;
  return (
    <Card title="Gateway token" description="Only for a gateway started with LOCAL_DECIDER_TOKEN">
      <Stack gap="sm">
        <KeyValue items={view.rows} />
        <Input
          label="New token"
          type="password"
          value={read(tokenDraftAtom)}
          maxLength={TOKEN_MAX_CHARS}
          disabled={off}
          onChange={(value) => set(tokenDraftAtom, value)}
          onSubmit={() => void save()}
        />
        <Row gap="sm">
          <Button disabled={off} onPress={save}>
            Save token
          </Button>
          <Button
            disabled={props.busy || !view.canClear}
            onPress={() => run('token', () => applyToken(removeToken(tokenDeps)))}
          >
            Remove token
          </Button>
        </Row>
        {view.note === undefined ? null : <Text muted>{view.note}</Text>}
      </Stack>
    </Card>
  );
}

function PluginCard(props: { state: PanelState }): OrcaNode {
  return (
    <Card title="This plugin" description="Change these in Settings → Plugins → local-decider">
      <KeyValue items={pluginRows(props.state)} />
    </Card>
  );
}

const CLI_COMMANDS = [
  'local-decider engine list',
  'local-decider engine use <id>',
  'local-decider bench',
  'local-decider policies use command-risk command-risk-binary',
  'local-decider stats',
  'local-decider config path',
];

function MoreSettings(): OrcaNode {
  return (
    <Collapsible title="More settings">
      <Stack gap="sm">
        <Text muted>The rest is set from a terminal with the local-decider CLI:</Text>
        {CLI_COMMANDS.map((command) => (
          <Code block>{command}</Code>
        ))}
        <Link onPress={() => shell.openExternal(GUIDE_URL)}>Plugin guide</Link>
      </Stack>
    </Collapsible>
  );
}

export default function PluginTab(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="md">
      <PluginCard state={props.state} />
      <TokenCard state={props.state} busy={props.busy} />
      <MoreSettings />
    </Stack>
  );
}
