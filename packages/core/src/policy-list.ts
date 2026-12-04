/** A policy's mode as `GET /v1/policies` reports it. */
export type ListedMode = 'off' | 'shadow' | 'act';

/** The part of a `GET /v1/policies` row that clients read: its id and mode. */
export interface PolicyRow {
  readonly id: string;
  /** `unknown` when the gateway sent a mode this client does not know. */
  readonly mode: ListedMode | 'unknown';
  /** One line on what the policy decides. */
  readonly description?: string;
  /** The policy that answers for this one now; only on a base policy. */
  readonly variant?: string;
  /** Policy ids that can answer for this one, itself first; only on a base policy. */
  readonly variants?: readonly string[];
}

const LISTED_MODES: readonly string[] = ['off', 'shadow', 'act'];

/**
 * Reads a `GET /v1/policies` body leniently: a body that is not a list gives no rows, a row
 * without a string id is skipped, and an unknown mode becomes `unknown`.
 */
export function parsePolicyList(body: unknown): PolicyRow[] {
  if (!Array.isArray(body)) return [];
  return (body as unknown[]).flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const row = entry as Record<string, unknown>;
    const { id, mode } = row;
    if (typeof id !== 'string') return [];
    const known = typeof mode === 'string' && LISTED_MODES.includes(mode);
    const { description, variant, variants } = row;
    return [
      {
        id,
        mode: known ? (mode as ListedMode) : 'unknown',
        ...(typeof description === 'string' ? { description } : {}),
        ...(typeof variant === 'string' ? { variant } : {}),
        ...(Array.isArray(variants)
          ? { variants: (variants as unknown[]).filter((v) => typeof v === 'string') }
          : {}),
      },
    ];
  });
}

/** The mode of policy `id` in `rows`, or `unknown` when it is not listed. */
export function modeOf(rows: readonly PolicyRow[], id: string): ListedMode | 'unknown' {
  return rows.find((row) => row.id === id)?.mode ?? 'unknown';
}
