// Installs the lifecycle, then tracks a child that ignores SIGTERM once it says it is ready.
// Prints `ready <child pid>` when the parent may send signals; a closer hangs until the budget.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { reapChildren, sealChildren, trackChild } from '../../src/engines/child-reaper.ts';
import { IsolatedLifecycle } from '../../src/isolated-lifecycle.ts';

const lifecycle = new IsolatedLifecycle({
  end: (code) => process.exit(code),
  log: (line) => process.stderr.write(`${line}\n`),
  budgetMs: 300,
});
lifecycle.install(process);
const child = spawn(
  process.execPath,
  ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready\\n');setInterval(()=>{},1000)"],
  { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
);
child.stdout.setEncoding('utf8');
await once(child.stdout, 'data');
trackChild(child);
lifecycle.own(() => new Promise(() => {}));
lifecycle.final(() => {
  sealChildren();
  reapChildren('SIGKILL');
  process.stdout.write('final\n');
});
process.stdout.write(`ready ${child.pid}\n`);
