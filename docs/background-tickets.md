# Background execution: tickets + custodian

> Overview in the [Wiki: background execution](wiki/background.md) (Traditional Chinese); this document is the deep specification.

Background work never stores a provider credential snapshot in the job
queue. The unlocked app exchanges credentials for signed tickets; execution
is split into a **custodian** (keys, credentials, audit) and an **executor**
(the same Agent assembly as the foreground, bounded by the ticket).

```mermaid
flowchart LR
  App["App (unlocked Vault)"] -->|"sign ticket (HMAC, Vault blob key)"| Ticket
  App -->|"provision credential bundle<br/>only if companion native"| Custodian
  Ticket --> Queue["Job row v2<br/>ticket + wrapped per-job key<br/>+ sealed payload"]
  Custodian["Custodian DB (separate)<br/>KEK + verify-only MAC key<br/>sealed credentials + audit chain"] -->|"unseal at run time"| Executor
  Queue --> Executor["Executor (SW)<br/>BackgroundHost + TicketApprover<br/>ScopedFs + checkpoint"]
  Executor -->|"yield / result / audit"| Queue
```

## Physical tiers

| Tier | Where | Locked execution | Secrets at rest |
|---|---|---|---|
| A extension | extension origin | yes, within ticket scope | credential sealed under custodian KEK; page script cannot read extension DBs |
| B PWA | app origin SW | reminders + non-secret tasks only | none persisted; provision is memory-only |
| C unlock-required | app origin SW | queues until unlock + provision | ticket + sealed payload only, never a snapshot; never silently deleted |

Sensitive provision to the extension happens only when the companion
probe reports `extensionStatus=native`; the extension still validates
sender origin/scope on every request.

## Ticket

`{v:2, ticketId, providerRef{profileId, credentialEpoch}, secret, tier,
scope{tools, writePaths, readPaths, origins, browserOrigins,
browserActions, plugins, memory}, budget{maxTurns, maxWallMs, maxRuns,
perRunDeadlineMs}, expiresAt, revokeEpoch, mac}` — HMAC-SHA256 over
canonical JSON. The MAC key lives in a Vault blob; the custodian holds a
non-extractable verify-only CryptoKey. The payload additionally seals a
hash of the ticket, so row tampering is detected at run time.
`credentialEpoch` hashes the credential-bearing provider fields: any
provider/key change makes old tickets fail explicitly with
`BG_PROVIDER_CHANGED` / `needs_attention`; schedules are kept, not
deleted. Recurring tickets expire after 90 days and surface
`renewalDue` a week ahead, then `needs_attention` — never silent deletion.

Sub-tickets (`manage_schedule` inside a background run) are issued by the
custodian with scope ⊆ parent, expiry ≤ parent and budget deducted from
the parent's remaining allowance. The running segment reserves a run,
turn and wall-clock deadline before execution. A signed ticket is accepted for a single enqueue (internal recurrence
and segment resume do not re-enqueue it). Issuing a child reserves
its entire budget atomically with the child row in the queue database;
parallel requests cannot allocate the same remainder. The background
schedule tool's automatic allocation is capped at a quarter of the
parent's original budget and the available remainder. Explicit
allocations must fit the remainder. Root recurring schedules keep their
per-occurrence budgets; delegated recurring tickets share one lifetime
allocation (including further descendants), and stop when it is spent.
Reservations persist across worker restart and are not refunded after
child cancellation. Lost leases charge their reserved segment rather
than assume no work happened.

Ticket revocation stores a durable tombstone and cancels matching queued,
scheduled and running rows, including descendant tickets. Increasing
the revoke epoch monotonically recalls older tickets. The executor
receives a cancellation signal, and the custodian revalidates the active
lease and revocation before external network, browser, plugin and
sub-ticket operations. A revoked lease cannot publish success or requeue.
This cannot undo requests or other side effects already dispatched before
revocation. Legacy child tickets issued before reservation accounting
can be bounded prospectively using surviving usage and deduplicated
child allocations. A resumed legacy root occurrence conservatively
counts surviving unattributed children of its ticket. Already-deleted
records cannot be recovered: reauthorize/reissue pre-fix schedules
for strict lifetime accounting.

## Job row v2

Ticket, state, lease (heartbeat-based), KEK-wrapped per-job key, sealed
payload, checkpoint/result references, ≤512-char summary (none for secret
jobs). Results are sealed whole in 64 KiB chunks and read paged
(`offset`/`limit`); there is no 16K truncation. Segment deadline =
`yielded`: checkpoint (transcript, session log, applied writes) is sealed
and the job re-queues within budget. Writes are idempotent per
(ticketId, content hash).

Legacy v1 rows: snapshot-bearing rows are invalidated (payload/key
cleared, visible `expired` record); reminders convert to provider-less
tickets with `tools=[]`. Backup export carries ticket metadata only for
provider schedules (re-authorization required after import) and the
message text for reminders — never a credential-bearing payload.

