/**
 * Every host method the worker calls, each written out as a literal method name in its own
 * host call, so `orca plugin validate` and the Orca plugin directory can check each name against
 * the release and the declared capabilities. Modules take the returned `HostCall`, so tests keep
 * injecting fakes. A method not listed here is refused without reaching Orca.
 */
import type { OrcaWorker } from './orca-types.ts';
import type { HostCall } from './workspaces.ts';

export function hostCalls(orca: Pick<OrcaWorker, 'host'>): HostCall {
  return (method, params) => {
    switch (method) {
      case 'workspace.list':
        return orca.host.call('workspace.list', params);
      case 'agents.list':
        return orca.host.call('agents.list', params);
      case 'terminal.read':
        return orca.host.call('terminal.read', params);
      case 'notifications.show':
        return orca.host.call('notifications.show', params);
      case 'statusBar.update':
        return orca.host.call('statusBar.update', params);
      case 'secrets.get':
        return orca.host.call('secrets.get', params);
      case 'secrets.protection':
        return orca.host.call('secrets.protection', params);
      default:
        return Promise.reject(new Error(`local-decider: host method ${method} is not listed`));
    }
  };
}
