/** `local-decider classify`: one question about one text, with options from the command line. */
import {
  CLASSIFY_LIMITS,
  parseClassifyRequest,
  type ClassifyRequest,
} from '@ziptie-soft/local-decider-core';
import { parseArgs } from 'node:util';

import { UsageError } from './cli-support.ts';

/** The most stdin `classify` reads for the text when `--text` is absent. */
export const STDIN_LIMIT_BYTES = 131_072;

export const CLASSIFY_HELP = `local-decider classify --question <q> --option <id>[=<description>]... [--context <c>] [--text <t>]

Asks the local decision model one question about one text and prints the chosen option, its
confidence and the probability of every option. Advisory only: nothing is enforced. Without
--text, the text is read from stdin (at most 128 KiB).

Limits:
  --question   1..${String(CLASSIFY_LIMITS.questionChars)} characters
  --option     ${String(CLASSIFY_LIMITS.minOptions)}..${String(CLASSIFY_LIMITS.maxOptions)} unique ids: lowercase a-z, 0-9, _ or -, starting with a letter, at most ${String(CLASSIFY_LIMITS.optionIdChars)} characters
               optional description after the first =: at most ${String(CLASSIFY_LIMITS.criterionChars)} characters, ${String(CLASSIFY_LIMITS.criteriaTotalChars)} in total
  --context    at most ${String(CLASSIFY_LIMITS.contextChars)} characters
  --text       1..${String(CLASSIFY_LIMITS.textChars)} characters`;

const OPTIONS = {
  question: { type: 'string' },
  option: { type: 'string', multiple: true },
  context: { type: 'string' },
  text: { type: 'string' },
} as const;

function parseFlags(
  args: readonly string[],
): ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>> {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, strict: true, allowPositionals: false });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/** `id=description` splits on the first `=`; a bare `id` has no description. */
function splitOptions(values: readonly string[]): {
  options: string[];
  criteria: Record<string, string>;
} {
  const options: string[] = [];
  const criteria: Record<string, string> = {};
  for (const value of values) {
    const at = value.indexOf('=');
    const id = at === -1 ? value : value.slice(0, at);
    options.push(id);
    if (at !== -1) {
      Object.defineProperty(criteria, id, {
        value: value.slice(at + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { options, criteria };
}

/**
 * The classify request a command line asks for (harness `cli`). The text comes from `--text`,
 * else from `readText` (stdin). Every limit is the gateway's own parser's; a failure is a usage
 * error naming the field.
 */
export async function parseClassifyArgs(
  args: readonly string[],
  readText: () => Promise<string | undefined>,
): Promise<ClassifyRequest> {
  const { values } = parseFlags(args);
  const { options, criteria } = splitOptions(values.option ?? []);
  const text = values.text ?? (await readText());
  const parsed = parseClassifyRequest({
    harness: 'cli',
    ...(values.question === undefined ? {} : { question: values.question }),
    options,
    ...(Object.keys(criteria).length === 0 ? {} : { criteria }),
    ...(text === undefined ? {} : { text }),
    ...(values.context === undefined ? {} : { context: values.context }),
  });
  if (!parsed.ok) {
    throw new UsageError(parsed.error);
  }
  return parsed.value;
}

/**
 * Stdin as UTF-8 text, or undefined when it is a terminal (nothing was piped). More than
 * `limitBytes` is a usage error.
 */
export async function readStdin(
  limitBytes = STDIN_LIMIT_BYTES,
  stdin: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
): Promise<string | undefined> {
  if (stdin.isTTY === true) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > limitBytes) {
      throw new UsageError(`the text on stdin is over ${String(limitBytes)} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
