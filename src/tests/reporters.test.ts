// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporterHub, loadReporters, parseReporterArgs, createFlowReporting } from '../main/reporters';
import { createRedactor } from '../main/redact';
import { runFlow, type FlowEngineDeps, type FlowRunEvent } from '../shared/flow-engine';
import type { Reporter, ReporterContext, Flow, RunRequestResult } from '../shared/types';

const context = (workspaceDir: string): ReporterContext => ({
  apiVersion: 1, apiSpectorVersion: '0.0.0', workspaceDir, options: { greeting: 'hi' },
});

describe('createReporterHub', () => {
  it('calls every reporter that implements the hook, in registration order', async () => {
    const calls: string[] = [];
    const hub = createReporterHub([
      { onCollectionStart: async e => { await new Promise(r => setTimeout(r, 5)); calls.push(`a:${e.name}`); } },
      {},
      { onCollectionStart: e => { calls.push(`b:${e.name}`); } },
    ]);
    await hub.emit('onCollectionStart', { collectionId: '1', name: 'users' });
    expect(calls).toEqual(['a:users', 'b:users']);
  });

  it('delivers events in emission order, also when the caller does not await', async () => {
    const calls: string[] = [];
    const hub = createReporterHub([{
      onCollectionStart: async () => { await new Promise(r => setTimeout(r, 10)); calls.push('start'); },
      onCollectionEnd: () => { calls.push('end'); },
    }]);
    void hub.emit('onCollectionStart', { collectionId: '1', name: 'x' });
    await hub.emit('onCollectionEnd', { collectionId: '1', name: 'x' });
    expect(calls).toEqual(['start', 'end']);
  });

  it('turns a throwing reporter into a warning and keeps going', async () => {
    const warn = vi.fn();
    const seen: string[] = [];
    const hub = createReporterHub([
      { onCollectionStart: () => { throw new Error('boom'); } },
      { onCollectionStart: () => { seen.push('second'); } },
    ], warn);
    await expect(hub.emit('onCollectionStart', { collectionId: '1', name: 'x' })).resolves.toBeUndefined();
    expect(seen).toEqual(['second']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});

describe('parseReporterArgs', () => {
  it('collects repeated reporters and options', () => {
    expect(parseReporterArgs({ reporter: ['a', './b.js'], 'reporter-option': ['k=v', 'url=http://x?a=1'] }))
      .toEqual({ specs: ['a', './b.js'], options: { k: 'v', url: 'http://x?a=1' } });
  });

  it('is empty without flags', () => {
    expect(parseReporterArgs({})).toEqual({ specs: [], options: {} });
  });

  it('rejects --reporter without a value', () => {
    expect(() => parseReporterArgs({ reporter: true })).toThrow(/--reporter/);
  });
});

describe('loadReporters', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'spector-reporter-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const cjs = 'module.exports = ctx => ({ greeting: ctx.options.greeting });';

  it('loads a CommonJS file relative to a search directory', async () => {
    await writeFile(join(dir, 'r.cjs'), cjs);
    const [r] = await loadReporters(['./r.cjs'], context(dir), [dir]);
    expect(r).toMatchObject({ greeting: 'hi' });
  });

  it('loads an ES module default export', async () => {
    await writeFile(join(dir, 'r.mjs'), 'export default async () => ({ esm: true });');
    const [r] = await loadReporters(['./r.mjs'], context(dir), [dir]);
    expect(r).toMatchObject({ esm: true });
  });

  it('loads a transpiled default export (exports.default)', async () => {
    await writeFile(join(dir, 'r.cjs'), 'Object.defineProperty(exports, "__esModule", { value: true }); exports.default = () => ({ ts: true });');
    const [r] = await loadReporters(['./r.cjs'], context(dir), [dir]);
    expect(r).toMatchObject({ ts: true });
  });

  it('resolves a package name from a later search directory', async () => {
    const pkg = join(dir, 'node_modules', '@acme', 'reporter');
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@acme/reporter', main: 'index.js' }));
    await writeFile(join(pkg, 'index.js'), cjs);
    const empty = join(dir, 'empty');
    await mkdir(empty);
    const [r] = await loadReporters(['@acme/reporter'], context(dir), [empty, dir]);
    expect(r).toMatchObject({ greeting: 'hi' });
  });

  it('fails for a reporter that cannot be found', async () => {
    await expect(loadReporters(['nope-reporter'], context(dir), [dir])).rejects.toThrow(/nope-reporter/);
  });

  it('fails when the export is not a factory', async () => {
    await writeFile(join(dir, 'r.cjs'), 'module.exports = { onRunStart() {} };');
    await expect(loadReporters(['./r.cjs'], context(dir), [dir])).rejects.toThrow(/factory/);
  });
});

describe('createRedactor', () => {
  const redactor = createRedactor(['s3cr3t'], ['password', 'token']);

  const result: RunRequestResult = {
    requestId: '1', name: 'login', method: 'POST', status: 'failed',
    resolvedUrl: 'http://bob:hunter2@host/s3cr3t?token=abc&page=2',
    error: 'bad s3cr3t',
    testResults: [{ name: 'is s3cr3t', passed: false, error: 'expected s3cr3t' }],
    consoleOutput: ['value s3cr3t'],
    preScriptError: 'pre s3cr3t', postScriptError: 'post s3cr3t',
    sentRequest: { headers: { Authorization: 'Bearer x', 'X-Key': 's3cr3t' }, body: '{"password":"p","a":"s3cr3t"}' },
    receivedResponse: { status: 200, statusText: 'OK', headers: { 'x-echo': 's3cr3t' }, body: '{"token":"t"}' },
  };

  it('removes secrets and PII from everything a reporter receives', () => {
    const out = JSON.stringify(redactor.forReporter(result));
    for (const leaked of ['s3cr3t', 'hunter2', 'abc', 'Bearer x', '\\"p\\"', '\\"t\\"']) {
      expect(out).not.toContain(leaked);
    }
    expect(redactor.forReporter(result).resolvedUrl).toContain('page=2');
  });

  it('leaves the original result untouched', () => {
    redactor.forReporter(result);
    expect(result.error).toBe('bad s3cr3t');
    expect(result.testResults![0].error).toBe('expected s3cr3t');
  });

  it('masks flow block records, withholding truncated JSON that cannot be masked', () => {
    const masked = redactor.block({
      blockId: 'b', type: 'request', label: 'Login', status: 'passed',
      resolvedUrl: 'http://host/?token=abc', error: 's3cr3t', message: 'm s3cr3t', display: { token: 'zzz' },
      testResults: [{ name: 't', passed: false, error: 's3cr3t' }],
      http: { reqHeaders: { cookie: 'c=1' }, reqBody: '{"password":"p"}', resBody: '{"token":"leaky…\n… [truncated 5 more chars]', truncated: true },
    });
    const out = JSON.stringify(masked);
    for (const leaked of ['s3cr3t', 'abc', 'zzz', 'c=1', 'leaky']) expect(out).not.toContain(leaked);
  });
});

describe('flow reporting', () => {
  const noScopes = { envVars: {}, collectionVars: {}, globals: {}, localVars: {} };

  async function report(flow: Flow): Promise<string[]> {
    const seen: string[] = [];
    const ids = new Map<string, string>();
    const reporter: Reporter = {
      onBlockStart: e => { ids.set(e.executionId, e.label); seen.push(`start ${e.label}`); },
      onBlockEnd: e => { expect(ids.get(e.executionId)).toBe(e.label); ids.delete(e.executionId); seen.push(`end ${e.label} ${e.block.status}`); },
    };
    const hub = createReporterHub([reporter]);
    const reporting = createFlowReporting(hub, createRedactor([], []));
    const deps: FlowEngineDeps = {
      runRequest: async () => ({ ...noScopes, response: null, status: 'passed', name: 'r', method: 'GET', resolvedUrl: 'http://x' }),
      runScript: async () => ({ ...noScopes }),
      evalExpression: async () => ({ ...noScopes, value: 'hello' }),
      resolveFlow: () => null,
      sleep: async () => {},
      onEvent: (e: FlowRunEvent) => reporting.handle(e),
    };
    await runFlow(flow, deps);
    await hub.emit('onRunEnd', { endedAt: '' });
    expect(ids.size).toBe(0);
    return seen;
  }

  const flow = (nodes: Flow['nodes'], edges: Flow['edges']): Flow =>
    ({ version: '1.0', id: 'f', name: 'f', nodes, edges });
  const node = (id: string, type: Flow['nodes'][number]['type'], config = {}, label?: string) =>
    ({ id, type, label, config, position: { x: 0, y: 0 } });

  it('pairs every block end with a start, synthesizing the missing ones', async () => {
    const seen = await report(flow(
      [node('s', 'start'), node('r', 'request', { ref: { collectionId: 'c', requestId: 'r' } }, 'Login'), node('l', 'log', { message: 'x' }, 'Note')],
      [{ id: 'e1', source: 's', target: 'r' }, { id: 'e2', source: 'r', sourcePort: 'success', target: 'l' }],
    ));
    expect(seen).toEqual(['start Login', 'end Login passed', 'start Note', 'end Note done']);
  });

  it('gives every parallel copy its own start and end', async () => {
    const seen = await report(flow(
      [node('s', 'start'), node('p', 'parallel', { copies: 3 }, 'Fan'), node('r', 'request', { ref: { collectionId: 'c', requestId: 'r' } }, 'Ping')],
      [{ id: 'e1', source: 's', target: 'p' }, { id: 'e2', source: 'p', sourcePort: 'branch', target: 'r' }],
    ));
    expect(seen.filter(s => s === 'start Ping')).toHaveLength(3);
    expect(seen.filter(s => s === 'end Ping passed')).toHaveLength(3);
  });
});
