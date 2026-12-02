import { createBreaker } from './breaker.ts';
import { projectLabel } from './core/permission-input.ts';
/**
 * `agent.launch.before` → the gateway's `routing` policy: pick the model (and reasoning effort)
 * an agent Orca is about to start gets, from its launch prompt. The gateway maps the chosen
 * `route:<preset>` through config.yaml `routing.presets.orca`, whose `model` is `<agent>/<model>`
 * (`claude/sonnet`, `codex/gpt-6.1-sol`), whose optional `models` add more `<agent>/<model>`
 * entries (so one preset can route both agents) and whose `thinking` becomes the reasoning effort.
 *
 * Fail-open like Paseo's routing: Orca waits at most 2 s for a hook, so a route is applied only
 * when the gateway's `routing` policy is in act mode and answers within `ROUTE_BUDGET_MS`. In
 * shadow (or an unknown mode) the decision is recorded without holding up the launch. A route only
 * changes the model and the effort: a preset's `mode` and `profile` are ignored, so a route can
 * never change the agent's permissions, and a launch takes the first entry for its own agent (a
 * preset with none for it is skipped). After a reply
 * that is not a decision, act routing is skipped for `BREAKER_MS` so launches are not slowed.
 */
import { cutText } from './core/truncate.ts';
import {
  isDecision,
  type DecideBody,
  type DecideReply,
  type Decision,
  type GatewayClient,
  type PolicyMode,
} from './gateway.ts';
import {
  isSafeValue,
  joinCommand,
  modelOf,
  parseLaunch,
  promptOf,
  routableAgent,
  withEffort,
  withModel,
  type Launch,
} from './launch-command.ts';
import type { LaunchBeforeEvent } from './orca-types.ts';
import type { Settings } from './settings.ts';

export const ROUTING_POLICY = 'routing';
/** Orca stops waiting for one plugin's hook after 2 s. Counted from the start of `route`. */
export const ROUTE_BUDGET_MS = 1800;
/** Below this the gateway cannot decide in time, so the call is not sent. */
const MIN_DECIDE_MS = 300;
const CWD_TIMEOUT_MS = 200;
/** A shadow decision holds nothing up, so it may take as long as a cold model needs. */
const SHADOW_TIMEOUT_MS = 30_000;
const PROMPT_CHARS = 6000;

export interface RouterDeps {
  readonly settings: () => Settings;
  readonly gateway: () => GatewayClient;
  readonly cwdFor: (workspaceId: string | null, timeoutMs: number) => Promise<string | undefined>;
  /** The gateway's `routing` mode, as last read; decides whether the launch waits. */
  readonly routingMode: () => PolicyMode | 'unknown';
  readonly now: () => number;
  /** Told what routing did with one launch, for the panel and the log. Never holds the prompt. */
  readonly onRoute?: (note: string) => void;
  /** Told what the gateway answered to an act-mode route (a decision, a refusal, or null). */
  readonly onReply?: (reply: DecideReply) => void;
}

export interface Router {
  /** The new command, or undefined to launch unchanged. Never throws. */
  route(event: LaunchBeforeEvent): Promise<string | undefined>;
}

