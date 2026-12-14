// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

// Custom reporters: the contract between the CLI runners (`run`, `flow run`) and
// modules loaded with `--reporter`. All data handed to a reporter is masked.

import type { RunRequestResult } from './runner';
import type { FlowBlockType } from './flow';
import type { FlowBlockRunRecord } from '../flow-engine';

export interface ReporterContext {
  /** Version of this contract; bumped on breaking changes. */
  apiVersion: number
  apiSpectorVersion: string
  workspaceDir: string
  /** Values from repeated `--reporter-option key=value`, shared by all reporters. */
  options: Record<string, string>
}

/** The default export of a reporter module. */
export type ReporterFactory = (context: ReporterContext) => Reporter | Promise<Reporter>

export interface RunStartEvent {
  type: 'collection' | 'flow'
  workspacePath: string
  environment: string | null
  /** Set when `type` is 'flow'. */
  flowName?: string
  /** ISO 8601, as are all other timestamps. */
  startedAt: string
}

export interface CollectionEvent {
  collectionId: string
  name: string
}

export interface RequestStartEvent {
  /** Unique per execution; `requestId` repeats for data-driven iterations. */
  executionId: string
  requestId: string
  name: string
  method: string
  /** URL as written in the request, before variables are resolved. */
  url: string
  description?: string
  tags: string[]
  collection?: string
  /** Folder names from below the collection root to the request's folder. */
  scopePath: string[]
  iterationLabel?: string
  isHook?: boolean
  hookType?: 'beforeAll' | 'before' | 'afterAll' | 'after'
  startedAt: string
}

export interface RequestEndEvent extends RequestStartEvent {
  endedAt: string
  result: RunRequestResult
}

export interface BlockStartEvent {
  executionId: string
  blockId: string
  blockType: FlowBlockType
  label: string
  /** Index of the innermost loop iteration, if inside a loop. */
  iteration?: number
  startedAt: string
}

export interface BlockEndEvent extends BlockStartEvent {
  endedAt: string
  block: FlowBlockRunRecord
}

export interface ScriptOutputEvent {
  /** The request execution that produced the output; absent in flows. */
  executionId?: string
  phase: 'pre' | 'post' | 'flow'
  lines: string[]
  error?: string
}

export interface ReporterRunSummary {
  total: number
  passed: number
  failed: number
  errors: number
  skipped: number
  durationMs: number
}

export interface RunEndEvent {
  endedAt: string
  /** Absent when the run was aborted. */
  summary?: ReporterRunSummary
  /** Why the run was aborted. */
  error?: string
}

/** Every hook is optional. Hooks are called one at a time, in emission order, and
 *  awaited. A throwing hook is logged and never changes the outcome of the run. */
export interface Reporter {
  onRunStart?(event: RunStartEvent): void | Promise<void>
  /** `run` only. */
  onCollectionStart?(event: CollectionEvent): void | Promise<void>
  onCollectionEnd?(event: CollectionEvent): void | Promise<void>
  onRequestStart?(event: RequestStartEvent): void | Promise<void>
  onRequestEnd?(event: RequestEndEvent): void | Promise<void>
  /** `flow run` only. */
  onBlockStart?(event: BlockStartEvent): void | Promise<void>
  onBlockEnd?(event: BlockEndEvent): void | Promise<void>
  onScriptOutput?(event: ScriptOutputEvent): void | Promise<void>
  /** The last call; the process exits once it has resolved. */
  onRunEnd?(event: RunEndEvent): void | Promise<void>
}
