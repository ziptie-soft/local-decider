import type { Action, Answers, PermissionMode } from '@ziptie-soft/local-decider-core';

const CALL_STORE_MAX = 2000;
const CALL_STORE_TTL_MS = 10 * 60 * 1000;

/** What one policy decided for a harness tool call. */
export interface CallDecision {
  readonly decisionId: string;
  readonly action: Action;
  readonly enforced: boolean;
  /** False when the decision is the policy default because no engine answered. */
  readonly answered: boolean;
}

export interface CallRecord {
  readonly permissionMode?: PermissionMode;
  /** Policy id → its decision for this call. */
  readonly decisions: Readonly<Record<string, CallDecision>>;
}

interface Entry {
  permissionMode?: PermissionMode;
  decisions: Record<string, CallDecision>;
}

interface StoreOptions {
  now?: () => number;
  max?: number;
  ttlMs?: number;
}

/** A least-recently-written map whose entries expire: 2000 entries and 10 minutes by default. */
class TtlMap<V> {
  readonly #entries = new Map<string, { readonly value: V; readonly expires: number }>();
  readonly #now: () => number;
  readonly #max: number;
  readonly #ttlMs: number;

  constructor(options: StoreOptions) {
    this.#now = options.now ?? Date.now;
    this.#max = options.max ?? CALL_STORE_MAX;
    this.#ttlMs = options.ttlMs ?? CALL_STORE_TTL_MS;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (entry !== undefined && entry.expires <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry?.value;
  }

  /** Store `value`; the newest write refreshes the entry's TTL and evicts the oldest over the cap. */
  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expires: this.#now() + this.#ttlMs });
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#entries.delete(oldest);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

/**
 * In-memory index of recent harness tool calls (LRU, 2000 entries, 10 minutes), so another
 * caller can ask what the decider said about a call and in which permission mode it ran.
 * Never persisted: the shadow log is the durable record.
 */
export class CallStore {
  readonly #entries: TtlMap<Entry>;

  constructor(options: StoreOptions = {}) {
    this.#entries = new TtlMap(options);
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Record `policyId`'s decision for call `id`; the newest write refreshes the entry's TTL. */
  note(
    id: string,
    policyId: string,
    decision: CallDecision,
    permissionMode?: PermissionMode,
  ): void {
    const previous = this.#entries.get(id);
    const mode = permissionMode ?? previous?.permissionMode;
    this.#entries.set(id, {
      decisions: { ...previous?.decisions, [policyId]: decision },
      ...(mode === undefined ? {} : { permissionMode: mode }),
    });
  }

  get(id: string): CallRecord | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      return undefined;
    }
    return {
      ...(entry.permissionMode === undefined ? {} : { permissionMode: entry.permissionMode }),
      decisions: entry.decisions,
    };
  }
}

/**
 * Engine answers by `call:<policyId>:<call id>` (same LRU, cap and TTL as {@link CallStore}), so
 * a second client asking about the same tool call under the same policy reuses the first one's
 * answers instead of running the model again.
 */
export class CallAnswers {
  readonly #answers: TtlMap<Answers>;

  constructor(options: StoreOptions = {}) {
    this.#answers = new TtlMap(options);
  }

  get(key: string): Answers | undefined {
    return this.#answers.get(key);
  }

  set(key: string, answers: Answers): void {
    this.#answers.set(key, answers);
  }

  clear(): void {
    this.#answers.clear();
  }
}

/** The key one tool call's engine answers are shared under. */
export function callAnswerKey(policyId: string, callId: string): string {
  return `call:${policyId}:${callId}`;
}