/** What a preset sends this launch to; `effort` is unset when the preset sets no thinking. */
export interface LaunchTarget {
  readonly model: string;
  readonly effort?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** The `<agent>/<model>` entries of a route: `model`, then `models`; non-strings are dropped. */
function entriesOf(r: Record<string, unknown>): string[] {
  const extra = Array.isArray(r['models']) ? (r['models'] as unknown[]) : [];
  return [r['model'], ...extra].flatMap((v) => {
    const entry = str(v);
    return entry === undefined ? [] : [entry];
  });
}

/**
 * The target in the gateway's `route`, for `agent`; a string says why there is none. The first of
 * `model`, then `models`, whose agent prefix is `agent` is used. An entry without an agent prefix
 * is refused when nothing else matches: routing never switches the CLI.
 */
export function targetFor(route: unknown, agent: string): LaunchTarget | string {
  if (typeof route !== 'object' || route === null) return 'no preset is mapped';
  const r = route as Record<string, unknown>;
  const entries = entriesOf(r);
  if (entries.length === 0) return 'the preset sets no model';
  const own = entries.find((e) => e.indexOf('/') !== -1 && e.slice(0, e.indexOf('/')) === agent);
  if (own === undefined) {
    const bare = entries.find((e) => !e.includes('/'));
    if (bare !== undefined) return `preset model ${bare} names no agent (use ${agent}/${bare})`;
    const agents = [...new Set(entries.map((e) => e.slice(0, e.indexOf('/'))))];
    return `preset is for ${agents.join(', ')}`;
  }
  const id = own.slice(own.indexOf('/') + 1);
  const effort = str(r['thinking']);
  if (!isSafeValue(id) || (effort !== undefined && !isSafeValue(effort))) {
    return 'preset model or thinking has unsupported characters';
  }
  return effort === undefined ? { model: id } : { model: id, effort };
}

function applyTarget(launch: Launch, target: LaunchTarget): string {
  const routed = withModel(launch, target.model);
  return joinCommand(
    (target.effort === undefined ? routed : withEffort(routed, target.effort)).words,
  );
}

function routeBody(event: LaunchBeforeEvent, launch: Launch, cwd: string | undefined): DecideBody {
  const model = modelOf(launch);
  return {
    harness: 'orca',
    ...(event.terminalId === undefined ? {} : { sessionId: event.terminalId }),
    input: {
      ...(cwd === undefined ? {} : { project: projectLabel(cwd) }),
      prompt: cutText(promptOf(launch), PROMPT_CHARS, 'ends'),
    },
    ...(cwd === undefined ? {} : { workspace: { cwd } }),
    ...(model === undefined ? {} : { models: { requested: `${launch.agent}/${model}` } }),
  };
}

/** Whether an act-mode decision may change the launch. */
function enforced(reply: Decision): boolean {
  return reply.enforced && reply.mode === 'act' && reply.error === undefined;
}

export function createRouter(deps: RouterDeps): Router {
  const breaker = createBreaker(deps.now);

  function note(text: string): undefined {
    deps.onRoute?.(text);
    return undefined;
  }

  /** Record the decision without waiting: nothing will be applied. */
  function shadow(body: DecideBody): undefined {
    void deps
      .gateway()
      .decide(ROUTING_POLICY, body, SHADOW_TIMEOUT_MS)
      .then((reply) => {
        if (isDecision(reply)) note(`${reply.action} (shadow, not applied)`);
      })
      .catch(() => {});
    return undefined;
  }

  async function act(
    body: DecideBody,
    launch: Launch,
    started: number,
  ): Promise<string | undefined> {
    const left = ROUTE_BUDGET_MS - (deps.now() - started);
    if (left < MIN_DECIDE_MS) return note('skipped: no time left to decide');
    const reply = await deps.gateway().decide(ROUTING_POLICY, body, left);
    if (!isDecision(reply)) breaker.trip();
    deps.onReply?.(reply);
    if (!isDecision(reply)) return note('skipped: the gateway did not answer in time');
    if (!enforced(reply)) return note(`${reply.action} (not enforced)`);
    if (!reply.action.startsWith('route:')) return note(`${reply.action}: no route chosen`);
    const target = targetFor(reply.route, launch.agent);
    if (typeof target === 'string') return note(`${reply.action}: ${target}`);
    const effort = target.effort === undefined ? '' : `, effort ${target.effort}`;
    note(`${reply.action} → ${launch.agent}/${target.model}${effort}`);
    return applyTarget(launch, target);
  }

  async function route(event: LaunchBeforeEvent): Promise<string | undefined> {
    const settings = deps.settings();
    if (settings.mode === 'off' || settings.routing === 'off') return undefined;
    const agent = routableAgent(event.agent);
    const launch = agent === null ? null : parseLaunch(agent, event.command);
    const mode = deps.routingMode();
    if (launch === null || mode === 'off') return undefined;
    const started = deps.now();
    if (mode === 'act' && breaker.isOpen(started)) {
      return note('skipped: the gateway failed a recent decision');
    }
    const cwd = await deps.cwdFor(event.workspaceId, CWD_TIMEOUT_MS);
    const body = routeBody(event, launch, cwd);
    return mode === 'act' ? act(body, launch, started) : shadow(body);
  }

  return {
    async route(event) {
      try {
        return await route(event);
      } catch {
        return undefined;
      }
    },
  };
}
