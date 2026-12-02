import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isSafeValue,
  joinCommand,
  MAX_COMMAND_CHARS,
  modelOf,
  parseLaunch,
  promptOf,
  quoteWord,
  routableAgent,
  splitCommand,
  withEffort,
  withModel,
  type Launch,
} from '../src/launch-command.ts';

const CLAUDE =
  "claude '--dangerously-skip-permissions' '--model' 'claude-opus-5-5' '--effort' 'medium' '--' 'Fix the bug'";
const CODEX =
  "codex '-c' 'disable_paste_burst=true' '--dangerously-bypass-approvals-and-sandbox' '-m' 'gpt-6.1-terra' '-c' 'model_reasoning_effort=medium' 'Fix the bug'";

function launch(agent: 'claude' | 'codex', command: string): Launch {
  const parsed = parseLaunch(agent, command);
  assert.ok(parsed, command);
  return parsed;
}

describe('splitCommand', () => {
  it('reads bare and single-quoted words, with the quote-escape idiom', () => {
    const words = splitCommand(`claude '--' 'it'\\''s  here'`);
    assert.deepEqual(
      words?.map((w) => w.value),
      ['claude', '--', "it's  here"],
    );
  });

  it('keeps newlines inside quotes', () => {
    assert.equal(splitCommand("claude '--' 'a\nb'")?.[2]?.value, 'a\nb');
  });

  it('refuses anything a shell would expand or split differently', () => {
    for (const command of [
      'claude "--" "x"',
      'claude $HOME',
      'claude; rm -rf /',
      'claude `id`',
      "claude 'open",
      'claude\t--',
      'a | b',
      '',
      'x'.repeat(MAX_COMMAND_CHARS + 1),
    ]) {
      assert.equal(splitCommand(command), null, command);
    }
  });

  it('round-trips through quoteWord', () => {
    for (const value of ["it's", '$(id)', 'a b', '']) {
      assert.equal(splitCommand(`x ${quoteWord(value)}`)?.[1]?.value, value);
    }
  });
});

describe('parseLaunch', () => {
  it('finds the Claude prompt after --', () => {
    const l = launch('claude', CLAUDE);
    assert.equal(promptOf(l), 'Fix the bug');
    assert.equal(modelOf(l), 'claude-opus-5-5');
  });

  it('finds the Codex prompt as the last positional word', () => {
    const l = launch('codex', CODEX);
    assert.equal(promptOf(l), 'Fix the bug');
    assert.equal(modelOf(l), 'gpt-6.1-terra');
  });

  it('skips a launch without a prompt', () => {
    assert.equal(parseLaunch('claude', "claude '--model' 'haiku'"), null);
    assert.equal(parseLaunch('claude', "claude '--' ' '"), null);
    assert.equal(parseLaunch('codex', "codex '-m' 'gpt-6.1-terra'"), null);
    assert.equal(parseLaunch('codex', "codex '--full-auto'"), null);
  });

  it('does not read the value of a Codex flag as the prompt', () => {
    assert.equal(parseLaunch('codex', "codex '--enable' 'foo'"), null);
    assert.equal(parseLaunch('codex', "codex '--disable' 'foo'"), null);
    assert.equal(parseLaunch('codex', "codex '--remote' 'ws://x'"), null);
    assert.equal(parseLaunch('codex', "codex '--remote-auth-token-env' 'TOKEN'"), null);
    assert.equal(parseLaunch('codex', "codex '--unknown-flag' 'foo'"), null);
  });

  it('finds the Codex prompt after a value, a boolean flag, `--` or the binary', () => {
    for (const command of [
      "codex '--enable' 'foo' 'Fix it'",
      "codex '--full-auto' 'Fix it'",
      "codex '--' 'Fix it'",
      "codex '--model=gpt-6' 'Fix it'",
      "codex 'Fix it'",
    ]) {
      assert.equal(promptOf(launch('codex', command)), 'Fix it', command);
    }
    assert.equal(parseLaunch('codex', "codex '--unknown-flag' 'foo' 'Fix it'"), null);
  });

  it('skips a Claude command with words after the prompt', () => {
    assert.equal(parseLaunch('claude', "claude '--' 'a' 'b'"), null);
  });

  it('maps agent ids', () => {
    assert.equal(routableAgent('claude'), 'claude');
    assert.equal(routableAgent('claude-code'), 'claude');
    assert.equal(routableAgent('codex'), 'codex');
    assert.equal(routableAgent('gemini'), null);
  });
});

