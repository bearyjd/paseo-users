# 16 — Plan: operate people from the Paseo UI

The People screen shipped in v0.3.0. Shared-service diagnostics and the hostnames preview shipped in 0.4.0, signed edits in 0.5.0 and password rotation in 0.6.0. In 0.8.0 you can queue signed restart and revoke requests for plain shared people and run them from your terminal. To use it, see the [guide](17-signed-changes-guide.md). The State column links to evidence. The setup incidents came from one manual run.

## 1. What doing it by hand showed

Each row is a step that had to be done outside the tool, or that failed, while setting up a shared person behind a proxy.

| # | What happened | Fix | State |
| --- | --- | --- | --- |
| 1 | The daemon answered `{"error":"Invalid Host header"}` for the proxy's domain name. Paseo allows only `localhost`, `*.localhost` and IP addresses by default; more names come from `PASEO_HOSTNAMES`. | per-person `hostnames`, `paseo-users hostnames` | `docs/13`, `test/ctl/hostnames.test.ts`. `check-url` (0.9.0) tells you when the name is refused. A refusal by a real proxy's name: **unverified** |
| 2 | `apply` reinstalled a unit but the running daemon kept the old environment, because the plan ends with `enable --now`. | print the restart as a separate step; the UI makes it its own confirmation | The CLI prints a separate restart for `hostnames`, `workspace` and `password`. |
| 3 | A config written before the shared-history acknowledgement rule failed `parseConfig` with a long message. It was fixed by editing the JSON by hand. | an upgrade path that names the fix and records it only after you accept it | **Built (0.9.0):** `acknowledge-shared-history [--accept]` (`docs/13`, `test/ctl/acknowledge-shared-history.test.ts`). Not run on a real host |
| 4 | Changing a passphrase was five commands (write, back up, install, restart, check) with no built-in rollback. | one operation: write, back up, install, restart on request, roll back on request | `password --apply` installs the staged password only. A separate restart loads it. For shared people, the People screen now rotates with a backup and offers keep or roll back, each signed (0.6.0, T28 in [04](04-threat-model.md)); the restart stays separate. Since 0.9.0, for people with their own Linux account, the CLI `password` command now keeps a backup and offers `--keep` or `--rollback` ([20](20-separate-password-rotation.md); checked on a real host with a throwaway account). For shared and sandboxed people it has neither. |
| 5 | The person's config and render directory sat outside the default store, so every command needed `--config` and `--out`. | `init --from` into the default store, and move the whole old render directory, `secrets/` included | **Built (0.9.0):** `init --from <config> --from-render <dir>` (`docs/13`, `test/ctl/init-from-render.test.ts`, temp directories only). Plain `init --from` still copies the config only, and now warns that the next `render` makes new passwords. Not tried with a real person's directory |
| 6 | The live unit had a drop-in the config knew nothing about. | read-only diagnostics for installed units | The 0.4.0 People screen flags drop-ins, pending reloads and unexpected unit locations. It also compares the installed unit with the CLI plan. |
| 7 | The check "send the proxy's `Host` header, expect 200" was improvised. | a built-in "test the public URL" check | **Built (0.9.0), terminal only:** `check-url <name>` (`docs/13`, `test/ctl/check-url.test.ts`, `probes/check-url.probe.ts`). No screen button. Returned `reachable` through two real HTTPS proxies (2026-12-23) |
| 8 | The docs said Paseo 0.17.4; the installed CLI was 0.19.0. | `doctor` reports your installed version against the versions the docs and manifest name; for separate people it shows `unknown` (their install is in their account) | **Built (0.9.0):** `doctor` compares the host binary with the manifest range, not with the versions the docs name. Separate people show `unknown` (`docs/13`, `test/ctl/doctor.test.ts`) |

Not planned here: the daemon has no non-interactive `set-password`, so passwords stay in plaintext `0600` files
(`docs/11`). Avoiding that would need a change upstream, or the tool writing the daemon's password hash itself, which is
not looked into.

## 2. Where it runs, and who can call it

- **On the operator's own daemon, as a plugin screen.** The plugin client can add screens, sidebar items and settings
  (`docs/02`, row 16). A person's own daemon does not have this plugin unless someone installs it there. For a shared
  person that daemon runs as your Linux user, so a copy installed there would reach your config and secrets. This is not
  a boundary.
