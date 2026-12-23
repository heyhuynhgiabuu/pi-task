# Changelog

All notable changes to `@heyhuynhgiabuu/pi-task` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.22.0] - 2026-12-24

### Added

- **Durable tool-result hook seam:** installs a `pi-task-tool-result` extension hooking `ToolTask.afterTool` so parent extensions can register headless post-tool hooks via `Symbol.for("pi-task.durable-tool-result-hooks")` (`registerDurableToolResultHook`) with ordered `"transform"` → `"redact"` phases, full-replacement payload semantics, and fail-closed default error handling without package coupling or extension load-order dependence. Covers settled `ToolResultEntry` / `NestedCallDoc` payloads and recovery/abort harness results (transient `LiveDoc` streaming progress emitted before settlement is out of scope).

### Fixed

- **Pi 1.11.0 types:** `Conversation.abort()` now resolves with a result, which broke the type-check of `src/subagent/durable.ts`.
- **Child transcript colors after a theme change:** a Pi 1.11.0 `Box` no longer notices that its background function paints differently, so the open child view kept the old surface color. It is now repainted when the colors change.

## [0.21.0] - 2026-12-16

### Added

- **Durable image processing & auto-fitting (Pi 1.10.0+):** durable children now wire `createNodePiImages()` (falling back to Photon when available) into `createCodingTools({ images })` and `createFitImagesExtension(processor)` so `read` transcodes BMP/WebP/large images cleanly and keeps context-window image payloads bounded while remaining backward-compatible with Pi `>=1.5.0`.

### Changed

- **Pi 1.10.0 SDK dependency bump:** updated `@earendil-works/pi-schema` in `dependencies` to `^1.10.0` (kept as a runtime dependency so standalone `pi install` works without host aliasing) and bumped all `@earendil-works/*` `devDependencies` to `1.10.0`, preserving `peerDependencies` at `>=1.5.0`.

### Fixed

- **Chord `Context` subpath import:** updated `Context` type imports in `src/subagent/durable.ts` and `src/subagent/durable-parent-tools.ts` to `@earendil-works/chord/context` for `@earendil-works/chord@1.10.0`.
- **Fast-mode `disableContinuation` forwarding:** `buildFastBaseOptions` now forwards `options?.disableContinuation` to match `pi-ai@1.10.0` `buildBaseOptions`.
- **Durable `/model` thinking clamp:** switching a durable child onto a model that does not support `"off"` (such as Astra / `llama.cpp` models with restricted `thinkingLevelMap`) now clamps via `clampThinkingLevel(model, currentThinking)` instead of hardcoding `"off"`.

## [0.20.0] - 2026-12-05

### Added

- **Durable child spend accounting:** durable subagent token and cost usage (including `cacheReadTokens` and `cacheWriteTokens`) is recorded into the parent Pi session via `pi.appendUsage()` (Pi 1.8.0+) on completion, failure, cancellation, and post-restart recovery, netting against already-booked entries so cumulative ledgers are never double-counted.
- **Durable tool-call guard seam:** installs a `pi-task-tool-guard` extension hooking `ToolTask.beforeTool` so parent extensions (such as `safety`) can register headless fail-closed tool guards via `Symbol.for("pi-task.durable-tool-guards")` (`registerDurableToolGuard`) without package coupling or extension load-order dependence, evaluated against each durable child's resolved `cwd` before intent and execution.

## [0.19.0] - 2026-12-02

### Fixed

- Resuming a settled child with `task_id` or `conversation_id` (for example after it hit its timeout ceiling) now sends only the new request and its parent context when the launch reopens the child's session (tmux/HerdR `--session`, or a durable task that reached submission). It used to resend the full first-launch contract (`Handoff integrity`, workspace scope, report instructions) into a session that already had it. A resume that starts a fresh session (SDK backend, a terminal task relaunched on the durable backend, or a durable task that failed before submission) still gets the full contract.
- A durable task that was resumed and failed or was cancelled before its prompt was admitted no longer loses the child id recorded by its earlier run. Each attempt wrote `conversationId: undefined` into the task history row, and the merge erased the stored id, so the next resume treated an existing child as never submitted and resent the full first-launch contract.

### Added

- **Fallback model is visible on success:** a durable or SDK task that finished on a later model in its `models:` chain appends `[pi-task] Finished on fallback model <model> after:` with each earlier model's failure, so the parent knows a weaker model may have answered. Previously the attempt trail appeared only when the whole chain failed. An empty fallback answer is still reported as missing output rather than hidden behind the notice.
- **Persisted failover trail and post-restart fallback notice:** durable and SDK tasks now record `primaryModel` at launch and update `model` and `failoverTrail` (`{ model, reason }[]`, flattened to one line and bounded to 500 characters) in `task-session-history.json` each time model failover advances (cleared on resumed runs and task-level retries). When a durable task settles after a Pi restart (`resumeDurableAfterRestart`) or a lost completion notice is replayed from history (`lostCompletionNotice`), the delivered result appends `[pi-task] Finished on fallback model <model> after:` using the persisted trail while keeping `Status:` first. Remaining limitations: durable tasks that already failed over before this upgrade or whose best-effort history write failed still recover without the notice; SDK subagents run in-process and cannot resume mid-run across a Pi restart (only settled SDK runs whose lost completion notice is replayed carry the trail); and persisted failure reasons are truncated at 500 characters.

## [0.18.0] - 2026-11-26

### Changed

- **Tighter tool schemas:** `task` and `agents` input schemas are now closed objects (`additionalProperties: false`), `task.thinking` is enforced as a JSON Schema `enum` (narrowing `TaskToolParameters["thinking"]` to `PiThinkingLevel | undefined`), `task.timeout_minutes` enforces `exclusiveMinimum: 0`, and `taskResultOutputSchema` uses enums for `phase` and `execution_phase`.
- **Automatic Rex mirrors always open a new window:** `launchAutoRexMirror` now opens each durable task transcript in a new unfocused Rex window (`rex run --focus=false`) instead of splitting the parent Pi window or managing overflow splits. Manual `o` (`launchRexMirror`) still splits beside Pi.
- **Leaner child prompt templates:** Removed the internal `## Agent` (`agentName (agentSource)`) block from `buildTaskPrompt`, omitted empty `## Parent context` and `## Proposed changes` sections, and stopped repeating `## Handoff integrity` on follow-up turns.

### Fixed

- **Rex detection on current Rex versions:** Interactive Rex detection and mirror launching now require `REX_BLOCK` rather than both `REX_SESSION` and `REX_BLOCK`, resolving `session_id` via `rex whoami --json` when `REX_SESSION` is unset.
- **Duplicate `PROACTIVE` prefix in tool roster:** `stripProactivePrefix` now strips both em-dash (`PROACTIVE — `) and hyphen (`PROACTIVE - `) prefixes, and removed the stale `(see parent APPEND_SYSTEM.md)` reference from the roster header.
- **Pi 1.6.x render safety:** `TaskEditor`, `TaskOverlay`, and `TaskTranscriptOverlay` now copy render arrays instead of mutating `super.render()` output in place, keeping compatibility with Pi 1.6.x's `readonly string[]` cached `Container` renders while preserving Pi 1.5.x compatibility.

## [0.17.1] - 2026-11-26

### Changed

- Rex transcript panes close automatically when the durable task ends; `q` still closes early.
- The task widget starts foreground rows one column farther left and includes background task
  descriptions alongside the agent names.
- Durable child `/model` and `/thinking` notices clarify that already-prepared requests keep
  their previous settings.

### Fixed

- Clicking a background task result's title in Pi fullscreen expands or collapses that result.

## [0.17.0] - 2026-11-25

### Added

- **Automatic Rex panes for durable tasks.** In interactive Pi inside Rex, new durable tasks
  get a transcript pane without moving focus. The parent window and each overflow window
  hold at most two side-by-side panes created by pi-task. When another pane will not fit,
  pi-task opens an overflow window. If Rex is unavailable, foreground tasks show their Pi
  transcript as before; background tasks remain in `/agents` without opening a popup.
- **Rex mirror pane.** In `/task list` or `/agents`, `o` on a running durable task opens a view-only Rex split
  pane beside the parent Pi pane (right, 40%, unfocused) that follows the child's live transcript.
  In a terminal pane it renders with Pi's own message and tool components (the transcript pane
  `/task list` then Enter shows) in an alt-screen pi-tui app: up/down and page-up/page-down scroll,
  `t` toggles tool rows, the wheel scrolls, a click expands a tool row, and `q`, Escape or Ctrl+C
  close it. It stays open after the task ends, shows the outcome in a footer line and through
  OSC 7501, and says when the parent Pi exited. When the Pi packages cannot be loaded or the pane
  is not a terminal, it falls back to an append-only plain-text log that closes itself when the
  task ends. Once a mirror is requested, the parent writes a throttled atomic snapshot
  (`live-transcript.json` in the task's session dir, now including the parent's `ownerPid`) that
  the viewer (`dist/rex-view.js`, with the Pi view in `dist/rex-view-tui.js`) renders; it requires
  Pi running inside Rex.

### Fixed

- Background SDK and durable tasks now show their final status even if the completion notice
  is delayed or suppressed. The Rex mirror no longer shows an unknown outcome for these runs,
  and a cancelled SDK task stays cancelled when its notice arrives.

## [0.16.0] - 2026-11-14

### Added

- **Per-task timeout.** `timeout_minutes:` in agent frontmatter (and a per-call `timeout_minutes`
  parameter) overrides the global `PI_TASK_HARD_TIMEOUT_MINUTES` ceiling for background terminal
  and durable tasks. Durable recovery re-arms the persisted ceiling, clamped through
  `armableTimeoutMs` so a corrupt or oversized value cannot insta-kill a recovered run.
- **Retry with backoff for background terminal tasks.** `max_retries:` frontmatter retries
  transient/provider failures and timeouts with exponential backoff (1s, 2s, 4s … capped at 60s),
  classified through the existing model-failover policy plus transient network/status wording.
  Attempt bookkeeping persists on the registry; reattach keeps the ceiling and allowance; a
  relaunch-throw settlement can no longer wedge the tracker or surface an unhandled rejection.
  Turn limits, poll errors, cancellations, comparison siblings, foreground and SDK runs never
  retry.
