# Clawtask — Design Decisions

This document records all major decisions made during the initial build of Clawtask.

---

## 2026-10-09 — Explicit reassignment is durable admission

Automatic polling excludes tasks with any dispatch history. Keep this guard: a blocked task must not repeat without an explicit assignment change. Assignment POST, task/subtask PATCH, and assigned task/subtask creation now commit assignment and pending admission together through run-store. Adapter notification only wakes the durable queue.

A completed blocked run can resume when a human sets todo and reassigns the original agent. Use the latest non-empty human comment received since the last dispatch if it has not already been admitted. This carries the unblock override through the existing followup prompt rather than repeating the original block instruction. Keep the saved session key and ID. Repeated identical assignments and pending/active work do not create another dispatch.

Recovery and outcome_required records require operator recovery; assignment returns 409 and rolls back instead of clearing them. Work and original sessions owned by another agent cannot be replaced. A busy agent can retain a pending assignment for another task and dispatch it only after the current owner releases. No schema migration or gateway changes are needed. See [local evidence](docs/blocked-reassignment-evidence.md).

## 2026-10-09 — Durable run ownership and session lifecycle

Persist comment admission and dispatch identity before sending work. Initial dispatch and human followups use the same per-agent owner. Timeout and unknown acceptance retain that owner. Gateway dedupe is bounded and is not an indefinite exactly-once guarantee, so recovery waits for a saved run instead of replaying a submission.

Task done is not run completion. Cleanup checks the original session identity, gateway active state and durable pending work. Restore must succeed before reopening or dispatching. Archive and restore serialize per task; comments received during a patch remain queued. Missing or replaced identity requires recovery rather than session replacement.

Waits have a persisted six-observation budget and cleanup has a three-attempt budget. Exhaustion is visible in API recovery fields and logs. The application intentionally pauses uncertain business work instead of repeating it. These local locks assume one application process.

The September 10 blocked-task fix remains unchanged in meaning and now applies through all status mutation routes. The transport reconnect and Map-iteration faults are separate; they are not the historical blocked-loop diagnosis. See [verified gateway contract and recovery rules](docs/gateway-session-lifecycle.md).

## 2026-10-09 — Additive schema and operator-owned release

Startup creates `task_dispatches`, `task_sessions`, `task_approval_requests`, `task_run_end_observations`, and `task_approval_decisions` without altering historical task/comment/activity records. These tables persist recovery state, checkpoint proposals, exact terminal waits received by the adapter, and human decision receipts; an image downgrade does not honor that state. Save the previous image digest and a consistent database backup before deployment. Drain accepted runs and followups, or establish an explicit recovery hold, before rollback. Do not automatically restore the database.

Johnny owns the main push and deployment, then triggers harmless production tasks manually. The live test includes blocked → done → archived: blocked is an unfinished task, even when its run has ended. See README.md for the checklist. Local testing is not proof of Node 20 CI or the production container.

## 2026-10-09 — One agent comment path

Agent comments use the authenticated API. The gateway socket handles dispatch and run control, not comment storage. This removes the second comment writer and keeps author identity, activity records, and browser events on one path. Historical comments are unchanged.

## 2026-10-16 — Task runtime preferences use non-admin session authority

Persist independent nullable task model/thinking overrides; null means agent configuration, not a copied current default. Prepare and verify the original session before pending work can become submitting. Freeze the preference snapshot under task revision and assignment checks; edits during preparation retry safely, edits after submission apply to future dispatches only. Never reconfigure or replay an accepted/uncertain owner.

Before no-execution initial creation, persist an unresolved creation intent. Bind a verified create acknowledgment synchronously before any subsequent fallible Gateway step. Describe/patch/readback failure must not discard that identity; a restarted retry rejects a replacement under the same key. Unknown or incomplete acknowledgment leaves the intent unresolved and blocks automatic adoption/recreation. This conservative hold requires operator investigation, not a synthetic identity or a new reset path.

