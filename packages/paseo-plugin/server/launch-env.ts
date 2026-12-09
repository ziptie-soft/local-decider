/**
 * The daemon environment without `LOCAL_DECIDER_AUTOINSTALL`. The Paseo plugin never installs
 * the gateway: npm would resolve the gateway's dependency ranges without a lock.
 */
export function launchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { LOCAL_DECIDER_AUTOINSTALL: _autoInstall, ...rest } = env;
  return rest;
}