- **Durable task-level retry.** A background durable run that settles failed/timeout (never
  cancelled, storage-faulted, foreground, or comparison) is re-submitted after the same backoff on
  the same child under a fresh request id. When the run died owing an answer, the retry submits
  `{ type: "continue" }` so the child continues from its own transcript; a continue that finds
  nothing to answer falls back to exactly one input resubmission. `beginAttempt` rebinds the abort
  controller and tracker handle before every backoff wait, so user cancel during backoff wakes
  early and settles cancelled.
- **`results_from`.** The task tool accepts `results_from: string[]`: settled same-session task
  results are resolved at admission and injected into the child prompt (same-owner guarded,
  truncated, unknown ids refused). Result text persists at settle (`done` only; non-done writes
  clear stale text), so fan-in survives parent restarts.
- **Recovery notices carry retry metadata.** A durable recovery notice for a row with a retry
  scheduled spreads `retry_count`/`last_retry_reason` into its details and names the interrupted
  retry (retry N of M). pi-task never re-arms the retry chain across restarts; whether a placed
  submission in flight is consumed by the resume is unverified and deferred (design note,
  `docs/design-durable-retry.md`).
- **Durable owner liveness.** A durable task row whose recorded pid looks dead is probed through
  its store lock: a foreign live holder proves the owner alive and keeps stale-SDK reconciliation,
  restore adoption, and lost-notice replay from firing. A free lock leaves the pid to decide (the
  reboot pid-recycle case is deliberately not fixed; a boot-id follow-up is tracked in TODO).
- **Live attempt state.** The durable transcript renders `pi.live` generation attempt and retry
  state (`Attempt N failed: … — retrying in Ns`, `Retrying: attempt N`) once per distinct state.
- `taskIdFromRequestId` strips a trailing `:input` so fallback request ids decode on legacy
  recovery; the full suite runs under `--test-timeout=120000` so a stall names its test.

### Changed

- README and the design note (`docs/design-durable-retry.md`) document the retry semantics, the
  crash-window wording, and the deferred placed-submission question.

### Fixed

- A failed durable row keeps its previous result only when it actually succeeded: non-`done`
  history writes clear stale `resultText`, so `results_from` can never inject a failed task's old
  answer. The foreground durable done path no longer records its "completed without assistant
  text" placeholder as an injectable result.
- The durable timeout message names both ceilings (global env and the task's own
  `timeout_minutes`), and recovery of a task with a huge persisted ceiling clamps instead of
  coercing `setTimeout` to 1 ms.
- The task tool description states that `timeout_minutes` applies to durable and background
  terminal tasks; terminal-foreground and SDK runs keep the global ceiling.

## [0.15.1] - 2026-11-02

### Fixed

- **`@earendil-works/pi-schema` is a dependency, not a peer.** The tool schemas import it at
  module load (`dist/tool/schema.js`), and a pi extension's installer installs only its
  `dependencies`, so the extension failed to load at all with
  `Cannot find module '@earendil-works/pi-schema'`. 0.15.0 could not be loaded.

## [0.15.0] - 2026-11-02

### Changed

- **Requires pi 1.5.** The `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` peer
  ranges move to `>=1.5.0`, and `@earendil-works/pi-durable` becomes an optional `>=1.5.0` peer.
  The transcript depends on pi-durable's tagged watch calls, and a host still on 1.4 would install
  this happily and then show a transcript that never updates, without an error.
- pi-durable (and chord, pi-ai, pi-coding-agent, pi-tui) moved to 1.5.0. pi-durable 1.5 removes
  `watchEvents()` with the `AgentEvent`, `AgentEventStream`, `SnapshotEvent`, `MessageChange` and
  `ToolEventCall` types, so the live child transcript is now projected from `Conversation.watch()`
  conversation views instead of assembled from a per-commit event stream. `DurableTranscript`
  folds state: entries by entry ID, then the partial answer and tool slots of `pi.live`.
- **The `onSnapshot`/`onEvents` pair is one `onView(view)` callback.** Both were internal to the
  durable backend and never exported, so no public tool schema or task lifecycle changed. The two
  callbacks could not survive 1.5: a folded watch callback can carry a run's entries and its end at
  once. `onTaskProgress` is unchanged.
- Tool schemas build with `@earendil-works/pi-schema` instead of `typebox`, which pi 1.5 no longer
  uses to validate tool arguments. `typebox` is gone from this package. Every object schema is
  `open`, emitted exactly as TypeBox emitted it: `taskParametersSchema()` is byte-identical, and
  `taskResultOutputSchema()` differs only in how a `Record` is written.

### Fixed

- A durable harness report is logged with its `kind` and its error. 1.5 passes `onReport` one
  `Report` object, so the previous `(error)` signature printed `[object Object]`; the test that
  guarded it only asserted a line prefix and passed anyway.
- A harness that ends in failure is detected by `SessionEnd.kind`, which 1.5 tags, instead of the
  removed `reason`.
- A child transcript no longer double-counts a run's tokens, and a run observed only mid-flight
  still reports no rate rather than a fabricated one.
- A live tool row keeps the timestamp of the entry that created it, and a tool that streamed
  running output but returned an empty result no longer shows that stale output as its result.

## [0.14.3] - 2026-11-01

### Fixed

- A durable task can no longer be resumed under a different `agent_type` than the one that
  created it. The stored child keeps the instructions of its creating agent, so resuming it as
  another agent ran one agent's body under another's name. The resume now refuses with
  `durable_agent_mismatch` and names both agents, so the caller can resume correctly instead of
  guessing.
- An unreachable Herdr control no longer stalls a background task silently. The poll loop used
  to return on `HerdrUnavailableError` without counting, logging, or settling, so with the hard
  timeout disabled (`Infinity`, `PI_TASK_HARD_TIMEOUT_MINUTES=0`) the task stayed registered
  forever with no result and no diagnostic. It now keeps the task — an outage is not a dead
  child, and settling would close a healthy pane and record a failure for a task that may still
  be running — recovers a result from the session file when the child had already finished
  before the control went away, and warns once per outage after `MAX_POLL_ERRORS` consecutive
  outage polls. Only a `completed` result is treated as final there: a `failed` row can be an
  intermediate one while a provider error is retried, and during an outage the loop cannot tell
  whether the child is alive.
- No task settles after `stop()`. Shutdown leaves the background-task map intact, so a probe or
  a wrap-up steer still in flight could resolve into a stopped loop and write task history,
  close the pane, and deliver through a session that no longer exists. Every settle path now
  checks `stopped` after its `await`.

### Changed

- Warnings raised by the poll loop go through a user-visible channel instead of `console.error`,
  which the TUI draws over. `BackgroundPollingDeps` gains a required `notifyUser` hook, wired to
  `ctx.ui.notify` when a session has a UI and to stderr otherwise. This also covers two older
  warnings that had the same defect: a blocked durable settlement and a wrap-up state that could
  not be persisted.

## [0.14.2] - 2026-10-30

### Changed

- A `read` of an agent that is still running now says the text it returns is that agent's
  *previous* message, not this run's result, and that the result arrives on its own. A
  running target keeps its last message from an earlier run, so a mid-run read returned
  text that looked like a finished answer. The `list` state says the same thing in one
  clause: `running (result arrives on its own; do not poll)`.
- `read` stays, and the README now says what it is for. It is the only channel for a target
  `task` cannot reach: another Pi session (`session:<id>`), and `main` as seen from a
  subagent, which has no `task` tool. A task's own result never needs it. Measured over
  local session files, `agents read` was called 64 times and none came after a task had
  finished, so the cost being addressed is the poll, not the capability.

## [0.14.1] - 2026-10-29

### Fixed

- The task widget and the `/task` panel no longer redraw endlessly when a tool call's
  text holds a line break. A `bash` command with a heredoc (or a multi-line `grep`
  pattern, or a multi-line task description) put a raw newline into a one-row widget line;
  pi counts the row as one while the terminal draws two, so every spinner tick printed the
  widget again one row lower until the call ended. It depended on the pane width: once the
  pane was narrow enough for the truncation to cut before the newline it stopped. Terminal,
  tmux and herdr children (raw command from the session file) and durable children (first 50
  characters of the command) were affected; SDK children were not, because their detail is
  JSON-escaped. Every widget and panel row now passes through one function that collapses
  line breaks, and the whitespace around them, into a single space before truncating to the
  width. Thanks @mcom1 (#34).
- A durable task refused because another copy of pi-task, loaded in the same process from
  a different location, holds the store no longer says it is "owned by another Pi process
  (pid <this pid>)". It says another copy most likely holds it (for example after the
  package source was changed in settings and reloaded), that a reload cannot hand a store
  between two copies, and gives the way out: remove a duplicate settings entry if there is
  one, then restart Pi; or run new tasks without durable by setting `"taskBackend": "sdk"`
  in settings and `/reload`, or `PI_TASK_BACKEND=sdk` at startup (the environment variable
  wins over the setting; a durable task that already exists stays on durable). The refusal
  itself is deliberate: a second harness on the same store would treat the running turn as
  interrupted and run it again. A `/reload` of the same package at the same path, loaded
  from its built `dist/index.js` (an ESM file in a `"type": "module"` package), is not
  affected: probed with Pi 1.4.0's loader, not with a live `/reload`, Node's cached module
  is returned, so the lock and the harnesses survive it. A TypeScript-source load is re-run
  on every reload and can still reach this refusal.
- A durable subagent now receives its agent's Markdown body as its `instructions`
  system prompt section. The README says pi-task always appends the agent body
  to the child system prompt, but the durable backend never passed it, so a
  durable child ran with only the task text and no role, such as "read-only
  reviewer". A task resumed with `task_id` is re-pointed at the body of the new
  request. A blank body adds no section, and a resume with a blank body keeps
  the previous one. Terminal and SDK children were not affected.
- Not changed here: durable children still load none of Pi's context files
  (`AGENTS.md`, `APPEND_SYSTEM.md`, `SYSTEM.md`) and never load the content of
  `skills:` entries, though an unknown skill name still fails the task. They run
  no extension hooks, so a guard such as a safety extension does not apply to
  them; only the parent extension tools an agent names in `tools:` are bridged
  in. Containment is the `tools:` allowlist and `readonly: true`, which denies
  write/edit/apply_patch but not `bash`.

## [0.14.0] - 2026-10-26

### Changed

