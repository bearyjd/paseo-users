# 19. Signed restart and revoke requests

You can preview and queue signed restart and revoke requests from the People
screen. It shows queued requests as **Requested**. Use the
[terminal workflow](#terminal-workflow) to execute and verify them. The
[disposable probes](#disposable-systemd-probe) verified both actions against
systemd 252, including an end-to-end run through the Paseo 0.22.1 RPC transport.

## What you can do today (verified in source and tests)

- People accepts signed changes for hostnames, adding a shared person and password
  actions. The service preview and confirm RPCs
  (`users.people.service.preview` and `users.people.service.confirm`) inspect the
  target and queue a signed restart or revoke request. They require
  `daemon.manage` through Paseo and are available to a non-root Linux daemon.
  Preview may initialize replay state. Confirm rechecks the signature and live
  target under the configuration lock before returning `queued`. The RPCs
  cannot execute either action. See `index.server.ts`,
  `server/people/service-confirm.ts` and `test/ctl/service-preview.test.ts`.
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

Preview reports `enforcement: "none"`. A verified request saved to the queue reports
`enforcement: "operator-signature"`. History shows **Requested** for a queued
request. Execution and its verification are separate steps. Do not promise that revoke ends every session, stops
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
change signature cannot be swapped in either direction). Queue and claim reuse
the check. The [disposable systemd probe](#disposable-systemd-probe) verified the
unit path, modification time and active state used by that check.

## From signature to terminal (unverified)

1. **Queue once.** Under the CLI configuration lock, read the current key and
   configuration together. Verify the signature, revision, expiry and freshly
   computed fingerprint. Allow one pending request per person across both
   actions. A revoke can replace a queued restart. An in-progress request
   blocks both actions.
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
you clear it. The confirm RPC calls the queue. The CLI claims and verifies requests under the same lock.
One clarification of decision 2: a revoke replaces a restart that is only queued,
and the generation moves past the restart when the revoke is claimed or discarded,
not at the moment of replacing (a signed revoke would otherwise be stale at once).
`listServiceRequests` returns an empty list for a damaged state, so a screen must
read damage separately. For a crash at each step, see [Crashes and restored copies](#crashes-and-restored-copies).

**Built (preview, queue confirmation and sign command):**

- `server/people/service-target.ts` reads the live target for a plain shared person:
  one bounded `systemctl --user show` (the read-only query the service diagnostics
  already make), one `lstat` of the unit file and the T28 identity of the password
  files. It accepts only the unit this plugin installed (loaded, at the expected
  path, no drop-ins, no pending reload) and refuses a restart of a service that is
  not running. It starts and changes nothing.
- `server/people/service-preview.ts` returns what a request would be, with the
  command to sign it. It may initialize `request-state.json` with a random
  installation ID when you first preview a request.
- `server/people/service-sign.ts` and `paseo-users sign restart|revoke <person> ...`
  show the request in words, ask, and print the signature. The words say it only
  records the request.

Verified by `test/ctl/service-preview.test.ts` with a fake `systemctl` query: the
fingerprint follows the unit's time, state, the generation and the password files,
each unit refusal has its own reason, the preview issues only `show`, and a request
goes from preview through the real CLI signing to queue and claim. Use
**Request a restart or revoke** in People settings to preview a
request, copy the command to your signing machine and submit the signature.
The screen refreshes history after a confirmation attempt.

## Terminal workflow

Run these on the host as your normal Linux user, with the default CLI
configuration. List the queue with `paseo-users service-request list`.
For a revoke, review the effects first with `paseo-users revoke-plan <name>`.

- `paseo-users service-request restart <name> --yes --i-understand-this-changes-the-host`
- `paseo-users service-request revoke <name> --yes --i-understand-this-changes-the-host`

The CLI checks the installed unit against the rendered plan, rechecks the
signed request, and claims it before acting. It holds the configuration lock
through the action and verification. A verified restart has a new active
systemd invocation. A verified revoke has an inactive, disabled unit and
a changed credential-file identity after applying a freshly rendered revoke
plan. These checks do not establish that every agent process exited.

To discard a queued request, run `paseo-users service-request discard <name>`.
If a request stays in progress after an error or interruption, check the
unit and credential state yourself before running
`paseo-users service-request clear <name> --yes`. This records no success.
`list` shows such a request with "outcome unknown", and running it again is
refused with the same words.
CLI apply, revoke and password install operations use the configuration lock
and invalidate affected plain shared service approvals before acting.
This includes whole-plan apply through an explicit configuration file. A
different configuration, a rendered shell script or a direct systemctl
command can bypass that coordination.

The terminal tests use a synthetic user unit, filesystem and command runner.
They cover consent, matching the queued action, concurrent consumption,
unit drift, direct revoke invalidation and recovery after failures
(`test/ctl/service-request-cli.test.ts`).

## Disposable systemd probe

On 2026-12-21, a rootless Podman container ran Debian systemd 252
(`252.39-1~deb12u2`). The probe installed a generated shared unit for a
disposable Linux user with a synthetic process. It submitted signed requests
through the preview and confirm handlers and ran the compiled terminal CLI.

- systemd reported the expected fragment path, active state, invocation ID,
  reload state and enablement.
- Restart produced a new active invocation. The fragment's modification time
  stayed the same and confirmation refused replay of the used signature.
- Revoke left the unit inactive and disabled, rotated its credential file
  with mode 0600, and cleared the request from the queue.

A second run used two disposable Paseo 0.22.1 daemons in a network-isolated
container on the same systemd version. The operator daemon loaded the plugin
and denied both service RPCs to a connection without `daemon.manage`. The
operator used the RPC preview, signed the displayed command with the CLI, and
confirmed over RPC. Both RPCs rejected extra input. Confirm rejected an
invalid signature.

Queueing left the person's daemon running. The terminal restart changed
its invocation, and the probe waited for WebSocket readiness before checking
login with the synthetic password. Confirm refused replay. The terminal revoke
stopped and disabled the daemon and rotated its credential. The queue was
empty afterward and People history kept the two queued entries.

## Web app verification

On 2026-12-21, Chromium exercised the People request form in the bundled
Paseo 0.22.1 web app at 1440 × 1000 and 390 × 844. The disposable host ran
the plugin and a real shared Paseo service. Both runs copied the previewed
command, kept the queue button disabled for an incomplete signature,
queued a signed restart, and refreshed history with **Requested**. The form
reported the pending restart on another preview and let a signed revoke
replace it. The service stayed active through queueing.

On a fresh profile, the Paseo onboarding and plugin approval dialogs blocked
each other's pointer actions. Pressing Enter on the focused **Allow** button
let the browser test proceed.

## Linux desktop verification

On 2026-12-21, the packaged [Paseo 0.22.1 Linux AppImage](https://github.com/getpaseo/paseo/releases/tag/v0.22.1)
ran under Xvfb in a rootless container with an isolated desktop profile.
It connected to the disposable operator daemon. Both requests passed
through the People form with clipboard readback, signature validation,
the **Requested** state, and refreshed history. A signed revoke replaced
the queued restart. The test waited for native clipboard paste before
checking the copied text. Android, iOS, macOS and Windows were outside this run.

## Real host (2026-12-22)

On 2026-12-22, a throwaway plain shared person ran as a real user unit on an Ubuntu host (systemd 259,
Paseo 0.22.1) next to two live daemons, which were not touched. The CLI and plugin were built from `main` at
`beba3d8`. A disposable operator daemon on a loopback port loaded the plugin and read a scratch configuration.
The operator key was a throwaway made on the host for this trial; on a real setup it stays on another machine.

- Restart: the RPC preview read the live unit (active, generation 0). The signed confirm returned **queued** with
  `enforcement: "operator-signature"` and left the service running on the same invocation. `service-request restart`
  reported a verified restart, systemd showed a new invocation ID, health returned 200, and the person's password
  still signed in. Confirming the same signature again was refused as `stale`.
- Revoke: `revoke-plan` listed stop and disable, a rotated password and the manual process check. The signed
  request queued at generation 1 with the service still running. `service-request revoke` reported a verified
  revoke. The unit was inactive and disabled, the old password was gone from its 0600 environment file, the port
  closed and the queue was empty. History listed both queued requests and the refused replay.
- The People list showed `serviceStatus: "unknown"` for the running service. That is expected here: the plugin
  reads systemd only when the daemon's `HOME` matches the configuration's `userHome`
  (`server/people/summary.ts`), and the operator daemon used a temporary home.

The trial did not use the People screen, a second machine for signing, or a real person's service. Everything
was removed afterwards (unit, data, scratch configuration and key).

## Crashes and restored copies

Verified on 2026-12-22 with a synthetic person and service manager.

### A killed process

`test/ctl/request-crash.test.ts` starts a real process that runs the compiled
code, and the process kills itself with SIGKILL at a named step. The steps are
places in the code, not times: every step of the state write (create, half
written, written, mode, sync, close, rename, mode, folder open, sync, close)
and right before and after each command. An uninterrupted run must pass exactly
these steps, so a changed write order fails the test. The wrapper lives in
`test/ctl/crash-child.ts`. The product has no option, variable or RPC for it.

| Killed | What you find | What happens next |
| --- | --- | --- |
| Before the rename, in any write | The previous state, byte for byte while queueing or claiming | Repeat the step. A queued request can still run once. |
| Queueing, after the rename | The request is queued, though nobody was told so | It can run once. Submitting it again is refused. |
| Claiming, after the rename, up to the last write | **in-progress**, generation advanced, signature gone. The command may or may not have run. | Nothing runs it again. The outcome is reported as unknown until you check and clear it. |
| Last write, after the rename | No request. The action was verified, but you did not see the message. | The signature is refused. |
| Discarding, after the rename | No request, generation advanced | The signature is refused. |

An empty queue therefore does not say that an action succeeded. No generation
went down or was used twice in any of these runs.

A killed process cannot tidy up:

- A killed write can leave a `.request-state.json-*.tmp` file (0600) in the
  configuration folder. It is never read. It may hold a signed request, so delete it.
- A killed revoke can leave `paseo-request-*` and `paseo-users-apply-*` folders
  (0700) in your temporary folder with the new password inside. Delete them once
  you have finished the recovery.
- **Unverified:** a `systemctl` command that was already started can finish after
  the CLI is killed. Let it finish before you check and clear.

**Not covered:** SIGKILL ends a process, and the kernel keeps what was written.
It does not show what survives a power cut or a kernel crash. The write syncs the file
before the rename and the folder after it, but no test cut the power.

### A restored copy

The queue, the counters and the installation ID are one file,
`request-state.json`. Without a check, an older copy would bring back a lower
generation under the same installation ID, and a used signature would work again
until it expired. A test on the earlier code confirmed this.

Each write now stores the file's inode number and creation time in it. A
copy lands in another file, or in a file whose creation time differs from the
one stored, and reads as **restored**. Nothing in a restored state can be approved.
The next preview, claim, discard, clear or direct revoke replaces the
installation ID, drops queued requests, and keeps the counters and any
in-progress request. Every signature made before that names the old ID and is
refused. Preview and sign again. Verified by `test/ctl/request-restore.test.ts`
for copies written over the file and put in its place, both with the old modification time:

| You restore | Result |
| --- | --- |
| `request-state.json` | Old signatures and queued requests are refused, including discarded ones. |
| `config.json` only | Generations are untouched. A used signature is refused as an earlier generation. |
| Both | As for `request-state.json`. |
| A folder without `request-state.json` | The next preview creates a new installation ID. Old signatures are refused. |

What this does not do:

- **It cannot recover what the copy never had.** If a request was in progress
  when you restored an older copy, that record is gone and a new request is accepted. `list`
  warns until the state is replaced. Check the services yourself after a restore.
- **It does not see a whole filesystem, volume or virtual machine rolled back.** These keep
  the inode and creation time. A used signature then works until its
  signed expiry: 300 seconds from the preview, never more than 3600 seconds
  ahead of the check, and longer if the clock went back too. To be safe,
  move `request-state.json` away after such a rollback, before the daemon starts.
- **It depends on the filesystem.** Checked on ext4 and tmpfs. Where creation time is not
  reported, only the inode number is compared, and a reused number would hide
  a restore. Where either value changes by itself, requests are refused.
- **It does not stop a process running as your user.** That process can write a
  matching record and replay an unexpired signature (a test does this), delete an
  in-progress record, change `operatorKey`, or run `systemctl --user` directly.

A state file from 0.8.0 has no record and is treated as restored once: preview
and sign anything queued again. Version 0.8.0 reads a new file as damaged, so update
the plugin and the CLI together. To go back to 0.8.0, move the file away.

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

You decided these on 2026-12-20. Implementation and verification are tracked above.

1. **Restart waits for your terminal.** The screen shows **Requested** when
   confirmation queues the request. You run the terminal command explicitly.
   A user-level consumer and path unit are deferred.
2. **Revoke covers plain shared people only.** Sandboxed, separate and Unix-account
   people get terminal guidance and no signed request. A new revoke cancels a
   queued restart for that person. Claiming or discarding the revoke advances the
   generation past the restart.
3. **One installation ID and a never-reset generation.** Create a random
   installation ID once, stored beside the key in the configuration folder, and
   sign it with every request. Keep a per-person generation that is never reset
   or reused. A missing or damaged ID or counter refuses the request; it never
   restarts from the same installation ID. Retain counters across person removal
   and invalidate old approvals after restoring a backup. A restored copy gets a new
   installation ID, within the [limits below](#crashes-and-restored-copies).
   **Built (foundation only):** `server/people/request-state.ts` keeps the ID and
   counters in `request-state.json` beside the configuration (0600, at most 64 KiB,
   one link, your user). It is verified by `test/ctl/request-state.test.ts`: it
   creates the ID once, advances a counter one step under the configuration lock
   with the new value on disk before returning, lets exactly one of several
   simultaneous claims win, never resets a counter when a person is removed and
   added again, and refuses and leaves in place a damaged, unsafe, symlinked or
   oversized file. The request RPCs and CLI use this state. Each write also records which file it went to, so a
   restored copy is recognized ([Crashes and restored copies](#crashes-and-restored-copies)).
4. **Identity, evidence and CLI coordination.** Bind to the unit's fragment path
   and modification time and its active state, not to a process ID, which changes
   on every restart. The CLI takes the same configuration lock and advances the
   same generation whenever it revokes or restarts. Accept success only from a
   check you run in the terminal, never from the request record.

## Still to verify (unverified)

- Durability after a power cut or kernel crash. The SIGKILL tests do not show it.
- A real service manager finishing a command after the CLI is killed.
- A state file on filesystems other than ext4 and tmpfs, and a real snapshot rollback.
- Commands run outside the configuration lock.