- **The permission gate is not an identity.** `plugin.rpc.invoke` requires `daemon.manage` (`docs/02`, row 4,
  probe-verified). Anyone with your daemon password, a pairing link or the local credential has it. So does any agent or
  plugin running as your Linux user, including the agents of shared people (`docs/02`, row 18; `docs/11`). With no daemon
  password set, so does anyone who can reach the port (`docs/01`). Treat every
  RPC as callable by all of them.
- **A confirmation in the screen is not a control.** It guards against your own mistakes. A program can call the RPC
  directly and skip it.
- **Write authorization.** Enable a write only when the backend can authenticate the operator and distinguish
  that caller from agents running as the daemon user. Core R2 provides caller context. The operator identity
  boundary also needs to hold against same-UID agents.
- **Rules for every RPC.** Only narrow typed inputs, never a raw config, path or binary. Never return the contents of live
  host files, live environment values or anything from `secrets/`; the rendered plan and notice page hold no secrets and
  may be returned. Never log a secret or put one in an error or plan. The backend returns a preview bound to the current configuration revision. On confirmation it acquires the same
  cross-process lock as the CLI, re-reads the configuration and rejects stale previews before writing.
- **Shared configuration.** The CLI uses `server/people/` for config validation, storage, the provider catalog and
  isolation strategies. These modules use Node built-ins and `zod`. The planner, renderer and apply code live in
  `tools/ctl`. CLI edits use `withConfigLock` in the shared store. Future People writes must use that same lock
  around reading the revision, checking the preview and replacing the file. `applyAtRevision` in the shared store does this: the revision is the SHA-256 of the file bytes, and a stale
  confirmation is refused without writing (`test/ctl/config-revision.test.ts`). The signed confirm RPCs write through it
  (`server/people/signed-confirm.ts`). The read-only `users.people.hostnames.preview` RPC returns a preview
  (`enforcement: "none"`); `probes/plugin-load.probe.ts` covers it. Any plugin process runner must
  keep command output out of the plugin log.

## 3. Phases

1. **Shipped: share the configuration core.** The CLI loads and validates its config through `server/people/`. The build keeps
   the existing CLI entry point, and `test/ctl/injection.test.ts` checks both source trees for ambient environment reads.
2. **Shipped: read-only People screen.** The `users.people.list` RPC reads the default CLI configuration and reports
   names, modes and ports. Open Settings → Plugins → Paseo Users to view the summary. The 0.4.0 diagnostics query only shared
   units in the daemon's Linux user manager. They report service state and flag a pending reload, drop-ins and an
   unexpected unit location. Status stays unknown for other accounts or when the manager cannot be queried. The
   diagnostics request no unit environment or logs and return no paths. When systemd names the expected unit
   location, the plugin compares the installed file byte for byte with the CLI plan. Comments and whitespace can
   cause differences. Linked, oversized or unreadable units report that comparison was unavailable. Drop-ins,
   environment files and the daemon's running environment are outside the file comparison.
   **A person's notice** (0.9.0) shows one person's notice as plain text (`users.people.notice.get`,
   `test/ctl/notice-preview.test.ts`), rendered in the Paseo 0.22.1 web app with synthetic people (2026-12-23), not in the native apps. A "test the public URL" button is not built;
   the terminal has `check-url`.
3. **Partly built: operator-level changes for shared people.** Built and signed: hostnames, adding a shared person, passphrase rotation (see section 4, "Passphrase rotation"), and, since 0.8.0, queued restart and revoke requests that you run from your terminal (`docs/19`). The screen itself restarts nothing. The original plan was, each showing what it will do and asking you to confirm: add a shared
   person, hostnames, set or rotate a passphrase with backup and rollback. Depends on the decision in section 2. A restart
   is always its own confirmation, never a side effect of another. The plugin never runs privileged steps, and refuses to
   change anything if its process is root. Unless you asked to change a password, it stops when the staged one differs from the installed one. Project folders
   (`docs/15`) stay on the command line, because RPCs take no paths.
4. **Root steps stay outside the UI.** `useradd`, `linger`, installs into another account, `migrate`, and applying changes
   to a separate or unix-account person need root. **Not built:** the screen shows no command for these steps; it tells you to use the
   terminal. Review the staged files and `apply.sh` in the terminal. Run privileged steps through the CLI, which validates
   the staged files and installs account-owned files under the account UID.

Update `OVERVIEW.md`, the manifest description and `docs/14` when you ship the screen or add subprocess calls.
Expect the registry to review file access and subprocess code. Service management requires systemd.

## 4. Things to decide

