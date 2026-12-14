#!/usr/bin/env node
// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

/** API Tester CLI runner: `api-spector run --workspace <path> [options]`.
 *  Run with --help for the full option list. */

import { writeFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';

// Replaced at build time by electron-vite (`define` in main config).
declare const __APP_VERSION__: string;
import type {
  Workspace,
  RunRequestResult, RunSummary, RunnerItem,
} from '../shared/types';
import { buildEnvVars } from '../main/interpolation';
import { setSecretsConfig } from '../main/secrets';
import { loadGlobals, getGlobals } from '../main/globals-store';
import {
  buildDispatcher,
  executeRunnerRequest,
  HookSkipTracker,
  type RunnerExecResult,
} from '../main/request-exec';
import { createRedactor, secretValues, DEFAULT_PII_PATTERNS } from '../main/redact';
import { setupReporters, describeRequest, type ReporterHub } from '../main/reporters';
import { readLibraryFiles, resolveRequestLibraries } from '../main/library-files';
import { buildJsonReport, buildJUnitReport, buildHtmlReport, buildSarifReport } from '../shared/report';
import { buildRunPlan, expandFolderDataSets, expandRunPlanWithData, resolveInheritedAuthAndHeaders, authIsConfigured } from '../shared/request-collection';
import { askVarsInRequest, resolveAskValues, missingAskMessages } from '../shared/ask-vars';
import { runPlanConcurrent } from '../shared/run-concurrent';
import { selectEnvironment } from '../shared/environments';
import {
  C, color, parseArgs, exitWhenIdle,
  loadWorkspace, loadCollections, loadEnvironments,
} from './cli-common';

// Result printing

function printResult(r: RunRequestResult, verbose: boolean) {
  const icon  = r.status === 'passed'  ? color('✓', C.green, C.bold)
              : r.status === 'failed'  ? color('✗', C.red, C.bold)
              : r.status === 'skipped' ? color('○', C.gray, C.bold)
              : color('⚠', C.yellow, C.bold);

  const http = r.httpStatus ? color(` ${r.httpStatus}`, r.httpStatus < 400 ? C.green : C.red) : '';
  const dur  = r.durationMs !== undefined ? color(` ${r.durationMs}ms`, C.gray) : '';
  const method = color(r.method.padEnd(7), C.cyan);
  const hookTag = r.isHook && r.hookType
    ? color(` [${r.hookType.toUpperCase()}]`, C.yellow)
    : '';

  console.log(`  ${icon}  ${method}  ${r.name}${hookTag}${http}${dur}`);
  if (verbose) console.log(color(`       ${r.resolvedUrl}`, C.gray));

  if (r.testResults?.length) {
    for (const t of r.testResults) {
      const ti = t.passed ? color('  ✓', C.green) : color('  ✗', C.red);
      console.log(`${ti} ${t.name}${t.error ? color(` - ${t.error}`, C.red) : ''}`);
    }
  }
  if (r.error) console.log(color(`     Error: ${r.error}`, C.red));
}

// Main

// Set once the run has started, so a fatal error can still close it for the reporters.
let activeReporters: ReporterHub | undefined;

async function main() {
  // `--ask`, `--var`, `--env-var`, `--global-var` and the reporter flags may be
  // given more than once, so collect them as arrays.
  const args = parseArgs(process.argv.slice(2), ['ask', 'var', 'env-var', 'global-var', 'reporter', 'reporter-option']);

  if (args.help) {
    console.log(
      '\nUsage:\n  api-spector run --workspace <path> [--environment <name>] [--tags <a,b>]\n' +
      '                  [--collection <name>] [--var "key=value"]\n' +
      '                  [--env-var "key=value"] [--global-var "key=value"]\n' +
      '                  [--output <path>] [--format json|junit|html|sarif]\n' +
      '                  [--ask "Message=value"] [--concurrency <n>] [--verbose] [--bail]\n' +
      '                  [--reporter <module|path>] [--reporter-option "key=value"]\n\n' +
      '  --var "key=value"      Override a variable for this run (repeatable). Sits at\n' +
      '                         the CLI tier: above environment/collection/folder/\n' +
      '                         request values, below data-row and script-set values.\n' +
      '  --env-var "key=value"  Set an environment variable for this run (repeatable).\n' +
      '                         Seeds the environment scope; a script may override it.\n' +
      '  --global-var "key=value"  Set a global variable for this run (repeatable).\n' +
      '                         Seeds the globals scope; a script may override it.\n' +
      '  --ask "Message=value"  Supply an ask variable ({{@Message}}) for this run\n' +
      '                         (repeatable). Requests whose ask variables are not\n' +
      '                         supplied are skipped.\n' +
      '  --concurrency <n>      Run n requests at a time (default 1 = sequential).\n' +
      '                         Hooks run as barriers; best for independent requests.\n' +
      '  --reporter <module>    Report the run live through a custom reporter, given as\n' +
      '                         a package name or file path (repeatable).\n' +
      '  --reporter-option "key=value"  Option handed to the reporters (repeatable).\n'
    );
    process.exit(0);
  }

  const wsPath = args.workspace as string;
  if (!wsPath) {
    console.error(color('Error: --workspace is required', C.red));
    process.exit(1);
  }

  const filterTags   = args.tags    ? (args.tags as string).split(',').map(t => t.trim()).filter(Boolean) : [];
  const envName      = (args.environment ?? args.env) as string | undefined;
  const colName      = args.collection as string | undefined;
  const verbose      = Boolean(args.verbose);
  const bail         = Boolean(args.bail);
  const outputPath   = args.output  as string | undefined;

  // Infer format from file extension if --format not given
  const inferredFormat = outputPath
    ? extname(outputPath).toLowerCase() === '.xml'   ? 'junit'
    : extname(outputPath).toLowerCase() === '.html'  ? 'html'
    : extname(outputPath).toLowerCase() === '.sarif' ? 'sarif'
    : 'json'
    : 'json';
  const explicitFormat = (args.format as string | undefined)?.toLowerCase();
  const outputFormat   = (explicitFormat === 'junit' || explicitFormat === 'html' || explicitFormat === 'sarif') ? explicitFormat : inferredFormat;

  // Load workspace
  let workspace: Workspace, wsDir: string;
  try {
    ;({ workspace, dir: wsDir } = await loadWorkspace(wsPath));
  } catch {
    console.error(color(`Error: could not read workspace file: ${wsPath}`, C.red));
    process.exit(1);
  }

  await loadGlobals(wsDir);

  // Apply external secret-manager config (Vault, ...). Env vars override it, so
  // one workspace runs unchanged locally and in CI.
  setSecretsConfig(workspace.settings?.secrets);

  const collections  = await loadCollections(workspace, wsDir, {
    onError: relPath => console.error(color(`  [warn] Could not load collection: ${relPath}`, C.yellow)),
  });
  const environments = await loadEnvironments(workspace, wsDir);

  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';
  let reporters: ReporterHub;
  try {
    reporters = await setupReporters(args, wsDir, version);
  } catch (err) {
    console.error(color(`Error: ${err instanceof Error ? err.message : String(err)}`, C.red));
    process.exit(2);
  }

  // Reusable TypeScript libraries (lib/) for sp.require(), read once from disk.
  const libContents = await readLibraryFiles(wsDir);

  // Resolve environment: --environment flag, else settings.defaultEnvironment.
  // selectEnvironment merges extends chains.
  const env = selectEnvironment(workspace, environments, envName);

  if (envName && !env) {
    console.warn(color(`Warning: environment "${envName}" not found. Running without environment.`, C.yellow));
  } else if (!envName && workspace.settings?.defaultEnvironment && !env) {
    console.warn(color(`Warning: default environment "${workspace.settings.defaultEnvironment}" not found. Running without environment.`, C.yellow));
  }

  // Print header with the package version so CI logs show which API Spector ran.
  console.log('');
  console.log(color('  API Test Runner' + (version ? ` v${version}` : ''), C.bold, C.white));
  console.log(color(`  Workspace:   ${wsPath}`, C.gray));
  console.log(color(`  Environment: ${env?.name ?? '(none)'}`, C.gray));
  if (filterTags.length) console.log(color(`  Tags:        ${filterTags.join(', ')}`, C.gray));
  console.log('');

  // Ask-variable answers for a non-interactive run: --ask "Message=value"
  // (repeatable). A request whose ask variables are not all supplied is skipped.
  const askAnswers: Record<string, string> = {};
  const askArgRaw = args['ask'];
  for (const entry of Array.isArray(askArgRaw) ? askArgRaw : askArgRaw ? [askArgRaw] : []) {
    if (typeof entry !== 'string') continue;
    const eq = entry.indexOf('=');
    if (eq > 0) askAnswers[entry.slice(0, eq).trim()] = entry.slice(eq + 1);
  }

  // Parse a repeatable "key=value" CLI argument into a map.
  const parseKeyVals = (raw: string | boolean | string[] | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const entry of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      if (typeof entry !== 'string') continue;
      const eq = entry.indexOf('=');
      if (eq > 0) out[entry.slice(0, eq).trim()] = entry.slice(eq + 1);
    }
    return out;
  };

  // --var "key=value" (repeatable): CLI-tier override. Above
  // env/collection/folder/request, below data-row and script-set values. Seeds
  // each request's local vars; a script that sets the key wins.
  const cliVars = parseKeyVals(args['var']);
  // --env-var / --global-var "key=value" (repeatable): seed the INITIAL value of
  // the environment / globals scope, overridden by a later sp.environment.set /
  // sp.globals.set during the run.
  const envVarOverrides    = parseKeyVals(args['env-var']);
  const globalVarOverrides = parseKeyVals(args['global-var']);

  // Concurrency: requests at once (1 = sequential). Hooks are barriers;
  // concurrent requests share the pre-batch variable snapshot, so parallel suits
  // independent requests.
  const concurrency = Math.max(1, Math.min(20, Math.floor(Number(args['concurrency'] ?? 1) || 1)));

  // Collect resolved secret values so we can redact them from reports
  const envVarsSnapshot    = await buildEnvVars(env);
  // Pattern-based PII redaction on both sent and received traffic.
  // maskHeaders always redacts authorization/cookie; the defaults cover bodies.
  const piiPatterns = workspace.settings?.piiMaskPatterns ?? DEFAULT_PII_PATTERNS;
  const redactor = createRedactor(secretValues(env, envVarsSnapshot), piiPatterns);

  const summary: RunSummary = { total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, durationMs: 0 };
  const allResults: RunRequestResult[] = [];
  const totalStart = Date.now();
  const timestamp = new Date().toISOString();
  let firstColName: string | undefined;

  // Custom reporter events. Each execution gets its own id: parallel runs and
  // data-driven iterations repeat request ids.
  let executions = 0;
  const reportStart = (item: RunnerItem) => {
    const event = describeRequest(item, `request-${++executions}`, redactor);
    return { event, delivered: reporters.emit('onRequestStart', event) };
  };
  const reportEnd = (started: ReturnType<typeof reportStart>, result: RunRequestResult) =>
    reporters.emit('onRequestEnd', {
      ...started.event, endedAt: new Date().toISOString(), result: redactor.forReporter(result),
    });
  const reportScriptOutput = (executionId: string, phase: 'pre' | 'post', lines: string[], error?: string) => {
    if (!lines.length && !error) return;
    void reporters.emit('onScriptOutput', {
      executionId, phase, lines: lines.map(redactor.text), error: error && redactor.text(error),
    });
  };

  activeReporters = reporters;
  await reporters.emit('onRunStart', {
    type: 'collection', workspacePath: wsPath, environment: env?.name ?? null, startedAt: timestamp,
  });

  for (const col of collections) {
    if (colName && col.name.toLowerCase() !== colName.toLowerCase()) continue;
    if (col.disabled) {
      // Excluded from the run but recorded, so it shows in the console and report.
      console.log(color(`  ┌ ${col.name}  (disabled)`, C.gray));
      const disabled: RunRequestResult = {
        requestId:   col.id,
        name:        col.name,
        method:      '',
        resolvedUrl: '',
        status:      'skipped',
        error:       'Collection disabled',
        scopePath:   [],
      };
      allResults.push(disabled);
      const event = {
        executionId: `request-${++executions}`, requestId: col.id, name: col.name, method: '', url: '',
        tags: [], collection: col.name, scopePath: [], startedAt: new Date().toISOString(),
      };
      void reporters.emit('onCollectionStart', { collectionId: col.id, name: col.name });
      void reporters.emit('onRequestStart', event);
      void reporters.emit('onRequestEnd', { ...event, endedAt: event.startedAt, result: disabled });
      await reporters.emit('onCollectionEnd', { collectionId: col.id, name: col.name });
      summary.total++;
      summary.skipped++;
      continue;
    }

    // Same plan builder as the in-app runner, so before/beforeAll hooks run and
    // propagate their extracted vars. collectTagged dropped hooks, which 401'd
    // authed CLI runs.
    let items = buildRunPlan(col, null, filterTags);
    if (items.length === 0) continue;
    // Attach the libraries in scope for each request (sp.require). Data/auth
    // expansions below spread the item, so this propagates to their copies.
    items = items.map(it => ({ ...it, libraries: resolveRequestLibraries(col, it.request.id, libContents) }));

    if (!firstColName) firstColName = col.name;

    // Seed the env / globals scopes with --env-var / --global-var. They override
    // stored values but stay in the accumulators, so a script's set wins for
    // later requests.
    let runEnvVars        = { ...(await buildEnvVars(env)), ...envVarOverrides };
    let runGlobals        = { ...getGlobals(), ...globalVarOverrides };
    let runCollectionVars: Record<string, string> = { ...col.collectionVariables };
    let runLocalVars:     Record<string, string> = {};
    // Folder-scoped vars keyed by folder id, so sp.folder.set is visible to
    // later requests in the same folder.
    const runFolderVars: Record<string, Record<string, string>> = {};
    // --var is the initial value, not a hard override: a script-set outranks it.
    // Once a script writes a key, stop re-seeding the CLI value for it.
    const cliOverridden = new Set<string>();
    const cliSeed = (): Record<string, string> =>
      Object.fromEntries(Object.entries(cliVars).filter(([k]) => !cliOverridden.has(k)));
    // cliSeed() re-applies the CLI seed each request; it must NOT stick in the
    // threaded local vars (echoed back as updatedLocalVars) or it would shadow a
    // later script write to the same key in another scope.
    const stripCliSeed = (m: Record<string, string>): Record<string, string> => {
      const copy = { ...m };
      for (const k of Object.keys(cliVars)) delete copy[k];
      return copy;
    };
    // Flag any CLI key a script changed this request (by scope, vs the fed input).
    const trackCliOverrides = (
      out: RunnerExecResult,
      inputs: { col: Record<string, string>; env: Record<string, string>; globals: Record<string, string>; folder: Record<string, string>; local: Record<string, string> },
    ): void => {
      for (const k of Object.keys(cliVars)) {
        if (cliOverridden.has(k)) continue;
        if (out.updatedCollectionVars[k] !== inputs.col[k]
          || out.updatedEnvVars[k]       !== inputs.env[k]
          || out.updatedGlobals[k]       !== inputs.globals[k]
          || out.updatedFolderVars[k]    !== inputs.folder[k]
          || out.updatedLocalVars[k]     !== inputs.local[k]) {
          cliOverridden.add(k);
        }
      }
    };

    console.log(color(`  ┌ ${col.name}`, C.bold, C.white));
    await reporters.emit('onCollectionStart', { collectionId: col.id, name: col.name });

    const workspaceTls = workspace.settings?.tls;
    const effectiveTls = col.tls
      ? { ...workspaceTls, ...col.tls }
      : workspaceTls;

    // Merge inherited auth/headers from collection/folder into each request
    for (const item of items) {
      const req = item.request;
      const inherited = resolveInheritedAuthAndHeaders(req.id, col);
      if (!authIsConfigured(req.auth) && inherited.auth && inherited.auth.type !== 'none') {
        req.auth = inherited.auth;
      }
      const inheritedHeaders = inherited.headers.filter(h => h.enabled && h.key);
      if (inheritedHeaders.length) {
        req.headers = [...inheritedHeaders, ...req.headers];
      }
    }

    // Expansion, identical to the in-app runner so CLI/CI matches the tree; after
    // the auth/header merge so each request merges once. Folder data tables, then
    // the collection's (expectStatus/owasp columns double as an access matrix).
    items = expandFolderDataSets(items, col);
    items = expandRunPlanWithData(items, col.dataSet);

    let bailed = false;
    let lastPrintedScope: string | null = null;
    // Same propagation rules as the GUI runner: a beforeAll failure poisons
    // its scope, a before failure poisons its single main request.
    const skipTracker = new HookSkipTracker();
    // Built once per collection - shared across digest/ntlm retries.
    const dispatcher = await buildDispatcher(undefined, effectiveTls);

    // Print pre/post script output live in verbose mode.
    const printScriptOutput = (phase: 'pre' | 'post', lines: string[], error?: string): void => {
      if (verbose && lines.length) lines.forEach(l => console.log(color(`    [${phase}] ${l}`, C.gray)));
      if (phase === 'pre' && error) console.error(color(`    [pre-script error] ${error}`, C.red));
    };

    if (concurrency <= 1) for (const item of items) {
      const { isHook, hookType, scopeId } = item;

      const skipReason = skipTracker.shouldSkip(item);

      // Ask vars ({{@Message}}) not supplied via --ask: skip rather than send blank.
      const itemAsks = askVarsInRequest(item.request);
      const missingAsks = itemAsks.length ? missingAskMessages(itemAsks, askAnswers) : [];

      const started = reportStart(item);
      await started.delivered;

      let result: RunRequestResult;
      if (skipReason) {
        result = {
          requestId:  item.request.id,
          name:       item.request.name,
          method:     item.request.method,
          resolvedUrl: item.request.url,
          status:     'failed',
          error:      skipReason,
          isHook,
          hookType,
          scopeId,
          collection: item.collection,
          scopePath:  item.scopePath,
          iterationLabel: item.iterationLabel,
        };
      } else if (missingAsks.length) {
        result = {
          requestId:  item.request.id,
          name:       item.request.name,
          method:     item.request.method,
          resolvedUrl: item.request.url,
          status:     'skipped',
          error:      `Ask variable(s) not provided: ${missingAsks.join(', ')} (use --ask "${missingAsks[0]}=value")`,
          isHook,
          hookType,
          scopeId,
          collection: item.collection,
          scopePath:  item.scopePath,
          iterationLabel: item.iterationLabel,
        };
      } else {
        const colInput    = { ...item.collectionVars, ...runCollectionVars, ...resolveAskValues(itemAsks, askAnswers) };
        const folderInput  = { ...(item.folderVars ?? {}), ...(item.folderId ? runFolderVars[item.folderId] ?? {} : {}) };
        const localInput   = { ...cliSeed(), ...runLocalVars, ...item.dataRow };
        const out = await executeRunnerRequest({
          req: item.request,
          collectionVars: colInput,
          envVars: runEnvVars,
          globals: runGlobals,
          localVars: localInput,
          folderVars: folderInput,
          libraries: item.libraries, libraryRoot: wsDir,
          inheritedPreScripts: item.inheritedPreScripts,
          inheritedPostScripts: item.inheritedPostScripts,
          dispatcher,
          piiMaskPatterns: piiPatterns,
          tls: effectiveTls,
          onScriptOutput: (phase, lines, error) => {
            printScriptOutput(phase, lines, error);
            reportScriptOutput(started.event.executionId, phase, lines, error);
          },
          expectStatus: item.expectStatus,
          owaspTag: item.owaspTag,
        });
        trackCliOverrides(out, { col: colInput, env: runEnvVars, globals: runGlobals, folder: folderInput, local: localInput });
        result            = out.result;
        runEnvVars        = out.updatedEnvVars;
        runCollectionVars = out.updatedCollectionVars;
        runGlobals        = out.updatedGlobals;
        runLocalVars      = stripCliSeed(out.updatedLocalVars);
        if (item.folderId) {
          runFolderVars[item.folderId] = { ...(runFolderVars[item.folderId] ?? {}), ...out.updatedFolderVars };
        }

        result.isHook    = isHook;
        result.hookType  = hookType;
        result.scopeId   = scopeId;
        result.collection = item.collection;
        result.scopePath = item.scopePath;
        result.iterationLabel = item.iterationLabel;

        skipTracker.recordResult(item, result.status);
      }

      await reportEnd(started, result);

      // Print a folder heading whenever the scope changes
      const scopeKey = (item.scopePath ?? []).join(' / ');
      if (scopeKey !== lastPrintedScope) {
        if (scopeKey) console.log(color(`    ${scopeKey}`, C.gray, C.bold));
        lastPrintedScope = scopeKey;
      }

      printResult(result, verbose);
      allResults.push(result);

      summary.total++;
      if (result.status === 'passed')       summary.passed++;
      else if (result.status === 'failed')  summary.failed++;
      else if (result.status === 'skipped') summary.skipped++;
      else                                   summary.errors++;

      if (bail && (result.status === 'failed' || result.status === 'error')) {
        console.log(color('\n  Bailing after first failure.', C.yellow));
        bailed = true;
        break;
      }
    }
    else {
      // Parallel: run requests concurrently with hooks as barriers, then
      // print the collected results in plan order.
      const resultsByIndex: (RunRequestResult | undefined)[] = new Array(items.length);
      const preResult = (item: typeof items[number], status: RunRequestResult['status'], error?: string): RunRequestResult => ({
        requestId: item.request.id, name: item.request.name, method: item.request.method,
        resolvedUrl: item.request.url, status, error,
        isHook: item.isHook, hookType: item.hookType, scopeId: item.scopeId,
        collection: item.collection, scopePath: item.scopePath, iterationLabel: item.iterationLabel,
      });
      const runItem = async (item: typeof items[number], i: number): Promise<void> => {
        const skipReason = skipTracker.shouldSkip(item);
        const itemAsks = askVarsInRequest(item.request);
        const missingAsks = itemAsks.length ? missingAskMessages(itemAsks, askAnswers) : [];
        const started = reportStart(item);
        const finish = async (result: RunRequestResult): Promise<void> => {
          resultsByIndex[i] = result;
          await reportEnd(started, result);
        };
        if (skipReason) return finish(preResult(item, 'failed', skipReason));
        if (missingAsks.length) return finish(preResult(item, 'skipped', `Ask variable(s) not provided: ${missingAsks.join(', ')}`));
        try {
          const colInput    = { ...item.collectionVars, ...runCollectionVars, ...resolveAskValues(itemAsks, askAnswers) };
          const folderInput = { ...(item.folderVars ?? {}), ...(item.folderId ? runFolderVars[item.folderId] ?? {} : {}) };
          const localInput  = { ...cliSeed(), ...runLocalVars, ...item.dataRow };
          const out: RunnerExecResult = await executeRunnerRequest({
            req: item.request,
            collectionVars: colInput,
            envVars: runEnvVars, globals: runGlobals, localVars: localInput,
            folderVars: folderInput, libraries: item.libraries, libraryRoot: wsDir,
            inheritedPreScripts: item.inheritedPreScripts,
            inheritedPostScripts: item.inheritedPostScripts,
            dispatcher, piiMaskPatterns: piiPatterns, tls: effectiveTls,
            onScriptOutput: (phase, lines, error) => reportScriptOutput(started.event.executionId, phase, lines, error),
            expectStatus: item.expectStatus, owaspTag: item.owaspTag,
          });
          trackCliOverrides(out, { col: colInput, env: runEnvVars, globals: runGlobals, folder: folderInput, local: localInput });
          runEnvVars = { ...runEnvVars, ...out.updatedEnvVars };
          runCollectionVars = { ...runCollectionVars, ...out.updatedCollectionVars };
          runGlobals = { ...runGlobals, ...out.updatedGlobals };
          runLocalVars = stripCliSeed({ ...runLocalVars, ...out.updatedLocalVars });
          if (item.folderId) runFolderVars[item.folderId] = { ...(runFolderVars[item.folderId] ?? {}), ...out.updatedFolderVars };
          const result = out.result;
          result.isHook = item.isHook; result.hookType = item.hookType; result.scopeId = item.scopeId;
          result.collection = item.collection; result.scopePath = item.scopePath; result.iterationLabel = item.iterationLabel;
          skipTracker.recordResult(item, result.status);
          await finish(result);
        } catch (e) {
          skipTracker.recordResult(item, 'error');
          await finish(preResult(item, 'error', e instanceof Error ? e.message : String(e)));
        }
      };
      await runPlanConcurrent(concurrency, items, it => Boolean(it.isHook), runItem);

      for (let i = 0; i < items.length; i++) {
        const result = resultsByIndex[i];
        if (!result) continue;
        const item = items[i];
        const scopeKey = (item.scopePath ?? []).join(' / ');
        if (scopeKey !== lastPrintedScope) { if (scopeKey) console.log(color(`    ${scopeKey}`, C.gray, C.bold)); lastPrintedScope = scopeKey; }
        printResult(result, verbose);
        allResults.push(result);
        summary.total++;
        if (result.status === 'passed') summary.passed++;
        else if (result.status === 'failed') summary.failed++;
        else if (result.status === 'skipped') summary.skipped++;
        else summary.errors++;
        if (bail && (result.status === 'failed' || result.status === 'error')) { console.log(color('\n  Bailing after first failure.', C.yellow)); bailed = true; break; }
      }
    }

    await reporters.emit('onCollectionEnd', { collectionId: col.id, name: col.name });
    console.log('');
    if (bailed) break;
  }

  summary.durationMs = Date.now() - totalStart;

  // Summary line
  const passStr  = color(`${summary.passed} passed`, C.green, C.bold);
  const failStr  = summary.failed > 0   ? color(` · ${summary.failed} failed`, C.red, C.bold) : '';
  const errStr   = summary.errors > 0   ? color(` · ${summary.errors} errors`, C.yellow, C.bold) : '';
  const skipStr  = summary.skipped > 0  ? color(` · ${summary.skipped} skipped`, C.gray, C.bold) : '';
  const totalStr = color(` · ${summary.total} total · ${summary.durationMs}ms`, C.gray);

  console.log(`  ${passStr}${failStr}${errStr}${skipStr}${totalStr}\n`);

  // Write report file if --output was given
  if (outputPath) {
    const meta = { workspace: wsPath, environment: env?.name ?? null, collection: firstColName, timestamp };
    const maskedResults = allResults.map(redactor.traffic);
    const report = outputFormat === 'junit' ? buildJUnitReport(maskedResults, summary, meta)
                 : outputFormat === 'html'  ? buildHtmlReport(maskedResults, summary, meta)
                 : outputFormat === 'sarif' ? buildSarifReport(maskedResults, summary, meta)
                 : buildJsonReport(maskedResults, summary, meta);
    await writeFile(resolve(outputPath), report, 'utf8');
    console.log(color(`  Report written: ${outputPath} (${outputFormat})\n`, C.gray));
  }

  await reporters.emit('onRunEnd', { endedAt: new Date().toISOString(), summary });

  exitWhenIdle(summary.failed + summary.errors > 0 ? 1 : 0);
}

main().catch(async err => {
  console.error(color(`Fatal: ${err.message}`, C.red));
  await activeReporters?.emit('onRunEnd', { endedAt: new Date().toISOString(), error: String(err.message) });
  exitWhenIdle(2);
});
