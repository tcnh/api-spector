// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { exec } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ApiRequest, Collection, Flow } from '../shared/types';

const SECRET = 'hunter2-secret';

// Records every hook call as a JSON line.
const REPORTER = `
const fs = require('fs');
module.exports = ({ options }) => new Proxy({}, {
  get: (_, hook) => typeof hook === 'string' && hook.startsWith('on')
    ? event => { fs.appendFileSync(options.out, JSON.stringify({ hook, event }) + '\\n'); }
    : undefined,
});
`;

const request = (id: string, url: string, extra: Partial<ApiRequest> = {}): ApiRequest => ({
  id, name: id, method: 'GET', url,
  headers: [], params: [], auth: { type: 'none' }, body: { mode: 'none' }, ...extra,
});

const status = (code: number) => `sp.test('status ${code}', () => sp.expect(sp.response.code).to.equal(${code}))`;

// On Windows, `process.exit` after several requests can trip a libuv assertion
// that replaces the exit code. That is independent of reporters.
const WINDOWS_EXIT_CRASH = 3221226505;
const exitCode = (code: number, expected: number) =>
  expect(process.platform === 'win32' ? [expected, WINDOWS_EXIT_CRASH] : [expected]).toContain(code);

describe('CLI reporters', () => {
  let dir: string;
  let server: Server;
  let base: string;
  let runs = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: 'abc123', echo: req.headers['x-secret'] ?? null }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    dir = await mkdtemp(join(tmpdir(), 'spector-reporter-cli-'));

    const requests = [
      request('ok', `${base}/ok`, {
        headers: [{ key: 'x-secret', value: '{{SPECTOR_TEST_PASS}}', enabled: true }],
        preRequestScript: "console.log('pre ' + sp.environment.get('SPECTOR_TEST_PASS'))",
        postRequestScript: status(200),
        meta: { tags: ['smoke'] },
      }),
      request('broken', `${base}/missing`, { postRequestScript: status(200) }),
      request('bare', `${base}/ok`),
    ];
    const collection: Collection = {
      version: '1.0', id: 'col', name: 'API',
      rootFolder: {
        id: 'root', name: 'root', folders: [
          { id: 'f1', name: 'Users', folders: [], requestIds: requests.map(r => r.id) },
        ], requestIds: [],
      },
      requests: Object.fromEntries(requests.map(r => [r.id, r])),
    };
    const flow: Flow = {
      version: '1.0', id: 'flow', name: 'Smoke',
      nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 } },
        { id: 'loop', type: 'repeat', config: { count: 2 }, position: { x: 0, y: 0 } },
        { id: 'r', type: 'request', label: 'Ping', config: { ref: { collectionId: 'col', requestId: 'ok' } }, position: { x: 0, y: 0 } },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'loop' },
        { id: 'e2', source: 'loop', sourcePort: 'body', target: 'r' },
      ],
    };

    await writeFile(join(dir, 'col.json'), JSON.stringify(collection));
    await writeFile(join(dir, 'flow.json'), JSON.stringify(flow));
    await writeFile(join(dir, 'env.json'), JSON.stringify({
      version: '1.0', id: 'env', name: 'test',
      variables: [{ key: 'SPECTOR_TEST_PASS', value: '', secret: true, enabled: true }],
    }));
    await writeFile(join(dir, 'ws.spector'), JSON.stringify({
      version: '1.0', collections: ['col.json'], environments: ['env.json'], flows: ['flow.json'],
      activeEnvironmentId: null, settings: { defaultEnvironment: 'test' },
    }));
    await writeFile(join(dir, 'rec.cjs'), REPORTER);
  });

  afterAll(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function cli(entry: 'runner' | 'flow', args: string) {
    const out = join(dir, `events-${++runs}.jsonl`);
    const command = `npx tsx "${resolve(`src/cli/${entry}.ts`)}" ${args} --workspace "${join(dir, 'ws.spector')}"`
      + ` --reporter ./rec.cjs --reporter-option "out=${out}"`;
    const { code, output } = await new Promise<{ code: number; output: string }>(done => {
      exec(command, { env: { ...process.env, SPECTOR_TEST_PASS: SECRET } }, (err, stdout, stderr) =>
        done({ code: err ? Number(err.code) : 0, output: stdout + stderr }));
    });
    const raw = await readFile(out, 'utf8').catch(() => '');
    const events = raw.split('\n').filter(Boolean).map(l => JSON.parse(l) as { hook: string; event: any });
    return { code, output, raw, events };
  }

  const names = (events: { hook: string; event: any }[]) =>
    events.map(e => `${e.hook}${e.event.name ? `:${e.event.name}` : e.event.label ? `:${e.event.label}` : ''}`);

  it('reports a collection run live and in order, with masked data', async () => {
    const { code, events, raw, output } = await cli('runner', '');
    expect(output).toContain('2 passed');
    exitCode(code, 1);
    expect(names(events)).toEqual([
      'onRunStart', 'onCollectionStart:API',
      'onRequestStart:ok', 'onScriptOutput', 'onRequestEnd:ok',
      'onRequestStart:broken', 'onRequestEnd:broken',
      'onRequestStart:bare', 'onRequestEnd:bare',
      'onCollectionEnd:API', 'onRunEnd',
    ]);
    const start = events[2].event;
    const end = events[4].event;
    expect(start).toMatchObject({ method: 'GET', scopePath: ['Users'], tags: ['smoke'], collection: 'API' });
    expect(end.executionId).toBe(start.executionId);
    expect(events[3].event).toMatchObject({ executionId: start.executionId, phase: 'pre' });
    expect(events[3].event.lines.join()).toContain('pre ***');
    expect(end.result.receivedResponse.body).toContain('"echo":"***"');
    expect(end.result.status).toBe('passed');
    expect(end.result.testResults).toEqual([{ name: 'status 200', passed: true }]);
    expect(events.at(-1)!.event.summary).toMatchObject({ total: 3, passed: 2, failed: 1, skipped: 0 });
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('abc123');
  }, 60000);

  it('pairs start and end for concurrent runs', async () => {
    const { events } = await cli('runner', '--concurrency 3');
    const ids = (hook: string) => events.filter(e => e.hook === hook).map(e => e.event.executionId).sort();
    expect(ids('onRequestStart')).toHaveLength(3);
    expect(ids('onRequestEnd')).toEqual(ids('onRequestStart'));
    expect(new Set(ids('onRequestStart')).size).toBe(3);
    expect(events.at(-1)!.hook).toBe('onRunEnd');
  }, 60000);

  it('closes the collection and the run when bailing', async () => {
    const { events } = await cli('runner', '--bail');
    expect(names(events).slice(-3)).toEqual(['onRequestEnd:broken', 'onCollectionEnd:API', 'onRunEnd']);
  }, 60000);

  it('reports a flow run block by block', async () => {
    const { code, events, raw } = await cli('flow', 'run Smoke');
    exitCode(code, 0);
    expect(events[0]).toMatchObject({ hook: 'onRunStart', event: { type: 'flow', flowName: 'Smoke' } });
    const pings = events.filter(e => e.event.label === 'Ping');
    expect(pings.map(e => e.hook)).toEqual(['onBlockStart', 'onBlockEnd', 'onBlockStart', 'onBlockEnd']);
    expect(pings[3].event.iteration).toBe(1);
    expect(pings[1].event.block.http.reqHeaders).toBeDefined();
    expect(events.filter(e => e.hook === 'onScriptOutput').length).toBeGreaterThan(0);
    expect(events.at(-1)!.hook).toBe('onRunEnd');
    expect(events.at(-1)!.event.summary.failed).toBe(0);
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('abc123');
  }, 60000);

  it('keeps request headers and bodies, which flows leave unmasked, out of flow reports', async () => {
    const report = join(dir, 'flow-report.json');
    const { events } = await cli('flow', `run Smoke --output "${report}"`);
    const written = JSON.parse(await readFile(report, 'utf8')) as { blocks: { label: string; http?: Record<string, unknown> }[] };
    const ping = written.blocks.find(block => block.label === 'Ping')!;
    expect(ping.http?.reqHeaders).toBeUndefined();
    expect(ping.http?.reqBody).toBeUndefined();
    // the reporter still receives them, masked
    expect(events.find(e => e.hook === 'onBlockEnd' && e.event.label === 'Ping')!.event.block.http.reqHeaders).toBeDefined();
  }, 60000);

  it('exits 2 when a reporter cannot be loaded', async () => {
    const { code, output } = await cli('runner', '--reporter ./missing.cjs');
    expect(code).toBe(2);
    expect(output).toContain('missing.cjs');
  }, 60000);
});
