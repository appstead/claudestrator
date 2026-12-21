import { test } from 'node:test';
import assert from 'node:assert/strict';
import { widened, wideningFor } from '../src/widen';
import type { Config, OrchEvent, Policy, Widening } from '../src/types';

const policy: Policy = { draftPrsOnly: true, forbidAiAttribution: true, sandbox: true, localPorts: false, network: ['npm.acme.corp'], writable: [], checkEnv: [], protectedChanges: 'ask', autoWiden: true };
const none: Widening = { network: [], writable: [], localPorts: false };
const open = (needs: Partial<Widening>, over: Partial<Policy> = {}, events: OrchEvent[] = []) => wideningFor({ needs: { ...none, ...needs }, policy: { ...policy, ...over }, home: '/home/me', events });

test('widen: exact hosts, known caches and local ports are opened, and nothing else', () => {
  assert.deepEqual(open({ network: ['CDN.playwright.dev', 'npm.acme.corp', '*', '*.dev', 'github.com', 'api.github.com', '10.0.0.1', 'localhost', 'x.dev:80', 'https://x.dev'] })?.network, ['cdn.playwright.dev']);
  assert.deepEqual(open({ writable: ['~/.cache/go-build', '/home/me/.m2/repository', '~/.cache', '~/.cache/../.ssh', '~/.cache/*', '~', '/etc', '~/Library/LaunchAgents', '/home/other/.cache/x'] })?.writable, ['~/.cache/go-build', '~/.m2/repository']);
  assert.equal(open({ localPorts: true })?.localPorts, true);
  assert.equal(open({ localPorts: true }, { localPorts: true }), null, 'what is open already runs into the same thing');
  assert.equal(open({ network: ['github.com'] }), null);
});

test('widen: only with the setting on, a sandbox to widen, and a few times a task', () => {
  const needs = { network: ['x.dev'] };
  assert.equal(open(needs, { autoWiden: false }), null);
  assert.equal(open(needs, { sandbox: false }), null);
  const before = Array.from({ length: 5 }, () => ({ type: 'sandbox_widened', agent: 'developer', ...none, at: '' }) as OrchEvent);
  assert.ok(open(needs, {}, before.slice(1)));
  assert.equal(open(needs, {}, before), null);
});

test('widen: a task runs with what was opened for it on top of the policy, until the setting is turned off', () => {
  const config = { policy } as Config;
  const task = { widened: { ...none, network: ['x.dev'], localPorts: true } };
  assert.deepEqual(widened(config, task).policy, { ...policy, network: ['npm.acme.corp', 'x.dev'], localPorts: true });
  const off = { policy: { ...policy, autoWiden: false } } as Config;
  assert.equal(widened(off, task), off);
});
