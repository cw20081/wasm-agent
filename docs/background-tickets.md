# Background execution: tickets + custodian

Background work no longer stores a provider credential snapshot in the job
queue. Credentials are exchanged for signed tickets; the queue is split
into a **custodian** (keys, credentials, audit) and an **executor** (the
same Agent assembly as the foreground, bounded by the ticket).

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
browserActions, memory}, budget{maxTurns, maxWallMs, maxRuns,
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
the parent's remaining allowance.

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
- Plugin/MCP hosts are unavailable in the SW: such tools are denied with
  `needs_attention` in the audit log, never silently dropped.