- A durable task now honors `PI_TASK_HARD_TIMEOUT_MINUTES` (default 30 min; `0`
  disables it), which terminal and SDK tasks already did. Durable children had
  no ceiling, so a stalled run could hold a task open forever. **Upgrade note:**
  a durable task that used to run longer than 30 minutes now stops at the
  ceiling unless you raise or disable it. The run is aborted and ends as
  `timeout` (a background task delivers a timeout notice); a user cancel is
  still `cancelled`, except that a cancel landing after a failed ceiling abort
  is reported as the timeout. A run recovered after a restart gets a fresh ceiling from
  the recovery, so Pi's downtime does not count against it. `max_turns` is
  still not enforced on durable tasks.
- Receipts and completion notices of single background tasks (including
  replacements for lost notices and recovered durable runs) open with a
  one-line state for the model,
  `<task id="<id>" state="running|done|failed|cancelled|timeout"/>`, so the
  outcome reads the same on every backend. The backend's own text follows
  unchanged, `details` is unchanged, and comparison messages and foreground
  results are untouched.
- HerdR launches run a short `echo` marker in the new pane and wait for its
  output before `agent start`. `agent start` types the whole command line into
  the pane, and HerdR rejects a line over 1024 bytes while the shell is still
  loading its startup files, so a slow or busy shell used to fail the launch
  with `agent_start_input_failed`. The wait is best effort: a timeout or a
  failed marker never fails the launch. It defaults to 10 s and is set with
  `PI_TASK_HERDR_SHELL_READY_TIMEOUT_MS` (digits up to 600000; `0` skips it).
  Thanks @bailob (#32).

### Fixed

- A `task_id` that matches no known task is now an `unknown_task_id` error
  instead of silently starting a fresh task and dropping the memory the caller
  asked to keep (stray whitespace around the id is ignored). A first use of a
  `conversation_id` still creates its named conversation.
- A finished background task whose completion notice never reached the session
  is no longer silent. That happens when Pi exits or crashes before the notice
  is saved, when a HerdR or tmux task finishes while Pi is closed, and for stale-SDK
  tasks reconciled as failed. Each time a session starts, it posts one short
  replacement per such task (outcome and a pointer to `/task status <task-id>`
  for the user, no result text), unless the delivery guard withholds it. It
  checks the saved session file for each task's delivery id, so a notice that
  was saved is never repeated, and covers tasks finished within the last 7
  days. **Upgrade note:** each replacement can start a model turn when the
  session opens, so the first open after upgrading may replay tasks from the
  last 7 days.
- `conversation_id` is rejected up front when the durable backend is selected,
  with a message that points to `task_id` (the durable backend continues a child
  through it) and to HerdR or tmux. The 0.11.3 note that it "now works on the
  durable backend" was wrong: the launch gate admitted it, then the backend
  refused it with a different message that sent the user back to the setting
  that had just failed. The durable compare rejection is now a separate
  message.
- A HerdR task whose `agent start` is rejected before any input reaches the
  pane (`agent_start_input_failed`, `invalid_agent_argument`,
  `invalid_agent_name`) closes the bare shell pane it split, or the new grouped
  workspace, instead of leaking it. The pane is closed only if it still holds
  the terminal this launch created and hosts no agent. Thanks @bailob (#31).
- The task tool's agent roster is re-rendered every turn through
  `prepareLoadout`, instead of once at registration. A session started in a
  subdirectory used to keep the launch directory's agents while `execute`
  resolved them from `ctx.cwd`, and a role file added or edited mid-session was
  invisible to the model.
- The task tool's declared `outputSchema` now names `usage`, the durable
  backend's child spend ledger. It was already on `details` for every terminal
  receipt, but codemode renders the model-visible tool declaration from the
  schema, so `usage` was discoverable only by a script that tried it. The
  schema also gains a fixture that carries the ledger, so a future strictness
  change cannot drop it silently.

## [0.13.0] - 2026-10-22

### Changed

- Requires Pi `pi-ai` and `pi-coding-agent` 1.4.0 or newer (the peer ranges
  were `*`). pi-task is built and tested against Pi and pi-durable 1.4.0.
- Fast mode forwards the request's `telemetry` and `identity` options, which
  pi-ai 1.4 renamed from `telemetryContext` and added for attribution headers.
- The durable child and run-lifecycle documents store a checkpoint every 64
  deltas, so a long-lived store and its cold-read replay no longer grow with
  every child or task. pi-durable 1.4.0 migrates an existing store when it is
  opened; the migration is one-way.

### Fixed

- The durable backend failed to open on pi-ai 1.4 with `Cannot read properties
  of undefined (reading 'bind')`, because pi-ai now binds `Models.getAuth`
  eagerly and the durable model adapter did not provide it.
- A durable task is no longer parked after five consecutive Pi exits while it
  runs. pi-durable 1.4.0 parks such a task and pi-task never retries a parked
  task, so it would have stayed stuck.

## [0.12.0] - 2026-10-19

### Added

- Experimental in-session agent messaging (`PI_TASK_AGENT_MESSAGING=1` or
  `"taskAgentMessaging": true`). The main agent and its durable subagents get an
  `agents` tool to list each other, send a message, and read an agent's last
  message. Messages to running subagents are steered into their run and
  messages to the main agent start a follow-up turn; no message starts a
  subagent run. A subagent cannot message a sibling with tools or a working
  directory it lacks, subagent messages share a per-session budget that resets
  on user input, and a message cannot imitate pi-task's message framing.
- Experimental cross-session messaging (`PI_TASK_SESSION_MESSAGING=1` or
  `"taskSessionMessaging": true`, separate from in-session messaging). Main
  agents of interactive and RPC Pi sessions of one user list each other and
  send or read through `agents` with `session:<id>` targets, over a private
  file mesh under `~/.pi/agent/pi-task/mesh/`. Delivery is best effort and at
  most once; senders and receivers each cap turns per user input.

### Changed

- Durable tasks run in one store per Pi session,
  `.pi/durable/sessions/<session>.sqlite`, recorded on each task's history
  row. Concurrent Pi sessions in one project can now all run durable tasks.
  Steer, abort, child commands, history browsing, and restart recovery open the
  store recorded for the task. A task resumed by `task_id` from another session
  stays in the store that holds its child. Tasks started before this change
  keep using the legacy project store, `.pi/durable/tasks.sqlite`.

### Fixed

- One Pi process owns a durable store at a time. pi-durable has no
  cross-process locking, so a second Pi session in the same project that
  opened the shared store resumed and re-answered durable work another live
  process was still running. A store is now locked before it is opened, and
  its owner keeps it until it exits. A durable task whose store another live
  process owns is refused before any receipt or history row, with a message
  naming that process. At startup a session opens only the stores holding its
  own running durable work.

## [0.11.10] - 2026-10-17

### Fixed

- The durable backend reopens its harness after a failed open or a closed
  session. A rejected open and a harness closed by a storage error stayed
  cached for the whole Pi process, so every later durable task failed until Pi
  restarted. Non-fatal harness errors are now logged with a `[pi-task]` prefix.
- Bridged durable `grep`, `find`, and `ls` run in the child's configured `cwd`
  instead of the parent process's directory.
- A durable store failure mid-run (`SessionFailed`, for example `SQLITE_BUSY`
  from a second process holding the write lock) no longer rewrites task history
  as `failed`. The run stays `running` on disk and the next open resumes it, so
  the old behavior orphaned a live run that nothing tracked and that could keep
  editing files after the parent was told it failed. History now stays
  `running`, the failure notice says the work is kept, and restart recovery
  delivers the result once.

### Documentation

- The durable docs no longer list usage on failure paths as an open gap, and
  the README states that durable storage survives process death but can lose
  the newest commit on power or host failure.
- The README documents a known limit: a background completion notice can be
  lost if Pi exits after the task is recorded `done` but before the notice is
  saved to the session. The task and its result stay available.

## [0.11.9] - 2026-10-17

### Fixed

- Pi terminal background tasks get a fresh soft turn budget when a session is
  resumed or an explicit follow-up is delivered successfully (#30). Historical turns
  no longer immediately trigger another wrap-up. Lifetime statistics and hard
  timeout anchors stay unchanged; request-budget and wrap-up state are recorded
  for restoration after a parent restart.

## [0.11.8] - 2026-10-16

### Changed

- The `task` tool description no longer lists "file/symbol lookups, 2-3 file
  edits" under "Not for", leaving only "no matching agent", and the proactive
  delegation line now reads "when an agent's description matches" instead of
  "when triggers match". Delegation guidance now rests on agent descriptions
  rather than a fixed size threshold.
- Development dependencies move to Pi 1.3.0 (`pi-ai`, `pi-coding-agent`,
  `pi-tui`, `pi-durable`, `chord`). No runtime changes were needed for Pi
  1.3.0; peer ranges are unchanged.

## [0.11.7] - 2026-10-13

### Fixed

- Durable backend tool results use pi-durable 1.2.0's `output` field. 1.2.0
  renamed `content` to `output` in `ToolExecutionResult`, so adapted parent
  tools returned a result the harness no longer read. Requires Pi 1.2.0 or
  newer for the durable backend.

### Changed

- Development dependencies move to Pi 1.2.0 and TypeScript 7.0.2; the
  removed `pi-server` dev dependency is dropped. Peer ranges are unchanged.

## [0.11.6] - 2026-10-12

### Added

- Parent-only, on-demand `task` skill for delegation workflows, complete
  handoffs, reviewer examples, and resumption; also available with `pi -e`.

### Changed

- Shorter task tool and parameter descriptions retain call-time constraints;
  detailed guidance lives in the skill. Prompt-cost estimates now use compact
  schema JSON and include skill-listing overhead.

## [0.11.5] - 2026-10-09

### Fixed

- Durable child runs follow the parent's `retry` settings (`enabled`,
  `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) when a provider error is
  transient, such as `WebSocket closed`. Before, they always used pi-durable's
  defaults, so disabling or changing retries in Pi's settings had no effect on
  durable children.

## [0.11.4] - 2026-10-09

### Added

- Child transcript stats display TPS for the latest measured run: assistant
  output over the whole run including tool time, minus blocking UI prompt waits,
  matching the main-agent TPS extension. Durable, SDK, and persisted Pi JSONL
  children share the calculation. Durable runs persist the observed TPS in task
  history so the read-only persisted child view shows it. Children finished
  before this version and runs attached mid-run show no TPS rather than a
  reconstructed rate.
- Bundled read-only `advisor` example agent for concrete design trade-offs and
  stalled approaches.

### Fixed

- `/agents` rechecks current editor ownership before opening the inline picker.
  If another extension replaced pi-task's editor after initialization, it opens
  the keyboard-capturing modal instead of an inline picker that cannot receive
  arrow keys, without overwriting the other extension's editor.

- `/agents` switcher and the focused task panel now window long lists around
  the selection with `↑/↓ N more` indicators instead of rendering every row
  and letting the terminal clip the tail, which made rows past the screen edge
  unreachable by keyboard.

- `prepack` now wipes `dist/` before building, so stale compiled modules
  cannot re-enter published tarballs (the v0.11.3 npm tarball carried an
  unused stale module; runtime was unaffected).

- Child TPS no longer uses per-response durations. Native Pi terminal children
  record run timing with overlapping prompt-wait accounting in a custom session
  entry; SDK and durable children use run start/end events. Response durations
  no longer masquerade as whole-run TPS.

## [0.11.3] - 2026-10-08

### Changed

- Task-tool roster lines mark agents that require the reviewer handoff fields
  (`[requires parent_context + proposed_changes]`), sharing the same rule as
  runtime validation so the marker and the parser cannot drift.

### Fixed

- `conversation_id` now works on the durable backend without HerdR or tmux:
  the launch gate honors the `taskBackend` setting alongside `PI_TASK_BACKEND`,
  allows explicit durable preferences without a terminal, and defers invalid
  preferences to the backend resolver's precise error. Terminal and SDK
  conversation behavior is unchanged.

## [0.11.2] - 2026-10-08

### Changed

- Upgrade the Pi development dependency baseline to 1.1.0, keeping runtime peer
  ranges and older-runtime compatibility shims unchanged.

### Fixed

- Child transcripts preserve authoritative tool execution durations, including
  zero durations, without inventing timings for older results that lack them.

- Durable children bridge requested, context-free parent extension tools and
  keep earlier children's bridged tools available across sibling launches.

- Child transcript tool rows honor the configured `outputPad` on Pi 1.1.0,
  including built-in renderers and generic tool output.

- Pi CLI subagents retain native `APPEND_SYSTEM.md` discovery, including trusted
  project precedence and the resumed session's working directory. Agent role
  instructions are appended by a child-only hook instead of replacing the
  discovered append sources (issue #29).

## [0.11.0] - 2026-10-06

### Added

- Child-scoped built-in commands: searchable `/model`, `/thinking`, `/session`
  and `/resume` pickers rendered inside the child transcript overlay, isolated
  from parent session defaults (shared-default saving is disabled; historical
  children stay read-only).

- Live child usage metadata above the child input: cumulative tokens and cost,
  latest-assistant cache-hit ratio, and the child model's own context usage.
  Values come from the child's durable ledger, SDK session, or persisted JSONL
  (signature-cached, no per-render reads). Context reports unknown after
  compaction or reset until a new measurement exists, and subscription /
  auto-compaction badges appear only on explicit child signals.

- Owner-scoped `/agents`: the switcher lists every child belonging to the
  current parent session across leaves, deduplicates runtime state against
  persisted history, and hydrates transcripts from the exact recorded source.

- Plain left/right navigation between child sessions from the same focused
  `/agents` ordering. Arrows act only when the editor is exactly empty with no
  autocomplete or subview open; boundaries clamp and never select main; stale
  or failed loads keep the current view and its draft.

- Tightened child handoff contract: role-neutral integrity bullets, read-only
  and no-side-effect constraints must be honored during verification, and a
  child can no longer end without a report (blocked status states what is
  missing instead of an empty result).

### Changed

- `/agents` selections no longer create native Pi snapshot sessions. Live and
  finished children open as steerable overlays; historical children open as
  read-only transcripts with their snapshot metadata (previously rebuilt
  snapshots showed the parent's model with zero usage and forked a new session
  file on every activation). Existing snapshot sessions keep working and
  return to their parent through `/agents` → main.

- Child status and usage stats share one summary row above the input
  (`reviewer — description · running · elapsed · tools · ↑in ↓out R $cost
  context`), separated by ` · `. Narrow widths truncate the description before
  the stats and never add a second metadata row.

### Fixed

- Durable child attribution: the conversation id is persisted when the child
  is admitted instead of at settlement, and background terminal writes no
  longer clobber it with an unset value, so completed children stay browsable
  from `/agents` and `←/→` after a restart. Legacy history rows missing the id
  are resolved from the task-id-specific durable owner mapping; explicitly
  mismatched or foreign-owner rows still fail closed.

- Model-less durable requests are rejected before a child mapping is created,
  leaving no orphan steerable state (the original admission failed only after
  `no_model` settlement).

### Removed

- The inert `canReplaceSession` controller dependency. Hosts constructing
  `TaskWidgetControllerDeps` manually no longer need to provide it; session
  replacement decisions now live entirely in Pi's native switching flow.

## [0.10.1] - 2026-10-04

### Fixed

- Durable children now run at the agent's configured `thinking` level. The
  durable path stored only the model and cwd, so a child fell back to the
  harness default `off`; for `opencode-go/deepseek-flash`, whose
  `thinkingLevelMap.off` maps to `"disable"`, that made the provider reject the
  request with `400 {"model":"deepseek-flash"}`. Agent frontmatter levels are
  validated before they reach `pi.agent.thinkingLevel`; unrecognized values are
  still left unset. Verified live: a `general` task on
  `opencode-go/deepseek-flash` now completes with `thinkingLevel: "high"`
  stored on the child.

- Durable OpenCode requests send a plain UUID as the `x-opencode-session`
  header — the same shape Pi's own generation sends — instead of the decorated
  `pi-task-durable-<uuid>` id. Only `opencode`/`opencode-go` requests carry the
  header. This corrects the header format; it was not the cause of the
  `400 {"model":"deepseek-flash"}` failure (both values produced the same
  error).

## [0.10.0] - 2026-10-04

### Added

- Experimental **durable backend** (`PI_TASK_BACKEND=durable`): subagent work
  runs as pi-durable conversations over SQLite (`<piDir>/durable/tasks.sqlite`)
  so a parent crash no longer loses in-flight children — the next session
  resumes the interrupted submission and delivers the result. Child ownership
  uses find-before-create keyed by task id; submissions use replay-stable
  `requestId`s keyed by the parent tool-call id, so distinct follow-ups reuse
  the child without collapsing into one submission. Transcript steering is
  atomically admitted only during an active child run; accepted follow-ups
  remain part of the task lifecycle and produce one final recovery delivery.
  Durable tasks are steerable and cancellable from the panel and `/task cancel`;
  foreground, live-background,
  and recovered aborts preserve the `cancelled` phase; successful completion
  receipts surface the child's spend as `usage`. Startup keeps stale-SDK
  reconciliation independent from durable recovery, preserves unclassified
  history and live or uncertain process owners, treats only ENOENT as missing
  storage, and makes a durable task retryable only when its exact current
  request has no persisted submission. Model requests use the
  current Pi session's runtime registry/auth (credentials are not copied into
  durable storage). Requires the optional packages `@earendil-works/pi-durable` and
  `@earendil-works/chord`. Deferred
  provider responses, durable conversations (`conversation_id`), compare mode,
  and the Claude runtime are not supported on this backend yet. See
  `spike-pi-durable-backend.md`.
- Durable child conversations now stream into the existing task view: foreground
  runs open the focused panel while the tool waits; background and recovered
  runs keep a compact live row and open the same transcript on demand. Durable
  snapshots restore in-flight activity after restart; cumulative tool counts are
  independent of the bounded transcript window.
- Added `/agents` to switch from the parent conversation into a Pi-native
  snapshot of a currently tracked subagent transcript. The inline picker marks
  the shown task; `main` returns to the parent session, `Esc` cancels, and the
  picker does not stop tasks. Pi JSONL and SQLite-backed durable transcripts
  are projected into native Pi user/assistant/tool messages. Available thinking
  is rendered by Pi's standard assistant component. These snapshots are not live and do not
  steer or modify the task; `/task list` remains the live, steerable full-screen
  view. The task overlay is scrollable with ↑/↓ (±3 lines), pgup/pgdn (±10),
  and the mouse wheel; its editor steers a running task. Panel rows render tool
  activity through Pi's per-tool renderers (`$ command`, `read <path>`,
  `grep /pat/ in dir`) instead of a generic name + JSON dump. SDK child
  transcripts read the exact session file captured when the child session
  opens, and while a transcript overlay is open a 700 ms repaint tick turns
  session-file growth into live updates.
- Fixed durable tasks failing on OpenCode providers with `400 MissingSessionID`
  (`x-opencode-session`): pi-durable generation calls `streamSimple` without a
  session id, and the OpenCode provider rejects headerless requests. The
  durable Models bridge now injects a stable per-harness routing id
  (`pi-task-durable-<uuid>`) as `options.sessionId` for `opencode*` providers,
  respecting an explicit session id when present.
- Fixed the steer input in the transcript overlay never activating the real
  editor: the theme capability check demanded `borderColor`, which Pi's
  general `ui.custom` theme does not carry. `createSteerEditor` now adapts
  the host theme (borderColor from the `borderMuted` token, select list via
  `getSelectListTheme`) and only falls back to the minimal input when the
  theme cannot support an editor at all.

### Changed

- Bare `/task` now toggles the compact task progress monitor in the TUI;
  hiding it does not pause or cancel work and disables navigation of invisible
  task rows. The monitor remains visible by default. `/task list` opens the task
  browser in the TUI (`↑↓` select, `enter` opens a transcript, `x` stops/dismisses,
  `esc` closes) and prints the durable-conversation listing headlessly. The
  monitor and agent transcript switcher are independent; `/task status` and
  `/task cancel` retain their task-control behavior. Settled transcripts are
  read-only so they cannot admit untracked follow-up work.
- Durable OpenAI Codex Responses children now request a detailed provider
  reasoning summary when reasoning is enabled and the request still uses the
  default `auto` summary. The effort level and explicit summary choices are
  preserved; available summary text flows into the existing transcript thinking
  block, while opaque reasoning signatures stay hidden. Detailed summaries may
  add output tokens.
- The full-screen transcript overlay now budgets the transcript pane against
  the exact rows left by the hint and steering editor. Multiline editor input
  no longer makes the oldest transcript lines unreachable, and short terminals
  keep the editor's cursor row visible without overflowing the screen. Overlay
  rows also restore the surface background after nested SGR resets.

### Added

- Replay safety for fresh task starts (adapted from Pi Durable's subagent
  pattern): a fresh start is identified by an intent hash (agent, prompt,
  cwd, mode) recorded on the durable registry entry, and a re-invocation of
  the same delegation is answered with the live task — `duplicate_start` in
  the structured result, with its `task_id` — instead of spawning a twin.
  Resumes, comparisons, other sessions' tasks, and finished tasks never
  deduplicate.

- The `task` tool now declares pi 1.0.0 tool metadata: `annotations`
  (`readOnlyHint: false`, `openWorldHint: true`) so permission extensions can
  classify task calls truthfully, and an `outputSchema` whose
  `structuredContent` mirrors the result `details`. Codemode scripts calling
  `tools.task(...)` now receive structured data (phase, task ids, status,
  report sections, failure diagnostics) instead of having to parse the text
  content; error results carry the same data. The model-facing text result,
  `details`, rendering, and delivery are unchanged.

### Fixed

- The durable backend now honors fast mode. Durable children run no user
  extensions, so the parent's fast-mode extension (for example `gpt-config`)
  never applied its priority service tier to them, and the durable execution
  path ignored `fast` entirely. Durable and SDK children now request
  `service_tier: "priority"` for Codex models in the configured fast list when
  the agent's frontmatter, the session's `--fast` flag, or the parent's
  persisted `gpt-config` `fastMode` enables it. Terminal children are unchanged:
  they still load the user's extension and let it shape their requests.

- Fast Mode now honors `samplingParamsByThinkingLevel` from `models.json`, the
  per-thinking-level sampling overrides added in pi 1.0.2. The fast-mode request
  builder mirrors pi-ai's `buildBaseOptions`, which now resolves model defaults,
  then the effective thinking level's overrides, then the request's; without
  this, fast-mode requests silently ignored the configured per-level sampling
  while normal requests applied it. On pi 1.0.0/1.0.1 the field is absent and
  behavior is unchanged.

- SDK subagent sessions now inherit extension-registered providers from the
  parent session's model registry (for example `antigravity` registered by an
  OAuth package). Child sessions intentionally load no extensions, so models
  pinned to a package-registered provider previously failed auth resolution
  with "No API key found for <provider>" even when valid credentials existed.
  Registered providers are re-registered into an isolated child runtime via
  the public registry facade; parents without registered providers are
  unchanged.

## [0.9.0] - 2026-09-25

### Added

- ACP parents now link a task's child Pi session to the parent `task` tool call,
  so Zed can open the subagent as a child thread. The link is written as a
  `task-session` session entry, and only once the child transcript exists on
  disk.

### Changed

- Automatic (`auto`) backend selection now prefers a HerdR pane whenever one is
  available, falling back to the ACP SDK backend and then tmux. A session that
  inherits a stale `PI_ACP=1` no longer silently runs its tasks in-process
  without a pane.

## [0.8.1] - 2026-09-22

### Fixed

- SDK comparison deliveries now persist `comparisonDelivered` for both siblings,
  preventing already-delivered reports from replaying after a Pi restart.
- Terminal and comparison foreground history preserves `timeout` instead of
  reporting a timed-out task as `failed`.
- Successful background probes reset consecutive polling errors, so transient
  backend failures do not accumulate across healthy checks.

### Changed

- Background task receipts and task guidance now state that results are
  delivered automatically and should not be polled; resume and SDK receipts
  use the same durable-delivery wording.

## [0.8.0] - 2026-09-22

### Changed

- Peer and development dependencies now target Pi `0.87.0`; TypeBox is pinned to
  `1.3.27` and the published peer range follows the tested compatibility line.
- The task-local Fast Mode provider bridge now uses Pi `0.87.0`'s
  `TranscriptContext` contract while preserving native streaming options and
  priority service-tier behavior.

## [0.7.4] - 2026-09-13

### Added

- Synchronous (`background: false`) task results now name their durable
  `task_id` in the model-visible content, so a sync task can be resumed or
  reviewed by the parent instead of only the async receipt carrying the id.
  SDK and Claude Code tasks state that session resume is unavailable rather
  than promising it.
- SDK foreground runs now persist a durable task-session history row (status,
  mode, and the child session file), so `/task status` and transcript review
  work for them the way they already do for terminal foreground runs.
- Task call rows and task result rows show a `sync`/`async` label.
- The wall-clock safety ceiling is now configurable and can be disabled
  (issue #28): `PI_TASK_HARD_TIMEOUT_MINUTES` takes a positive number of
  minutes or `0` to disable the ceiling, keeping the 30-minute default for
  absent or invalid values. The turn-based `max_turns` soft limit keeps
  applying independently for terminal background tasks, and an SDK run no
  longer arms its timeout timer for a disabled or oversized ceiling (Node
  coerces such delays to 1 ms).

## [0.7.3] - 2026-09-10

### Changed

- The `task` tool's model-visible surface costs ~892 tokens per turn instead of
  ~1,480. The description is now capability only, and the handoff contract moved
  into the schema where `required` enforces it.
- `agent_type`, `description`, and `prompt` are now required by the schema. Pi
  validates tool arguments against `parameters` before `execute`, so a missing
  field is rejected with the property named. Runtime validation remains the
  second layer for what the schema cannot express: a stale `operation`, blank
  strings, and the reviewer cross-field requirement.
- Task calls accept an optional `thinking` level (`off`, `minimal`, `low`,
  `medium`, `high`, `xhigh`, or `max`). Agent frontmatter remains authoritative;
  the call-level value applies when the agent leaves it unset, across Pi, SDK,
  Claude Code, and comparison launches.

### Added

- `/task` command for task control: `/task` or `/task list` lists durable
  conversations, `/task status <id>` inspects a task, and `/task cancel <id>`
  cancels a live one.
- `npm run cost` prints the model-visible `task` surface budget.

### Removed

- `operation` and `fast` on the tool. Start and resume are told apart by
  `task_id`, status and cancel live on the `/task` command, and `fast` is a
  session flag plus agent frontmatter. A payload that still carries either field
  is rejected rather than ignored, so a stale control call cannot launch work and
  a dropped service-tier preference cannot silently downgrade a child.

### Changed (continued)

- `pi --fast` now covers the whole session. The parent registered the flag but
  only the child branch read it, so a child's fast mode was reachable only from
  the task request or agent frontmatter, and the parent's own calls were never
  fast. The flag now reaches children through `resolveTaskFastMode` and installs
  the same provider bridge for the parent, so one flag covers both. An agent's
  frontmatter still overrides it. The built-in fallback also covers
  `openai-codex/gpt-5.6-luna`.
- The main extension entry installs the parent-side Fast Mode bridge after
  startup and handles isolated terminal children from the same flag owner.
  Pi-task and another extension that owns `--fast`, such as pi-codex-fast,
  cannot be loaded together.

## [0.7.2] - 2026-09-08

### Added

- `status` control results now expose structured lifecycle timing, runtime/session metadata, available transcript metrics, persisted result diagnostics, and verified terminal exit codes.

### Fixed

- Backend capability preflight now runs before new durable conversation mappings or task session artifacts are materialized.

## [0.7.1] - 2026-09-08

### Added

- Claude Code is available as a terminal child runtime through `runtime: claude` or `model: claude-code/<model>`, with translated tool, permission, and thinking settings plus durable session identity and restart-aware completion tracking.
- Terminal subagents support neutral, opt-in environment forwarding through `PI_SUBAGENT_FORWARD_<NAME>`, with configurable prefixes, deterministic conflict diagnostics, and matching tmux/HerdR behavior.

### Fixed

- Tmux terminal launches now shell-quote child environment values instead of interpolating them as executable shell text.
- Claude and Pi terminal handles now verify runtime identity before control or cleanup; unsupported Pi skills on Claude tasks fail explicitly instead of being silently dropped.
- Durable conversation resume now repairs and validates the child JSONL path before relaunching; provider error/aborted results no longer reuse stale assistant text; tmux outages remain retryable instead of being treated as dead panes; and SDK background records are reconciled after a host restart.
- HerdR 0.9.0 stalled-prompt responses that omit the server lifecycle baseline now fall back to the captured pre-submit sequence while retaining identity-safe retry checks.

### Changed

- Peer/dev dependency ranges now target the tested Pi 0.85.1 compatibility line; the lockfile updates matching transitive Pi packages to 0.85.1, while TypeBox remains pinned to 1.3.7 as required by Pi.
- Unchanged terminal-session JSONL scans reuse bounded file-signature caches, reducing repeated tool-stat parsing during polling without changing progress semantics.
- Mixed or partially-owned comparison groups now emit a diagnostic when restore defers them, while preserving the no-cross-session-report safety policy.
- Registry and task-history persistence uses atomic replacement with a cross-process lock. Background completion delivery defaults to `followUp` and debounces notifications settling together; `steer` remains an explicit opt-in.
- Release metadata now keeps `package-lock.json` aligned with the package version and no longer auto-pushes from npm's `postversion` hook.

## [0.7.0] - 2026-09-05

### Added

- Turn-based soft limit for terminal subagents (opt-in): agent frontmatter `max_turns:` or `PI_TASK_MAX_TURNS` caps a child by completed assistant turns instead of only the 30-minute wall clock. At the limit the polling loop steers a wrap-up through the existing backend-aware steer (permission prompts stay open; turns do not advance while a human decides), allows a grace window, then settles with the child's partial assistant text plus a limit note instead of discarding local findings. The limit is resolved at launch and persisted on the registry entry, so restore and live-resume reattach keep enforcing it; foreground tasks keep wall-clock only.
- Session-scoped background-task ownership: registry entries record the owning Pi session id and process pid. Another session's process no longer adopts, steers, times out, or delivers tasks it did not spawn — restore is gated on ownership, comparison replay from durable history skips groups owned elsewhere, and an explicit `conversation_id`/`task_id` resume transfers ownership to the resuming session. When the owning process is provably dead, recovery runs without adoption: finished tasks are settled from their session transcript, and an orphaned live pane with no consumer left is terminated and receipted (the timeout lives in the parent polling loop, so strict owner-only restore would leak crashed owners' children).

### Fixed

- Long subagent prompts no longer break the tmux backend: the system prompt travels via a prompt file and the task prompt is deferred past pane creation instead of being embedded in the `tmux split-window` command string (tmux rejects commands beyond its length limit, so panes were never created for large agent bodies).
- `fast: true` agents now launch on the herdr backend (the herdr-managed state extension is passed only when child extensions are disabled), and single-path launch failures surface the underlying command failure message and stderr tail instead of a masked generic error.
- Task session lookup resolves transcripts from the recorded artifact roots (issue #21): `findJsonlSessionByName` probed a legacy `<piDir>/artifacts/sessions` root no writer has used since the task-artifacts rework, returning null for every call — settlement never stamped `sessionRef` into history and task_id resume silently spawned a fresh session. The lookup is history-driven now, probing the entry's recorded root, the current tasks root, and the legacy root; all discovery (repair and settlement sites) is id-scoped so a session-name collision cannot adopt another task's transcript; persisted history records are validated at the read boundary (corrupt elements dropped, missing fields degrade to fallback probes instead of throwing); the resume repair merges only `sessionRef` so newer on-disk metadata wins; and the resume artifact-dir guard fires only when the recorded dir is gone and no usable transcript exists.

### Changed

- Peer/dev dependencies bumped to `@earendil-works/pi-ai` / `pi-coding-agent` / `pi-tui` `^0.85.0`; `test/conversation.test.ts` joined the default test script.

## [0.6.0] - 2026-09-03

### Added

- Dual model subagent configuration and evaluation comparison:
  - Subagent frontmatter supports `models: [...]` or comma-separated list of models, with `model` falling back to `models[0]` for backwards compatibility.
  - Optional `compare: true` flag in the `task` tool schema to evaluate two configured models side-by-side.
  - Workspace safety gate: `compare: true` requires an effective allowlist of known non-mutating tools; bash, mutation tools, and unknown extension tools are rejected even for `readonly: true` agents.
  - Sibling task orchestration: spawns linked subagent tasks (`${id}-m0`, `${id}-m1`) with independent panes/sessions, persists comparison metadata for terminal restoration, and tracks foreground siblings in the TUI panel.
  - Side-by-side comparative report: aggregates status, duration, tool call counts, and outputs into a clean comparative table and detailed model cards while reserving space for task metadata and both model cards.
  - Restart-safe grouping: recovery rebuilds comparison groups from registry plus history, replays an undelivered grouped report into the loading session at most once (delivered groups are marked in `task-session-history.json`), and records restored completion times from the session JSONL rather than restore time.

### Fixed

- Error-path hardening from the live restart-rehearsal audit: background polling and the SDK background lifecycle can no longer leak unhandled rejections when durable writes fail mid-settlement; a failed registry-removal write can no longer trigger a resource re-close (herdr close is not idempotent); restore-time durable-write failures retain entries instead of aborting extension registration; backend CLI calls (tmux/herdr) are bounded by a 30s kill timeout so a wedged CLI cannot stall completion and timeout checks forever; the task widget degrades to an empty transcript instead of throwing when a session directory is unreadable.
- Follow-up hardening from independent dual-model audits: settled tasks are retired unconditionally even when panel callbacks throw (polling and cancel paths); the cleanup receipt is written before the history record so a registry outage can never rewrite a settled phase; restore synthesizes the terminal history record for receipt-only crash windows — preserving already-delivered comparison markers — so comparison reports survive restarts in that window; the default CLI kill-timeout is pinned by test.

## [0.5.3] - 2026-08-27

### Changed

- Task tool definition slimmed to protect model context: the tool description is ~35% shorter, the PROACTIVE agent block lists agent names instead of repeating each agent's full description (descriptions already appear in the agents list), schema parameter descriptions were tightened, and `promptGuidelines` no longer duplicate usage rules already stated in the description. All contract semantics are preserved (prompt-contract fields, reviewer gate, background default, verification policy, task-control operations); a test now guards the description's size budget.
- Second slimming pass: `promptGuidelines` removed entirely — the three additive lines were folded into the tool description, making the description the single source of usage guidance (kills the duplicate-guidance class). Schema descriptions became lean call-time pointers that reference the prompt contract instead of restating its eight fields. Tests guard the description size budget (2500 chars), the schema description budget (1300 chars), and forbid reintroducing a `promptGuidelines` block. Model-visible task tool: ~1.7k → ~1.35k tokens in a bundled-agent setup.
- Third slimming pass: dropped usage note 1 and the orchestration-patterns line from the description (both duplicated the purpose paragraph and parent workflow guidance respectively); `formatAgentList` no longer renders the `(source)` tag or a leading `PROACTIVE — ` prefix (the PROACTIVE block header already marks those agents); `promptSnippet` shortened; `fast`/`cwd`/`background` schema descriptions tightened. Model-visible task tool: ~1.35k → ~1.23k tokens.

## [0.5.2] - 2026-08-25

### Fixed

- Rejected start/resume requests no longer return one generic `Invalid task request: expected a start/resume request.` message. The tool now names each problem it found — unknown operation values, missing/mistyped fields, blank `parent_context`, malformed `proposed_changes`, or reviewer tasks missing their structured inputs — in both the tool-result text and `details.reason`, so a model can repair its next call without guessing.
- Providing `parent_context` that is empty after trimming now rejects the start/resume request for every agent type; v0.5.1 accepted it and passed an empty string through for non-reviewer tasks. Reviewer tasks already required a non-empty value.
- `operation: "resume"` is now accepted as an explicit alias of `operation: "start"`. Previously any value other than exactly `"start"` (including the intuitive `"resume"`) was rejected even though resume is expressed through `task_id`/`conversation_id`; the schema union, parser, and tool description all accept both spellings now.

## [0.5.1] - 2026-08-25

### Fixed

- The child's literal status word now reaches the parent when it falls outside the canonical `success | failure | blocked | partial` vocabulary. Previously a child reporting `<status>stalled</status>` was silently normalized to `unknown`; the word never appeared in the parent-visible result text. The parser still normalizes for the status field, but the raw word is now surfaced as a warning line in the tool-result content and background `task-complete` notification, and persisted as `raw_status` in details and `rawStatus` in task-session history.
- `structured_result` in tool-result details now carries `{ status, raw_status, valid }` instead of a bare boolean (the name promised an object). Legacy boolean values from older records still render; a structured envelope with a non-canonical status now renders its findings/evidence sections in the TUI instead of collapsing to plain text.

### Changed

- Peer and dev dependencies bumped from `^0.84.1` to `^0.84.3` (no API changes consumed; `clampThinkingLevel` and the compat entry are unchanged).

## [0.5.0] - 2026-08-19

### Added

- Interactive task panel below the editor: press `↓` on an empty prompt to enter the task rows, `↑/↓` to navigate, `Enter` to open a task's live transcript view, `x` to stop or dismiss, `Esc` to return to typing. The editor wrapper steps aside when another extension owns a custom editor (panel stays display-only).
- Live transcript view with steering: `Enter` on a task row replaces the main view with the task's running transcript rendered with pi's native message/tool components; typing + `Enter` steers a running tmux/HerdR task, `PageUp`/`PageDown` scroll back through the tail, `Esc` returns. SDK children show live tool activity (no session JSONL) and cannot be steered from the panel.
- Delivery guards: a background result is never delivered into a different conversation or onto a `/tree` branch that no longer contains the spawn point; it stays recoverable in task-session history and the child session file.
- Background completion is now idempotent per task id: a duplicate `completeTask` call never re-delivers the result notification or re-closes the terminal resource.
- Finished tasks linger in the widget with status icons (`✓` done, `■` cancelled/aborted, `✗` failed/timeout) — done rows for ~5s, others ~30s — and stay listed while the panel is focused.

### Changed

- The task widget now renders below the editor (was above) so `↓` on an empty prompt can enter the panel; transcript JSONL is re-parsed only when the session file actually grows (signature-cached) instead of on every TUI repaint.

## [0.4.5] - 2026-08-18

### Fixed

- Fixed a load failure of the packaged extension on Pi 0.84.2 runtimes (`Failed to load extension ... Cannot find module .../pi-ai/dist/compat.js/api/openai-codex-responses`). The fast-mode bridge imported pi-ai through deep subpaths (`api/openai-codex-responses`, `api/simple-options`) that the Pi extension loader cannot resolve because it aliases the pi-ai root to the bundled `compat.js` entry. All pi-ai imports now go through `@earendil-works/pi-ai/compat`, and the base stream options are built by a small local mirror instead of importing pi-ai's internal `buildBaseOptions` helper.

## [0.4.4] - 2026-08-17

### Added

- Optional task-local `fast` mode for configured OpenAI/OpenAI-Codex children. Fast mode applies the priority service tier without changing the selected model or thinking level or writing shared configuration, and leaves unsupported/unlisted models on their normal streamer. Task value takes precedence over agent frontmatter `fast:`, which takes precedence over the default `false`. Models are matched against `pi-codex-fast.json` under the Pi agent directory (`enabled` ignored, file never written), falling back to the built-in gpt-5.4/gpt-5.5 list when the file is missing or invalid. Terminal children use an isolated provider bridge (`--no-extensions` + explicit extension); SDK children keep extension discovery disabled and inject one inline bridge.

## [0.4.3] - 2026-08-17

### Added

- Added explicit `operation: "start"` mode for the `task` tool for providers that require an operation discriminator; start/resume requests may still omit `operation`.

### Fixed

- Malformed `status`/`cancel` control requests (missing task id or mixed with start/resume fields) now return a specific `invalid_task_control_request` diagnostic instead of falling through to a generic start error.

## [0.4.2] - 2026-08-12

### Added

- Added `PI_TASK_COMPLETION_DELIVERY` for background task-completion delivery (issue #15). `steer` is the adaptive default: while the parent streams, results fold into the current turn mid-work without a dedicated completion turn; while idle, a turn still triggers so autonomous runs react (requires Pi 0.32+). `followUp` restores the pre-0.4.2 behavior (one forced turn per completion); `nextTurn` delivers queued results with the next user prompt — a queued result is held in memory and lost if the session ends before the next prompt (`nextTurn` requires Pi 0.34+).

## [0.4.1] - 2026-08-07

### Added

- Added explicit per-agent native Pi skill loading for terminal and SDK subagents, with fail-closed unknown-skill handling.
- Added structured reviewer handoff requirements for parent context, proposed-change semantics, acceptance criteria, and evidence.

### Changed

- Aligned bundled and global agent prompts and simplified generated workspace handoff wording.

### Fixed

- Fixed bundled agent catalog descriptions and removed stale or unavailable tool references from agent templates.
- Corrected the documented global agent path and added prompt regression coverage.

## [0.4.0] - 2026-08-07

### Added

- Added provider-safe `task` control operations for durable task `status` and backend-aware `cancel`, with explicit SDK cancellation refusal.
- Added durable cancellation and cleanup receipts with restore retry handling.

### Changed

- Updated the development baseline to Pi 0.84.1 and TypeBox 1.3.7.
- Hardened polling, resume, tmux, and HerdR lifecycle ownership against stale completion and resource replacement races.

### Fixed

- HerdR structured missing-resource errors now correctly distinguish dead panes from unavailable control, while grouped cleanup fails closed and ungrouped workspace cleanup remains recoverable.

## [0.3.9] - 2026-08-05

### Fixed

- HerdR initial prompt retries now require the exact `agent_prompt_stalled` error and its versioned lifecycle baseline, target the captured named agent, verify its terminal process group and newer lifecycle sequence (including valid `idle` transitions), and skip destructive cleanup when identity cannot be verified.

## [0.3.8] - 2026-07-28

### Added

- Optional validated `cwd` task input for running children in parent-created Git worktrees across SDK, tmux, and HerdR backends. The cwd is persisted for resumed launches; pi-task does not own worktree creation, merge, or cleanup.

### Fixed

- Reject foreground relaunch of an already-running durable task instead of starting a second child against the same session.

## [0.3.7] - 2026-07-22

### Changed

- Migrated the HerdR backend to HerdR 0.7.5's topology-first native agent launch API, preserving caller-tab affinity for ungrouped tasks and shared workspaces for grouped tasks.
- Updated the development and test baseline to Pi 0.81.0 and Pi's supported `typebox` package while keeping runtime peer dependencies host-provided.
- HerdR task completion now uses Pi session JSONL plus live agent detection instead of an exit sentinel.

### Fixed

- HerdR-backed tasks now pass the multiline system prompt through a file and submit the raw task prompt after agent startup, avoiding control-character rejection without wrapping user instructions as a file attachment.
- Hardened parallel HerdR launch and cleanup ownership by tracking task pane identities and serializing lifecycle mutations.

### Removed

- Removed `PI_TASK_HERDR_SHELL`; native `herdr agent start` no longer launches tasks through a configurable shell wrapper.

## [0.3.6] - 2026-07-21

### Fixed

- Tmux-backed background subagents now launch detached, preserving focus in the parent pane during parallel delegation.
- Removed an invalid extension-load-time tool inventory call that prevented pi-task v0.3.5 from loading.

## [0.3.5] - 2026-07-21

### Added

- `PI_TASK_TOOL_NAME` opt-in configuration for the delegation tool name; `task` remains the default and `Agent` enables Claude Code-compatible naming.

### Fixed

- SDK background tasks now deliver success and failure results to the parent, and all execution paths preserve child-reported outcome separately from runtime completion state.
- Subagents exclude the configured delegation tool name, preventing nested task delegation after a tool-name override.

## [0.3.4] - 2026-07-21

### Fixed

- Bundled agents now inherit Pi's configured/current model rather than requiring `opencode-go/deepseek-v4-flash`; explicit user and project agent models still take precedence.
- Test and smoke scripts no longer force `PI_XAI_SIDE_TOOLS=0`.

## [0.3.3] - 2026-07-21

### Fixed

- HerdR-backed tasks on Windows can use `PI_TASK_HERDR_SHELL` or automatic Git `sh.exe` detection instead of requiring `sh` on the HerdR daemon's `PATH`.

## [0.3.2] - 2026-07-19

### Added

- Configurable tmux pane orientation via `PI_TASK_TMUX_SPLIT=auto|horizontal|vertical`, with aspect-ratio detection in auto mode.

## [0.3.1] - 2026-07-17

### Fixed

- Launch ungrouped HerdR tasks in the caller's tab while retaining dedicated shared workspaces for grouped parallel tasks.
- Serialize grouped HerdR workspace launches and retain shared workspace ownership across concurrent tasks.
- Close only the task pane when grouped workspace state is unavailable after a Pi restart, preventing cleanup from terminating sibling tasks.

## [0.3.0] - 2026-07-13

### Added

- Optional HerdR execution backend with geometry-aware, serialized pane spawning, socket/terminal ownership checks, durable resume steering, and parent-owned cleanup.
- `PI_TASK_BACKEND=auto|herdr|tmux|sdk`; `auto` uses HerdR only when Pi already runs in a HerdR-managed pane.

### Changed

- Task titles now prefix the agent name with `⚙` (for example, `⚙ reviewer`) in initial, live-progress, and completion output.
- Task lifecycle persistence records completion before terminal cleanup, preventing orphaned widget entries.

### Fixed

- HerdR steering sends text followed by exactly one Enter.
- HerdR child exit sentinels no longer race the parent completion poller.
- Removed dead internal declarations and registered all behavioral tests in the package test command.

## [0.2.6] - 2026-07-10

### Added

- SDK widget regression coverage for tool events, polling isolation, lifecycle invalidation, and background settlement.

### Changed

- Non-tmux SDK task widgets now update only on task state changes instead of repainting continuously.
- Foreground SDK task results now use the same structured expand/collapse result contract as tmux and background tasks.

### Fixed

- SDK task widgets retain bash invocation details, render the newest tool call, and keep background rows until SDK settlement.
- Tmux foreground tasks continue using JSONL tool-stat polling after backend discrimination was introduced.

## [0.2.5] - 2026-07-10

### Added

- `test/taskWidget.test.ts` coverage for foreground/background widget spacing, connector layout, collapse behavior, and waiting/done/error states.

### Changed

- Task launch receipts now show the exact subagent JSONL path instead of tmux session/artifact directory lines.
- Foreground textual progress now mirrors the background receipt shape to avoid duplicating the widget's latest tool-call line.
- Background widget now uses the same two-line header/detail tree layout as foreground.
- `task` docs and schema now require a stronger prompt contract: goal, non-goals, write/read policy, stop condition, and verification recipe.
- `npm test` now includes `test/taskWidget.test.ts`.

### Fixed

- Foreground widget now collapses in-flight tool-call output instead of repeating many lines.
- Background widget spacing/indent is visually aligned across waiting, running, done, and error states.
- Removed stale harness references and dead foreground-progress `outputLines` plumbing.

## [0.2.4] - 2026-07-03

### Added

- Rich tmux subagent failure diagnostics: reports expected session dir, JSONL presence, startup hints, and pane tail when available.
- `PI_TASK_CHILD_NO_EXTENSIONS=1` to run child Pi sessions with `--no-extensions` while debugging extension-load crashes.
- Shared task title renderer for consistent foreground/background task title formatting.
- Polling regression coverage for overlapping background poll ticks.

### Changed

- Background task receipt text is shorter: removes extra tmux/session parentheticals.
- Background task completion uses theme `toolSuccessBg` instead of hardcoded ANSI RGB.
- Running and completed task UI spacing is aligned for task titles, stats, and expand/collapse hints.
- `npm test` now includes `test/polling.test.ts`.

### Fixed

- Background polling now reads subagent sessions from `artifacts/tasks/sessions/<taskId>` instead of the artifacts root.
- Background polling now uses an in-flight guard so slow poll ticks cannot duplicate completion notifications.
- Timeout/pane-exit diagnostics no longer collapse into an opaque “Subagent pane exited” message when session artifacts exist.

## [0.2.3] - 2026-07-02

### Added

- Bundled **general** agent; roster **explore**, **scout**, **general**, **reviewer** (removed bundled worker / planner / vision).
- Agent YAML: **`hidden`** (exclude from catalog + block `task` invoke), **`proactive`** (PROACTIVE block in tool description), **`readonly`** (deny write/edit/apply_patch/harness; bash allowed).
- `resolveTaskAgentPreflight`, dynamic `buildTaskToolDescription(agents)` catalog from discovered agents.
- Task prompt **Workspace scope** section (`buildTaskPrompt`); parent guideline for absolute repo paths when cwd ≠ target.
- `test/prompt.test.ts`; smoke check that `pi --version` meets peer `@earendil-works/pi-coding-agent` (skip if `pi` not on PATH).
- Frontmatter parsing tests (`hidden` / `proactive` / `readonly`).

### Changed

- `TASK_PROMPT_INSTRUCTIONS` aligned with XML result envelope; `TASK_RESULT_XML_INSTRUCTIONS` use `<summary>` (not stale `<episode>`).
- Bundled `explore` / `scout` agent docs: workspace rules; deduplicated bullets.
- Background task expand hint: closing `)` uses dim theme (was default white after inner ANSI reset).
- Foreground task widget: status line stays one row; tool lines capped (5) in onUpdate + bottom widget (8) to avoid overlapping agent • tools • duration when >10 toolcalls.
- Foreground sticky `renderCall`: show `agent • description` until elapsed ≥1s or tool count &gt;0 (no static `0 toolcalls • 0s`).
- `readProgress(sessionDir)`: same path as `countToolUses` for foreground polling (fixes reviewer path mismatch).
- Foreground sticky `renderCall`: agent `toolTitle`; tool count `text`; duration `success`.
- Task result body (foreground + background): stats use **`muted`** toolcalls + **`success`** duration (`formatElapsed`); sticky `renderCall` while running keeps **`text`** tool count (widget-style).
- Task-complete notification title: agent `toolTitle`, description `muted` (aligned with foreground sticky).
- Background: collapsed result shows **one** latest `⎿` tool line (not full multiline stream); bottom widget **1** tool line per background task (foreground widget still 8).

## [0.2.2] - 2026-07-01

### Added

- **Structured task results.** `parseResultXml` accepts canonical `<result>` tags
  and agent `<episode>` aliases (`sources` → evidence, `blockers` → caveats,
  `checks` → next_steps, `decisions` → findings). `buildTaskEnvelope` maps
  parsed XML into tool `details` for the TUI.
- **Shared result rendering.** `renderTaskResultBody` powers foreground
  `renderResult` and background `task-complete` notifications (Summary /
  Findings / Evidence / Files / Caveats / Next steps, Ctrl+O expand).
- **Foreground progress Ctrl+O.** `renderCall` respects `context.expanded`;
  sticky header shows recent tool lines when expanded (no duplicate `⎿` glyphs
  in the result body).
- **`lifecycle/completion.ts`.** Background completion sends parsed `details`
  (`structured_result`, `full_output`, section fields) instead of dumping raw XML.
- **Tests** for episode alias parsing, background receipt, and `formatTaskEnvelope`.

### Changed

- **Background start receipt.** Plain three-line receipt with `⎿ Started task…`
  (no `<task>` XML wrapper); Tmux and sessions lines align under **Started**.
- **Background TUI spacing.** `details.background` uses tight layout: one leading
  space on stats, preview, section labels/lines, and ` (ctrl+o …)` hints;
  branch lines starting with `⎿` are not double-indented.
- **Plain-text result fallback** uses `PLAIN_SUMMARY_MAX_CHARS` (500) for
  non-XML subagent replies.

### Fixed

- **task-complete TUI crash.** Renderer returns a `Box` with composed children
  instead of passing `root.render(0)` into `Text` (`trim is not a function`).
- **Background expand showed one-line summary only** — completion `details` now
  include full parsed sections for Ctrl+O.

## [0.2.1] - 2026-07-01

### Added

- **`background: true` support for SDK backend.** The Pi task tool now
  accepts `background: true` when running inside the SDK (non-tmux
  backend). The subagent's `AgentSession` lives in the host's process;
  its subscriptions and extension context stay valid as long as the
  parent session is alive, which is what OpenPi's sidecar guarantees.
- **`stale-ctx` filtering.** `extension_error` events that come from
  a Promise rejection whose message mentions "this extension ctx is
  stale" are now swallowed before the UI sees them. The host's
  session-replacement path was triggering a benign race during reload.
- **Task-session-history helpers.** New `task-session-history.json`
  is the source of truth for runtime task status. The renderer no
  longer reads `TASKS.md` for status or navigation.
- **Cancelled foreground navigation is normalized.** A click on a
  pending task row no longer aborts the running child; the row stays
  unclickable until the task settles.

### Fixed

- **`reload_session` no longer leaks extension timers.** The sidecar
  now does a full session replacement (dispose + startSession) on
  reload, which atomically destroys the old runner and its timers.
- **Background tmux panes self-destruct on exit.** Pane
  `remain-on-exit` and `setPaneSelfDestruct` are set so dead tasks
  don't accumulate.
- **Restore reconciles registry with JSONL.** On startup,
  `restoreActiveBackgroundTasks` walks the registry and the
  per-task JSONL, marking tasks done/failed and killing stale panes.

## [0.2.0] — 2026-06-25

### Changed

- **Modular refactor of `src/`.** The single-file `index.ts` is now a thin
  wiring layer; the implementation is split across focused modules:
  - `src/tool/` — `renderCall`, `renderResult`, `taskComplete`, `prompt`,
    `schema`.
  - `src/lifecycle/` — `polling`, `completion`, `toolStats`, `widget`,
    `restore`.
  - `src/subagent/` — `buildArgv`, `runSdk`, `tmux`, `waitCompletion`.
  - `src/conversation.ts` — `findJsonlSessionByName`, registry and
    `task-session-history` helpers.
  - `src/constants.ts` — `BACKGROUND_CHECK_MS`, `COUNT_POLL_MS`,
    `TASK_TIMEOUT_MS`, `MAX_POLL_ERRORS`.
  - `src/types.ts` — `BackgroundTask`, `RegistryEntry`,
    `TaskSessionHistoryEntry`, `TaskDetails`.
- **Session JSONL is now the single source of truth for task results.**
  `RESULT.md` is no longer read for completion detection or result text —
  the final assistant message in `~/.pi/agent/sessions/.../<id>.jsonl`
  is the authoritative result. This removes mid-write `EACCES` and
  "stale truncated `RESULT.md`" failure modes entirely.
- **Completion detection is gated on `stopReason`.** `hasAgentFinished()`
  in `src/session-text.ts` only treats an assistant message as final when
  its `stopReason` is `stop`, `endTurn`, `length`, `error`, or `aborted`.
  `toolUse` mid-turn streaming text is correctly ignored.
- **Background polling is hardened.**
  - `checkInFlight` guard prevents overlapping poll ticks (no more
    double-completion races on the `backgroundTasks` map).
  - `MAX_POLL_ERRORS = 3` per-task counter absorbs transient filesystem
    errors; a single rejected `readFile` no longer orphans a task.
  - Try/catch around `checkTaskCompletion()` keeps the interval alive on
    one-off failures.
- **Reordered completion check flow.** Session JSONL is consulted before
  pane liveness, so `remain-on-exit` panes no longer block detection.

### Added

- `renderCall` / `renderResult` / task-complete renderers with **Ctrl+O
  expand/collapse** (via `keyHint("app.tools.expand")`) on the `task`
  tool. Foreground results show stats + preview; expanded shows the full
  result text. The keybinding hint falls back to `Ctrl+O` if the
  `app.tools.expand` keybinding is not registered.
- **Foreground real-time tool-call progress.** The foreground `execute`
  path now polls the session file and emits `_onUpdate` callbacks while
  waiting, so the parent pane shows a live `${n} tool calls` count
  alongside the spawned subagent pane.

### Fixed

- The "scout - Description" / "scout — Description" duplicate header in
  foreground results: `renderResult` no longer re-renders the header
  that `renderCall` already rendered.
- The `( to expand)` empty-keybinding hint: now falls back to a plain
  `Ctrl+O to expand` label when `keyText("app.tools.expand")` is empty.

### Verified

- `npm run typecheck` passes
- `npm run build` passes
- `npm run smoke` passes
- `npm pack --dry-run` succeeds

## [0.1.6] — 2026-06-25

### Changed

- Per-task data is now in flat files at the top of `.pi/artifacts/`.
  No per-task subdirs, no `<task-id>` paths. The pikit canonical
  files (TODO.md, PLAN.md, PROGRESS.md, DECISIONS.md) are flat at the
  same level; pi-task files now sit alongside them.
- Refined the task TUI widget and background completion rendering:
  foreground/background task stats now use consistent colors, background
  completion summaries use a padded themed result block, completed
  background widgets no longer duplicate the main-pane completion, and
  final tool-call counts now match the live widget count.

### Layout

- `.pi/artifacts/TASKS.md` — one `### <task-id>` block per task, with
  H4 subsections for `#### Metadata` (JSON) and `#### Result`.
- `.pi/artifacts/task-sessions.json` — registry mapping
  `conversation_id` to `{ task_id, session_file }`. Renamed from
  the v0.1.5 `task-conversations.json`.
- The subagent's session is auto-saved by pi at
  `~/.pi/agent/sessions/<cwd>/<session-id>.jsonl`. pi-task reads
  the last assistant message from there to populate `#### Result`
  in `TASKS.md`. The subagent's final assistant message IS the
  result; no separate result file is required.

### Removed

- `.pi/artifacts/task-<id>/` per-task subdirs (and the
  `metadata.json` + `SESSION.md` + `sessions/` files inside them).
  All per-task data lives in `TASKS.md` blocks now.
- `.pi/artifacts/task-conversations.json` — replaced by
  `task-sessions.json`.
- The `taskArtifactName(taskId)` / `taskIdFromArtifactName(name)`
  helpers and the `getArtifactsDir(piDir)` / `getTaskDir(piDir)` /
  `getTaskRunsDir(piDir)` helpers.

### Verified

- `npm test` passes
- `npm run typecheck` passes
- `npm run build` passes
- `npm run smoke` passes

## [0.1.4] — 2026-06-21

### Fixed

- Detect the current tmux pane size before launching a task pane and choose
  the split direction based on available space: side-by-side for wide panes,
  stacked for narrow panes.
- Target the exact pane that was measured when running `tmux split-window`,
  avoiding focus races where a different pane could be split.
- Apply the same pane-size-aware split logic to the subagent tmux helper.

### Verified

- `npm test` passes
- `npm run typecheck` passes
- `npm run build` passes
- `npm run smoke` passes
- `npm pack --dry-run` succeeds
- Real tmux integration check passed for narrow `120x40` and wide `200x40`
  sessions.

[0.1.4]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.4

## [0.1.3] — 2026-06-21

### Fixed

- Replaced tmux task startup via `send-keys` with direct
  `split-window <command>` execution so long, quoted `pi ...` launch
  commands are not truncated or interrupted by terminal input buffering.
- Hardened tmux steering/follow-up text injection by using tmux buffers
  (`load-buffer` + `paste-buffer`) instead of typing long text via
  `send-keys`.

### Verified

- `npm test` passes
- `npm run typecheck` passes
- `npm run build` passes
- `npm run smoke` passes
- Long task-tool tmux launch stress test passed with quotes, backticks,
  shell expansions, redirects, newlines, unicode, and long prompt text.

[0.1.3]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.3

## [0.1.2] — 2025

### Fixed

- **Missing `pi.extensions` field in `package.json`.** Without it,
  the package was installed by `pi install` but pi's package loader
  didn't recognize it as an extension, so the `task` tool was never
  registered.

  Added:

  ```json
  "pi": {
    "extensions": [
      "./dist/index.js"
    ]
  }
  ```

### Verified

- `npm run build` succeeds
- `npm test` 1/1 pass
- `tsc --noEmit` clean
- `npm view @heyhuynhgiabuu/pi-task@0.1.2 pi` returns
  `{ extensions: [ './dist/index.js' ] }`

  [0.1.2]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.2

## [0.1.1] — 2025

### Fixed

- `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` moved
  from `peerDependencies` and `devDependencies` to `dependencies`. They
  are runtime imports (the dist imports `@earendil-works/pi-tui` for
  `Text` and `truncateToWidth`), so they need to ship in the npm
  tarball.

  Under `npm install --omit=dev` (the default used by `pi install`),
  peer dependencies are not auto-installed into the package's own
  `node_modules`, which caused the load error:

  ```
  pi loading extension "@heyhuynhgiabuu/pi-task"
    Cannot find package '@earendil-works/pi-tui'
  ```

### Changed

- Pinned `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`
  to `^0.79.0` (was `*`).
- Removed redundant `devDependencies` entries that overlapped with the
  new `dependencies`.

### Verified

- `npm run build` succeeds
- `npm test` 1/1 pass (the helper test)
- `tsc --noEmit` clean
- The dist `dist/index.js` references `@earendil-works/pi-tui`
  (the correct, current package name)

## [0.1.0] and earlier

See the git history: `git log --oneline -- CHANGELOG.md`.

    [0.1.1]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.1
    [0.1.4]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.4
    [0.1.5]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.5
  [0.2.0]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.2.0
  [0.1.6]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.1.6
  [0.4.0]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.4.0
  [0.3.9]: https://github.com/heyhuynhgiabuu/pi-task/releases/tag/v0.3.9
  [Keep a Changelog]: https://keepachangelog.com/
  [Semantic Versioning]: https://semver.org/
