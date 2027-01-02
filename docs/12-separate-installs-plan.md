# 12 — Plan: shared and separate installs, side by side

Status: **current CLI verified through systemd in a disposable Ubuntu container**, including fresh provisioning,
migration, service startup after restarting the container, and revocation. Two earlier real-host trials used
throwaway accounts. See [verification](#6-verification). Implemented and covered by unit tests (fake runner,
temp directories):

- Config rules and the provider catalog: `server/people/config.ts`, `server/people/providers.ts`
  (`test/ctl/install-config.test.ts`, `test/ctl/providers.test.ts`).
- The planner for a separate person (account, own npm prefix, installs, unit, manual logins, checks), the per-person plan
  filter and the hardening in 4a (`test/ctl/separate-plan.test.ts`, `separate-plan-invariants.test.ts`,
  `separate-review-fixes.test.ts`, `hardening.test.ts`).
- The CLI: `add --separate`, the mode in `list`, `plan.json` carrying `install` and `providers`, and the separate
  `notice-<name>.md` (`test/ctl/separate-cli.test.ts`; see [13](13-cli.md)).
- Migration (section 5): `planMigrate` and `paseo-users migrate <name>` (`test/ctl/migrate-plan.test.ts`,
  `migrate-cli.test.ts`, `migrate-review-fixes.test.ts`, `migrate-review-round2.test.ts`).

Still to verify are OpenCode login and agent turns, a sign-in through a reverse proxy after a reboot, and migrating
data that has been in real use. Section 6 records the completed checks, including the real-host run of 2026-12-16.

Goal: let each person be provisioned in one of two ways, from the same config and tool:

| Mode | Linux user | Paseo + provider CLIs | LLM logins | Provider history | Isolation |
| --- | --- | --- | --- | --- | --- |
| **shared** (exists today, `same-user`) | the operator's | the operator's install | shared | **shared** (measured) | data only |
| **separate** (planner built, one test run) | own account | **own install in that account's home** | own login per provider | separate | OS-enforced |

Both stay available; you pick per person. Switching a person from shared to separate later is a supported migration (§5).

## 1. Facts found on the target host (read-only checks)

- Paseo, Claude Code, Codex and OpenCode are all installed under the operator's home: npm prefix `~/.local/npm`, Claude
  in `~/.local/share/claude`, OpenCode in `~/.opencode`. `~/.local` is mode 700 and the home is 750. Another Linux user
  **cannot execute any of them**. Only `node`, `git` and `podman` are system-wide.
- There is one human account today. `sudo` needs interactive authentication, so any root step must be run by you, not
  by an agent.

The legacy `unix-account` mode points at the shared `paseoBinary` and requires the account to be able to run it.
Separate mode installs Paseo and the selected providers inside the account home.

## 2. Handling the shared-history trade-off (shared mode)

You accepted that a shared-mode person can see and import the operator's provider history. Make that visible wherever
someone sets it up or uses it, without blocking it:

1. **Planner warning** (done): printed whenever a shared-mode daemon sits next to another daemon.
2. **Explicit acknowledgement in config** (done): `acknowledge: ["shared-provider-history"]` on each shared-mode person who
   has a neighbour. Without it, `plan` refuses and names the trade-off. One line, written once, deliberate. A separate
   person is not a neighbour: they share no history with anyone.
3. **Per-person notice** (done): `render` writes `notice-<name>.md`, a short plain-language page to hand to that person: what is
   theirs alone (Paseo sessions, projects, password), what is shared (LLM accounts, provider history, the files on the
   machine), and how to ask for separation.
4. **Runbook and People settings** (shipped): the runbook explains the trade-off and the read-only People
   screen shows each configured person’s mode. Since v0.9.0 it can also show their notice.

## 3. Design for the separate mode

Opt-in per person. A unix-account person with no `install` field keeps today's behaviour exactly: the host `paseoBinary`.