describe('withModel and withEffort', () => {
  it('replaces the Claude model and effort in place', () => {
    const out = joinCommand(
      withEffort(withModel(launch('claude', CLAUDE), 'sonnet'), 'high').words,
    );
    assert.equal(
      out,
      "claude '--dangerously-skip-permissions' '--model' 'sonnet' '--effort' 'high' '--' 'Fix the bug'",
    );
  });

  it('inserts the Claude flags before -- when absent', () => {
    const l = launch('claude', "claude '--' 'Fix it'");
    const out = joinCommand(withEffort(withModel(l, 'haiku'), 'low').words);
    assert.equal(out, "claude '--model' 'haiku' '--effort' 'low' '--' 'Fix it'");
  });

  it('replaces the Codex model and effort in place', () => {
    const out = joinCommand(
      withEffort(withModel(launch('codex', CODEX), 'gpt-6-luna'), 'xhigh').words,
    );
    assert.equal(
      out,
      "codex '-c' 'disable_paste_burst=true' '--dangerously-bypass-approvals-and-sandbox' '-m' 'gpt-6-luna' '-c' 'model_reasoning_effort=xhigh' 'Fix the bug'",
    );
  });

  it('inserts the Codex flags before the prompt when absent', () => {
    const l = launch('codex', "codex 'Fix it'");
    const out = joinCommand(withEffort(withModel(l, 'gpt-6-luna'), 'low').words);
    assert.equal(out, "codex '-m' 'gpt-6-luna' '-c' 'model_reasoning_effort=low' 'Fix it'");
  });

  it('keeps every other word byte for byte', () => {
    const out = joinCommand(withModel(launch('claude', CLAUDE), 'sonnet').words);
    assert.ok(out.startsWith("claude '--dangerously-skip-permissions' '--model' 'sonnet'"));
    assert.ok(out.endsWith("'--' 'Fix the bug'"));
  });

  it('reads --model=x and --effort=x as the requested model', () => {
    const claude = launch('claude', "claude '--model=opus' '--effort=low' '--' 'Fix it'");
    assert.equal(modelOf(claude), 'opus');
    const codex = launch('codex', "codex '--model=gpt-6-luna' 'Fix it'");
    assert.equal(modelOf(codex), 'gpt-6-luna');
    assert.equal(promptOf(codex), 'Fix it');
    const last = launch('claude', "claude '--model' 'haiku' '--model=opus' '--' 'Fix it'");
    assert.equal(modelOf(last), 'opus');
  });

  it('replaces a --model=x and --effort=x word in place, without a second flag', () => {
    const l = launch('claude', "claude '--model=opus' '--effort=low' '--' 'Fix it'");
    assert.equal(
      joinCommand(withEffort(withModel(l, 'haiku'), 'high').words),
      "claude '--model=haiku' '--effort=high' '--' 'Fix it'",
    );
    assert.equal(
      joinCommand(withModel(launch('codex', "codex '--model=gpt-6' 'Fix it'"), 'gpt-6-luna').words),
      "codex '--model=gpt-6-luna' 'Fix it'",
    );
  });

  it('does not read -m=x or a longer flag name as the model', () => {
    assert.equal(parseLaunch('codex', "codex '-m=gpt-6' 'Fix it'"), null);
    assert.equal(modelOf(launch('claude', "claude '--model-x=a' '--' 'Fix it'")), undefined);
  });

  it('does not take a flag inside the prompt for a model flag', () => {
    const l = launch('claude', "claude '--' '--model'");
    assert.equal(modelOf(l), undefined);
    assert.equal(
      joinCommand(withModel(l, 'haiku').words),
      "claude '--model' 'haiku' '--' '--model'",
    );
  });
});

describe('isSafeValue', () => {
  it('accepts model ids and effort levels only', () => {
    for (const v of ['haiku', 'claude-opus-5-5', 'gpt-6.1-sol', 'opus[1m]', 'high']) {
      assert.equal(isSafeValue(v), true, v);
    }
    for (const v of ['', 'a b', "a'b", '$(id)', '-rf', 'a;b', 'x'.repeat(200)]) {
      assert.equal(isSafeValue(v), false, v);
    }
  });
});
