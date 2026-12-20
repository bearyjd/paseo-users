# 19. Signed restart and revoke requests

**Design only.** The first section describes verified behavior. Everything after it
is an unverified proposal. You have decided the four open questions (see
[Decisions](#decisions)); nothing is built or tested. Neither request is available.

## What you can do today (verified in source and tests)

- People accepts signed changes for hostnames, adding a shared person and password
  actions. It has no restart or revoke handler. Service diagnostics inspect units
  without changing them (`index.server.ts`, `server/people/service-diagnostics.ts`).
- T26 checks your Ed25519 signature against the key read under the configuration
  lock. T28 also checks the identity of the password file and backup because
  rotation leaves the configuration alone. See `server/people/signed-confirm.ts`,
  `server/people/password-rotate.ts`, `test/ctl/signed-confirm.test.ts` and
  `test/ctl/password-rotate.test.ts`.
- For a plain shared person, the CLI revoke plan stops and disables the user
  service, installs a rotated password and leaves data in place. It warns that
  processes may survive. Apply needs explicit flags. Removing the configuration
  entry is a separate step. See `server/people/isolation/same-user.ts`,
  `tools/ctl/cli.ts`, `test/ctl/plan.test.ts` and `test/ctl/users-cli.test.ts`.
- A sandboxed person uses a system unit. A Unix account has privileged revoke
  steps (`test/ctl/sandbox.test.ts`, `test/ctl/plan.test.ts`). Signed history is
  bounded and best effort (`server/people/history.ts`, `test/ctl/history.test.ts`).

## What you would approve (unverified)

| Request | What you see before signing | Who acts |
| --- | --- | --- |
| Restart | Interrupt one running, plain shared service and load its installed settings. Sign separately, even after a password or hostname change. | You restart it from your terminal. Decided: no automatic consumer in the first version (see [Decisions](#decisions)). |
| Revoke | Ask for the CLI revoke plan for one person. For a plain shared person, review the stop, disable and password change together. Keep the configuration and data. | You review and apply the plan in your terminal. A signature cannot supply the CLI consent flags. |

Limit the queue to plain `same-user` people until you decide otherwise.
For sandboxed people, other accounts and separate installs, show terminal
guidance only. Keep accounts, system services, installs and all root work in
your terminal. Never let a privileged process act on a user-writable request.

The plugin could preview, verify, queue and report a request. It would run no
new command, change no service or password and remove no person. A preview
would report `enforcement: "none"`. Only a verified request saved to the queue could report
`enforcement: "operator-signature"`. Show **Requested** until you have separate
evidence of execution. Do not promise that revoke ends every session, stops
every process or undoes access to shared files.

## What you would sign (unverified)

Review the target and effects on your signing machine. Keep the private key
off the host. Reuse the fixed field order and validation approach in
`server/people/operator-signature.ts` and `server/people/sign-challenge.ts`.
Give each person a persistent counter (the request generation). It changes
when you use or discard a request, even if the service looks the same.
Sign these fields in order.

| Field | Meaning |
| --- | --- |
| Purpose and version | A versioned People service request, distinct from existing confirmations. |
| Action and target | Restart request or revoke request, installation identifier, validated person name and resolved isolation mode. Each action has one fixed set of effects. |
| Revision | SHA-256 of the exact configuration bytes, as in `server/people/store.ts`. |
| State fingerprint | SHA-256 of a fixed encoding of the target's request generation, expected and installed unit identity, service state and T28 password and backup metadata (device, inode, modification time, size or absence). Exclude passwords, environment values and their hashes. |
| Expiry and nonce | Unix seconds, issued for 300 seconds, and a fresh 16-byte random nonce in hex. Reject expired requests and expiries more than 3600 seconds ahead at both checks. |

Use strict Zod schemas for the RPC and saved record. Rebuild the message
from validated fields. Resolve the person and
expected unit from the current configuration. Never accept a command, unit
name, path, environment or apply flags from the caller. Refuse unknown fields,
actions, modes or people, root execution, missing keys and invalid signatures.
Refuse if you cannot verify the target, if the unit differs from the plan,
has drop-ins or needs a reload, or if password recovery is pending. Refuse
a restart of an inactive service.

**Built (message and check only):** `server/people/service-request.ts` builds the
message above with its own prefix (`paseo-users service request v1`), signs and
verifies it, computes the state fingerprint from validated values, and checks a
request under the configuration lock (`checkServiceRequestAtLock`). The check
changes nothing and queues nothing. It verifies the revision, then the signature,
then the installation, generation, person, mode and live state, so an unsigned
caller learns nothing about the installation or generation. It is verified by
`test/ctl/service-request.test.ts` (each field is bound by the signature; a People
change signature cannot be swapped in either direction). Nothing calls it: no RPC,
no queue, no claim, and nothing reads a real service. The fingerprint's inputs
(unit path, modification time, state) are still to be probed on a real host.

## From signature to terminal (unverified)

1. **Queue once.** Under the CLI configuration lock, read the current key and
   configuration together. Verify the signature, revision, expiry and freshly
   computed fingerprint. Allow one pending request per person across both
   actions. Reject new requests while one is pending or in progress.
2. **Keep the original signed request private.** One option is a bounded record
   per person in the owner-only configuration folder. Store the generation and
   pending signed fields together, including the signature. Use a regular,
   single-link file owned by you, mode 0600. Refuse unsafe files, links and
   oversized input. Publish the whole record atomically and durably. Fail closed
   on lock, read or write errors.
3. **Check again.** A terminal tool could read the record. For restart only,
   your own user-level systemd path unit could wake a consumer. Treat a file
   event only as a prompt to check. Under the same lock, require the exact
   pending request and repeat every check against live state. Do this after
   any human review, immediately before claiming it. Never execute file text.
4. **Claim before acting.** Still under the lock, replace the record durably
   in one step. Clear the pending signature, mark the attempt in progress
   and advance the generation shared by both actions. Only the consumer that made this transition may proceed.
   Keep conflicting work blocked until you know the outcome. If the target
   changes before execution, stop and request a new preview.

**Built (queue and claim, no execution):** `server/people/service-queue.ts` keeps
one pending request per person in `request-state.json`, so a claim and the
generation advance are one atomic replacement. It queues a verified request, claims
it (every check repeated against live state, then the signature is dropped, the
request is marked in progress and the generation advances), discards a queued
request (advancing the generation) and clears a claimed one after you have checked
the result. It is verified by `test/ctl/service-queue.test.ts`: a claim works once
even with simultaneous callers, a used or discarded signature is refused as a
replay, and a request left in progress (a simulated crash) blocks new ones until
you clear it. It runs nothing and nothing calls it: no RPC, no CLI, no consumer.
One clarification of decision 2: a revoke replaces a restart that is only queued,
and the generation moves past the restart when the revoke is claimed or discarded,
not at the moment of replacing (a signed revoke would otherwise be stale at once).
`listServiceRequests` returns an empty list for a damaged state, so a screen must
read damage separately. A crash during the write itself was not tested.

**Built (preview and sign command, no RPC yet):** three modules and one CLI change.

- `server/people/service-target.ts` reads the live target for a plain shared person:
  one bounded `systemctl --user show` (the read-only query the service diagnostics
  already make), one `lstat` of the unit file and the T28 identity of the password
  files. It accepts only the unit this plugin installed (loaded, at the expected
  path, no drop-ins, no pending reload) and refuses a restart of a service that is
  not running. It starts and changes nothing.
- `server/people/service-preview.ts` returns what a request would be, with the
  command to sign it. It writes nothing on the host. The one thing it may write is
  `request-state.json` (a random installation ID, no counters) the first time it is
  needed, because a request names that ID.
- `server/people/service-sign.ts` and `paseo-users sign restart|revoke <person> ...`
  show the request in words, ask, and print the signature. The words say it only
  records the request.

Verified by `test/ctl/service-preview.test.ts` with a fake `systemctl` query: the
fingerprint follows the unit's time, state, the generation and the password files,
each unit refusal has its own reason, the preview issues only `show`, and a request
goes from preview through the real CLI signing to queue and claim. **Unverified on a
real host:** the actual `systemctl --user show` output for a person's unit, and
whether the unit file's modification time stays stable between a request and its
claim. No RPC, screen button or terminal consumer exists yet.

## Failure and replay (unverified)

- Restart may leave both configuration and password files unchanged. A random
  nonce alone records no previous use. Reject old generations even on repeated
  delivery, after cancellation or expiry, and after a person is removed and
  added again. Advance the generation when discarding a request. Never reset
  missing or damaged state to a known starting value.
- A changed key, revision, service or password state invalidates the request.
  Require a fresh signature. In particular, never let an old restart bring a
  revoked service back up.
- A crash after claiming leaves an **unknown** outcome. Do not retry automatically.
  Check the service and password state in your terminal. If disable succeeded
  but rotation failed, keep the service down and finish recovery there.
  Require fresh approval for another attempt.
- Keep T29 history separate from replay state. Record only the validated action,
  person, time, outcome and reason code. Never log the request, signature,
  nonce, revision, fingerprint, secrets or command output. A missing history
  entry proves nothing.
- As in [T26 and T29](04-threat-model.md), an agent running as your Linux user
  could replace the key or restore old records. This proposal targets callers
  with only daemon credentials. It offers no isolation from that agent.

## Decisions

You decided these on 2026-12-20, taking the recommendations. They are choices, not
verified behavior. Nothing here is implemented or tested.

1. **Restart waits for your terminal.** The first version has no consumer and no
   path unit. The screen shows **Requested** with the command to run. Add an
   opt-in user-level consumer later, only after the queue and claim logic are
   proven. Until then, the "Check again" step below is a terminal tool, and the
   path-unit idea is deferred.
2. **Revoke covers plain shared people only.** Sandboxed, separate and Unix-account
   people get terminal guidance and no signed request. A new revoke cancels a
   pending restart for that person, and the cancel advances the generation, so
   an old restart cannot bring a revoked person back up.
3. **One installation ID and a never-reset generation.** Create a random
   installation ID once, stored beside the key in the configuration folder, and
   sign it with every request. Keep a per-person generation that is never reset
   or reused. A missing or damaged ID or counter refuses the request; it never
   restarts from a known value. A restored backup or a removed-and-re-added
   person therefore refuses old signatures and needs a fresh one.
   **Built (foundation only):** `server/people/request-state.ts` keeps the ID and
   counters in `request-state.json` beside the configuration (0600, at most 64 KiB,
   one link, your user). It is verified by `test/ctl/request-state.test.ts`: it
   creates the ID once, advances a counter one step under the configuration lock
   with the new value on disk before returning, lets exactly one of several
   simultaneous claims win, never resets a counter when a person is removed and
   added again, and refuses and leaves in place a damaged, unsafe, symlinked or
   oversized file. Nothing signs, reads or acts on it yet, no RPC uses it and the
   CLI does not advance it yet. A crash during the write was not tested.
4. **Identity, evidence and CLI coordination.** Bind to the unit's fragment path
   and modification time and its active state, not to a process ID, which changes
   on every restart. The CLI takes the same configuration lock and advances the
   same generation whenever it revokes or restarts. Accept success only from a
   check you run in the terminal, never from the request record.

## Still to verify (unverified)

- Whether `systemctl --user show` gives stable fragment path, modification time
  and state fields for a plain shared person's unit. Probe on a disposable host.
- What a crash after the claim leaves behind, with synthetic people.
- That changing the CLI to take the lock and advance the generation does not break
  existing revoke and apply behavior (`test/ctl/plan.test.ts`,
  `test/ctl/users-cli.test.ts`).

Then test changed targets, duplicate and concurrent deliveries, expired requests,
unsafe files, interrupted claims and partial revokes with synthetic people. No new
request has been tested.