```jsonc
{ "paseoVersion": "0.17.4",                    // top level, exact x.y.z (optional -prerelease), shared by every separate person
  "people": [
    { "name": "<person>", "isolation": "unix-account", "unixAccount": "<acct>",
      "install": "separate",                   // "shared" is only valid with same-user
      "providers": ["claude", "codex"],        // non-empty, unique, from the catalog
      "port": 6768 } ] }
```

Rules (`server/people/config.ts`, all fail closed with a `ConfigError` that lists every problem):

- `install: "separate"` needs `isolation: "unix-account"`; `install: "shared"` needs `same-user`.
- A separate person needs `providers` (non-empty, no duplicates, each in the catalog) and the top-level `paseoVersion`
  (exact; a range, a tag such as `latest`, build metadata or spaces are refused).
- `providers` on a person who is not separate, and `paseoVersion` with nobody separate, are errors, not ignored.
- A separate account home may not equal, contain or sit inside `userHome`, `homeBase`, the host `paseoBinary` or an
  absolute `environmentPath` entry (see 4a).

The catalog (`server/people/providers.ts`) is npm-only: one npm prefix inside the account home, `<acctHome>/.local/npm`,
binaries in `<prefix>/bin`. The catalog pins each provider's npm version. The current pins are in
[`server/people/providers.ts`](../server/people/providers.ts).

| Provider id | npm package | Binary |
| --- | --- | --- |
| (Paseo itself, pinned to `paseoVersion`) | `@getpaseo/cli` | `paseo` |
| `claude` | `@anthropic-ai/claude-code` | `claude` |
| `codex` | `@openai/codex` | `codex` |
| `opencode` | `opencode-ai` | `opencode` |

The exact versions, registry URLs and SHA-512 digests appear in `plan` and `migrate`. Existing configurations
keep their provider IDs. When a pin changes, render the new plan and review it before applying. Apply downloads
the provider tarball over HTTPS under the destination account, verifies it against the catalog digest and uses
the verified local file for installation. npm still resolves provider dependencies at install time. The separately
configured Paseo CLI uses npm's normal version-pinned install.

The compiled verifier downloaded, checked and installed the current Claude Code, Codex and OpenCode packages in
a disposable Debian Node.js 22 container under an unprivileged account. Each CLI reported its expected version.
The systemd trial in section 6 also installed all three pins through the current CLI. On 2026-12-16 a real host ran
login and an agent turn with the Claude and Codex pins. OpenCode login and turns remain unverified.

Plan steps for a separate person, in the order the planner emits them (`server/people/isolation/unix-account.ts`). Every step is
privileged: `apply` runs them as root, and account-level commands drop to the account with
`runuser -u <acct> -- env -i HOME=<acctHome> PATH=/usr/local/bin:/usr/bin:/bin <argv...>`. Commands are argv arrays, never a
shell string.

1. The CLI verifies that the account home is absent beneath existing root-owned directories without symlinks or group or
   other write access. `useradd` creates the account and home, `lock-password` locks login, and `account-home` sets
   mode 0700 as the account.
2. `paseo-home`, `config-dir`, `systemd-dir`, `unit-dir`: created by the account with `mkdir -p -m 0700`, not by root.
3. `guard-*`: `test ! -L` on paths in the target account layout.
4. `secret-env` (0600) and `unit`: the CLI sends validated bytes to the account for installation before npm runs.
   The unit's `PATH` is
   `<acctHome>/.local/npm/bin:/usr/local/bin:/usr/bin:/bin` and its binary is `<acctHome>/.local/npm/bin/paseo`. It never
   contains the operator's `userHome`, `paseoBinary` or `environmentPath`.
5. `local-dir`, `npm-prefix`, `install-paseo` (`npm install --global --prefix <prefix> @getpaseo/cli@<paseoVersion>`),
   then one `install-<provider>` per listed provider.
