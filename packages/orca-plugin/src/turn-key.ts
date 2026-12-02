import { createHash } from 'node:crypto';

const MAX_PANE_KEY_CHARS = 512;

/**
 * The turn key for an Orca pane (`DecideRequest.turn.key`): a hash of its pane key, so the hooks
 * and the Orca plugin name one agent turn the same way. `undefined` for an empty or overlong
 * value. `packages/core/src/turn-key.ts` holds an identical copy (the plugin cannot import core); both tests pin the output.
 */
export function turnKeyOfPane(paneKey: string): string | undefined {
  if (paneKey === '' || paneKey.length > MAX_PANE_KEY_CHARS) return undefined;
  return `orca-pane-${createHash('sha256').update(paneKey).digest('hex').slice(0, 40)}`;
}