## Audit

Append-only hash-chained log in the custodian DB: ticket issue/revoke,
run start/yield/complete/blocked, denied tools, origin connect/deny,
credential provision/rotation, sub-ticket issue/deny, usage. Readable via
`audit-list` / `audit-verify`.

## Platform ceilings (honest limits)

- The app service worker runs reminders and jobs that only need its own
  worker capabilities. A scheduled job with explicit browser or plugin
  grants uses the extension runtime even when its provider is set to
  Direct. The provider connection setting remains independent from the
  background executor. The extension companion must match the app build.
- Browser fully closed: nothing runs. Extension alarms / PWA periodic
  sync wake work only while the browser is alive; timing is best-effort.
- Service workers can be killed mid-segment; lease expiry + checkpoint
  resume bounds the loss to one segment.
- ChatGPT refresh-token rotation: tier A refreshes in the executor and
  re-seals the rotated credential in the custodian; the app credential
  file reconciles on next unlock provision. Concurrent foreground refresh
  can still race the background one.
- FSA-mounted workspace folders are not reachable from a service worker;
  tier A receives a file snapshot in the ticket payload and returns
  `workspaceWrites` in the result for the app to apply. Tier B uses OPFS.
- MCP hosts are unavailable in the background executor: denied with
  `needs_attention` in the audit log, never silently dropped.
- Plugins run in tier A with no app tab open: the ticket scope names
  exact `plugins:["pluginId:tool"]` grants, the unlocked app provisions
  the hash-verified bundle to the custodian (native companion only,
  sealed under the KEK), and the executor's plugin tools call back
  through the custodian, which re-checks scope and audit-logs each
  call. Binary plugins (core/WASI/Extism/component) run in the same
  sandboxed binary-plugin worker as the foreground. View plugins
  (remote view/canvas packages and workspace-manifest packages) are
  hosted by the extension in a hidden page (Firefox event page; Chrome
  MV3 offscreen document) in a sandboxed opaque-origin frame speaking
  the same component protocol as the foreground panel; workspace
  packages carry a file snapshot plus resolved launch config and
  vault-storage state, and state flushed during the run is sealed in
  the custodian and handed back to the app at next provision/result
  read. Refused at schedule time with a specific reason: packages
  needing host channels the extension cannot provide (guest network,
  native network/WebSocket origins, file exchange), sandbox-off
  same-origin packages, the builtin editor, and bundles over the size
  caps (binary 8 MiB, workspace files 24 MiB). The browser service worker
  cannot mount a view or start an interruptible plugin worker in Chromium.
- Browser control in tier A: `browser_open`/`browser_snapshot`/
  `browser_action` forward through the custodian to a popup-window tab
  owned by the ticket. `browserOrigins` and `browserActions` are both
  explicit allowlists (empty `browserActions` denies every action) and
  are re-checked by the custodian and controlled page. Redirected pages
  outside the allowlist cannot be read or acted on, and sensitive actions
  require the foreground approval UI. Unknown-destination click and
  back are refused in ticket scope (the landing origin cannot be
  verified). Scope origins are normalized before signing; at execution
  the custodian intersects ticket scope with the user's current grant
  lists (browsing and agent-network are separate lists, synced sealed
  with a monotonic version — stale snapshots are rejected with
  `BG_ORIGIN_GRANTS_STALE`, missing/tampered copies fail closed), so
  revoking a domain recalls issued tickets (`BG_ORIGIN_REVOKED`) and
  re-authorizing restores the same schedule. Default scope depends on
  the entry point, and the two must not be conflated. A schedule
  created through `manage_schedule` defaults **narrow**: unset
  `tools`/`writePaths`/`readPaths` are filled with `[]` and unset
  `memory` with `none` before signing, browser actions and plugin grants default to empty, and
  network origins default to provider connectivity.
  A resumed turn re-queued through the internal `background_job` path
  passes no scope override and defaults **wide**: all background
  tools, whole-workspace read/write (`[""]`), memory `readwrite` and
  provider origins — still no browser or plugin grants. For schedules
  the creation card shows requested scope and defaults before recipe URL checks,
  and creating or removing a schedule raises that card even in
  Auto-allow (listing does not); stranger scope origins are an
  additional card at creation, not the only Auto-allow exception. When a recipe schedule is created, HTTP(S) URLs explicitly
  present in its resolved prompt are added to the browser scope after
  network authorization and, if not already granted, a separate
  browsing-purpose authorization (the two grant lists stay separate;
  revoking the browsing grant recalls the ticket like any other);
  existing signed schedules must be recreated to pick up changed
  scopes. Dynamically discovered domains and cross-origin redirects
  still require a new explicitly scoped schedule; extension host
  permissions alone do not grant a ticket access to arbitrary origins.
- Tier A workspace: the app snapshots files under `readPaths` into the
  ticket payload (bounded) and applies returned `workspaceWrites` to
  OPFS once when the result is read.
