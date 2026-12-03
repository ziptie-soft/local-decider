/**
 * The agent command Orca is about to run (`agent.launch.before` `command`), read and rewritten
 * just enough to route a launch: find the prompt, set the model and the reasoning effort. Orca
 * writes it as a binary followed by single-quoted words (`claude '--model' 'haiku' '--' 'Fix…'`).
 * Anything else (double quotes, `$`, `;`, a newline outside quotes, …) is not parsed, so a command
 * this module does not fully understand is never changed. Permission flags are never touched.
 */

/** One shell word: what the shell passes on, and how it was written. */
interface Word {
  readonly value: string;
  readonly raw: string;
}

/** Longest command this module reads; a longer one is launched unchanged. */
export const MAX_COMMAND_CHARS = 200_000;
const BARE = /^[A-Za-z0-9_\-./:=@%+,]$/;
/** Model ids and effort levels written into the command; anything else is refused. */
const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9_\-.:[\]]{0,127}$/;
const EFFORT_KEY = 'model_reasoning_effort';

/** Codex options that take a value, so the word after one is never the prompt. */
const CODEX_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '-m',
  '--model',
  '-p',
  '--profile',
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '-C',
  '--cd',
  '-i',
  '--image',
  '--add-dir',
  '--local-provider',
  '--enable',
  '--disable',
  '--remote',
  '--remote-auth-token-env',
]);

/** Codex options that take no value, so the word after one can be the prompt. */
const CODEX_BOOLEAN_FLAGS = new Set([
  '--full-auto',
  '--dangerously-bypass-approvals-and-sandbox',
  '--oss',
  '--search',
  '--no-alt-screen',
]);

/** Reads one single-quoted span starting at `i` (the opening quote). */
function quoted(text: string, i: number): { value: string; end: number } | null {
  const close = text.indexOf("'", i + 1);
  return close === -1 ? null : { value: text.slice(i + 1, close), end: close + 1 };
}

/** The word starting at `start`, or null when it uses anything but bare text, `'…'` and `\'`. */
function wordAt(text: string, start: number): { word: Word; end: number } | null {
  let value = '';
  let i = start;
  while (i < text.length && text[i] !== ' ') {
    const c = text[i] ?? '';
    if (c === "'") {
      const span = quoted(text, i);
      if (span === null) return null;
      value += span.value;
      i = span.end;
    } else if (c === '\\' && text[i + 1] === "'") {
      value += "'";
      i += 2;
    } else if (BARE.test(c)) {
      value += c;
      i += 1;
    } else {
      return null;
    }
  }
  return { word: { value, raw: text.slice(start, i) }, end: i };
}

/** The command's words, or null when it is not a plain, fully quoted word list. */
export function splitCommand(command: string): Word[] | null {
  if (command.length > MAX_COMMAND_CHARS) return null;
  const words: Word[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === ' ') {
      i += 1;
      continue;
    }
    const next = wordAt(command, i);
    if (next === null) return null;
    words.push(next.word);
    i = next.end;
  }
  return words.length === 0 ? null : words;
}

/** `value` as one single-quoted shell word. */
export function quoteWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function word(value: string): Word {
  return { value, raw: quoteWord(value) };
}

export function joinCommand(words: readonly Word[]): string {
  return words.map((w) => w.raw).join(' ');
}

/** Where the prompt is: its index, and where new options go (before it, or before `--`). */
interface PromptSlot {
  readonly index: number;
  readonly insertAt: number;
}

function claudeSlot(words: readonly Word[]): PromptSlot | null {
  const dashes = words.findIndex((w, i) => i > 0 && w.value === '--');
  return dashes === -1 || dashes !== words.length - 2
    ? null
    : { index: dashes + 1, insertAt: dashes };
}

/** True when the word at `index` ends what comes before a positional Codex prompt. */
function endsOptions(words: readonly Word[], index: number): boolean {
  const before = words[index]?.value ?? '';
  if (index === 0 || before === '--' || CODEX_BOOLEAN_FLAGS.has(before)) return true;
  if (before.startsWith('-')) return before.startsWith('--') && before.includes('=');
  return CODEX_VALUE_FLAGS.has(words[index - 1]?.value ?? '');
}

/** The last word is the prompt only when what precedes it is known not to take it as a value. */
function codexSlot(words: readonly Word[]): PromptSlot | null {
  const last = words.length - 1;
  const prompt = words[last]?.value ?? '';
  if (last < 1 || prompt.startsWith('-') || !endsOptions(words, last - 1)) return null;
  return { index: last, insertAt: last };
}

/** The agents whose launch command this module can route. */
export type RoutableAgent = 'claude' | 'codex';

export function routableAgent(agent: string): RoutableAgent | null {
  if (agent === 'claude' || agent === 'claude-code') return 'claude';
  return agent === 'codex' ? 'codex' : null;
}

