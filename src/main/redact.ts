// Copyright (c) 2024-2026 Testsmith.io
// SPDX-License-Identifier: MIT

/** Redaction of run results before they leave the runner: written reports and
 *  custom reporters. */

import type { Environment, RunRequestResult, TestResult } from '../shared/types';
import type { FlowBlockRunRecord } from '../shared/flow-engine';
import { maskHeaders, maskPii } from './request-exec';

/** Mirrors the defaults of WorkspaceSettingsModal so an unconfigured workspace
 *  still masks. */
export const DEFAULT_PII_PATTERNS = ['authorization', 'password', 'token', 'secret', 'api-key', 'x-api-key'];

const MASKED = '[REDACTED]';
const TRUNCATION_MARKER = /\n… \[truncated \d+ more chars\]$/;

/** Resolved values of the environment's secret variables. */
export function secretValues(env: Environment | null | undefined, resolved: Record<string, string>): string[] {
  return (env?.variables ?? [])
    .filter(v => (v.secret || v.secretRef) && v.enabled)
    .map(v => resolved[v.key])
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
}

export function createRedactor(secrets: string[], piiPatterns: string[]) {
  const text = (s: string): string => {
    let out = s;
    for (const secret of secrets) out = out.split(secret).join('***');
    return out;
  };
  const optional = (s: string | undefined): string | undefined => (s == null ? s : text(s));
  const isSensitive = (key: string): boolean =>
    piiPatterns.some(p => key.toLowerCase().includes(p.toLowerCase()));

  const headers = (h: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(maskHeaders(h, piiPatterns)).map(([k, v]) => [k, text(v)]));

  const body = (s: string): string => {
    // A clipped JSON body no longer parses, so its fields cannot be masked.
    if (piiPatterns.length && TRUNCATION_MARKER.test(s) && /^\s*[[{]/.test(s)) {
      return '[body withheld: truncated, cannot be masked]';
    }
    return text(maskPii(s, piiPatterns));
  };

  /** Masks credentials and sensitive query parameters, then secret values. Works
   *  on templates too, so it avoids URL parsing. */
  const url = (s: string): string => text(
    s.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]+@/i, `$1${MASKED}@`)
      .replace(/([?&])([^=&#]+)=([^&#]*)/g, (match, sep: string, key: string) =>
        isSensitive(key) ? `${sep}${key}=${MASKED}` : match),
  );

  const tests = (results: TestResult[] | undefined): TestResult[] | undefined =>
    results?.map(t => ({ ...t, name: text(t.name), error: optional(t.error) }));

  /** The redaction applied to written reports: sent and received traffic. */
  const traffic = (r: RunRequestResult): RunRequestResult => ({
    ...r,
    sentRequest: r.sentRequest ? {
      headers: headers(r.sentRequest.headers),
      body: r.sentRequest.body != null ? body(r.sentRequest.body) : undefined,
    } : undefined,
    receivedResponse: r.receivedResponse ? {
      ...r.receivedResponse,
      headers: maskHeaders(r.receivedResponse.headers, piiPatterns),
      body: body(r.receivedResponse.body),
    } : undefined,
  });

  /** Stricter than `traffic`: every free-text field is redacted as well. */
  const forReporter = (r: RunRequestResult): RunRequestResult => {
    const masked = traffic(r);
    return {
      ...masked,
      resolvedUrl: url(r.resolvedUrl),
      error: optional(r.error),
      preScriptError: optional(r.preScriptError),
      postScriptError: optional(r.postScriptError),
      testResults: tests(r.testResults),
      consoleOutput: r.consoleOutput?.map(text),
      receivedResponse: masked.receivedResponse
        ? { ...masked.receivedResponse, headers: headers(masked.receivedResponse.headers) }
        : undefined,
    };
  };

  const value = (v: unknown): unknown => {
    if (v == null) return v;
    if (typeof v === 'string') return body(v);
    const json = body(JSON.stringify(v) ?? String(v));
    try { return JSON.parse(json); } catch { return json; }
  };

  const block = (b: FlowBlockRunRecord): FlowBlockRunRecord => ({
    ...b,
    resolvedUrl: b.resolvedUrl != null ? url(b.resolvedUrl) : undefined,
    error: optional(b.error),
    message: b.message != null ? body(b.message) : undefined,
    display: value(b.display),
    testResults: tests(b.testResults),
    http: b.http ? {
      ...b.http,
      reqHeaders: b.http.reqHeaders && headers(b.http.reqHeaders),
      reqBody: b.http.reqBody != null ? body(b.http.reqBody) : undefined,
      resHeaders: b.http.resHeaders && headers(b.http.resHeaders),
      resBody: b.http.resBody != null ? body(b.http.resBody) : undefined,
    } : undefined,
  });

  return { text, url, traffic, forReporter, block };
}

export type Redactor = ReturnType<typeof createRedactor>;
