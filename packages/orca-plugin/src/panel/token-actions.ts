/**
 * Save and Remove for the panel's Gateway token card, with Orca's `secrets` and `plugin.request`
 * injected so node --test sees exactly what is sent. The token goes to `secrets.set` only; the
 * worker is told with a bare `ld.token` request (no input) and reads the secret itself. A failure
 * from `secrets` becomes fixed text: its error is never shown or stringified.
 */
import {
  GATEWAY_TOKEN_SECRET,
  isTokenValue,
  PANEL_REQUESTS,
  type ActionResult,
  type PanelState,
} from '../panel-protocol.ts';
import { TOKEN_NOT_STORED, TOKEN_REMOVED, TOKEN_RULE, TOKEN_SAVED } from './model.ts';

export interface TokenDeps {
  readonly secrets: {
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  /** `plugin.request(name)` with no input; resolves to the worker's answer. */
  readonly request: (name: string) => Promise<unknown>;
}

export interface TokenOutcome {
  readonly notice: ActionResult;
  /** The worker's state after it re-read the secret; absent when nothing was sent. */
  readonly state?: PanelState;
}

async function changed(
  deps: TokenDeps,
  write: () => Promise<void>,
  done: string,
): Promise<TokenOutcome> {
  let notice: ActionResult;
  try {
    await write();
    notice = { ok: true, message: done };
  } catch {
    notice = { ok: false, message: TOKEN_NOT_STORED };
  }
  const state = (await deps.request(PANEL_REQUESTS.token)) as PanelState;
  return { notice, state };
}

/** Store the typed token, then have the worker re-read it. An invalid draft sends nothing. */
export async function saveToken(deps: TokenDeps, draft: string): Promise<TokenOutcome> {
  const value = draft.trim();
  if (!isTokenValue(value)) return { notice: { ok: false, message: TOKEN_RULE } };
  return changed(deps, () => deps.secrets.set(GATEWAY_TOKEN_SECRET, value), TOKEN_SAVED);
}

/** Delete the stored token, then have the worker re-read the store. */
export function removeToken(deps: TokenDeps): Promise<TokenOutcome> {
  return changed(deps, () => deps.secrets.delete(GATEWAY_TOKEN_SECRET), TOKEN_REMOVED);
}