Keep existing run/lifecycle authentication intact. Runtime preference mutations use a bounded separate connection signing/requesting only operator.write and validating the granted non-admin scope. An admin model patch can persist configured defaults under modelSelectionScope=agent/global; a config pre-read is not an atomic safeguard. The narrow transport neither pairs/upgrades nor falls back to admin. Unsupported or unverifiable metadata retains pending work. See [contract, semantics and limits](docs/task-runtime.md).

## 2026-12-14 — Operator recovery releases ownership without replaying the original run

Three paths have distinct evidence requirements. Journal reconciliation releases an exhausted dispatch for a done task only on the operator's exact run-end attestation and a same-connection read of the original archived, explicitly idle session. In-place approval resume requires an exact final, non-yielded `agent.wait` receipt and verification of the original unarchived, explicitly idle session. Neither path retries the old run or declares a business outcome.

When the receipt is gone, a separate successor can take over only after the original session is manually archived and verified with the audited Gateway **2026.12.5** archive fence; the version pin is exact, not a minimum. The handoff commits original retirement and successor admission together. Both approval paths require all older pending human comment IDs in `skipCommentIds` (cap: 100); those dispatches become `operator_skipped_for_approval` without deleting comments. In-place approval keeps its FIFO position and provenance independently of preparation errors.

