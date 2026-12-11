// A stop whose closer never settles and holds no handle: Node exits naturally before the budget.
import { IsolatedLifecycle } from '../../src/isolated-lifecycle.ts';

const lifecycle = new IsolatedLifecycle({
  end: (code) => process.exit(code),
  log: (line) => process.stderr.write(`${line}\n`),
  budgetMs: 60_000,
});
lifecycle.install(process);
lifecycle.own(() => new Promise(() => {}));
lifecycle.final(() => process.stdout.write('final\n'));
void lifecycle.stop('fixture failure', 1);
