/**
 * Reads the gateway's local control token from its config directory. The token is never logged:
 * callers send it only to a loopback URL or the Unix socket, and never store or show it.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The gateway's config directory: `LOCAL_DECIDER_CONFIG_DIR`, then XDG, then `~/.config`. */
export function configDir(env: NodeJS.ProcessEnv): string {
  const explicit = env['LOCAL_DECIDER_CONFIG_DIR'];
  if (explicit !== undefined && explicit !== '') return explicit;
  const xdg = env['XDG_CONFIG_HOME'];
  return join(xdg !== undefined && xdg !== '' ? xdg : join(homedir(), '.config'), 'local-decider');
}

/** The control token, or undefined when the file is missing or malformed. */
export function readControlToken(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const token = readFileSync(join(configDir(env), 'control-token'), 'utf8').trim();
    // Same format as the gateway's `isLocalToken`.
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}
