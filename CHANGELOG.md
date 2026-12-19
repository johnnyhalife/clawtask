# Changelog

All notable changes to this project are documented in this file.

## Unreleased

### Runtime
- Node 26.13.1 (LTS) replaces the end-of-life Node 20. The Dockerfile pins `node:26.13.1-alpine` by digest in both stages, `engines.node` pins `26.13.1`, and quality CI reads that pin with `node-version-file`. `@types/node` moves to 26.6.7. better-sqlite3 12.10.0 ships a prebuilt binary for this ABI (`node-v147-linuxmusl-x64`). Tracked in johnnyhalife/apex#333.

### CI
- The image build runs on the cluster BuildKit service instead of a BuildKit container on the host Docker daemon. The ARC runner no longer needs the host Docker socket. Docker Hub login, the push and the `latest` tag stay the same.

### Features
- Human operators can retire an exhausted dispatch without retrying it after the exact original Gateway session is manually archived and verified. The old task stays Todo and unassigned, pending follow-up history is preserved, and unrelated queued work can proceed.
- Authenticated human operators can resume an existing approved comment on an in-progress task after the Gateway verifies the exact exhausted run ended and the original session is idle. Recovery preserves comment history, audits explicitly skipped older messages, and never replays the old run.
- If the run receipt is gone, operators can hand off the approved work to a separate staged task after verifying the original Gateway session remains manually archived. The retired task is not replayed or marked successful.
- Authenticated human operators can reconcile an exhausted dispatch for a done task using verified run-end journal evidence and the original archived, idle session. The operation audits release of the old owner without replaying it or claiming success.
- Tasks independently inherit agent model/thinking defaults, with optional persisted API and desktop/mobile overrides and explicit Default clearing. Runtime preparation verifies the exact session before dispatch using non-admin authority; unsupported settings retain pending work instead of submitting. See docs/task-runtime.md for Gateway requirements and active-run edit semantics.
- Sidebar projects show issue counts matching active status, priority, assignee, search and tag filters, with live task-event refresh.
- All Issues includes every status by default. Status selections are explicit, including Backlog and Archived. Issue detail has Previous/Next buttons and unmodified left/right arrow shortcuts in the same grouped order, using the saved grouping preference.
- Durable per-agent run ownership and FIFO human followups. Unknown acceptance, timeout and connection loss retain work instead of repeating it.
- Done task sessions archive only after terminal run observation and idle gateway checks. Followups restore the same session before dispatch. Task responses expose dispatch and cleanup recovery state.
- An authenticated assigned agent can record an immutable, run-bound Git checkpoint proposal, including after reopening an unarchived task with pending cleanup. First creation records one audit event; humans can inspect all proposals via the API, and the current agent can read only its own. Recording a proposal does not approve work, change task status, or release execution ownership.
- Operators with a separate approval token can record one immutable approval or rejection of an exact checkpoint from the issue page or API. The decision survives restart, is not inferred from comments, and does not resume work or change queue ownership.

### Database
- Additive `task_dispatches.operatorApproved` column (`INTEGER NOT NULL DEFAULT 0`, with startup migration of pending `operator_approved_followup` rows) and partial index `idx_dispatch_pending_task` preserve historical rows and per-task FIFO queue order.
- Additive nullable task runtime preferences, revision and dispatch snapshots preserve historical rows and run ownership.
- Startup adds `task_dispatches`, `task_sessions`, `task_approval_requests`, `task_run_end_observations`, and `task_approval_decisions` with `CREATE TABLE IF NOT EXISTS`. Existing task, comment, and activity records remain unchanged.

