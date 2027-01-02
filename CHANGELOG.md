# Changelog

All notable changes. Format follows Keep a Changelog; versions follow SemVer.

## [Unreleased]

### Security

- Commands run as another account no longer share the operator's controlling terminal. A process in that account, such as
  an npm lifecycle script, could push input into the root shell with `TIOCSTI` where the kernel allows it. The CLI now
  starts them in a new session with `/dev/null` or pipes, and `apply.sh` shows them with `setsid --wait`. Not yet tried on
  a real host ([T32](docs/04-threat-model.md)).
- `revoke` for a person with their own Linux account now expires the account (a locked password did not stop SSH key
  logins), turns linger off and deletes the account's crontab and at jobs, and warns about what it keeps. Not yet run on
  a real host ([runbook](docs/11-daemon-per-person-runbook.md#revocation)).

### Documentation

- The roadmap, README and release guide say that the registry lists v0.9.0 (approved 2026-12-23).
- Recorded the 2026-12-23 checks of `doctor` with a real sandboxed person, `check-url` through two real HTTPS proxies and
  the notice section in the Paseo 0.22.1 web app, with what each leaves open.
- Recorded the 2026-12-23 checks of `init --from-render` and `acknowledge-shared-history` on copies of real files, and
  how to import a render directory whose `<name>.password` file is gone.

## [0.9.0] - 2026-12-22

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Added

- `paseo-users doctor [--config <file>]` compares the host's Paseo version with `requirements.paseo` in
  `paseo-plugin.json`. It exits 0 only for a release in range. Separate people show `unknown`
  ([docs/13](docs/13-cli.md#doctor)).
- `paseo-users check-url <name> [--host <host>] [--port <n>] [--http]` requests a person's public hostname and explains
  the answer. It sends no credential, follows no redirect and runs from the terminal only
  ([docs/13](docs/13-cli.md#testing-the-public-url)).
- `paseo-users init --from <config> --from-render <dir>` also copies the old render directory, `secrets/` included, so
  the next `render` keeps the passwords. The old directory is not changed
  ([docs/13](docs/13-cli.md#keep-the-passwords)).
- `paseo-users acknowledge-shared-history [--accept]` repairs a config written before the shared-history
  acknowledgement rule. It writes only with `--accept`
  ([docs/13](docs/13-cli.md#upgrading-an-older-config)).
- The People screen can show a configured person's notice as plain text, through the read-only
  `users.people.notice.get` RPC. The screen has not been rendered in a Paseo app.
- Password rotation with a backup for people with their own Linux account. `password <name> --apply` (as root) keeps the
  old password file as a private backup, then `--keep` deletes it or `--rollback` puts it back. `--status` reports a
  waiting or interrupted rotation. Terminal only; the restart stays a separate step
  ([docs/20](docs/20-separate-password-rotation.md)).

### Changed

- For people with their own Linux account, `password <name> --apply` now refuses when a rotation is waiting, or when the
  account's password file is missing, empty, not 0600, a link, or holds anything but a password. It used to overwrite the
  file. [docs/20](docs/20-separate-password-rotation.md#states) says how to repair it.
- For the same people, `password <name>` prints the exact restart command, the keep and rollback commands and the steps
  `--apply` runs, and says that a first `apply` installs the staged password.
- `revoke` for a person with their own Linux account ends by deleting the backup of an unconfirmed rotation, so a
  rollback cannot undo the revoke.
- Plain `paseo-users init --from` now warns that it copied only the config, so the next `render` makes new passwords.
- The error for a missing shared-history acknowledgement names the repair command.
- `request-state.json` records which file it was written to. A file from 0.8.0 counts as restored once, so sign queued
  requests again. Version 0.8.0 reads a new file as damaged, so update the plugin and the CLI together.

### Fixed

- Restoring an older `request-state.json` no longer makes a used or discarded restart or revoke signature valid again.
  A restored copy gets a new installation ID and loses its queued requests. A whole-filesystem or VM rollback is not detected.
- Running a service request again after an interrupted attempt says its outcome is unknown, instead of "nothing is
  queued". `service-request list` says the same.
- The message for a damaged request state no longer advises restoring a backup. It says to move the file away.

### Verified

- Signed restart and revoke requests on a real host's user systemd (systemd 259, Paseo 0.22.1) with a throwaway
  shared person: queue, terminal execution, replay refusal and credential rotation ([docs/19](docs/19-signed-restart-revoke.md#real-host-2026-12-22)).
- A process killed with SIGKILL at each step of the request write, claim and execution never repeats an action or
  reuses a generation (synthetic service manager). This does not show what survives a power cut
  ([docs/19](docs/19-signed-restart-revoke.md#crashes-and-restored-copies)).
- `check-url` told `reachable` from `invalid-host` against a disposable Paseo 0.22.1 daemon on loopback over plain
  HTTP. No real proxy, tunnel or public name was tried.
- `doctor` has unit tests with stand-in binaries. No prerelease daemon was tried.
- Password rotation for a person with their own Linux account, on a real host (systemd 259, Paseo 0.22.3) with a throwaway
  account: `apply`, rotate, the printed restart, sign-in with the new password and refusal of the old one, rollback, keep,
  and revoke while a rotation waited. No account in real use was tried ([docs/20](docs/20-separate-password-rotation.md#real-host-2026-12-22)).
- The same rotation in a disposable container without systemd or Paseo: a
  first `apply` installed a chosen password (that `apply` then stopped at the npm install, with no network), then rotate,
  a refused second rotate, rollback, keep, and refusal of a planted link and of a backup owned by another user
  ([docs/20](docs/20-separate-password-rotation.md#verification)).
- The probe suite against Paseo 0.22.3 with the pinned SDK 0.19.1: 20 passed, 0 failed, 11 core-branch tests skipped.
  Runs with SDK 0.22.3 did not exit cleanly on a loaded host. The supported range is unchanged
  ([docs/10](docs/10-testing-and-acceptance.md#paseo-0223-probe-run-2026-12-22)).

### Documentation

- Brought the roadmap up to date for v0.8.0: the open registry review, the withdrawn v0.7.0 submission and the
  real-host checks still to do (signed restart and revoke from the People screen on a real person's service).
- Reconciled the roadmap, People screen plan, README, overview, capability matrix, threat model and test plan with the
  changes above.

## [0.8.0] - 2026-12-21

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Added

- Signed restart and revoke requests in People settings for plain shared people. Preview reads
  the service state and may initialize replay state. Sign with
  `paseo-users sign restart|revoke <person> ...`. Confirm verifies the signature
  and live target before queuing the request. History shows **Requested**.
  The non-root `service-request` terminal command lists, executes, discards,
  and clears requests. Restart, revoke and replay refusal passed through
  Paseo 0.22.1 RPCs and the CLI in a disposable systemd 252 container. The
  People form also passed at desktop and narrow widths in Chromium and
  in the packaged Paseo 0.22.1 Linux desktop app. A new listing screenshot shows a queued revoke request.

### Documentation

- Added a [design for signed restart and revoke requests](docs/19-signed-restart-revoke.md)
  and [threat T30](docs/04-threat-model.md). Recorded the owner's decisions (terminal-only restart, plain shared people only, installation ID and
  generation counter, unit identity and CLI lock).
- Recorded that the probe suite passes against Paseo 0.22.1. The supported range
  (`<0.23.0`) is unchanged.

## [0.7.0] - 2026-12-19

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Added

- A read-only list of recent signed changes on the People screen (new RPC `users.people.history.get`). The plugin keeps a short log, `history.jsonl` (0600, at most 200 entries), beside the configuration: the action, the person, applied or refused with the reason, and the time. It holds no signature, password or file content. A process running as your Linux user can edit it, and terminal changes are not in it (`docs/04`, T29).

## [0.6.3] - 2026-12-19

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Changed

- Supports Paseo 0.22.0: `requirements.paseo` is now `>=0.17.4 <0.23.0`. On 2026-12-19 the full probe suite (19 tests, including the plugin-load and password-restart probes) passed against the Paseo 0.22.0 CLI with the bound widened, and the People screen rendered in the 0.22.0 web app with synthetic people. Not tried: the 0.22.0 Android or desktop app.

## [0.6.2] - 2026-12-18

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Fixed

- The People screen said "Configuration unavailable" when your home folder is reached through a symlink, as on Fedora Atomic
  and Bazzite (`/home` is a link to `/var/home`). A symlinked parent folder is now accepted; a symlinked configuration file and
  any `.paseo` path are still refused. Found on a real Android phone against a daemon on such a host (2026-12-18).

### Verified

- A restarted disposable daemon accepts a rotated password and refuses the old one; a rollback reverses it (new probe `probes/password-restart.probe.ts`). Not a systemd unit or a real person's service.
- The People screen on a phone (Android, Paseo 0.21.1, Pixel 8 Pro, 2026-12-18): Check, rotate and roll back, each signed on a second machine, against a disposable daemon. Keep was not pressed on the phone (tried by RPC).

## [0.6.1] - 2026-12-18

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Changed

- Documentation only; no code change. New guides: [apply changes from the People screen](docs/17-signed-changes-guide.md)
  and [troubleshooting](docs/18-troubleshooting.md). The README gains a People screen tour, a separate-person quick
  start and a roadmap. Stale release and status lines were corrected, and every release now starts with a docs
  reconciliation (`docs/14-releasing.md`).

## [0.6.0] - 2026-12-18

> Pre-release. The plugin enforces nothing on a stock Paseo daemon (`enforcement: "none"`). Shared mode is not a security boundary.

### Added

- Listing polish: a plugin icon, a banner, and three sample-data screenshots (people, password rotation, phone) in
  `assets/`, plus a README screenshots section. A manifest change reaches the registry only with a new tag and
  resubmission.
- Signed password rotation for shared people. The People screen can rotate a shared person's daemon password, then keep
  or roll back, each step only with an operator signature (`sign password-rotate|password-rollback|password-keep
  <person> --state <hex> ...`). The host generates the password and writes it to the person's 0600 password file; it
  is never sent to the app or logged. The old password is kept in a backup file until you keep or roll back. The daemon is not
  restarted. New RPCs: `users.people.password.preview` and `users.people.password.confirm`. Tried by RPC on a real host with a disposable daemon; the phone screen and a real person's daemon are not tried yet.
- `paseo-users add <name> --sandboxed`: a person who runs as your Linux user, from a system unit that hides the rest of
  your home from their agents. Needs root and systemd 257 or later. The network is shared and no provider login is.
  Tried once on one host with throwaway people (`docs/15-workspaces.md`).

## [0.5.2] - 2026-12-13

### Changed

- `OVERVIEW.md` and the manifest description now say what the plugin does: it can apply signed changes to the configuration file, so
  it is no longer "read-only", and the supported Paseo range and tested versions are current. No code change.

## [0.5.1] - 2026-12-13

### Fixed

- `keygen --out <file>` no longer changes the mode of a folder that already exists. It tried to make the folder private, which
  failed on `/tmp` and would have restricted a shared folder such as your home. Only the default folder is made private.

### Verified

- Signed confirmations on a phone (Android, Paseo 0.21.1): wrong signature refused, right one applied, replay refused.

## [0.5.0] - 2026-12-13

### Added

- Signed confirmations. Set an operator key and the People screen can apply a previewed hostnames change or a new shared
  person, when you paste a signature made on your own machine. New CLI commands: `keygen`, `operator-key`, `sign`. New RPCs:
  `users.people.hostnames.confirm` and `users.people.add.confirm`, which report `enforcement: "operator-signature"` and refuse
  without a valid signature. The terminal commit still works without a key. This stops a caller holding only a daemon
  credential; it does not stop an agent running as your Linux user, so keep the private key off the host
  (`docs/04-threat-model.md` T26, `docs/16-admin-ui-plan.md` section 4).

## [0.4.2] - 2026-12-12

### Fixed

- Project folders (`workspaceRoot`): the notice page and `docs/15-workspaces.md` now say Paseo does not put a person's projects in
  their folder by itself. The daemon's working directory is set, but the installed Paseo uses it for nothing that places projects
  (checked on a disposable daemon; not exhaustive). People add their projects from their folder themselves.
- The People screen lower-cases the name and hostnames you type in the preview sections before it asks for a preview. Phone keyboards capitalise the first letter, which made `cy` arrive as `Cy` and fail the name rule. Found on an Android phone with Paseo 0.21.1.

## [0.4.1] - 2026-12-12

### Changed

- Supported Paseo range is now `>=0.17.4 <0.22.0`. A 0.21.1 daemon refused to load 0.4.0 because of the old upper
  bound. The unit tests, build and disposable-daemon probes pass on 0.21.1; the People screen has not yet been
  checked on a phone or on 0.21.x.

### Documentation

- Record the separate-install, migration, restart and revocation verification on Paseo 0.20.3 in `docs/12-separate-installs-plan.md`.

## [0.4.0] - 2026-12-11

Pre-release. On stock Paseo the plugin reports `enforcement: "none"`.

### Added
- A test feeds hostile input to both preview RPCs and checks that any returned command contains no shell syntax.
- Daemon probes for both preview RPCs. The plugin-load probes pass on Paseo 0.20.2 and 0.20.3 (17 checks each).
- Threat model entry T25 for the preview commands.
- People settings shows shared systemd service states and flags pending reloads, unit overrides, and unexpected
  unit locations. Other accounts and unavailable user managers show unknown.
- People settings compares a shared service’s installed unit file with the CLI plan and reports differences or an
  unavailable comparison without exposing the file contents.
- Hostnames changes can be previewed in People settings and committed from a terminal. The screen shows the before and
  after lists and a command, `paseo-users hostnames <name> --set|--clear --expect-revision <sha256>`, with a Copy
  button. The CLI refuses the command if the configuration changed since the preview. The plugin changes nothing.
- Read-only `users.people.hostnames.preview` RPC. It takes a person and a hostnames list and returns the before and
  after lists, the configuration revision and the command, marked `enforcement: "none"`. It reads the config with the
  same symlink, size and `.paseo` refusals as the People list and reports an unknown person without naming others.
- Adding a shared person can be previewed the same way (`users.people.add.preview`): the port the person would get, any
  existing shared people who would also gain the shared-history acknowledgement, and a command, `paseo-users add <name>
  --shared [--acknowledge-shared-history] [--hostnames ...] --expect-revision <sha256>`. The CLI refuses it if the
  configuration changed first. The screen states what the acknowledgement accepts. The plugin changes nothing.
- The shared configuration store can bind a change to a configuration revision (SHA-256 of the file bytes) and refuse a
  stale confirmation under the configuration lock.

### Changed
- Development toolchain moved to TypeScript 7. TypeScript 7 ignores `tsconfig.json` when files are named on the command
  line, so `ctl:build` passes `--ignoreConfig`. Typecheck, both builds, the unit tests and the plugin-load probes pass on
  Paseo 0.20.2. This is a development dependency only.
- Supported Paseo range is now `>=0.17.4 <0.21.0`. The installed 0.20.2 daemon refused to load the plugin under
  the old `<0.20.0` limit. With the widened range, plugin load, the stock-daemon blocker probes and the two-daemon
  probes pass on 0.20.2 and 0.20.3 (16 checks each). The People screen, with diagnostics and both previews, rendered and
  worked in the 0.20.2 web app at desktop and phone widths, using synthetic data. Not checked on 0.20: native apps,
  separate-account installs, provider logins and the core-branch probe.
- The registry screenshot shows the current People screen with service diagnostics and a hostnames preview, using
  synthetic accounts.
- Documented a disposable Ubuntu systemd run of the current CLI covering separate provisioning, migration,
  service startup after a container restart, and revocation.

### Fixed
- `add --shared --acknowledge-shared-history` no longer shifts an existing person's port when the acknowledgement is
  what repairs an invalid stored configuration. The port check now compares against the repaired configuration and
  refuses when it cannot compare at all.
- The CLI serializes configuration edits across processes so concurrent commands keep each other's changes.
- The experimental identity kernel rechecks credentials at login commit. Password changes, resets, role changes,
  disabling and deleting an account revoke its sessions in the same transaction. Account deletion also notifies
  live-session subscribers.
- The experimental provider validates account mutation payloads and limits temporary-password sessions to password
  setup and sign-out. Completing setup revokes all setup sessions and requires a fresh sign-in.

### Security
- Separate provisioning and migration pin Claude Code, Codex and OpenCode to exact npm versions from the provider catalog.
  Plans rendered with older provider versions must be reviewed again before apply.
- Separate provisioning and migration verify each pinned provider tarball against the catalog's SHA-512 digest
  before npm installs it under the destination account. A digest mismatch stops apply.
- The experimental kernel caps the file audit log at 4 MiB, keeping the newest entries when it compacts.
- The experimental kernel bounds active and queued password hashing work. Its admission provider returns `503 auth_busy` when the queue is full.
- The CLI installs validated staged files from a private snapshot and refuses unsafe staged password files. The generated review
  script directs the privileged phase to the CLI.
- The CLI writes account-owned staged units and password files as the destination user. The reviewed
  `password --apply` operation installs only the password file without restarting the daemon.
- Account creation refuses homes that already exist or sit below an untrusted directory chain.
- Migration validates the existing private password file and installs it under the target account without rendering it.
- Migration streams `PASEO_HOME` under the source and destination account UIDs. It retains the stopped source for
  verification and removes an incomplete destination copy when transfer fails.

## [0.3.0] - 2026-12-06

Pre-release. On stock Paseo the plugin reports `enforcement: "none"`.

### Added
- Read-only People screen under Settings → Plugins → Paseo Users. Refresh loads changes made with the CLI.
  Service status is shown as unknown. The manifest includes a screenshot with sample accounts.
- Read-only `users.people.list` RPC for daemon managers. It validates the default CLI configuration and reports
  configured names, modes and ports. Missing or unreadable configuration gets a separate status.

### Changed
- The CLI and People screen share configuration validation and storage path logic under `server/people/`.
  The `paseo-users` build keeps the same executable path.
- The plugin package includes the client entry, People screen and listing screenshot.

## [0.2.2] - 2026-12-06

Pre-release. On stock Paseo the plugin reports status with `enforcement: "none"`.

### Changed
- Docs: separate mode and its revocation were run once on a real host with a throwaway account (`docs/12` section 6).
  `PrivateTmp=yes` had no effect on one host (`docs/11`).
- Docs: `migrate` was run once with a throwaway person (`docs/12` section 6). Projects under your home are out of reach
  for them afterwards.
- Added the People read/write design and the workspace isolation roadmap to the documentation.

### Added
- `migrate` warns first that projects the new account cannot read stop working, and its closing note says the old env
  file still holds the working password and names the old unit to delete.
- `workspaceRoot` for same-user people (`add --workspace-root`, `workspace <name> --root|--clear`, `docs/15-workspaces.md`):
  a project folder of their own, created 0700 and used as the daemon's working directory. Layout only, not access control.
  Refuses overlapping or unsafe folders. Real-host behaviour is unverified; levels 2 and 3 are plans only.
  A symbolic link in the folder path or in the path to your home is refused when applying, and an existing folder is changed to mode 0700.
  Common temporary and system directories and `environmentPath` entries are refused.

## [0.2.1] - 2026-12-05

Wording only; the plugin behaves as in 0.2.0 and enforces nothing on stock Paseo.

### Changed
- `OVERVIEW.md`, `README.md` and the manifest description now say what problem the project addresses, how each mode
  works, what is and is not protected, and what is planned.

## [0.2.0] - 2026-12-05

Still a pre-release: on stock Paseo the plugin enforces nothing.

### Added
- Separate installs (`add --separate`, mode in `list`; `docs/12`, `docs/13`). A separate person gets their own Linux
  account, npm prefix, version-pinned Paseo, selected providers, systemd service and a notice for manual provider login.
- `migrate` renders a shared-to-separate migration and applies a reviewed plan in user and root phases when explicitly
  confirmed. It preserves the person's port and daemon password. Migration and separate apply were unverified on a
  real host at this release.
- `hostnames` per person (`add --hostnames`, `paseo-users hostnames <name> [--set|--clear]`, `docs/13-cli.md`): lists the public
  hostnames a daemon is reached by through a proxy or tunnel, rendered into the unit as `PASEO_HOSTNAMES`. Without it Paseo
  answers `{"error":"Invalid Host header"}` for any name that is not `localhost` or an IP address.

### Changed
- Supported Paseo range is now `>=0.17.4 <0.20.0` (was `<0.18.0`, so 0.1.0 does not run on Paseo 0.18 or 0.19).
  Plugin load and the stock-daemon blocker probes were run on 0.17.4, 0.18.2 and 0.19.1.
- `@getpaseo/plugin` development dependency pinned to 0.19.1.
- `OVERVIEW.md` rewritten: what the installed plugin does, what the command line tool can change, and data access.

### Fixed
- Separate-account operations run with a scrubbed environment. The planner rejects overlapping account paths, and
  the CLI refuses modified staged units and stale migration plans before applying them.

## [0.1.0] - 2026-11-27

First release. Pre-release quality: **not secure multi-tenancy**. On stock Paseo the plugin enforces nothing and reports
`enforcement: "none"`. Developer accounts are refused on the core branch until core can scope resources, and no Paseo
core code has been changed in this repository. See `docs/07-roadmap.md` and `docs/04-threat-model.md`.

### Added
- `paseo-users` command (`tools/ctl`, `bin` in `package.json`, `docs/13-cli.md`): keeps its own config under
  `$XDG_CONFIG_HOME/paseo-users`, with `init` (or `init --from` to adopt a JSON config), `add --shared`, `remove`, `list`,
  `plan [name]`, `render` (default dir under `$XDG_STATE_HOME`, plus a `notice-<name>.md` per person), `revoke`,
  `password [--stdin]` and per-person `apply`. The older `plan|render|revoke-plan|apply <config.json>` form is unchanged.
  `--separate` is refused until `docs/12` is built. Real-host behaviour is unverified.
- Config rule: a same-user person with a neighbour must list `acknowledge: ["shared-provider-history"]`.
- `OVERVIEW.md` for the plugin listing, `repository`/`bugs`/`homepage` in `package.json`, and `docs/14-releasing.md`.
- Repository set up for pull requests: PR and issue templates, CODEOWNERS, a Renovate config, CI hardened (pinned action
  SHAs, concurrency, timeouts, provider and planner builds), CodeQL and dependency review workflows.
- `tools/ctl`: provisioning planner for the daemon-per-person mode with pluggable isolation strategies
  (`same-user`, `unix-account`). The planner previews and renders changes. `apply` needs two explicit flags and uses an injected runner.
  Runbook `docs/11-daemon-per-person-runbook.md`. 64 tests.
- Probe: two same-user daemons keep separate registries and passwords and can share a directory.
- Daemon-facing admission provider (`server/admission.ts`): per-login-session principals, provider-hosted
  `/api/auth/*` account API (login, logout, me, sessions, create user, disable, revoke), fail-closed developer
  handling, revoke events. First-run `init` and `PASEO_ADMISSION_MODULE` entry; `npm run build` emits `dist/`.
- Kernel `onSessionsRevoked` hook and `InvalidInputError` (400, not 409).
- End-to-end probes against a daemon built from the `feat/users-admission` core branch.
- Research findings: current Paseo auth architecture, plugin SDK capability matrix, security architecture,
  threat model, core-extension requirements, data model, roadmap, Profiles contract, test plan (`docs/`).
- Identity and authorization kernel (`server/kernel`): scrypt passwords, login sessions, throttling, invitations,
  resets, roles, project/session isolation decisions, allowances, audit, JSON store with migration and rollback.
- Fail-closed daemon-permission mapping and Profiles integration contract v1.
- Plugin entry with a read-only `users.status.get` RPC reporting `enforcement: "none"`.
- Disposable-daemon probes confirming upstream blockers and plugin load.

[Unreleased]: https://github.com/bearyjd/paseo-users/compare/v0.9.0...main
[0.9.0]: https://github.com/bearyjd/paseo-users/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/bearyjd/paseo-users/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/bearyjd/paseo-users/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/bearyjd/paseo-users/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/bearyjd/paseo-users/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/bearyjd/paseo-users/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/bearyjd/paseo-users/compare/v0.5.2...v0.6.0
[0.4.2]: https://github.com/bearyjd/paseo-users/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/bearyjd/paseo-users/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/bearyjd/paseo-users/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/bearyjd/paseo-users/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/bearyjd/paseo-users/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/bearyjd/paseo-users/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/bearyjd/paseo-users/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/bearyjd/paseo-users/releases/tag/v0.1.0