/** A parsed launch: its words, the agent, and where the prompt is. */
export interface Launch {
  readonly agent: RoutableAgent;
  readonly words: readonly Word[];
  readonly slot: PromptSlot;
}

export function parseLaunch(agent: RoutableAgent, command: string): Launch | null {
  const words = splitCommand(command);
  if (words === null) return null;
  const slot = agent === 'claude' ? claudeSlot(words) : codexSlot(words);
  if (slot === null || (words[slot.index]?.value.trim() ?? '') === '') return null;
  return { agent, words, slot };
}

export function promptOf(launch: Launch): string {
  return launch.words[launch.slot.index]?.value ?? '';
}

/** Where an option's value is: its word, and the option's name when it is written `--name=value`. */
interface ValueSlot {
  readonly index: number;
  readonly inline: string | undefined;
}

/** The slot of the last one of `flags` before `end` (as in the CLIs), or null. */
function valueSlot(
  words: readonly Word[],
  end: number,
  flags: ReadonlySet<string>,
): ValueSlot | null {
  let found: ValueSlot | null = null;
  for (let i = 1; i < end; i += 1) {
    const text = words[i]?.value ?? '';
    const eq = text.startsWith('--') ? text.indexOf('=') : -1;
    if (flags.has(text) && i < end - 1) found = { index: i + 1, inline: undefined };
    else if (eq > 0 && flags.has(text.slice(0, eq)))
      found = { index: i, inline: text.slice(0, eq) };
  }
  return found;
}

/** The value in `slot`: the word, or what follows `=` in a `--name=value` word. */
function valueIn(words: readonly Word[], slot: ValueSlot): string | undefined {
  const text = words[slot.index]?.value;
  return slot.inline === undefined ? text : text?.slice(slot.inline.length + 1);
}

/** The slot of the last `-c model_reasoning_effort=…` value before `end`, or null. */
function effortSlot(words: readonly Word[], end: number): ValueSlot | null {
  let found: ValueSlot | null = null;
  for (let i = 1; i < end - 1; i += 1) {
    const flag = words[i]?.value ?? '';
    const value = words[i + 1]?.value ?? '';
    if ((flag === '-c' || flag === '--config') && value.startsWith(`${EFFORT_KEY}=`)) {
      found = { index: i + 1, inline: undefined };
    }
  }
  return found;
}

const CLAUDE_MODEL = new Set(['--model']);
const CLAUDE_EFFORT = new Set(['--effort']);
const CODEX_MODEL = new Set(['--model', '-m']);

/** The model the command asks for, or undefined when it names none. */
export function modelOf(launch: Launch): string | undefined {
  const flags = launch.agent === 'claude' ? CLAUDE_MODEL : CODEX_MODEL;
  const slot = valueSlot(launch.words, launch.slot.insertAt, flags);
  return slot === null ? undefined : valueIn(launch.words, slot);
}

/**
 * Set the value in `slot` (keeping a `--name=value` word in that form), or insert `insert` before
 * the prompt when there is no slot.
 */
function setValue(
  launch: Launch,
  slot: ValueSlot | null,
  insert: readonly Word[],
  value: string,
): Launch {
  const words = [...launch.words];
  if (slot !== null) {
    words[slot.index] = word(slot.inline === undefined ? value : `${slot.inline}=${value}`);
    return { ...launch, words };
  }
  words.splice(launch.slot.insertAt, 0, ...insert);
  const shift = insert.length;
  return {
    ...launch,
    words,
    slot: { index: launch.slot.index + shift, insertAt: launch.slot.insertAt + shift },
  };
}

export function isSafeValue(value: string): boolean {
  return SAFE_VALUE.test(value);
}

/** The launch with its model set to `model` (an id `isSafeValue` accepts). */
export function withModel(launch: Launch, model: string): Launch {
  const flags = launch.agent === 'claude' ? CLAUDE_MODEL : CODEX_MODEL;
  const slot = valueSlot(launch.words, launch.slot.insertAt, flags);
  const flag = launch.agent === 'claude' ? '--model' : '-m';
  return setValue(launch, slot, [word(flag), word(model)], model);
}

/** The launch with its reasoning effort set to `effort` (a level `isSafeValue` accepts). */
export function withEffort(launch: Launch, effort: string): Launch {
  if (launch.agent === 'claude') {
    const slot = valueSlot(launch.words, launch.slot.insertAt, CLAUDE_EFFORT);
    return setValue(launch, slot, [word('--effort'), word(effort)], effort);
  }
  const value = `${EFFORT_KEY}=${effort}`;
  return setValue(
    launch,
    effortSlot(launch.words, launch.slot.insertAt),
    [word('-c'), word(value)],
    value,
  );
}