An exact replay by the original actor can read the committed audit without a live connection. A replay does not submit, wake the queue, or broadcast. New recovery requires the original live connection and commits before emitting `task.updated` (both tasks for handoff). See [the operator contracts and examples](docs/gateway-session-lifecycle.md#reconcile-an-exhausted-owner-after-a-verified-journal-event).

An exhausted dispatch on a detached Todo task can also be abandoned without a successor or a terminal receipt. Require the same verified manual archive fence as handoff and an exact list of never-submitted follow-ups. The transaction preserves the task and comments, records the operator decision, and releases the owner without replay. A retired task remains ineligible for agent reassignment. See [detached dispatch retirement](docs/gateway-session-lifecycle.md#retire-a-detached-dispatch-without-retrying-it).

## 2026-12-14 — Immutable, run-bound checkpoint proposals

Startup adds task_approval_requests without changing historical rows. First creation requires the current assigned agent, an open task, and an exact running dispatch/run joined to its saved agent and session key. The session must have a bound ID and no pending creation. A missing or blank lifecycle revision on a legacy dispatch fails closed; do not synthesize a revision. Pending or failed archival can outlive reopening an unarchived session, so cleanup state is not an admission check. The archive path still requires a done task, no pending or owned work, and an idle session.

The table allows one immutable proposal per dispatch. An identical retry by the still-assigned agent returns the original proposal even after the run ends; changing its run, action, scope, or checkpoint conflicts. Only first creation writes approval_proposed activity, in the same transaction, with only the request ID in its metadata. Retries and rejected requests write nothing. The activity event is published after commit. A proposal does not approve work, end a run, advance the queue, or release an agent slot. See [the API and lifecycle contract](docs/gateway-session-lifecycle.md#approval-checkpoint-proposals).

## 2026-12-14 — Checkpoint decisions use a separate operator secret

The normal UI bootstrap credential identifies ClawTask’s single configured human actor but is not independent proof of operator intent. Decisions additionally require a server-configured operator secret distinct from the UI token and all agent/external API keys. This is one operator authorization boundary, not per-user identity. Invalid configuration disables both the write endpoint and the decision controls.

`task_approval_decisions` is the authoritative audit record: one immutable receipt per request with the human actor, exact choice, and timestamp. No duplicate activity row or event is emitted; the issue panel reads the receipt directly. Recording a decision does not release ownership, advance the queue, or authorize a continuation in this release.

## Technology Choices

### SQLite via better-sqlite3
**Decision:** Use better-sqlite3 for synchronous SQLite access.
**Rationale:** Fastest in-process SQLite binding. Synchronous API simplifies Next.js API routes — no async/await overhead. WAL mode enabled for concurrent reads.

**Note:** better-sqlite3 requires native compilation. Tested on Node.js v25.9.0 (Darwin arm64). If you encounter build issues, run `npm rebuild better-sqlite3`.

### Next.js App Router
**Decision:** Use Next.js App Router with `src/app/` structure. Current dependency is Next.js 16.2.6.
**Rationale:** Co-locates API routes and pages. Built-in TypeScript support. SSR for initial page load. Excellent DX.

### SSE over WebSockets for realtime UI
**Decision:** UI uses Server-Sent Events (SSE); agent adapter uses WebSockets.
**Rationale:** SSE is simpler (HTTP, one-directional) for UI push. Nginx-compatible with `X-Accel-Buffering: no`. WebSockets are appropriate for bidirectional agent communication.

### In-process SSE state
**Decision:** SSE subscribers tracked as in-memory Set in `src/lib/sse.ts`.
**Rationale:** Single-instance, single-user deployment. No Redis/pub-sub needed. If multiple Next.js instances needed (unlikely), extract to a pub-sub layer.

### Single default human, token-based API access
**Decision:** One human user, seeded at startup. No interactive login. API actors use Bearer credentials; the UI bootstraps its configured human credential.
**Rationale:** Self-hosted, single-user tool on a trusted network. This is not a multi-user access-control boundary. This supersedes the original no-auth decision.

---

## Data Model Decisions

### Issue ID format
- Format: `<PREFIX>-<zero-padded-3-digit number>` e.g., `CWT-001`
- Counter persisted in the `config` table as `issueCounter`
- Monotonically increasing, never reused (counter only goes up, even after deletion)
- Default prefix: `CWT` (Clawtask)

### Subtasks share the tasks table
**Decision:** Subtasks are rows in the `tasks` table with `parentTaskId` set.
**Rationale:** Avoids schema duplication. Enforced at API layer: subtask creation/mutation routes enforce parent/child relationship.

### Tags as separate table with junction
**Decision:** Tags are a separate `tags` table with a `task_tags` junction.
**Rationale:** Tags can be reused, created inline, and queried globally. Avoids JSON blob storage.

### Activity log
**Decision:** Every state change writes to the `activity` table.
**Rationale:** Provides a full audit trail, feeds the Pulse view, and gives agents a feedback loop.

---

## API Design Decisions

### Agent auth via Bearer token
**Decision:** All API calls include `Authorization: Bearer <apiKey>`. Human/UI calls are unauthenticated.
**Rationale:** Agents operate programmatically. Humans operate in a private network. This keeps UI simple while giving agents verifiable identity.

### API key shown once
**Decision:** The plaintext API key is only returned at agent creation. After that, only the bcrypt hash is stored.
**Rationale:** Standard secret management practice. Key is shown once in the UI with a copy button.

### Response envelope
All responses:
```json
{ "ok": true, "data": { ... } }
{ "ok": false, "error": { "code": "SOME_CODE", "message": "Human-readable" } }
```

---

## UI Decisions

### Dark theme inspired by Linear.app
**Decision:** Dark background (#0A0A0B), subtle borders (#1E1E21), muted text, blue accent (#3B82F6).
**Rationale:** The `~/ai-software-factory` directory did not exist at build time, so the Linear.app-inspired fallback was used as specified.

### Client-side filtering for Mine/Recent tabs
**Decision:** Mine and Recent views fetch all tasks then filter client-side.
**Rationale:** The data set is small (single user), and filtering is cheap. Avoids custom DB queries for simple rules (mine = human assignee or unassigned + not done; recent = updated < 24h).

### Shared browser SSE connection
**Decision:** Views subscribe via `useSse()`. A document multiplexes its subscribers over a same-origin SharedWorker, which owns the `EventSource` independently of any individual tab. Without a working SharedWorker, the document uses one direct stream instead.
**Rationale:** One connection per component or per tab can exhaust Chromium’s per-origin HTTP/1.1 connection limit and leave issue navigations waiting. On reconnect, views use their existing refresh callbacks to recover missed updates. The service worker leaves both the event stream and SharedWorker script to the browser.

### Task drawer as side panel (not modal)
**Decision:** Task detail opens as a right side drawer with backdrop, not a full modal.
**Rationale:** Preserves context (list remains visible behind backdrop). Standard pattern in Linear, Jira, GitHub.

### Merged comment + activity timeline
**Decision:** Comments and activity entries are merged and sorted by `createdAt` in the task drawer.
**Rationale:** Spec requires "Unified comment + activity timeline — oldest at top, newest at bottom."

---

## OpenClaw Adapter Decisions

### Singleton service, in-process
**Decision:** `AdapterService` is a singleton initialized on first use.
**Rationale:** Spec requires "Runs in-process as a singleton service." No child processes, no external daemon.

### One session per agent
**Decision:** Session key format: `agent:<openclawAgentId>:clawtask`
**Rationale:** Matches spec. Provides stable routing when OpenClaw resumes sessions.

### Task queue via DB polling
**Decision:** When an agent completes a task, the adapter queries the DB for the next queued task (ordered by priority then creation time).
**Rationale:** DB is the source of truth. No in-memory queue to lose on restart.

### Probe on demand, not at startup for pending agents
**Decision:** Agents with `probeStatus = pending` are not auto-connected at startup. Only `ok` agents get persistent WS connections.
**Rationale:** Prevents startup noise from newly registered but unconfigured agents. Users must explicitly probe from the Settings UI.

---

## File & Storage Decisions

### DB at `~/.clawtask/clawtask.db`
**Decision:** SQLite database stored in the user's home directory under `.clawtask/`.
**Rationale:** Spec requirement. Isolated from project directory, survives `rm -rf` on the project folder.

### Schema auto-applied on first DB connection
**Decision:** `getDb()` reads `schema.sql` and applies it idempotently on first connection.
**Rationale:** No separate migration runner needed for single-user installs. `CREATE TABLE IF NOT EXISTS` is safe to re-run.

---

## What Was Not Built / Scope Notes

- **Multi-tenancy:** Explicitly out of scope.
- **Email/external notifications:** Explicitly out of scope.
- **Authentication UI:** Not needed (no auth by design).
- **Pagination UI:** API supports pagination (`page`, `limit`). UI currently loads up to 100 tasks per view. Pagination controls are a future enhancement.
- **Inline tag creation in task form:** Not yet implemented — type name + enter in the create modal is planned but not built yet. This is in scope.

## 2026-10-16 — Ordinary key rotation requires an idle durable queue

Use the existing authenticated human actor only (401 for missing/invalid credentials; 403 for agent/external actors). The trusted-network human bootstrap remains unchanged. No emergency revocation or credential handoff is introduced.

Hash outside SQLite. Then a synchronous IMMEDIATE transaction checks existence, compares the original bcrypt hash as a credential version, checks every non-completed dispatch for the agent, and updates plaintext/hash together with a CAS predicate and affected-row check. The SQLite write lock serializes this boundary with assignment/followup admission, automatic admission and pending-to-submitting transitions. A durable pending row already blocks rotation while describe/restore or submission is in flight. No owner, outcome, session or work is cleared or replayed.

Pending, submitting, running, recovery and outcome_required all return 409 AGENT_BUSY, including queued work behind another task. Completed history and idle archived sessions do not block. Assignments admitted after rotation read the replacement for their prompt; admission before commit makes rotation fail. Undispatched legacy assignments have no delivered prompt and read the new key on later admission.

Overlapping rotations that read the same version yield at most one success; the loser receives 409 KEY_CONFLICT, with no replacement. Independently initiated rotation after a completed rotation can succeed and intentionally revoke that earlier key. A successful response guarantees a committed usable key at its linearization point, not immunity to subsequent explicit rotation/deletion. Clients must refresh and explicitly retry after a conflict; do not auto-retry. Deletion during hashing yields 404. SQLite failure never returns success. The adapter's existing plaintext local storage contract is unchanged; list/detail mask it, the hash is omitted, and rotation emits neither secrets nor activity/SSE/log output.

## 2026-10-16 — Issue detail has one explicit scroll owner

Keep the description/editor, tabs and normal-flow timeline in one bounded center region. Do not cap the description or introduce a nested vertical timeline scroll trap. Navigation and properties stay outside. The reply form is sticky when space permits and joins normal flow in short content regions. Mobile navigation participates in layout and the shell tracks visualViewport height for keyboard resize.

Scroll only the content ref: initial loads stay at the top, explicit jump/successful send may go to latest, and new comment IDs follow only if the reader was already within 80px of the bottom. Edits, duplicate events and activity refresh do not initiate scrolling. See [the contract and browser harness](docs/issue-detail-scroll.md) for scope and verification boundaries.

## 2026-10-21 — Conservative supported runtime readback (B1)

Use the audited authenticated .5 hello/method contract plus actual full session evidence, not protocol/version alone. Thinking is resolved from describe thinkingLevel ?? thinkingDefault with canonical model/native runtime and supported-level proof; catalog-dependent receipt thinking is optional but must agree if supplied. Require equal nonempty prepatch, receipt and postpatch lifecycle revisions and send the verified revision to backend admission. .3/.4 and revisionless rows fail closed; .4 receipt-only/null-CAS compatibility (B2) is not implemented. Share the existing status/boolean activity interpretation rather than requiring a legacy boolean from a full status row. Preserve durable creation handoff, pending/uncertain ownership and independent dynamic defaults. Do not replace dynamic defaults with resolved-thinking snapshots. See docs/task-runtime.md for immutable source evidence and explicit live-validation limits.


## 2026-10-28 — Qualified Gateway baseline and legacy holds

Require the .5 semantic baseline rather than maintaining an obsolete .4 receipt-only/null-CAS path. Qualify exact .5 and .8 releases from immutable source audit; never infer support for .6/.7 or later/custom releases from a numeric minimum or method names. Retain full row/receipt proof, separately signed non-admin session mutation and backend identity/revision admission constraints. The .8 audit and rollout procedure are in docs/runtime-gateway-rollout.md; signed fake-socket coverage is not live-provider acceptance.

An additive upgrade is not a legacy revision migration. Revisionless bound sessions remain held on the same identity/dispatch with zero runtime patches/submissions, preserving accepted ownership and counters across reopen/restart. No synthetic revision, replacement, historical sweep or reset API is introduced. If a supported same-identity recovery cannot be separately authorized and proved, the hold stays unresolved. Deployment and live acceptance are separately owner-controlled; no Gateway/default/permission change follows automatically from this compatibility policy.

## 2026-10-28 — Compact property menus escape scroll clips

Render status/priority ChipSelect menus in an anchored, viewport-bounded body portal rather than increasing z-index inside the horizontal mobile metadata scroller. CSS overflow axis coupling clips the absolute menu regardless of stacking order. Preserve the metadata scroller and single issue content owner. Dismiss on ancestor/viewport movement instead of keeping a potentially detached overlay; local option scrolling remains available on short viewports. This does not convert create-task typeahead menus or unrelated pickers. See [root cause and regression checks](docs/issue-chip-dropdown.md).

## 2026-11-08 — Qualify OpenClaw releases at or above 2026.10.5

The Gateway moved to 2026.11.1 on 2026-11-06. The exact-release allowlist did not include it, so every new dispatch stayed pending with runtime_preparation_failed and zero agent submissions. Replace the per-release allowlist with a range: every plain YYYY.M.P release at or above 2026.10.5, the minimum semantic baseline. The immutable source audits at .5, .8 and 2026.11.1 show no change in the audited semantics (docs/runtime-gateway-rollout.md). Releases .6/.7 were not audited separately and are covered by the same proofs. Releases below .5 and prerelease/custom labels stay unqualified. Row, receipt, revision and thinking proofs are unchanged and still fail closed on a later incompatible release. The range avoids a code change on every Gateway update. Deployment and live acceptance remain owner-controlled.