- **Passphrase in the UI.** Typing one, or showing a generated one, sends it between the app and your daemon, encrypted
  only if that connection is. It still lands in a plaintext `0600` file. A third option sends nothing: the screen
  generates it and you read it from the file on the host. Any rollback backup is `0600` and deleted once the change is
  confirmed.
- **Restart from the UI (decided, built in 0.8.0).** The screen queues a signed request and your terminal runs it
  (`docs/19`). Plugin code does not restart anything.

- **Operator identity for writes.** Same-UID agents can already edit the 0600 config directly, so an RPC gives them
  nothing new. The caller to exclude is one holding only a daemon password, pairing link or local credential. Options
  considered:
  - **A. Terminal commits.** The screen builds a revision-bound preview and shows a command to apply it. No new boundary.
  - **B. Signed confirmation.** The operator signs the preview digest with a key held off the host; the plugin verifies
    it against a public key in the config. Needs no core change. Anything running as the same user that can read the
    private key can forge it, so keep the key off the host.
  - **C. Core caller context plus per-RPC permission.** R2 exists only on the fork branch, and the local credential
    still admits the operator. Needs core approval.
  - **D. Passkey / WebAuthn.** Unverified in a plugin screen.
  - **E. Agents under separate accounts** (`docs/02`, row 18). Large; does not cover the operator's own agents.

  **Update (owner, 2026-12-13): B is built, on top of A.** With an operator key set, the People screen can apply a
  previewed change. The terminal commit (A) stays and needs no key.
  How it works: `keygen` (on your own machine) makes an Ed25519 pair and keeps the private key in a 0600 file.
  `operator-key <hex>` (on the host) stores only the public key in the config. A preview then carries a `sign` command.
  You run it on your machine; it shows the change in words, asks, and prints a signature. You paste the signature into the
  screen, which calls `users.people.hostnames.confirm` or `users.people.add.confirm`. The plugin rebuilds the exact
  message from the validated request (action, config revision, person, hostnames, acknowledgement, expiry, nonce),
  verifies it against the key from the same read of the config, inside the configuration lock, and only then writes. The
  change is refused if the configuration moved (revision), the request expired (300 s; more than 3600 s ahead is refused),
  or the signature does not match. A signature cannot be replayed: applying it changes the revision.
  What it stops: a caller holding only a daemon password, pairing link or local credential. They can still preview, but
  cannot write, and no RPC can set or change the operator key.
  What it does not stop: anything running as the same Linux user on the host can edit the 0600 config, including the
  public key. Keep the private key off the host: a key file on the host is readable by the same agents. Tests:
  `test/ctl/signed-confirm.test.ts`, `test/ctl/operator-key-cli.test.ts`. Verified on 2026-12-13: v0.5.0 on a Paseo 0.21.1 host and an Android phone, with a synthetic config and a throwaway key. The screen showed the sign command; a wrong signature was refused ("does not match"); the right one, signed with the key file, applied the change; pressing Apply again was refused as stale. Not verified: iOS, a real person's config, and signing from a separate machine (the key and CLI ran on the same host for the test).

  **Signed-change history.** Each signed request the People screen handles (applied, or refused with a named reason) is
  appended to `history.jsonl` in the configuration folder (0600, at most 200 lines, repeated identical refusals folded
  into one counted line). It holds the action, the person, the outcome, the reason and a time, never a signature, nonce,
  revision, password or file content. `users.people.history.get` returns the last 20, and the screen lists them. A process
  running as the same Linux user can edit the file, so it is a record, not an audit trail; terminal changes are not in it.
  Covered by `test/ctl/history.test.ts`, `test/ctl/signed-confirm.test.ts` and the plugin-load probe. Rendered in the 0.21.5
  web app on 2026-12-19 with sample entries; not tried on a phone.

  **Passphrase rotation (owner, 2026-12-16: generated on the host).** Built on top of B, for a plain same-user person only.
  The screen checks a person (`users.people.password.preview`) and offers rotate, or keep and roll back while a rotation
  waits. Each action is its own signature (`sign password-rotate|password-rollback|password-keep`) bound to the configuration
  revision and to a `password-state` fingerprint of the password file and its backup (inode, mtime, size, never content), because
  a rotation does not change the configuration and a revision alone would not stop a replay. The host generates 24 random
  bytes, writes `<homeBase>/<name>.env` by temp file and rename, and keeps the old content in a separate `<name>.env.bak`
  until you keep or roll back. Every file it writes is new, so the fingerprint never repeats. Nothing secret crosses the app connection: the screen says where to read the password and
  never shows it. The daemon is not restarted; a restart stays a separate step in a terminal. Threat model: T28.
  Tests: `test/ctl/password-rotate.test.ts`, the plugin-load probe. **Tried on 2026-12-18 by RPC on a real host, against a disposable daemon, with signing on a second machine** (rotate, roll back, keep, replay and forged signature all as designed). **On 2026-12-18 the People screen on an Android phone (Paseo 0.21.1) did Check, rotate and roll back against a disposable daemon, signed on another machine; Keep was not pressed there. Not tried:** a systemd restart of a real person's service, and a real person's password file. A restarted disposable daemon does take the new password (`probes/password-restart.probe.ts`). The plugin
  now writes a second file outside its config, which the registry reviews.

  **Decision (owner, 2026-12-11): A.** The screen previews and the terminal commits; the plugin writes nothing. B was
  deferred then and built on 2026-12-13 (update above). The write requirement it meets: the caller proves possession of an operator key that is not derived from any daemon credential. Keep C and D
  as later upgrades.
  Built for A: the preview RPC returns a `command`, `paseo-users hostnames <name> --set <list>|--clear
  --expect-revision <sha256>`, and the CLI refuses it unless the configuration is still at that revision
  (`test/ctl/hostnames-commit.test.ts`). The People screen shows the command with a Copy button. Verified: unit tests,
  typecheck and build, and the plugin-load probe on Paseo 0.20.2. Adding a shared person works the same way (`users.people.add.preview`, `add --expect-revision`, `test/ctl/add-person-preview.test.ts`); the preview names who else would gain the shared-history acknowledgement. The new sections rendered and worked in the Paseo 0.20.2 web app (see section 5).

