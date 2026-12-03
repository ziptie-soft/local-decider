/**
 * Environment variables added to every agent launch Orca makes, so a PTY wrapper that starts from
 * the shell's start-up files stays out of the way. Orca accepts agent hooks only from the pane's
 * own agent process; a wrapper puts its own PTY between the pane and the agent, and Orca then
 * drops that agent's hooks. List only variables a wrapper documents as its own off switch.
 */
export const WRAPPER_ENV: Readonly<Record<string, string>> = { LIG_DISABLE: '1' };

/**
 * The launch `env` with the wrapper switches added, or `undefined` when there is nothing to add.
 * A variable the launch already sets keeps its value.
 */
export function withWrapperEnv(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const current = env ?? {};
  const missing = Object.entries(WRAPPER_ENV).filter(([name]) => !Object.hasOwn(current, name));
  return missing.length === 0 ? undefined : { ...current, ...Object.fromEntries(missing) };
}
