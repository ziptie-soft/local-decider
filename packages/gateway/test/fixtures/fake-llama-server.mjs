// A stand-in for llama-server: `--version`, `--list-devices`, and a /v1/systemone server whose
// answer shows which model alias it runs (d3-nano-q8_0 picks the first option, others the last).
// Imports node: modules only.
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);

function valueAfter(flag) {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

function answers(request, alias) {
  const out = new Map();
  for (const [id, question] of Object.entries(request?.questions ?? {})) {
    if (question?.type !== 'choice') continue;
    const options = Object.keys(question.criteria ?? {});
    const choice = alias === 'd3-nano-q8_0' ? options[0] : options.at(-1);
    const rest = options.length > 1 ? 0.1 / (options.length - 1) : 0;
    const probabilities = Object.fromEntries(
      options.map((option) => [option, option === choice ? 0.9 : rest]),
    );
    out.set(id, { type: 'choice', choice, probabilities });
  }
  return Object.fromEntries(out);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function serve(port, alias) {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      send(res, 200, { status: 'ok' });
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/systemone') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let request;
        try {
          request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          send(res, 400, { error: 'bad json' });
          return;
        }
        send(res, 200, { model: alias, answers: answers(request, alias) });
      });
      return;
    }
    send(res, 404, { error: 'not found' });
  });
  server.listen(port, '127.0.0.1');
}

if (args.includes('--version')) {
  process.stderr.write('version: 1.0.0-dev (build 12359, commit fake)\n');
  process.exit(0);
}
if (args.includes('--list-devices')) {
  process.stdout.write('Vulkan0: Fake\n');
  process.exit(0);
}

const port = Number(valueAfter('--port'));
const alias = valueAfter('-a') ?? 'unknown';
const model = valueAfter('-m') ?? '';
const fakeDir = process.env['LLAMA_FAKE_DIR'];
if (fakeDir !== undefined) {
  writeFileSync(
    join(fakeDir, `${alias}-${String(process.pid)}.json`),
    JSON.stringify({ pid: process.pid, alias, model, env: process.env }),
  );
}
if (process.env['LLAMA_FAKE_IGNORE_TERM'] === '1') {
  process.on('SIGTERM', () => {});
}
serve(port, alias);
