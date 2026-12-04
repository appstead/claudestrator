// A repo's services in config.yaml: what a valid one names, whose config it comes from, and what it needs beside it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import { validateConfigLayer, validateLibraryLayer } from '../src/protocol';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const repoWith = (services: unknown) => ({ repos: { api: { services } } });

test('services config: a service runs a command, is ready at a port or a line of its output, and names files of its repo', () => {
  assert.deepEqual(validateConfigLayer(repoWith({ db: { run: 'docker compose up postgres', ready: { port: 5434 }, timeout: 90, stop: 'docker compose down', env: { TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5434/t' }, inputs: ['docker-compose.test.yml', 'db/init.sql'] } })), []);
  assert.deepEqual(validateConfigLayer(repoWith({ redis: { run: 'redis-server --port 6390', ready: { log: 'Ready to accept connections' } } })), []);
  const bad: [unknown, RegExp][] = [
    [{ db: { ready: { port: 1 } } }, /run: required/],
    [{ db: { run: 'x', ready: {} } }, /name one of port .* or log/],
    [{ db: { run: 'x', ready: { port: 5434, log: 'up' } } }, /name one of port/],
    [{ db: { run: 'x', ready: { port: 70000 } } }, /between 1 and 65535/],
    [{ db: { run: 'x', ready: { log: '(' } } }, /not a regular expression/],
    [{ db: { run: 'x', ready: { port: 1 }, inputs: ['../outside.yml'] } }, /never an absolute path, ~ or \.\./],
    [{ db: { run: 'x', ready: { port: 1 }, inputs: ['/etc/passwd'] } }, /never an absolute path/],
    [{ db: { run: 'x', ready: { port: 1 }, env: { 'not a name': 'v' } } }, /a variable name/],
    [{ 'no spaces': { run: 'x', ready: { port: 1 } } }, /a service name/],
  ];
  for (const [services, why] of bad) assert.match(validateConfigLayer(repoWith(services)).join('\n'), why, JSON.stringify(services));
  assert.match(validateLibraryLayer({ repos: { api: { services: { db: { run: 'x', ready: { port: 1 } } } } } }).join('\n'), /a library holds only agents and scenarios, not repos/, "a library's file cannot run a service on your machine");
});

test('services config: each service comes whole from the last config that names it, and says whose config that is', async () => {
  const ws = tmp('cs-svc-ws-');
  const home = tmp('cs-svc-home-');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(path.join(home, '.claudestrator', 'config.yaml'), 'repos:\n  api:\n    services:\n      redis: { run: redis-server --port 6390, ready: { log: Ready } }\n      db: { run: mine, ready: { port: 1 } }\n');
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'repos:\n  api:\n    services:\n      db: { run: docker compose up, ready: { port: 5434 }, env: { URL: x } }\n  web: {}\n');
  const r = await config.loadConfig({ workspace: ws, home });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
  assert.deepEqual(r.config.repos.api!.services, [
    { name: 'redis', run: 'redis-server --port 6390', ready: { log: 'Ready' }, timeout: 120, env: {}, inputs: [], from: 'user' },
    { name: 'db', run: 'docker compose up', ready: { port: 5434 }, timeout: 120, env: { URL: 'x' }, inputs: [], from: 'project' },
  ]);
  assert.deepEqual(r.config.repos.web!.services, []);
  // What the dashboard and the phone's page get: the services, never their variables (a database's URL may hold a password).
  assert.deepEqual(config.withoutServiceEnv(r.config).repos.api!.services.map((sv) => sv.env), [{}, {}]);
  assert.equal(r.config.repos.api!.services[1]!.env.URL, 'x', 'the config itself keeps them');
  const layer = config.layerWithoutServiceEnv(await config.validProjectLayer(ws));
  assert.deepEqual(layer.repos!.api!.services!.db, { run: 'docker compose up', ready: { port: 5434 }, env: {} });
});

test('services config: on macOS a service the checks cannot reach without local ports says so', () => {
  const repos = [{ name: 'api', path: 'api', baseBranch: 'main', gates: [], services: [{ name: 'db', run: 'x', ready: { port: 1 }, timeout: 1, env: {}, inputs: [], from: 'project' as const }] }];
  assert.deepEqual(config.serviceWarnings({ repos, localPorts: false, platform: 'darwin' }).map((d) => d.code), ['service_needs_local_ports']);
  assert.deepEqual(config.serviceWarnings({ repos, localPorts: true, platform: 'darwin' }), []);
  assert.deepEqual(config.serviceWarnings({ repos, localPorts: false, platform: 'linux' }), []);
  assert.deepEqual(config.serviceWarnings({ repos: [{ ...repos[0]!, services: [] }], localPorts: false, platform: 'darwin' }), []);
});

test('services config: a repo saved from the dashboard keeps the services the page does not edit', async () => {
  const ws = tmp('cs-svc-save-');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  fs.writeFileSync(file, 'repos:\n  api:\n    services:\n      db: { run: docker compose up, ready: { port: 5434 } }\n');
  await config.setRepo({ workspace: ws, name: 'api', layer: { role: 'Backend', gates: [{ name: 'test', cmd: 'npm test' }] } });
  await config.setRepo({ workspace: ws, name: 'api', layer: { role: 'Backend API', gates: [] }, oldName: 'api' });
  const r = await config.loadConfig({ workspace: ws, home: tmp('cs-svc-save-home-') });
  assert.ok(r.ok);
  assert.equal(r.config.repos.api!.role, 'Backend API');
  assert.deepEqual(r.config.repos.api!.services.map((s) => [s.name, s.run]), [['db', 'docker compose up']]);
});
