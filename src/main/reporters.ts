// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

/** Loading and driving custom reporters (`--reporter <module|path>`). Reporters
 *  are only ever named on the command line: opening a workspace must not execute
 *  code. */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  Reporter, ReporterContext, RequestStartEvent, RunnerItem,
} from '../shared/types';
import type { FlowRunEvent } from '../shared/flow-engine';
import type { Redactor } from './redact';

export const REPORTER_API_VERSION = 1;

type EventOf<K extends keyof Reporter> = Parameters<NonNullable<Reporter[K]>>[0];

export interface ReporterHub {
  /** Queue an event for all reporters. Resolves once it has been handled; never
   *  rejects. */
  emit<K extends keyof Reporter>(hook: K, event: EventOf<K>): Promise<void>
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createReporterHub(
  reporters: Reporter[],
  warn: (message: string) => void = message => console.warn(message),
): ReporterHub {
  let tail: Promise<void> = Promise.resolve();
  return {
    emit(hook, event) {
      tail = tail.then(async () => {
        for (const reporter of reporters) {
          try {
            await (reporter[hook] as ((e: typeof event) => unknown) | undefined)?.call(reporter, event);
          } catch (err) {
            warn(`  [warn] Reporter failed in ${hook}: ${messageOf(err)}`);
          }
        }
      });
      return tail;
    },
  };
}

/** Read the repeatable `--reporter` and `--reporter-option key=value` flags. */
export function parseReporterArgs(
  args: Record<string, string | boolean | string[]>,
): { specs: string[]; options: Record<string, string> } {
  const list = (key: string): string[] => {
    const raw = args[key];
    if (raw === undefined) return [];
    if (raw === true) throw new Error(`--${key} requires a value`);
    return (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === 'string');
  };
  const options: Record<string, string> = {};
  for (const entry of list('reporter-option')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new Error(`--reporter-option expects key=value, got "${entry}"`);
    options[entry.slice(0, eq).trim()] = entry.slice(eq + 1);
  }
  return { specs: list('reporter'), options };
}

function resolveReporter(spec: string, searchDirs: string[]): string {
  for (const dir of searchDirs) {
    try {
      return createRequire(join(resolve(dir), '__reporter__.js')).resolve(spec);
    } catch {
      const file = resolve(dir, spec);
      if (/\.[cm]?js$/.test(spec) && existsSync(file)) return file;
    }
  }
  throw new Error(`Cannot find reporter "${spec}" (looked from: ${searchDirs.join(', ')})`);
}

/** Load and instantiate reporters. Package names and relative paths are resolved
 *  from each search directory in turn. */
export async function loadReporters(
  specs: string[],
  context: ReporterContext,
  searchDirs: string[],
): Promise<Reporter[]> {
  const reporters: Reporter[] = [];
  for (const spec of specs) {
    const path = resolveReporter(spec, searchDirs);
    const mod = await import(/* @vite-ignore */ pathToFileURL(path).href);
    // ESM default export, CommonJS module.exports, or transpiled exports.default.
    const factory = mod.default?.default ?? mod.default ?? mod;
    if (typeof factory !== 'function') {
      throw new Error(`Reporter "${spec}" must export a factory function as its default export`);
    }
    const reporter = await factory(context);
    if (!reporter || typeof reporter !== 'object') {
      throw new Error(`Reporter "${spec}": the factory did not return a reporter object`);
    }
    reporters.push(reporter);
  }
  return reporters;
}

/** The hub for the reporters named in a CLI invocation (empty without flags). */
export async function setupReporters(
  args: Record<string, string | boolean | string[]>,
  workspaceDir: string,
  apiSpectorVersion: string,
): Promise<ReporterHub> {
  const { specs, options } = parseReporterArgs(args);
  const context: ReporterContext = {
    apiVersion: REPORTER_API_VERSION, apiSpectorVersion, workspaceDir, options,
  };
  return createReporterHub(await loadReporters(specs, context, [workspaceDir, process.cwd()]));
}

export function describeRequest(
  item: RunnerItem,
  executionId: string,
  redactor: Redactor,
): RequestStartEvent {
  return {
    executionId,
    requestId: item.request.id,
    name: item.request.name,
    method: item.request.method,
    url: redactor.url(item.request.url),
    description: item.request.description,
    tags: item.request.meta?.tags ?? [],
    collection: item.collection,
    scopePath: item.scopePath ?? [],
    iterationLabel: item.iterationLabel,
    isHook: item.isHook,
    hookType: item.hookType,
    startedAt: new Date().toISOString(),
  };
}

/** Translates flow engine events into block start/end pairs. Blocks the engine
 *  never announces, and extra parallel copies of a block, get a synthesized start. */
export function createFlowReporting(hub: ReporterHub, redactor: Redactor) {
  const open = new Map<string, { executionId: string; startedAt: string }[]>();
  let executions = 0;

  return {
    handle(event: FlowRunEvent): void {
      const key = `${event.blockId}|${event.iteration ?? ''}`;
      const base = {
        blockId: event.blockId,
        blockType: event.blockType,
        label: event.label ?? event.blockType,
        iteration: event.iteration,
      };
      if (event.kind === 'block-start') {
        const started = { executionId: `block-${++executions}`, startedAt: new Date().toISOString() };
        open.set(key, [...(open.get(key) ?? []), started]);
        void hub.emit('onBlockStart', { ...base, ...started });
      } else if (event.kind === 'block-result' && event.record) {
        const endedAt = Date.now();
        let started = open.get(key)?.shift();
        if (!started) {
          started = {
            executionId: `block-${++executions}`,
            startedAt: new Date(endedAt - (event.record.durationMs ?? 0)).toISOString(),
          };
          void hub.emit('onBlockStart', { ...base, ...started });
        }
        void hub.emit('onBlockEnd', {
          ...base, ...started,
          endedAt: new Date(endedAt).toISOString(),
          block: redactor.block(event.record),
        });
      }
    },
  };
}