### Bug fixes
- Held approvals keep later comments in per-task order without delaying other tasks; preparation failures remain visible without clearing the approval guard. Operator recovery checks the original connection generation and explicit idle evidence, supports exact offline replay, and emits task updates only for new commits. Conflicting successor admission returns HTTP 409 and rolls back the handoff.
- ClawTask atomically records the exact run end already observed by the adapter before it releases ownership. An omitted or null start timestamp is valid; malformed timestamps are not. A matching restart response retains the slot without another wait in that pump. Blank saved session revisions are stored as SQL `NULL`. Local observation cannot replace a missing Gateway receipt.
- Issue status and priority chip menus escape mobile metadata-row clipping using viewport-bounded body portals. Horizontal metadata scrolling and the single issue content scroller remain unchanged.
- The live-update endpoint releases its event subscription and heartbeat when a client disconnects. Event format and reconnect behavior are unchanged.
- Runtime preparation qualifies every plain YYYY.M.P OpenClaw release at or above 2026.10.5 (audited at .5, .8 and 2026.11.1), so Gateway updates no longer stop dispatches. Releases below .5 and prerelease/custom labels remain pending with no agent submission.
- Conservative runtime preparation accepts catalog-optional patch thinking only with authoritative supported full describe proof. Requires an authenticated qualified-release contract and matching nonempty lifecycle revisions; .3/.4, unaudited releases and incomplete metadata remain pending. Shares the existing fail-closed activity interpreter, including terminal status-only rows.
- Initial runtime session creation durably binds the verified identity before describe/patch/readback. Failures and restart cannot adopt a replacement; unknown creation acknowledgment retains an explicit durable hold without replay or submission.
- Issue detail keeps long descriptions and the full conversation in one accessible content scroller. Initial loads stay at the title; new comments follow only near the bottom, with deliberate jump/send scrolling. Mobile navigation reserves its safe area once and short viewports can scroll the reply form.
- Agent API key rotation requires an authenticated human, atomically refuses pending/active/unresolved dispatch work, and reports concurrent changes or deletion instead of returning an unusable replacement. Settings retains actionable errors and one-time disclosure.
- Project sidebar counts predict their destination: untouched Pulse uses active-work issue defaults, while explicit Done, Archived and Clear All retain their exact status scope. Project links preserve counted search/tag filters; priority and assignee selections survive in the mounted page session. Only the selected project is excluded from facet counts.
- Sidebar projects use encoded issue-list links and show a visible project heading. Scoped URLs cannot silently fall back to Pulse; search and clear-search retain project/tag scope. Explicit list filters survive project and Pulse navigation.
- Service worker leaves SSE requests to the browser instead of proxying long-lived streams through its JSON API/offline policy.
- Live updates share one SSE connection across same-origin browser tabs when SharedWorker is available, so multiple issue tabs no longer consume Chromium’s HTTP/1.1 connection slots. Browsers without SharedWorker use one connection per tab.
- Issue lists filter statuses before pagination and load all matching pages. Creation, updates, deletion and reconnect refresh detail navigation; a deleted current issue returns to All Issues. Stale route identities, open pickers, editors, handled keys and modifier keys cannot drive detail navigation.
- Settings now shows Probe gateway/API errors beside the agent status as an accessible alert. Retrying clears stale feedback; successful probes clear the error.
- Gateway Probe and persistent connections now sign the validated server challenge timestamp. Backend connections request protocol 4, including token-only pairing. Malformed device challenges fail before connect.
- Explicit reassignment after a completed blocked run now saves a pending dispatch in the same transaction as assignment. Resume with the latest unused human comment and the original session. Duplicate assignments do not repeat pending or active work; recovery and owner conflicts return 409. Task/subtask creation and PATCH use the same admission helper.
- Blocked clears both assignee fields through status POST, task PATCH and subtask PATCH. All status routes notify the same lifecycle owner.
- Reconnect timer and socket callbacks now have one owner. Deliberate disconnect stays disconnected. Gateway URL replacement no longer mutates a live Map iterator.
- Agent comments now use the authenticated API only. Gateway stream events no longer create or append task comments. Browser updates still use SSE.

### Tests
- Added a scripted Gateway regression showing that a terminal reply lost across restart leaves the original owner, run ID, approval decision, and queued work intact, with no new submission or fabricated run-end observation. This does not establish durable receipt retrieval on a real Gateway.
- Added exact .5/.8 version/method/build boundaries, signed synthetic .8 Default/override single-submission cases and durable revisionless legacy holds. Source audit and owner-controlled rollout are documented in docs/runtime-gateway-rollout.md; these are not live-provider acceptance.
- Moved navigation defaults into the supported tests directory and added behavioral navigation, pagination, deletion, keyboard and route-reset regressions. Local isolated-HOME suite: 124 tests passed. See docs/issue-navigation.md for limits.
- Added 29 isolated assignment/API regressions. Reproduced the blocked → human comment → todo → reassignment failure on both assignment routes before the fix; all 75 tests now pass. See docs/blocked-reassignment-evidence.md for local gates and limits.
- Local real-gateway checks passed for initial completion/archive, same-session followup restore/archive, browser live delivery, blocked-to-done archive, and queue sequencing. Automated checks passed on Node 26.9.0; Node 20 CI remains a separate gate.
- Added 32 isolated fake-gateway lifecycle tests and 4 transport tests, plus 6 API status/admission tests. Quality CI now runs npm test.
- Added isolated SQLite regression tests for socket output, API comments, gateway responses, and the September 10 blocked-task fix.

## 2026-09-10