## 5. Not verified

- Paseo 0.22.0 (2026-12-19): the probe suite passed against the 0.22.0 CLI with the supported range widened in a scratch copy, and the People screen, hostnames and add-person sections and the password check rendered in the 0.22.0 web app with synthetic people. The 0.22.0 Android and desktop apps were not tried.
- Paseo 0.22.1 (2026-12-20): the probe suite passed against the 0.22.1 CLI (20 passed, 0 failed; the 11 core-branch tests need an unpublished core build and were skipped), with no change to the supported range. On 2026-12-21, the bundled 0.22.1 web app passed the signed restart and revoke workflow at desktop and narrow Chromium viewports. See [the web app verification](19-signed-restart-revoke.md#web-app-verification). The 0.22.1 Linux AppImage passed the same People workflow under Xvfb. See [the Linux desktop verification](19-signed-restart-revoke.md#linux-desktop-verification). Other native clients were not tried.
- Native mobile rendering is partly verified. On 2026-12-12 v0.4.1 ran in the Android app (a Pixel 10 Pro Fold, dark
  theme) against a Paseo 0.21.1 daemon with two synthetic people. The People list, the hostnames preview and the
  add-person preview rendered and fit the screen. Copy put the whole `paseo-users hostnames ...` command on the
  clipboard (pasted and read back). The phone keyboard capitalised the typed name ("Cy"), which the name rule rejected;
  the screen now lower-cases it. Not checked there: Copy for the add-person preview (same code path), the service
  diagnostics (the synthetic units do not exist on that host), light theme and the iOS app. Earlier, the packaged Paseo 0.20.2 web app (served by a disposable daemon, 2026-12-11) showed the
  People list with service diagnostics and both preview sections, light theme, at 1600 px and 390 px widths. A hostnames
  preview, an add-person preview and its invalid state returned the expected results and a Copy button. The service
  states came from a synthetic `systemctl` stand-in plus unit files in a temporary home, not a real service manager.
  The long command wraps at the hyphen of `--expect-revision` on a phone; Copy still copies the whole string. Earlier,
  the packaged 0.19.1 web app loaded and refreshed the People list with sample configuration at desktop and phone widths. `probes/plugin-load.probe.ts` checks the client bundle and read RPC.
- Added in 0.9.0: on 2026-12-23 the notice section showed the full text for two shared people and one separate person
  (synthetic) in the Paseo 0.22.1 web app, served by a disposable daemon, at 1360 px light and 412 px dark. Changing the
  person cleared the old notice. Markdown marks such as `##` show as they are. Not checked: the native desktop, Android and
  iOS apps. `check-url` has not met a refused name behind a real proxy. `init --from-render` and
  `acknowledge-shared-history` have not run on a real person's files. `doctor` has not run on a host with a separate
  person, or against a prerelease daemon.
- Signed restart and revoke from the People screen against a real person's service (`docs/19`).
- Everything in `docs/13` marked unverified for separate accounts.
