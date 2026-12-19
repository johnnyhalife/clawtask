# Gateway session lifecycle and recovery

Contract inspected from the installed OpenClaw 2026.9.9 distribution on 2026-10-09. Fake-gateway tests are not real-gateway proof. Step 8 remains required.

## Approval checkpoint proposals

This API records what an agent wants a human to review. A proposal is **not** an approval, a Gateway terminal receipt, a reservation, or a dispatch. Recording a proposal does not change comment admission, release the agent slot, or continue a run. Do not treat an ordinary comment as approval of a proposal.

An assigned agent can POST to /api/v1/tasks/:id/approval-requests (UUID or issue ID). Read the current dispatch ID and run ID from the task detail API. First creation requires the exact running dispatch and run for the current assignee on a todo or in-progress task. That dispatch must have a nonempty lifecycle revision and match a saved session with a bound ID and no pending creation. Pending or failed archival does not prevent a valid running dispatch on a reopened task from proposing. This does not change the archive or restore checks. Use the agent token, a retained Git branch or tag ref, and a full lowercase Git commit hash. State and session identity are assigned by the server; OID and ref syntax are validated, but their existence and repository binding are not proven by registration.

```sh
curl --fail-with-body -X POST "$CLAWTASK_URL/api/v1/tasks/$TASK_ID/approval-requests" -H "Authorization: Bearer $CLAWTASK_API_KEY" -H 'Content-Type: application/json' -d '{"dispatchId":"example-dispatch","runId":"example-run","action":"Publish reviewed commit","scope":"Only the specified review branch, if its remote head is unchanged","checkpoint":{"kind":"git","ref":"refs/heads/reviewed","commit":"1111111111111111111111111111111111111111"}}'
```

A new proposal returns 201 and state proposed. It records one approval_proposed activity row in the same transaction, with only the request ID in the activity metadata. Repeating identical content for the same dispatch while still assigned returns the original proposal (200) without another activity row, even if the run has since ended. An attempt to change action, scope, checkpoint, or run identity conflicts (409); an unknown, pending, stale or unbound dispatch cannot create a proposal. Rejected requests write no proposal or audit row. Malformed input returns 400, missing/invalid auth returns 401, and actors without the required role or assignment get 403. GET returns all task proposals to an authenticated human and only the current assignee's own proposals to that agent. After reassignment the former assignee gets 403; the new assignee cannot read the former assignee's proposals. Do not include credentials or private payloads in the proposal text.

Startup creates task_approval_requests if missing without reinterpreting or replaying existing dispatches. On downgrade the old application ignores the new table; keep it with the DB and still follow the normal recovery/rollback procedure. Legacy runs that do not have a recorded lifecycle revision cannot create a new proposal via this endpoint. Operator run recovery rules remain unchanged.

### Recording a human decision

In issue detail on desktop or mobile, open **Approval requests**, review the action, scope, full ref and commit, then select **Approve** or **Reject** and confirm with the operator approval token. The panel reads on open or refresh; it does not infer approval from the issue chat. A decision is a durable record of what the operator selected, not authorization to perform any action in this release. No Gateway RPC, run submission, queue change, task transition, comment, or slot release is caused by this endpoint.

```bash
curl --fail-with-body -X POST "$CLAWTASK_URL/api/v1/tasks/$TASK_ID/approval-requests/$REQUEST_ID/decision" \
  -H "Authorization: Bearer $CLAWTASK_UI_TOKEN" -H 'Content-Type: application/json' \
  -H "X-ClawTask-Approval-Token: $CLAWTASK_APPROVAL_TOKEN" \
  -d '{"decision":"approved"}'
```