6. `linger`, `daemon-reload`, `enable` (the account's user manager is reached with `systemctl --machine=<acct>@.host --user`).
7. **Manual, by the person**: `llm-login`, then one `login-<provider>` step each (for example `claude` then `/login`,
   `codex login`). The plan cannot do this and never copies the operator's tokens.
8. Verify: health check, `verify-install` (`<prefix>/bin/paseo --version` as the account), a manual `verify-operator-home`
   (confirm the account cannot read the operator's home; the step does not name the path), `verify-unreadable` checks
   against neighbours, and the manual `verify-app`.

Revocation is the same as for any unix-account person: disable the unit, rotate the password, lock and expire the
account, end its processes, turn linger off, delete its crontab and at jobs, delete a waiting
[password backup](20-separate-password-rotation.md). The account home, SSH keys and other user units are kept
([11](11-daemon-per-person-runbook.md#revocation)).

## 4. What changes in the tool

Checked items are done in code and unit tests. Section 6 says which parts have run on a real host.

- [x] `config.ts`: `install`, `providers`, `paseoVersion`, `acknowledge`; validation rules (section 3; the acknowledgement
  rule is in section 2).
- [x] `isolation/unix-account.ts`: install and provider steps; `PATH` built from the account's own directories; the
  operator's `paseoBinary` is not used for separate installs.
- [x] `providers.ts`: the catalog (npm package, binary, login hint per provider). Adding a provider is one entry, not new
  strategy code.
- [x] `render.ts` and `notice.ts`: `notice-<name>.md`, with a separate variant that names no host, path, address, port,
  account or version.
- [x] Tests for every rule above, plus: a separate person's unit and `PATH` contain nothing under the operator's home, no
  operator credential path appears in a separate person's plan, acknowledgement refusal, and the migration plan (section 5).
- [x] CLI: `add --separate`, mode in `list`, `plan.json` with `install` and `providers`, `migrate` ([13](13-cli.md)).
- [x] A real-host run with a throwaway account (section 6).
- [x] A real-host run of `migrate` with a throwaway person (section 6).
- [ ] Resume after a failed step (4a: apply is not resumable).
- [x] The plugin’s People screen shows the person’s configured mode (v0.3.0).

## 4a. Implemented behaviour and known limits

Verified by unit tests only (`test/ctl/review-fixes.test.ts`, `test/ctl/separate-plan*.test.ts`). The run in section 6 took the success path only; none of the failure or attack
cases below has been tried on a real host.

- Account-level commands run as `runuser -u <acct> -- env -i HOME=<acctHome> PATH=/usr/local/bin:/usr/bin:/bin <argv>`.
  `env -i` drops every other variable of the apply process (npm tokens, API keys, `NPM_CONFIG_*`, `NODE_OPTIONS`,
  `LD_PRELOAD`), so they do not reach npm or its lifecycle scripts.
- `runuser -u` keeps the caller's terminal, so the CLI starts each of these commands in a new session (no controlling
  terminal), with `/dev/null` or pipes as standard input, output and error. Ctrl-C is passed on. Their output is plain:
  no colors or progress bars. `apply.sh` shows them as `setsid --wait ... </dev/null 2>&1 | cat -v`; Ctrl-C does not stop
  a command detached that way. Tested with a fake `runuser`, not on a real host ([04](04-threat-model.md), T32).
- The manual logins (`sudo -iu <acct>`) are interactive, so the CLI cannot detach them. Do not run them from a root shell.
  Use a separate login (`ssh`, or `machinectl shell <acct>@`) or run `sudo` from your own user with `use_pty` on.
- `plan <name>` and `apply <name>` for a separate person include only that person's own steps. The `same-user.*`
  prerequisites and any check naming a same-user neighbour's `PASEO_HOME` that is under `userHome`, under the host `paseoBinary`
  or under an absolute `environmentPath` entry are left out. A separate person's plan names none of those values anywhere.
  `verify-operator-home` is a MANUAL verify step: it says to confirm the account cannot read the operator's home and does not
  name the path (the person looks it up as `userHome` in the config). Checks that name a visible neighbour or another account run
  through the same scrubbed `runuser ... env -i` wrapper, not `sudo`.
- `apply` compares each staged file with the plan before it runs any command, so an edit to a staged unit after render is
  refused (render again and review).
- A separate account home may not equal, contain or sit inside `userHome`, `homeBase`, the host `paseoBinary` or an absolute
  `environmentPath` entry. The planner cannot see the disk, so it cannot tell whether a directory already exists: choose an
  account name and `unixAccountHomeBase` that are new. These checks apply to separate people only; a unix-account person with no
  `install` field is not checked (it keeps today's behaviour). `.` and `..` segments in `environmentPath` are refused only while
  a person is separate, so the overlap check cannot be dodged.
- **Not resumable.** `apply` stops at the first failure and has no per-step resume. A second `apply <name>` refuses an
  existing home during preflight or an existing account during `useradd`.
  Run the remaining steps by hand from `apply.sh` (or remove the half-made account and start again). This is true for every
  unix-account person, not only separate installs. A resume option is not built.
- **Account-owned paths.** Both Unix-account modes create subdirectories as the account. The CLI installs staged
  environment and unit files under the same UID, using stdin and a temporary file in the destination directory.
  Separate installs still check for symlinks to detect an unexpected layout. The account home itself is still created
  by `useradd` under an existing, verified root-controlled `unixAccountHomeBase`. The account sets its home mode.
  A disposable Debian container verified creation, ownership, mode 0700, and refusal of unsafe parent directories. For migration, the old UID reads the data and the target UID writes it. The target account also installs the validated password file. See [the threat model](04-threat-model.md).

## 5. Migration: moving a person from shared to separate

`planMigrate(config, name)` and `paseo-users migrate <name>`. The config describes the **target**: the person is now
`unix-account` + `install: separate`, on the same port. The source is their same-user layout (home `<homeBase>/<name>`, env
file `<homeBase>/<name>.env`, unit `paseo-<name>.service`). It refuses (exit 2) for anyone who is not separate. Steps, in order:

1. `<name>.stop-shared` (unprivileged): `systemctl --user disable --now paseo-<name>.service`.
2. The privileged phase refuses while the old daemon may be running. Its guards check the PID file, disabled unit,
   source paths, and the old unit's port, home and environment file. It refuses linked parent directories, a linked
   source, hard-linked files, and an existing target account home. The source must be separate from your home, CLI
   binary and environment PATH entries. Use a render directory outside the source and its parents. See the exact
   checks in `tools/ctl/plan.ts`.
3. The CLI creates the target account and prepares its home. The original environment file is validated before any
   migration command runs. A stale PID file after a crash needs manual review before you remove it.
4. `<name>.transfer-paseo-home`: the CLI opens the original directory through held directory handles and checks
   that it belongs to the operator. It streams the directory with GNU tar under the operator's UID and extracts
   it under the target UID. The CLI publishes the complete directory with mode 0700 in the target account.
   An existing destination is refused. Tar warnings stop the transfer and the CLI removes the incomplete copy.
   The original data stays in place. The archive preserves file data and symlinks. Custom ACLs and extended attributes
   need separate handling.
5. `<name>.carry-secret-env`: the CLI sends the validated old password file on stdin when the target account
   installs its 0600 file. The old file must contain one valid `PASEO_PASSWORD` entry. The password is preserved.
6. The new unit is installed and started on the same port. Log in to providers under the new account.

Keep the old unit disabled while checking the new daemon. When you are satisfied, remove the original PASEO_HOME,
environment file, and old unit. The source and destination each contain the same daemon identity.

Migration has no automatic resume. If something fails after the copy, the CLI names the completed transfer and
the steps still pending. Keep the old unit disabled while recovering the target account. The earlier real-host
migration in section 6 predates this copy implementation.

## 6. Verification

1. Unit tests for all of section 4: done (`npm test`).
2. A real run with a throwaway account, not a person's: done once, 2026-12-04 to 2026-12-06, on Ubuntu 26.04.1,
   provider `claude`, `@getpaseo/cli` 0.19.0 in the account, 0.19.1 as the operator's CLI. Root steps were run by hand
   with `sudo`.
3. `migrate`: done once with a throwaway person, 2026-12-06, same host (below). No real person has been moved.
4. Disposable Debian container checks covered account-home creation, account-owned staged file installation,
   password transfer and data transfer between UIDs. See the newer systemd verification below.

What ran and worked:

- `apply`: every step the planner emits for a separate person, including the `runuser ... env -i` steps, both npm
  installs into the account home, `loginctl enable-linger`, and `daemon-reload` and `enable --now` through
  `systemctl --machine=<acct>@.host --user`.
- The daemon answered its health check, ran from the account's own install, and its installed unit was byte-identical to
  the rendered one (`sudo diff`; `systemctl --machine ... cat` answers "Cannot remotely cat units").
- The account's `paseo --version` ran (with `sudo -u`, not the plan's exact `runuser` check).
- Files: `test ! -r` as the account on the operator's home (mode 0750 on that host) passed, and the operator without
  `sudo` could not list the account home. The plan does not change the mode of your home: check yours.
- Login: `sudo -iu <acct> env PATH=<account npm bin>:/usr/local/bin:/usr/bin:/bin claude auth login`. The plan's hint
  (`claude`, then `/login`) was not tried.
- One agent turn: `paseo run --host <address>:<port> --provider claude` with the daemon password in `PASEO_PASSWORD`.
  Without the password the CLI was refused. A wrong password was not tried.
- `revoke --apply`: all four steps succeeded. Afterwards nothing listened on the port and the account had no processes.
  The account was already password-locked by `apply`.
- Teardown by hand: `loginctl disable-linger`, then `userdel -r`. The operator's other daemons kept answering.

What to watch for:

- `revoke` in that version left linger on. Later versions turn it off (not yet run on a real host).
- `userdel -r` left two directories under `/tmp` owned by the old user id. Look for them and delete them
  ([11](11-daemon-per-person-runbook.md), Revocation).
- `sudo ... revoke --apply` writes root-owned files into the revoke output directory.
- `revoke --apply` renders and applies in one run, with another new password. Unlike `apply`, it does not require a plan
  you rendered first.
- Generated plans still label these steps UNVERIFIED. The labels have not been changed.

### The `migrate` run

The person started as shared (`apply`, no `sudo` needed with linger already on), with one project inside the operator's
home and one `claude` agent turn. Both installs were `@getpaseo/cli` 0.19.1.

What ran and worked:

- Your phase stopped and disabled the shared unit, and the daemon removed `paseo.pid`. Your phase was run a second time
  before the root phase, without harm.
- The root phase: every guard passed and every step succeeded.
- The new daemon answered on the same port with the same password and server identity. The agent, its history, the
  project and the workspace were listed.
- After `claude auth login` as the account, a new agent in the account's own home replied.
- `revoke --apply` and the teardown worked again.

What to fix or plan for before you move a real person:

- **Projects under your home stop working.** Sending to the old agent failed with `EACCES: permission denied` on its
  folder, before and after the login. Move or copy their projects somewhere their account can read first. The plan did not
  warn about this then; `migrate` now lists it as its first warning (unit tests only). Whether a moved project and an old conversation can be resumed was not tested.
- **Their provider history stays in your account.** Nothing is copied.
- **The old unit and env file stay.** The env file still holds the working password. Delete both once you are satisfied.
- **Pin the version your install runs, or newer.** The planner does not compare `paseoVersion` with the version that
  wrote the data. A downgrade was not tried.
- **Run the root phase from a terminal that does not depend on a Paseo daemon.** In this run the daemon that hosted the
  command was killed for lack of memory while the command waited for the password. Had that happened mid-way, `migrate`
  could not have resumed.

The test data was new and small. Worktrees under `PASEO_HOME`, schedules and long histories were not tested.

### Current CLI with systemd in disposable Ubuntu

On 2026-12-07, the CLI built from `9d00e82` ran inside rootless Podman with Ubuntu 26.04.1 LTS, systemd 259,
Node.js 22.23.5 and Paseo 0.19.1. The daemon instances used synthetic accounts, generated passwords and ephemeral
loopback ports. The container ran its own systemd and logind.

- **Fresh separate apply.** The CLI created the target account, installed Paseo and the verified provider packages,
  and started the user service. Daemon health passed. Claude Code, Codex and OpenCode reported the pinned versions.
- **Shared-to-separate migration.** The user phase stopped the old service. The root phase transferred data across
  UIDs, preserved a nested synthetic file and relative symlink, and started the migrated daemon on the same port.
  The old data stayed in place, the old service stayed disabled, and the copied password file matched byte for byte.
  The destination home and password file belonged to the new account and used modes 0700 and 0600 respectively.
- **Systemd startup.** Both daemons returned healthy after restarting the container. The old shared service stayed down.
- **Revocation.** The CLI revoked both separate accounts, and neither daemon still answered its health check.

On 2026-12-12, the 0.4.0 CLI (`8a99b1c`) repeated the same sequence in rootless Podman with Paseo 0.20.3: fresh
separate apply, shared-to-separate migration (root phase re-run after the rendered plan was reviewed), restart of the
container, and revocation of both accounts. Every step passed. After the migration, the files the old home held had
byte-identical checksums in the new home; the daemon added only its own files. Both daemons answered health checks after
the container restart, and neither answered after revocation. The synthetic accounts and container were removed.

The test verified service startup after a container restart. The real-host run below covers a physical reboot,
Claude and Codex sign-in and agent turns, and a native app connection. Migration of real-use state still needs
verification.

### Real host, 2026-12-16

Run by hand on the operator's host with CLI `0.5.2` built from `main`, Paseo 0.21.1 and a throwaway person (account
and port chosen for the test, removed afterwards). The plan pinned Claude Code 2.1.332, Codex 0.174.0 and OpenCode 1.19.6
with their digests.

| Check | Result |
| --- | --- |
| Physical host reboot | Passed. Lingering was on. The operator's daemon, a second person's daemon (shared mode) and a system-unit trial daemon all came back with no restarts, answered 401 on `/api/status` and logged no bind errors, although the listen address is a VPN one. |
| Apply as root | Passed. All privileged steps ran. Account, three pinned installs and the daemon unit were created and the daemon answered health checks. |
| Claude login and agent turn | Passed. Login by hand, one `paseo run` turn through the person's own daemon returned the requested text. |
| Codex login and agent turn | Passed, same method (device-code login). |
| OpenCode | Installed at the pinned version. Login and agent turn **not run** (skipped by the operator). |
| Account cannot read the operator's home | Passed (`Permission denied`). |
| Native app (Android, Paseo 0.21.1) | Passed. A direct host entry was added next to the existing one, connected, and listed both test agents. Both entries show the same host name, so only the address tells them apart. |
| Revoke, then delete the account | Passed. The revoke plan stopped the unit, locked the account and ended its processes. After `userdel -r` the other daemons were unaffected. Both provider logins were signed out first. |

Not run: migration of real-use data (the operator chose to skip it, so it stays unverified), and a sign-in through a reverse proxy after the reboot (no result was recorded).

## 7. Open questions

Still open:

- Should shared folders for collaboration be part of the plan (a group-owned directory), or stay manual? Nothing is built;
  it stays manual.
- The prior host trial and the current Ubuntu container trial reached the account's user manager with
  `systemctl --machine=<acct>@.host --user`. Startup on a full host reboot was verified on 2026-12-16 for shared units, a system unit and (by the container trial) account units. The account unit of a separate person was not rebooted on the real host.

Answered by the code (change them in a later slice if the answer is wrong):

- Which providers: no default. A separate person lists them (`claude`, `codex`, `opencode`); an empty list is refused.
- One account per person, or a shared account: one account per person. A duplicate `unixAccount` is a config error, and
  `add --separate` needs an explicit `--unix-account`, so no account name is guessed.
- Which version: no default and no `latest`. One exact `paseoVersion` is stored for every separate person.
