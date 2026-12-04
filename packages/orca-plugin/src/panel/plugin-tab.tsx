/** The Plugin tab: this plugin's settings, the gateway token and the CLI commands. */
import {
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  Input,
  KeyValue,
  Link,
  read,
  Row,
  secrets,
  Select,
  set,
  settings,
  shell,
  Stack,
  Switch,
  Text,
  type Atom,
  type OrcaNode,
} from 'orca';

import { PANEL_REQUESTS, TOKEN_MAX_CHARS, type PanelState } from '../panel-protocol.ts';
import {
  ask,
  GUIDE_URL,
  noticeAtom,
  refreshState,
  run,
  stateAtom,
  timeoutDraftAtom,
  tokenDraftAtom,
  urlDraftAtom,
} from './actions.ts';
import { pluginRows, tokenView } from './model.ts';
import {
  checkGatewayUrl,
  cliRows,
  checkTimeout,
  INSTALL_NOTE,
  SELECT_SETTINGS,
  selectValue,
  SETTINGS_DESCRIPTION,
  SWITCH_SETTINGS,
  TIMEOUT_ERROR,
  URL_ERROR,
} from './plugin-model.ts';
import { removeToken, saveToken, type TokenDeps, type TokenOutcome } from './token-actions.ts';

const tokenDeps: TokenDeps = { secrets, request: (name) => ask(name) };

/** Show the outcome; the draft is cleared on every Save, valid or not. */
async function applyToken(outcome: Promise<TokenOutcome>): Promise<void> {
  set(tokenDraftAtom, '');
  const result = await outcome;
  set(noticeAtom, result.notice);
  if (result.state !== undefined) set(stateAtom, result.state);
}

const saveTokenDraft = (): Promise<void> =>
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
          onSubmit={() => void saveTokenDraft()}
        />
        <Row gap="sm">
          <Button disabled={off} onPress={saveTokenDraft}>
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

/** Write one setting; the worker reloads on Orca's change event, then the panel re-reads. */
function save(
  label: string,
  key: string,
  value: string | number | boolean,
  draft?: Atom<string | null>,
): Promise<void> {
  return run(label, async () => {
    await settings.set(key, value);
    if (draft !== undefined) set(draft, null);
    await refreshState(PANEL_REQUESTS.state);
  });
}

function SelectRows(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="sm">
      {SELECT_SETTINGS.map((item) => (
        <Select
          label={item.label}
          value={selectValue(props.state, item.key)}
          options={item.options}
          disabled={props.busy}
          onChange={(value) => void save(item.key, item.key, value)}
        />
      ))}
    </Stack>
  );
}

function SwitchRows(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="sm">
      {SWITCH_SETTINGS.map((item) => (
        <Stack gap="xs">
          <Switch
            label={item.label}
            checked={props.state.settings[item.key]}
            disabled={props.busy}
            onChange={(checked) => void save(item.key, item.key, checked)}
          />
          {item.key === 'autoInstall' ? <Text muted>{INSTALL_NOTE}</Text> : null}
        </Stack>
      ))}
    </Stack>
  );
}

function TextSetting(props: {
  label: string;
  saved: string;
  draft: Atom<string | null>;
  error: string;
  check: (text: string) => { ok: boolean };
  write: (text: string) => Promise<void>;
  busy: boolean;
}): OrcaNode {
  const draft = read(props.draft);
  const shown = draft ?? props.saved;
  const invalid = draft !== null && !props.check(draft).ok;
  const submit = (): Promise<void> | undefined =>
    draft === null || invalid ? undefined : props.write(draft);
  return (
    <Stack gap="xs">
      <Row gap="sm" align="end">
        <Input
          label={props.label}
          value={shown}
          invalid={invalid}
          disabled={props.busy}
          onChange={(value) => set(props.draft, value)}
          onSubmit={() => void submit()}
        />
        <Button disabled={props.busy || draft === null || invalid} onPress={submit}>
          Save
        </Button>
      </Row>
      {invalid ? <Text tone="danger">{props.error}</Text> : null}
    </Stack>
  );
}

function PluginCard(props: { state: PanelState; busy: boolean }): OrcaNode {
  const { state, busy } = props;
  return (
    <Card title="This plugin" description={SETTINGS_DESCRIPTION}>
      <Stack gap="sm">
        <SelectRows state={state} busy={busy} />
        <SwitchRows state={state} busy={busy} />
        <TextSetting
          label="Gateway URL"
          saved={state.settings.gatewayUrl}
          draft={urlDraftAtom}
          error={URL_ERROR}
          check={checkGatewayUrl}
          write={(text) => {
            const url = checkGatewayUrl(text);
            return url.ok
              ? save('gatewayUrl', 'gatewayUrl', url.value, urlDraftAtom)
              : Promise.resolve();
          }}
          busy={busy}
        />
        <TextSetting
          label="Decision timeout (ms)"
          saved={String(state.settings.timeoutMs)}
          draft={timeoutDraftAtom}
          error={TIMEOUT_ERROR}
          check={checkTimeout}
          write={(text) => {
            const ms = checkTimeout(text);
            return ms.ok
              ? save('timeoutMs', 'timeoutMs', ms.value, timeoutDraftAtom)
              : Promise.resolve();
          }}
          busy={busy}
        />
        <KeyValue label="What the gateway does with it" items={pluginRows(state)} />
      </Stack>
    </Card>
  );
}

function MoreSettings(props: { state: PanelState }): OrcaNode {
  const rows = cliRows(props.state.cli);
  return (
    <Collapsible title="More settings">
      <Stack gap="sm">
        {'missing' in rows ? (
          <Callout tone="warning">
            <Stack gap="xs">
              <Text>The local-decider CLI was not found</Text>
              <Code block>{rows.missing.install}</Code>
              <Text muted>{rows.missing.npx}</Text>
            </Stack>
          </Callout>
        ) : (
          <Stack gap="sm">
            <Text muted>The rest is set from a terminal with the local-decider CLI:</Text>
            {rows.commands.map((item) => (
              <Stack gap="xs">
                <Text>{item.label}</Text>
                <Code block>{item.command}</Code>
              </Stack>
            ))}
          </Stack>
        )}
        <Link onPress={() => shell.openExternal(GUIDE_URL)}>Plugin guide</Link>
      </Stack>
    </Collapsible>
  );
}

export default function PluginTab(props: { state: PanelState; busy: boolean }): OrcaNode {
  return (
    <Stack gap="md">
      <PluginCard state={props.state} busy={props.busy} />
      <TokenCard state={props.state} busy={props.busy} />
      <MoreSettings state={props.state} />
    </Stack>
  );
}