The body must contain only `decision` (`approved` or `rejected`). The server derives the actor from the existing human UI-token authority; this does not introduce per-user credentials. The normal UI credential is available through the private-network bootstrap route, so decisions additionally require the separate, operator-held `CLAWTASK_APPROVAL_TOKEN` in the `X-ClawTask-Approval-Token` header. The UI clears it after submission and does not store it. The secret must not match the UI token or any stored agent or external API key. Missing or unsafe server configuration returns 503 and sets `decisionAvailable` to false; an absent or invalid supplied operator token returns 403. See the [deployment instructions](../DEPLOY.md#enabling-checkpoint-decisions). A new receipt returns 201 with `requestId`, `actorId`, `decision` and `createdAt`. The same human and choice get the same receipt (200), even if the task has since closed. An attempted reversal, conflicting actor, or stale undecided request returns 409. Unknown request or a request belonging to a different task returns 404, malformed input 400, missing/invalid auth 401, and agent/external credentials 403. The GET listing retains `state: proposed` for the immutable proposal and adds `decisionAvailable` and, after a decision, a separate `decision` receipt. After an uncertain POST, read the specific request from GET before retrying.

First decisions require an assigned Todo or In Progress task, the original dispatch and saved session ID/key/revision, no pending session creation, and no later dispatch for the task (even queued). Blocking clears assignment and prevents a first decision. Pending archive cleanup alone does not disqualify a reopened task. An open task can still accept the decision after its original run closes, if these local bindings remain exact. This does not establish that the Gateway session or Git artifact still exists. Safe continuation must independently verify the terminal run receipt, the session revision and checkpoint artifact before it may dispatch; it is out of scope here.

Startup adds `task_approval_decisions` if missing and requires no data backfill. Existing proposals are undecided; old application versions ignore the new table. Keep it in backups. For local verification, run `npm test` and `npm run build && npm run test:browser`.

## Verified requests and responses

- sessions.describe params: {key, agentId?}; includeDerivedTitles/includeLastMessage are optional. Response is {session:null} when missing, otherwise {session:{sessionId, archived, hasActiveRun, activeRunIds?, status, ...}}. activeRunIds may be omitted. Activity evidence is validated as described below; missing hasActiveRun alone is not proof of idle.
- sessions.patch accepts {key, agentId?, expectedSessionId?, archived:boolean}. expectedLifecycleRevision is also supported. Confirmed result is {ok:true, key, entry:{sessionId, archivedAt?, ...}}. Archived state is entry.archivedAt present. Identity is checked at commit and archive drains reject remaining authoritative work.
- agent accepts expectedExistingSessionId and expectedExistingSessionLifecycleRevision. Preflight requires client mode backend for these fields (Clawtask already uses backend). Its existing-session constraint rejects a missing or replaced entry before input admission. The adapter sends expectedExistingSessionId whenever it has recorded original identity, including restored followups.
- agent runId equals its supplied idempotencyKey (agent-request-preflight-RvlrwpA6.mjs:105). Accepted replies contain runId/status. The adapter never substitutes another run ID.
- agent.wait accepts {runId, timeoutMs}. Queue admission returns status:pending, timeoutPhase:queue, providerStarted:false. Observation timeout returns status:timeout. Snapshots can include endedAt, yielded, stopReason, pendingError, terminalReceipt and terminalReply. Timeout alone does not prove work ended.
- context.dedupe uses agent:<idempotencyKey>. Normal TTL is 300000 ms; maximum is 1000 entries. Active controller and future-expiry accepted entries are exempt; other entries are subject to TTL and oldest-entry eviction. This is not durable indefinite exactly-once delivery across gateway restart. Unknown submissions are never replayed.

Inspected installed dist files:

- sessions-Bw59kgfQ.mjs:2761 (describe schema)
- src-D2gvuSyP.mjs:2060–2146 (patch schema), :2933–2942 (agent identity schema), :3019–3022 (wait bounds)
- agent-request-preflight-RvlrwpA6.mjs:39, :88–96; session-delivery-queue-storage-o0JaOuSl.mjs:20–49 (backend identity constraint)
- sessions-read-DE2RieYZ.mjs:227–270 (describe handler)
- session-list-read-result-D0B9ahvS.mjs:162–176; session-row-prepared-read-Db5hRJag.mjs:538–542 (active projection)
- session-active-runs-DvEWGMwn.mjs (queued/live projection)
- sessions-mutations-HKY8Ix4B.mjs:217–340 and :503 (archive identity guards)
- agent-XuZuntjH.mjs:86–116; agent-turn-service-W_0N3NA0.mjs:4428–4492 (wait handler)
- server-maintenance-23cHNzIq.mjs:268–295; server-constants-BH_EolwD.mjs:10–11 (retention)


## Durable local wait observations

An exact, non-yielded `agent.wait` result with status `ok`/`error` and valid timestamps is saved in `task_run_end_observations` in the same transaction as ownership release. `endedAt` must be a positive safe integer; an omitted or JSON `null` `startedAt` is stored as SQL `NULL`. A supplied start must be a positive safe integer no later than `endedAt`. The record binds the dispatch, run, agent and the saved session, including the dispatch's saved lifecycle revision. Nonblank revisions are preserved exactly; missing, empty, or whitespace-only revisions are stored as SQL `NULL`. It stores no prompt, reply, raw error, or token. It records what this adapter received, not a new Gateway receipt or independent proof that a lost response was terminal. Open tasks with no task outcome remain open, with dispatch outcome_required as before.

Malformed, pending, yielded and timeout results retain ownership. An `agent.wait` result for the saved run with `stopReason: "restart"` retains ownership, even with terminal-looking status and timestamps: the Gateway may still resume the interrupted work. The adapter records `wait_restart_observed`, charges only that attempt for the restart response, and stops waiting for that run in the current pump. It does not insert a run-end observation or dispatch queued work. The adapter reports terminal_identity_unverified if it cannot bind the saved task/agent/session, or wait_observation_store_failed if the transaction fails; review the precise run and local SQLite health. Do not insert evidence manually or replay an uncertain run. Existing wait budgets and operator procedures remain in effect. Startup creates `task_dispatches`, `task_sessions`, and `task_run_end_observations` if missing, without backfilling historical run-end observations; an older app ignores the observation table on downgrade, and normal drain/backup rules still apply.

Source check, OpenClaw 2026.12.5: agent-wait-CJt5_V7G.mjs can consult a restored completion projection only under specific conditions; session-row-projection-DIdWwUDR.mjs binds it to the saved last run and a matching transcript key. This is not a per-run historical ledger and is not sufficient when the exact run is no longer the last one. A durable Gateway-side lookup or replay with exact run/session identity and no-resume evidence is still needed for CWT-863. [OpenClaw PR #145117](https://github.com/openclaw/openclaw/pull/145117) is an upstream candidate, not a supported contract: verify its shipped version, exact identity, retention and no-resume semantics before using it for release or continuation. This is a source observation, not a live restart verification.

## Activity evidence compatibility

Status-only support was rechecked against OpenClaw 2026.10.3 on 2026-10-16 (installed distribution source, not a live Gateway experiment):

- `queued` and `running` are busy, never eligible for archive, restore, reopening or submission.
- Exactly `done`, `failed`, `interrupted`, `killed` and `timeout` are accepted terminal status-only values. These establish session activity only, not completion of a saved dispatch. In particular, session status timeout does not release durable ownership; agent.wait timeout remains uncertain as documented below.
- No other idle name is inferred. Unknown, future, empty, null, wrong-typed or absent activity evidence fails closed before identity binding or lifecycle mutation. A new Gateway status requires an explicit compatibility update.
- Legacy boolean-only hasActiveRun remains supported: true is busy, false is idle. Undefined fields count as omitted. A present malformed boolean or status is rejected even if the other field is valid.
- When both fields are supplied, both must be valid and agree on activity. Neither silently overrides a conflict. The supported Gateway projection replaces stale status with queued/running when active; contradictory fields therefore cannot authorize lifecycle actions.

Source evidence: sessions-read-DTN-THv_.mjs:327–365 presents sessions.describe through the session-row projection; session-row-prepared-read's projectGatewaySessionActiveRun returns active?.active and, when active, active.status or running; session-active-runs computes queued/running activity. types-BZlUzQZy.mjs:4–5 defines isTerminalSessionStatus with the five terminal values above. This is session status vocabulary, not the separate agent.wait result vocabulary.

Invalid evidence retains done status, cleanupPending and its bounded retry/error state, or the pending human comment/dispatch. It does not reset cleanup counters, clear owners, replace original sessionKey/sessionId, or resubmit uncertain work. Restore is checked again after patch confirmation before task reopening or agent submission. Recovery remains an explicit operator boundary, not an automatic bypass.

## Runtime preferences

[Task runtime defaults and overrides](task-runtime.md) adds verified, non-admin session preparation before pending work can become submitting. Both Default fields explicitly clear prior task-session overrides. Accepted/uncertain ownership is never reconfigured or resubmitted on reconnect. Existing lifecycle recovery rules below remain in force.

## Durable ownership

The comments API writes a human comment and its pending dispatch in one SQLite transaction. The dispatch ID is saved before submission and is the gateway idempotency key. Initial work and followups use one per-agent owner and completion path. FIFO comment admission order uses an increasing database sequence. An agent cannot dispatch another task while an accepted or uncertain attempt owns it.

Explicit agent assignment on todo/in_progress also saves admission in the assignment transaction. Assignment POST, task/subtask PATCH and assigned creation share run-store. After a completed blocked run, a human can comment while unassigned, set todo, then explicitly reassign the original agent. The latest unused non-empty human comment since the last dispatch becomes the continuation. Without a new comment, session identity checks still apply. Repeated identical assignments and pending/active attempts create no duplicate. Recovery/outcome_required or another agent's owner/session return 409 ASSIGNMENT_CONFLICT and roll back assignment. Assignment POST rejects tasks that remain blocked. Status-only changes never admit a retry; automatic polling still excludes every task with dispatch history.

A submission with a lost acknowledgement remains owned. Recovery only waits for its saved run ID. It never sends another agent request for that attempt. Restart recovers pending comments, owned runs, and explicitly tracked cleanup. It does not scan and archive historical done tasks.

Each pump performs at most three waits of 300000 ms. Each persisted attempt permits at most six waits in total. Pending, yielded, timeout, unknown results and transport failures keep ownership. Exhaustion is explicit recovery, not permission to repeat work. Terminal ok/error requires the matching run ID, endedAt and no yielded flag. A terminal run without done/blocked/archived task outcome is recorded as outcome_required and is not repeated.

Task GET/list responses include additive dispatch and sessionCleanup fields. These show retained work and failure codes without prompt or credential content. Logs contain task ID, run ID, event and fixed failure code only.

## Session lifecycle

Task done and gateway session archived are separate states. Done during an owned run does not archive. Idle done schedules a check through the same helper used by status POST, task PATCH and subtask PATCH. Blocked clears both assignee fields through all three routes and never dispatches. The initial work query selects only todo and in_progress.

Archive checks serialize with restore per task, check task status, pending dispatches and gateway hasActiveRun. Admission remains a synchronous durable database transaction: a comment received during a patch is retained, then restored before submission. A queue wake during an existing pump is remembered.

Archive uses the observed original sessionId as expectedSessionId. Restore must confirm ok, matching entry.sessionId and absent entry.archivedAt, then confirm describe is not archived or active before reopening the task. Missing, changed or unobserved original identity is recovery, never replacement creation. Patch failures retain pending comments or done status. Archive failures permit at most three checks; restart does not reset the counter. A successful restore resets the cleanup budget for that new cycle.

## Manual recovery boundary

Inspect dispatch.state/errorCode and sessionCleanup before intervention. Verify the saved run ID and original session identity with the gateway. An exhausted or uncertain run is intentionally held; no API for automatic resubmission is provided. Do not clear an owner or reset its counters merely because the task says done or describe says idle. The gateway may no longer retain a terminal observation. An operator recovery decision must first establish what was accepted and whether that work ended. This favors paused work over repeated business actions.

The lifecycle regression `lost terminal reply across restart holds the owner, early approval and other queued work` runs against temporary SQLite and a scripted Gateway. It persists a fake completion, drops its reply, then reopens the same ClawTask database and returns only wait timeouts. The stored decision, ordinary follow-up, and next task survive without new submissions or fabricated run-end evidence. The adjacent observed-result test covers the separate `outcome_required` path. This is a regression for the current fail-closed behavior, not evidence of durable receipt retrieval on a real Gateway.

### Reconcile an exhausted owner after a verified journal event

Use `POST /api/v1/tasks/:id/reconcile-dispatch` only when `agent.wait` no longer yields a receipt and the operator has independently verified the exact run's final `[agents/agent-command]` end event in the original Gateway journal. An embedded attempt ending, session idleness alone, or a tool call timing out is not evidence. The request is a **human attestation**: Clawtask checks its shape, exact saved run ID and timestamp bounds but does not read or authenticate the journal itself. Do not submit reconstructed or guessed evidence.

Authenticate with the configured human bearer token (agent and external tokens are refused). Send JSON with `dispatchId` and `evidence` containing `runId`, the event timestamp converted to canonical UTC ISO 8601 with milliseconds as `endedAt`, and the exact message suffix `run <runId> ended with stopReason=stop` as `event`. Other event forms are not supported. Use the saved dispatch ID and run ID, not a replacement ID. This path requires a done task still assigned to the original agent, `recovery / recovery_required` with all six observations used, no other unresolved dispatch for that task, and a fresh describe on the original connection generation proving the saved session is archived, idle, and reports an explicit empty `activeRunIds` array. The connection must still match at commit.

Illustrative request body (use the exact saved IDs and verified journal timestamp):

```json
{
  "dispatchId": "dispatch-123",
  "evidence": {
    "runId": "run-123",
    "endedAt": "2026-12-12T17:00:00.000Z",
    "event": "run run-123 ended with stopReason=stop"
  }
}
```

A successful transaction records the human actor, original IDs and attestation in `dispatch_reconciled` activity and changes only the owning dispatch to `completed / operator_reconciled`. Here `completed` releases queue ownership, **not** a successful model or business outcome. The task, run ID, wait counters, session binding and existing history are preserved. The adapter clears only the matching in-memory owner and wakes the ordinary queue. It does not submit the recovered run again. A new commit publishes `task.updated`. Only the same actor, dispatch/run and exact journal attestation can replay as `already_reconciled`, even while disconnected. The replay does not write an audit, emit an event or wake the queue. Invalid or out-of-bounds evidence returns HTTP 400; a well-formed mismatch returns 409. Read the task/dispatch and audit back; verify the next queued task separately by its own run ID. Conflict or unavailable Gateway leaves the owner held; re-read before taking further action.

### Resume an approved comment on an in-progress task

Use `POST /api/v1/tasks/:id/resume-approved` with the configured human bearer token and these JSON fields:

- `dispatchId` and `runId`: the exact saved owner of the original agent, in `recovery / recovery_required` with the wait budget exhausted.
- `approvalCommentId`: the existing, never-submitted human message with the text `approved` (ignoring case and surrounding spaces), written by the authenticated operator. It must be the newest pending comment; this endpoint does not create an approval or infer it from free text.
- `skipCommentIds`: the exact IDs of **all** older, never-submitted human messages also pending for this task (at most 100 IDs), or `[]` if none. Providing an ID marks that dispatch `operator_skipped_for_approval`; the comment and dispatch history are retained. Review the comments before skipping them. Other unresolved work or a changed selection returns a conflict.

Illustrative request body (omit `successorTaskId` for in-place resume):

```json
{
  "dispatchId": "dispatch-123",
  "runId": "run-123",
  "approvalCommentId": "comment-approved",
  "skipCommentIds": ["comment-older"]
}
```

The adapter asks the connected Gateway for an exact `agent.wait` receipt with status `ok`, a valid end time, and no yield. It then requires a fresh `sessions.describe` of the original, unarchived session with idle status and an explicitly empty list of active run IDs. The exact-run wait contract joins terminal replay publication on OpenClaw 2026.12.5 (see its [agent loop documentation](https://docs.openclaw.ai/concepts/agent-loop)). A timeout, a newer run, an audit lifecycle event that omits whether the run yielded, or an idle session alone is **not** a substitute for this receipt. No caller-supplied evidence is accepted. If the Gateway no longer has this receipt, this endpoint does not unblock the task.

The commit retires the stale owner, explicitly skips the selected older dispatches, and records `dispatch_approval_resumed` with the original IDs and existing approval dispatch ID. It preserves the same session and leaves the task in progress; it does not mark business work successful. The ordinary queue then uses the existing approval dispatch ID once and verifies the original session again. If the approval no longer says `approved` or the task is no longer in progress, that approval is held rather than submitted or used to reopen the task. Later comments stay behind the held approval; unrelated tasks remain eligible. Preparation errors stay visible as `runtime_preparation_failed` or `restore_or_identity_failed` without clearing the approval guard. A new commit publishes `task.updated`. Only the same actor and exact dispatch/run, approval, skip set and optional successor can replay as `already_reconciled` without a live connection; no second audit, task update or queue wake is issued. Success means recovery was committed, **not** that the approval was submitted, accepted or completed; verify the new dispatch separately.

### Hand off an approval after retiring the original session

When the exact run receipt is gone, the alternative is to retire the original session, not to resume it. Take a consistent backup, stage a distinct unassigned todo task in the same project with the verified checkpoint and approved scope, then explicitly archive the exact original Gateway session with its expected session ID and observed lifecycle revision. Verify the archive receipt and keep that session archived. An archive operation stops work and is separate operator authorization; the Clawtask endpoint never issues it. See [Gateway session controls](https://docs.openclaw.ai/gateway/protocol/rpc-session-control).

Send the same recovery request with optional `successorTaskId` (task ID or issue key). Only the exact, audited OpenClaw 2026.12.5 handshake, a fresh describe of the saved exact session, a manual archive timestamp after original dispatch, a lifecycle revision and empty activity permit this mode. Read-back and SQLite checks must match immediately before commit. An idle unarchived session, a Stop result, or caller-supplied archive evidence is not sufficient. Do not manually restore this session after handoff.

The transaction archives the original Clawtask issue without marking it done, retires its dispatch owner, and preserves its comments, including the approval (which is not sent to the old session). It links the handoff in activity and uses ordinary assignment admission to queue the separate task exactly once. It will not take over an existing assignee, dispatch or Gateway binding on the successor. If successor admission raises an assignment conflict, the entire transaction rolls back and the endpoint returns HTTP 409 (`ASSIGNMENT_CONFLICT`). A successful new handoff emits `task.updated` for both tasks after commit. Clawtask refuses subsequent agent assignment for the retired original task. Verify the successor has its own accepted run and the original session stays archived; HTTP success does not prove the successor started or its work finished.

The implementation assumes one application process, SQLite, and one gateway. Local lifecycle locks do not promise cross-process serialization. Gateway expectedSessionId protects mutation identity, not end-to-end exactly-once execution.

### Retire a detached dispatch without retrying it

Use this when an exhausted owner must be abandoned, not resumed: the original task is already Todo and unassigned, and there is no reliable final run receipt. Record the exact task ID, saved dispatch ID and run ID, the matching original Gateway session ID and revision, and every never-submitted follow-up dispatch to cancel. Take a consistent SQLite backup. Review the pending follow-ups first; this procedure preserves the comments but stops their submission. Do not mark the task done.

With separate operator authorization, manually archive the **exact original Gateway session** using its expected session ID and lifecycle revision, as in the handoff procedure above. Verify the archive receipt and read back its **new** revision. Ensure no other operator or automation can modify this session during the recovery window; the app cannot serialize SQLite with external Gateway writes. Keep the session archived; do not restore it manually. Merely stopping or observing an idle session is insufficient. The ClawTask endpoint does not archive or stop anything by itself.

An operator tool can call `POST /api/v1/tasks/:id/retire-dispatch` with the **human** bearer and the [independent operator secret](../DEPLOY.md#enabling-checkpoint-decisions) in `X-ClawTask-Approval-Token`. The UI bearer alone, agent/external keys, or missing server-side configuration cannot authorize retirement or replay. The JSON shape is:

    {
      "dispatchId": "saved-dispatch-id",
      "runId": "saved-run-id",
      "expectedLifecycleRevision": "revision-after-manual-archive",
      "cancelPendingDispatchIds": ["exact-never-submitted-follow-up-dispatch-id"]
    }

Send an empty list only when there are no pending follow-ups; at most 100 distinct IDs are accepted. Only the audited OpenClaw **2026.12.5** archive fence and exact saved, manually archived, explicitly idle session at the specified revision are accepted. Another owner, changed task/session/connection, active work, or a changed pending set yields a refusal without releasing ownership.

A successful transaction preserves the task as Todo and unassigned, leaves any older outcome-required history intact, records dispatch_retired with the operator and archive evidence, and marks only the exhausted dispatch operator_retired_without_retry and the selected unsent follow-ups operator_cancelled_by_retirement. None of those results represent successful work. New agent assignment to the retired task is prohibited: use a separate task for new work. Only an exact replay by the same operator returns already_reconciled, without waking the queue a second time.

Read back `dispatch_retired` in `GET /api/v1/tasks/:id/activity` and verify that the next queued task receives its own run ID. If the request is unconfirmed, observe first rather than retrying blindly. A different old run or missing archive evidence is not a reason to edit SQLite or reset observation counters.

## Transport

A persistent connection owns one reconnect timer. Error plus close does not schedule two retries. Disconnect removes the connection owner before closing the socket. Socket and handshake callbacks are generation guarded. Gateway URL replacement iterates a snapshot of agent IDs; deleting and reinserting into a live Map iterator otherwise repeats indefinitely. These fixes are independent of the September 10 blocked-task loop.
