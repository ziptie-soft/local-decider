/**
 * The Plugin tab's view model: the plugin's own settings as the panel edits them, and the checks
 * for the two typed ones. No `orca` import, so node --test covers it. Labels and options are the
 * manifest's titles and enumLabels.
 */
import type { CliView } from '../cli-command.ts';
import type { PanelState } from '../panel-protocol.ts';

export const URL_ERROR =
  'Enter an http(s) URL without a user name or password, or leave it empty for the local gateway.';
export const TIMEOUT_ERROR = '200 to 1700 ms.';
export const SETTINGS_DESCRIPTION = 'Saved in Orca for this plugin only.';
export const INSTALL_NOTE =
  'Installs the pinned release from registry.npmjs.org once it is 72 hours old, with install scripts off.';

const URL_MAX_CHARS = 2048;
const TIMEOUT_MIN_MS = 200;
const TIMEOUT_MAX_MS = 1700;

export interface SelectSetting {
  readonly key: 'mode' | 'askAction' | 'routing' | 'turnOutcome' | 'statusBar';
  readonly label: string;
  readonly options: readonly { value: string; label: string }[];
}

export interface SwitchSetting {
  readonly key: 'autoStart' | 'autoInstall' | 'preloadModel';
  readonly label: string;
}

const ON_OFF = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

export const SELECT_SETTINGS: readonly SelectSetting[] = [
  {
    key: 'mode',
    label: 'Mode',
    options: [
      { value: 'guard', label: 'Guard' },
      { value: 'off', label: 'Off' },
    ],
  },
  {
    key: 'askAction',
    label: 'When unsure',
    options: [
      { value: 'pass', label: 'Pass to Claude Code' },
      { value: 'deny', label: 'Refuse' },
    ],
  },
  { key: 'routing', label: 'Routing', options: ON_OFF },
  { key: 'turnOutcome', label: 'End of turn', options: ON_OFF },
  {
    key: 'statusBar',
    label: 'Status bar item',
    options: [
      { value: 'problems', label: 'Only on a problem' },
      { value: 'always', label: 'Always (icon)' },
      { value: 'off', label: 'Never' },
    ],
  },
];

export const SWITCH_SETTINGS: readonly SwitchSetting[] = [
  { key: 'autoStart', label: 'Start the gateway' },
  { key: 'autoInstall', label: 'Install the gateway' },
  { key: 'preloadModel', label: 'Load the model when Orca starts' },
];

/** The saved value of a Select setting. */
export function selectValue(state: PanelState, key: SelectSetting['key']): string {
  if (key === 'mode') return state.mode;
  if (key === 'askAction') return state.askAction;
  return state.settings[key];
}

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/** A Gateway URL to save: empty (local), or http(s) with a host and no credentials. */
export function checkGatewayUrl(text: string): Checked<string> {
  const value = text.trim();
  if (value === '') return { ok: true, value };
  if (value.length > URL_MAX_CHARS) return { ok: false };
  try {
    const url = new URL(value);
    const web = url.protocol === 'http:' || url.protocol === 'https:';
    const bare = url.username === '' && url.password === '' && url.hostname !== '';
    return web && bare ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** A decision timeout to save: whole milliseconds from 200 to 1700. */
export function checkTimeout(text: string): Checked<number> {
  const value = text.trim();
  if (!/^\d{1,4}$/.test(value)) return { ok: false };
  const ms = Number(value);
  return ms >= TIMEOUT_MIN_MS && ms <= TIMEOUT_MAX_MS ? { ok: true, value: ms } : { ok: false };
}

/** One CLI command More settings shows: what it does, and the arguments after the CLI. */
const CLI_COMMANDS: readonly { readonly label: string; readonly args: string }[] = [
  { label: 'Connect LM Studio or another OpenAI-compatible server', args: 'engine configure' },
  {
    label: 'Print the prompt that writes your own routing policy',
    args: 'policies prompt routing',
  },
  { label: 'Load policy files you edited', args: 'policies reload' },
  { label: 'Decisions you and the model disagreed on', args: 'review --days 1' },
  {
    label: "Approvals for Claude Code, Codex, pi and Paseo (Orca can't approve)",
    args: 'policies mode permission act',
  },
  { label: 'Restart the gateway', args: 'gateway restart' },
  { label: 'Thresholds, tool paths and pricing live in', args: 'config path' },
];

/** The commands to print, or what to do when no CLI was found. */
export function cliRows(
  cli: CliView,
):
  | { readonly commands: readonly { readonly label: string; readonly command: string }[] }
  | { readonly missing: { readonly install: string; readonly npx: string } } {
  if ('missing' in cli) {
    const spec = `@ziptie-soft/local-decider@${cli.missing.version}`;
    return {
      missing: {
        install: `npm install --global ${spec}`,
        npx: `Or use npx --yes ${spec} in place of local-decider.`,
      },
    };
  }
  return {
    commands: CLI_COMMANDS.map((item) => ({
      label: item.label,
      command: `${cli.command} ${item.args}`,
    })),
  };
}
