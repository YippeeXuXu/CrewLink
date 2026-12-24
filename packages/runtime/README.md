# M1-A runtime

This module runs in the trusted main process on Node 24+ with Pi 1.8.0. Do not expose its service instances, provider bindings, raw ledgers, or `getApiKey` closures through IPC. Authenticate transport callers before constructing `ActorContext`; the contract validates identity shape, not a peer's signature.

```js
const runtime = createCrewLinkRuntime({ dataDir, secretService, docWorkerHost, streamFn });
runtime.initialize(authenticatedOwner); // Explicit actor; creates the company and 默认管家 once.
const unsubscribe = runtime.engine.subscribe(authenticatedActor, event => sendToThisActor(event));
const { runId, completion } = runtime.engine.startRun({ projectId, employeeId, text, triggerMessageId }, authenticatedActor);
await completion;
unsubscribe();
await runtime.close();
```

`streamFn` is optional. Without it, the runtime invokes Pi's real OpenAI completions or Anthropic messages adapter. Each actual fetch starts a durable usage attempt, including retries. Missing token reports remain null. The injected-stream tests use one synthetic request attempt per stream invocation; the adapter test additionally exercises two actual adapter fetch invocations (503 then SSE success) with a deterministic local fetch implementation.

Only `local-owner` may edit employees/tools, projects, membership, grants, approve requests, publish scoped messages, or confirm original replacement. File reads/deliveries re-resolve authority inside the shared `ProjectFileAuthSerializer`; project-grant changes and approval revocations use that same instance. `approve_once` is consumed once; `approve_project` applies only to the same requester, project, and operation. A grant does not expand the requester's project capabilities.

History and recall pass `filterVisibleItems` before prompt construction. Responses and handoff triggers inherit the intersection of source audiences. `publishScopedMessage` creates a separate public copy and leaves the restricted source intact. Streams check each recipient's current file grant. Handoffs preserve the original actor and capability ceiling.

In project groups, user mentions can assign work. Employee mentions alone never start a run. [Formal delegation](delegation.mjs) uses `delegate_work`, `ask_back`, `answer_work` and `cancel_work`. Results return to the employee who made the assignment. Reviewers can write separate reports under their own permissions and the project ceiling. Internal formal delegations retain effective host access. External and companion requests cannot inherit it. A revised file can go back to the same reviewer. The legacy handoff count setting has been retired. Returning revised work does not consume a fixed allowance.

`SqliteRunLedger` stores tool dispatches in its separate tool-call table. The runtime emits `tool_dispatched` as an event. Startup reconciles pending delegations against saved runs and messages. It can deliver an unstarted assignment or return an existing result. An uncertain write requires verification before retry. `createManualRetryAttempt` requires an explicit owner and records a new run/attempt linked to its parent without executing the original prompt.

File I/O runs in a dedicated Node process. POSIX uses a pinned working directory and `O_NOFOLLOW`. Windows checks canonical drive paths at each descent, rejects redirects and verifies opened file identities. New deliveries use exclusive creation. Interrupted commits retain their upload reservation. Original replacement writes the verified file descriptor in place and keeps the delivery as a recovery copy.

`listProjectFiles` returns an array by default. Pass `withMetadata: true` for `{ files, truncated, skipped }`. A scan skips unreadable children and returns partial results at 25,000 entries or the worker's time or output budget. Opening the project folder checks only its root.

## Document host integration

Owner imports preserve original bytes. Project files are parsed on demand and chat attachments are parsed after storage. The isolated `DocWorkerHost` enforces page, time and memory limits. A failed extraction leaves the original available. Generated Office/PDF deliveries and replacements still require successful format validation before a write.

[DeliveryStore](delivery-store.mjs) resolves the selected version for native opening and quoted revisions. The [desktop routes](../../electron/delivery-routes.mjs) check access, open matching originals or authorized copies, and keep existing comments tied to their version. Startup removes only the retired overview database and its sidecar files from the current workspace. [Profile backups](profile-snapshot.mjs) omit the overview and ignore its legacy records on restore.

Builtin templates currently contain job/persona templates, not named industry bundles. `applyTemplate(key, actor, overrides)` uses the existing agent-template keys verbatim.

## Validation

Run `node --test tests/m1-runtime-security.test.mjs tests/m1-file-gateway.test.mjs && node scripts/check-imports.mjs`.

`review-r1.md` and `review-r2.md` retain the independent review's actual failures. Regression tests cover the repaired source-audience, handoff-trigger, and final-syscall directory-substitution cases. See `review-r3.md` for the final independent-review availability limit.
