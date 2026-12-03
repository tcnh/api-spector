# Custom Reporters

A custom reporter receives the results of `api-spector run` and `api-spector flow run` **while the run is in progress**, for example to stream them to a test management or dashboard tool.

## Using a reporter

```bash
api-spector run --workspace ./project.spector \
  --reporter my-reporter-package \
  --reporter-option "project=shop"

api-spector flow run checkout --workspace ./project.spector --reporter ./reporters/console.js
```

| Option | Description |
|---|---|
| `--reporter <module>` | Package name or path to a JavaScript file (repeatable). Resolved from the workspace folder, then the current folder. |
| `--reporter-option "key=value"` | Option handed to the reporters (repeatable, shared by all of them) |

Reporters can only be named on the command line. A workspace file can never cause code to be loaded.

## Writing a reporter

The default export is a factory that returns an object with any of the hooks below. It may be async.

```js
// reporters/console.js
module.exports = ({ options }) => ({
  onRequestEnd({ name, result }) {
    console.log(`${options.prefix ?? ''} ${name}: ${result.status}`);
  },
  async onRunEnd({ summary, error }) {
    // flush buffers, close connections: the process exits after this resolves
  },
});
```

The factory receives:

| Field | Description |
|---|---|
| `apiVersion` | Version of the reporter contract, currently `1` |
| `apiSpectorVersion` | Version of API Spector |
| `workspaceDir` | Folder of the workspace being run |
| `options` | The `--reporter-option` values |

## Hooks

| Hook | Command | Called |
|---|---|---|
| `onRunStart` | both | Once, before anything is executed. `type` is `collection` or `flow` |
| `onCollectionStart` / `onCollectionEnd` | `run` | Around each collection |
| `onRequestStart` / `onRequestEnd` | `run` | Around each request, including hooks, data iterations and skipped requests. The end event carries the `result` |
| `onBlockStart` / `onBlockEnd` | `flow run` | Around each flow block. The end event carries the `block` record |
| `onScriptOutput` | both | When a script logs or fails |
| `onRunEnd` | both | Last. Has a `summary`, or an `error` when the run was aborted |

Match start and end events on `executionId`: request ids repeat across data iterations, and with `--concurrency` several requests are open at once.

Details of every event are in [`src/shared/types/reporter.ts`](https://github.com/testsmith-io/api-spector/blob/main/src/shared/types/reporter.ts).

## Behaviour

- Hooks are called one at a time, in order, and awaited. A slow hook slows the run, so buffer network traffic and flush it in `onRunEnd`.
- A hook that throws is logged as a warning. It never changes the result or exit code of the run.
- A reporter that cannot be loaded stops the run with exit code `2`.
- Data is masked the same way as in written reports: secret environment variables and the workspace PII patterns. In addition, URLs, error messages, assertion messages and script output are redacted. Values that are neither declared secret nor matched by a PII pattern are passed on as they are.