### Bug fixes
- Blocked tasks no longer loop: marking a task `blocked` now clears `assigneeId`/`assigneeType` (status stays `blocked`), and `blocked` was removed from the adapter's auto-dispatch trigger list. Previously an agent-reported `blocked` status kept the assignee in place and re-triggered dispatch to the same agent, looping indefinitely and leaving no window for a human to interject.

---

## 2026-05-20

### Features
- Token-based auth on all write routes: `requireActor()` in `auth.ts` enforces Bearer token on every POST/PATCH/DELETE. No header → 401; env-var match (`CLAWTASK_UI_TOKEN`) → human actor; DB match → agent/external actor. Eliminates the anonymous human fallback that allowed unauthenticated requests to post as the human user.
- `GET /api/v1/auth/token`: endpoint for the frontend to bootstrap its Bearer token from the `CLAWTASK_UI_TOKEN` env-var. Token cached in localStorage; attached automatically on all write requests via `useApi`.
- Agent assignment prompt: explicitly instructs agents to use `curl` with `Authorization: Bearer` header for all Clawtask API calls. Blocks use of `web_fetch` (which cannot send auth headers and would post comments as the wrong actor).

### Bug fixes
- Comments and status updates posted by agents via the public URL (`clawtask.swrks.sh`) were landing with `authorType: human` due to nginx not forwarding the `Authorization` header. Fixed by adding `proxy_set_header Authorization $http_authorization` to the nginx config for both the default and SSE locations.

---

## 2026-05-13 (deps)

### Dependencies
- Upgraded `next` 15.5.18 → 16.2.6 (security: 7 High + 4 Moderate CVEs patched)
- Upgraded `@types/node` 20.19.39 → 25.7.0

---

## 2026-05-13

### Features
- `PulseView`: today's square in the contribution graph now has a thin border so the current day is immediately visible at a glance

### Code quality
- Bumped all sub-`0.75rem` font sizes to min `0.75rem` (12px) across TaskDrawer, TaskRow, TaskList, TopBar, PulseView, IssuePageClient, SettingsPageClient — 37 instances (`no-tiny-text`); 10 intentional exceptions kept (6 ALLCAPS group headers at `0.7rem`, 4 PulseView chart axis labels)
- `BottomNav`: replaced `0.45rem` chevron glyph with a 3px CSS dot indicator (`no-tiny-text`)
- `HomeContent`: use `Array.toSorted()` instead of spread+sort — avoids unnecessary array allocation (`js-tosorted-immutable`)
- `IssuePageClient` dropdown: lower `zIndex` from 100 → 50 — deliberate scale value (`no-z-index-9999`)
- `IssuePageClient` props pane: simplify transition from `max-width/min-width` to `width` (`no-layout-transition-inline`)
- `CreateTaskModal` overlay: add `onKeyDown` Escape handler (`click-events-have-key-events`)
- `CreateTaskModal` modal div: add `role="dialog"` + `aria-modal` + `onKeyDown` stop-propagation (`click-events-have-key-events`, `no-static-element-interactions`)

---

## 2026-05-12 (dep cleanup)

### Dependencies
- Removed unused `zod` dependency
- Upgraded `react-markdown` 9 → 10
- Upgraded `bcryptjs` 2 → 3

---

## 2026-05-12 (patch)

### Bug fixes
- Comment area on mobile now stacks correctly — textarea full width, hint and Send button below it
- Send button is full width on mobile with a taller tap target; compact and right-aligned on desktop
- `⌘/Ctrl+Enter` hint hidden on small screens where it doesn't apply

### Code quality
- BottomNav z-index values replaced with a deliberate scale (nav 10, backdrop 20, sheet 21) — no visual change, CreateTaskModal still layers correctly above
- Removed unused `Select` export from `Input.tsx`
- Removed `outline: none` from comment textareas — `focus-visible` ring handles keyboard focus

---

## 2026-05-12

### Bug fixes
- Empty-state CTA on projects with no issues now reads **Create Issue** instead of Create Agent
- Agent delete button in Settings → Agents is now always enabled regardless of probe status — broken agents can be cleaned up without needing API/DB workarounds
- Backlog status chip on the issue page now renders with the correct color (was showing white/empty)
- Closing the issue page no longer leaves Status or Priority dropdowns open in the background
- Human assignee on an in-progress task no longer locks the UI, hides the Cancel button, or disables property fields — that behaviour is now agent-only
- Keyboard shortcuts on the issue page (S, P, A, T, J) now close all other open dropdowns before opening the target one — previously multiple dropdowns could be open simultaneously, making Enter unpredictable
- Opening a ChipSelect dropdown via keyboard no longer steals focus back to the Status/Priority button when switching shortcuts
- Project picker keyboard navigation now opens with the highlight on the currently assigned project, making it intuitive to navigate to adjacent options or clear the project with ArrowUp → Enter

### UX improvements
- **T** keyboard shortcut opens the Tags dropdown on the issue page; **Esc** closes it; hover hint shown in the Properties pane (consistent with S, P, A, J)
- **⌘/Ctrl+Enter** hint added below comment textareas on both mobile and desktop layouts

### Dependencies
- **React 18 → 19** — migrated `forwardRef` to ref-as-prop in `Button`, `Input`, `TopBar`, `ChipSelect`; `useContext` replaced with `use()` in `ThemeProvider`
- **Next.js 14 → 15** — async params pattern applied across all dynamic API routes
- **TypeScript 5.9 → 6.0** — added `globals.css.d.ts` shim for TS6's stricter side-effect import enforcement
- **uuid 9 → 14**, **better-sqlite3 12.9 → 12.10**, **ws 8.20.0 → 8.20.1**, **postcss 8.5.12 → 8.5.14** (patch bumps, no code changes required)

### Code quality
- All `<img>` elements replaced with `next/image` across the codebase
- Page `<title>` and `<meta description>` added for home, issue, and settings pages
- Miscellaneous React Doctor improvements: `searchParams.get` binding, typographic punctuation, handler naming, unused exports removed

---

## 2026-05-08

### Features
- Group issue list by **Completed Date** `144063c`
- Clawtask claw icon as favicon and PWA icons `6fefd3c`

### Bug fixes
- Group-by button exposed in mobile TopBar `8ef6303`
- Completed Date added to BottomNav GroupingSheet options `87843ee`

---

## 2026-05-06

### Features
- **Backlog** status added (`CWT-024`) `6212df4`
- Collapsible/expandable Properties pane on single issue view (`CWT-027`) `b22ddde`
- Properties pane visible on mobile (`CWT-028`) `5a37ace`
- Mobile: GroupingSheet opens on issues tab re-tap `492e1f6`
- `groupBy` selection persisted to localStorage across page refreshes `b710099`

### CI / Infra
- GitHub Action added: build and push `arm64` Docker image on push to main `0a05760`

### Bug fixes
- Agent adapter wakes on `todo`/`blocked` transitions, not only `in_progress` (`CWT-026`) `8af0f05`
- Mobile create modal no longer trapped below the keyboard `6f85a35`
- Mobile create modal z-index raised above BottomNav `053c724`

---

## 2026-05-01

### Features
- **External systems** — API keys, settings tab, actor display, task creation attribution `02efff3`
- Name resolution in task POST (`projectName`, `assigneeName`, `tagNames`) `215d250`
- Auth token field in settings UI (masked) `4d582e8`
- Group by Project option in issue list `f4b8ea1`
- `/api/health` endpoint for container probes `dedc2f9`
- Dynamic page titles (`clawtask | {workspace} | {page}`) `3e16280`
- Page title reflects active project/tag filter `0d4fb9d`
- Workspace logo used as favicon when configured `3770817`
- `Dockerfile.fast` + `docker-build-fast.sh` for host-built, fast Docker packaging `fc4906d`

### Keyboard navigation
- **J/K** nav on issue list with blue-outline selection; **S** focuses search `37a7b81`
- **J** opens project picker on issue page; arrow nav + Enter/Esc `15a1e26`
- **E** opens title/description editor; **Esc** cancels without navigating away `17b463b`
- J/K uses ID-based index (stable across grouped views) `36d435e`

### Pulse
- Activity heatmap with correct month labels, day alignment, and transparent out-of-range cells `a75cba8`
- Activity groups collapsed by default `725e388`
- Sun label at bottom of heatmap day column `202deb4`
- Year selector removed `a8226fc`

### Theme
- `ThemeSegmentedControl` extracted; System / Light / Night switcher `d0fa090`

### Production
- `Dockerfile`, `docker-compose`, `DEPLOY.md`, `CLAWTASK_PUBLIC_URL` env, standalone output `dfbdedc`

---

## 2026-04-30

### Features
- Full UI, agent adapter, task lifecycle `a4464e9`
- Mobile responsive layout + PWA support `939dd13`
- Live agent streaming on Pulse `6f99b9`
- Same-actor 5-min comment grouping; title/description inline editing `5ff5a28`
- Projects CRUD in Settings `4df926e`

### Bug fixes
- Mobile layout polish (hooks ordering, Pulse layout, BottomNav) `6adfa24`
- Flat timeline — each comment renders independently `737348c`
- ESC returns to issue list; J/K selection stable `a7daa1c`
- `Created by` derives from activity log `67d9536`
