# 13 — The `paseo-users` command

`paseo-users` keeps its own config and drives the planner from [11](11-daemon-per-person-runbook.md). It plans and
renders by default. `apply`, `revoke --apply`, `migrate --apply` and `password --apply` change live
provisioning state only with both explicit confirmation flags.

The current code paths are covered by unit tests in `test/ctl/` using a fake runner, temp directories and injected
environment. Earlier versions ran through provisioning, migration and revocation on a real host with throwaway
accounts. See [verification](12-separate-installs-plan.md#6-verification) for what ran and what remains unverified.

## Quick start

```bash
npm run ctl:build && npm link          # builds dist/tools and puts `paseo-users` on your PATH
paseo-users init --listen <addr>       # creates the config; finds paseo on PATH and your home by itself
paseo-users add ann --shared
paseo-users add bob --shared --acknowledge-shared-history
paseo-users add cy --separate --unix-account cy --providers claude,codex --paseo-version 0.17.4   # own account and installs
paseo-users plan                       # or: plan ann
paseo-users render                     # writes the plan, units, secrets and notice pages; read apply.sh
paseo-users apply ann --yes --i-understand-this-changes-the-host
```

`npm link` is the `ctl:link` step: it uses the `bin` entry in `package.json` (`dist/tools/ctl/bin.js`). `ctl:build`
marks that file executable and keeps its `#!/usr/bin/env node` line. Without linking you can run
`node dist/tools/ctl/bin.js <command>`.

`init` fills in `paseoBinary` (first `paseo` on `PATH`), `userHome` (`HOME`) and `environmentPath` (the
`Environment=PATH=` line of `~/.config/systemd/user/paseo.service`, if that file exists). It only reads. It never
reads credentials. You must give `--listen`. Check the stored values before you apply.

## Adopt an existing config

If you already provisioned people from a hand-written JSON file:

```bash
paseo-users init --from config.json
```

The file is validated with the same parser, then stored as it is. The host is not touched. The shared-history rule
below applies: if a same-user person with a neighbour lacks the acknowledgement, the error names the command that repairs
your file (see [upgrading an older config](#upgrading-an-older-config)). Run it, then run `init --from` again.

### Keep the passwords

Plain `init --from` copies the config only, and warns you about it. The passwords are in the old render directory. Without
it the next `render` makes a new password for everyone, and `apply` would install it. To bring that directory along:

```bash
paseo-users init --from config.json --from-render ./rendered
paseo-users render                     # must say: new passwords: none
```

If you already ran plain `init --from`, run the command above with `--force` before you render.

`--from-render` copies the whole directory, `secrets/` included, to the default render directory: directories 0700, files
0600. No password is printed. It names the people whose password it brought over, and anyone in the config who had none there
and so gets a new one. The old directory is only read. It still holds the passwords, so delete it when you no longer need it.

Everything is checked before anything is written. The command refuses (exit 2), and names the entry, for:

- a symbolic link (the directory itself included), a file with a second hard link, or an entry owned by another user
- `secrets/` or a file in it that other users can access, or anything else that they can change. A render made with umask 002 has
  group-writable directories: run `chmod -R go-w <dir>` first
- a password file over about 64 KiB, another file over 1 MiB, or more than 16 MiB in all
- a file that the old `plan.json` does not explain, or a missing or unreadable `plan.json`
- a `<name>.password` and `<name>.env` that are not a valid, matching pair, or a directory without any password
- a person in the old plan who is not in the config, or has another mode or account there, and a revoke render
- a default render directory that exists and is not empty (`--force` replaces the config, never that directory)
- `--config`: the default render directory belongs to the default config. With another config, keep passing `--out <old directory>`

The copy is built beside the destination and renamed into place, and it is taken away again if the config cannot be written. So a
failed import leaves neither. If the process is killed part way, a private `.render-import-*` directory with
passwords can stay in the state directory: delete it.

The command brings over what was staged, not what is installed. A password changed since that render, for example in the People
screen, is not in the old directory. If you rolled back a [rotation](20-separate-password-rotation.md#which-password-a-command-uses)
for a person with their own Linux account, the old directory still holds the password you rolled back.

If only `<name>.password` is missing, for example because you deleted it after handing it over, and `<name>.env` is still the
one in use, rebuild it in a private copy of the old directory, then import the copy:

```bash
(umask 077; sed -n 's/^PASEO_PASSWORD=//p' secrets/ann.env > secrets/ann.password)
```

Covered by `test/ctl/init-from-render.test.ts` in temp directories. On 2026-12-23 it ran on copies of two render directories
from a real host, one shared and one sandboxed person. Both were group-writable and needed the `chmod` above, and the shared
one also needed the rebuilt file. After `init` and `render` both passwords were byte for byte the same, `render` reported
`new passwords: none`, and the shared person's unit matched the installed one. Nothing was applied to the host.
**UNVERIFIED** for a separate person's directory.

## Commands

A value flag may be given once. A repeated flag (for example two `--providers`) is refused with exit 2; only `init --existing` and `add --read-only-path` may repeat. Apply runs commands that act as an account (`runuser ...`) from `/`, never from the render directory, in a new session with no terminal ([04](04-threat-model.md), T32), and checks that every staged secret of the selected steps exists before it runs the first command.

| Command | What it does | Changes the host |
| --- | --- | --- |
| `init [--from f [--from-render d]] [--listen a] [--port n] [--existing name:port]... [--paseo-binary p] [--path P] [--web-ui] [--force]` | Create the config. Refuses to overwrite without `--force`. `--from-render` also brings the old render directory over, so the passwords stay ([above](#keep-the-passwords)). | No |
| `add <name> --shared [--port n] [--acknowledge-shared-history] [--workspace-root abs] [--expect-revision sha256]` | Add a same-user person. With `--expect-revision` (the revision a People screen preview shows) the change is refused if the configuration has changed since; it is not valid with `--separate`. `--workspace-root` gives them a project folder of their own ([15](15-workspaces.md)); layout only, not access control. Refused with `--separate`. | No |
| `add <name> --sandboxed --workspace-root abs [--operator-account acct] [--read-only-path abs]... [--port n]` | Add a person who runs as your Linux user with the rest of your home hidden ([15](15-workspaces.md#level-3-the-sandbox)). `--operator-account` is required the first time and stored; a different one is refused. `--read-only-path` may repeat. Applying installs a **system** unit (root, systemd 257+). Restart with `sudo systemctl restart paseo-<name>.service`. No provider login is shared. Tried once on one host. | No |
| `workspace <name> --root abs \| --clear` | Set or drop a same-user or sandboxed person's project folder (a sandboxed person must have one) in the config. Refuses a path that overlaps anyone else's, your home, a hidden directory of it, any PASEO_HOME, common system and temporary directories, or a folder that is or contains an `environmentPath` entry ([15](15-workspaces.md)). The host is not changed; the folder and its files stay when cleared. Applying changes an existing folder to mode 0700 and does not restart a running daemon: restart it yourself. `remove` leaves the folder and names it. **UNVERIFIED on a real host.** | No |
| `add <name> --separate --unix-account <acct> --providers <id,id> [--paseo-version x.y.z] [--port n]` | Add a person with their own computer account and own installs ([12](12-separate-installs-plan.md)). Nothing defaults: account, providers and an exact version are required (the version may be left out once one is stored; a different one is refused). The result is validated before anything is written; a refusal exits 2 and leaves the config as it was. Providers: `claude`, `codex`, `opencode`. The person logs in to each provider by hand. `--shared` and `--separate` exclude each other and one is required; `--unix-account`, `--providers` and `--paseo-version` are refused with `--shared`, and `--acknowledge-shared-history` with `--separate` (all exit 2). A separate person is not a neighbour, so no acknowledgement is needed for them. **UNVERIFIED on a real host.** | No |
| `remove <name>` | Remove from the config only. Run `revoke` first if they were ever applied. Also deletes that name's staged password files (`secrets/<name>.*`) in the default render directory, so a later person with the same name gets a new password; delete them yourself in any `--out` directory you rendered into. `add` does the same for its name. Only the default config does this: with another `--config` file the default render directory is left alone. `init --force` does it for every name that is gone from the replaced config or is now a different kind of person (another account or mode). Removing someone writes the auto-assigned port of the people after them into the config, so their ports do not move. `add` refuses a `--port` that would move an earlier person's port (exit 2, config unchanged). | No |
| `hostnames <name> [--set <host,host,...> \| --clear] [--expect-revision <sha256>]` | Show, set or clear the public hostnames this person's daemon is reached by through a reverse proxy or tunnel (`PASEO_HOSTNAMES`, see [Hostnames](#hostnames-behind-a-proxy)). Changes the stored config only; prints what is left to do, including the restart. `add` also takes `--hostnames`. With `--expect-revision` (the revision a People screen preview shows) the change is refused if the configuration has changed since. | No |
| `check-url <name> [--host h] [--port n] [--http]` | Request the person's public URL and explain the answer ([Testing the public URL](#testing-the-public-url)). Makes one outbound request. Exit 0 only for `reachable`. | No |
| `keygen [--out f]` | Run on **your own machine**, not the host. Writes an Ed25519 private key (mode 0600, never overwrites) and prints the public key. Default file: `operator.key` beside the config. | No |
| `operator-key [<hex> [--replace] \| --clear]` | Show, set or remove the public key the People screen checks signatures against. Terminal only. Changing a key that is set needs `--replace`. | No |
| `sign hostnames <name> --hostnames a,b\|--clear \| add-shared <name> ... \| password-rotate\|password-rollback\|password-keep <name> --state S --revision R --expires N --nonce H [--key f] [--yes]` | Run on your machine, with the command the People screen prints. Shows the change in words, asks for `yes`, prints the signature to paste into the screen. Refuses an expired request and a key file other users can read. | No |
| `sign restart\|revoke <name> ... [--key f] [--yes]` | Sign the request command shown in People on your own machine. Paste the signature back into People to queue it. | No |
| `acknowledge-shared-history [--accept]` | Show who shares provider history with whom. With `--accept`, record `"shared-provider-history"` for those who lack it ([upgrading an older config](#upgrading-an-older-config)). | No |
| `list [--json]` | People, mode (`shared`, `sandboxed`, `separate`, or `unix-account` for an account that uses the host binary), port and state. State is `systemctl --user is-active paseo-<name>.service`, asked for `shared` people (their daemon runs in your user manager) and, with `systemctl is-active`, for `sandboxed` people (a system unit). Every unix-account person shows `unknown`, because their daemon is in another account's user manager, as does anything the command cannot tell. | No (read-only) |
| `plan [name] [--json]` | Show the plan. With a name: that person's steps plus, for a shared person, the `same-user.` prerequisites, still validated against everyone. A separate person's plan has only their own steps and names none of your home, host `paseoBinary` or `environmentPath`. `--json` carries `install` and `providers` for a separate person. | No |
| `doctor` | Check the version of the Paseo on this host against the range in `paseo-plugin.json` (see [Doctor](#doctor)). Runs `<paseoBinary> --version` and nothing else. | No (read-only) |
| `render [--out d] [--rotate name\|all]` | Write the plan, `apply.sh`, units, secrets and `notice-<name>.md` (a separate person gets the separate page). | No |
| `service-request list` | List queued or in-progress restart and revoke requests. | No |
| `service-request restart\|revoke <name> --yes --i-understand-this-changes-the-host` | Claim, run and verify a queued request for a plain shared person. Run as your normal Linux user. | Yes |
| `service-request discard <name>` | Discard a queued approval and advance its generation. | Queue state only |
| `service-request clear <name> --yes` | Clear an in-progress request after checking the outcome yourself. | Queue state only |
| `revoke-plan <name> [--out d] [--json]` | Show (and optionally render) the revoke plan. | No |
| `revoke <name> [--out d] [--apply --yes --i-understand-this-changes-the-host]` | Render the revoke plan into `revoke-<name>`; apply only with the flags. | Only with `--apply` and both flags |
| `migrate <name> [--out d] [--apply --yes --i-understand-this-changes-the-host]` | Move a person from the shared install to their own account ([12](12-separate-installs-plan.md) section 5). The stored config must already describe them as `unix-account` + `install: separate` on the port they use now, or it refuses (exit 2). `add` refuses a name that exists, so change their entry in the config file (`isolation`, `unixAccount`, `install`, `providers`, `port`, and a top-level `paseoVersion`); `remove` then `add --separate --port <their port>` should also work (not exercised by a test). Renders the plan into `migrate-<name>`, with no new password and no `secrets/`; applies only with the flags, and only a plan you rendered first: with `--apply`, if `plan.json` in that directory is missing or no longer matches the config, it renders again and stops (exit 2) so you can read `apply.sh`, as `apply <name>` does. Run `migrate <name>` first, read it, then apply twice: as your normal user (stops the shared unit), then as root. The first root step is a guard that fails while the old daemon may still run, so the transfer cannot happen under a live daemon. It also refuses an `--out` (or default directory) inside the old PASEO_HOME or env file, and its root preflight checks the old unit still listens on the configured port. If a root preflight check fails, it says nothing on the host was changed, that a re-run after fixing the cause is safe, and that the unprivileged phase may already have stopped and disabled the shared unit (it prints the `systemctl --user enable --now` command to bring it back). The CLI copies data between account UIDs and retains the stopped original. If a step fails after the copy, it reports the completed transfer and remaining steps. `planMigrate` also re-checks a hand-built config (root or malformed account, duplicate providers). The earlier migration was run once on a real host with a throwaway person. **Projects under your home stop working for them** ([12](12-separate-installs-plan.md) section 6). | Only with `--apply` and both flags |
| `password <name> [--stdin]` | Stage a random password or read one chosen passphrase from stdin. Prints the apply and restart steps. Before a person's first `apply`, this sets the password that `apply` installs. | No |
| `password <name> --apply --yes --i-understand-this-changes-the-host [--out d]` | Install the staged password file for that person. Restart the daemon separately to load it. For a person with their own Linux account (as root) the old file is kept as a backup, and a second rotation is refused while it waits ([20](20-separate-password-rotation.md)). | Yes |
| `password <name> --keep\|--rollback [--apply --yes --i-understand-this-changes-the-host]` | Own Linux account only, as root: delete the backup, or put the old password back. Without `--apply` it shows the plan. **UNVERIFIED on a real host.** | Only with `--apply` and both flags |
| `password <name> --status` | Own Linux account only, as root: whether a rotation is waiting or was interrupted. | No (read-only) |
| `apply <name> --yes --i-understand-this-changes-the-host [--out d]` | Apply only that person's steps. | Yes |
| `help`, `--help`, `--version` | | No |

`service-request` uses the default CLI configuration. Use the signing command printed by People and see the
[terminal workflow](19-signed-restart-revoke.md#terminal-workflow) for recovery. Planning and configuration commands accept
`--config <file>`.

The older form still works exactly as before: `plan|render|revoke-plan|apply <config.json> ...` (the first argument is a
file name; a person name never contains `.` or `/`, so the two cannot be confused). `render <config.json>` now also
writes the notice pages. A separate person's page says: own computer account with a private home, own installs, own provider logins for the listed providers, own history. It makes no promise about the owner's files (that check is by hand, after setup; done once for a test account, [12](12-separate-installs-plan.md) section 6). It names no host, path, address, port, account or version.

`apply <config.json>` applies the whole plan and takes no person name: a trailing name is refused (exit 2) instead of being ignored. To apply one person, use the stored config and `apply <name>`.

## Where files live

| What | Where | Mode |
| --- | --- | --- |
| Config | `$XDG_CONFIG_HOME/paseo-users/config.json` (default `~/.config/paseo-users/config.json`) | dir 0700, file 0600 |
| Rendered plan and secrets | `$XDG_STATE_HOME/paseo-users/render` (default `~/.local/state/paseo-users/render`) | dir 0700, `secrets/` 0700, files 0600 |
| Revoke plans | `$XDG_STATE_HOME/paseo-users/revoke-<name>` | same |
| Migration plans | `$XDG_STATE_HOME/paseo-users/migrate-<name>` | same (no `secrets/`) |

The config is the same JSON as in the runbook (`RawConfig`). A fresh `init` stores `"people": []` until the first `add`;
the other commands say so and stop until a person exists. The config holds no passwords.

Config writes use an advisory `flock` on the containing directory and replace the file atomically. Concurrent CLI edits
wait up to five seconds for that lock, then report a busy config if it is still held. The lock is released when the writer
exits, and read commands continue to read the last complete file. Keep the config on a filesystem that supports directory
locks and have the same Linux account perform the edits. Direct JSON edits should be made between CLI writes.

## Shared-history acknowledgement

A same-user person who has a neighbour (another person who is not a separate install, or any `existingDaemons` entry) must list
`"shared-provider-history"` in `acknowledge`, or validation fails. Reason: same-user people share the Linux user's
provider session history and project directories. `add --acknowledge-shared-history` writes it. It also records it for
existing same-user people who gain their first neighbour from this `add`, and says so. A separate person has their own Linux user and shares no history with anyone, so they are not a neighbour: `add <name> --separate` works next to a lone shared person without any acknowledgement. Unknown values are errors.

### Upgrading an older config

A config written before this rule fails every command that validates it. The error names the command to run:

```bash
paseo-users acknowledge-shared-history                              # shows who shares with whom; writes nothing
paseo-users acknowledge-shared-history --accept                     # records it
paseo-users acknowledge-shared-history --config old.json --accept   # for a file that is not the default config
```

- Without `--accept` nothing is written. If something is missing, the command prints the list and exits 2.
- With `--accept` it adds `"shared-provider-history"` to each person who lacks it. Other fields keep their values. The
  file is rewritten as two-space JSON with mode 0600, under the config lock, by atomic replace.
- If the config has any other validation problem, the command lists the problems, writes nothing and exits 2. Fix those
  first.
- The host is not changed.

Covered by `test/ctl/acknowledge-shared-history.test.ts`. On 2026-12-23 it ran on a copy of a real shared person's config with the
acknowledgement taken out: it refused and wrote nothing without `--accept`, and with it restored exactly the config in use.
**UNVERIFIED** on a config that was itself written before the rule.

## Hostnames behind a proxy

A daemon answers `{"error":"Invalid Host header"}` (HTTP 403) when the request's `Host` is not on its allowlist. Paseo allows
`localhost`, `*.localhost` and any IP address by default, so a daemon reached by its IP works and the same daemon reached through
`https://app.example.test` does not. List the name you use:

```bash
paseo-users hostnames ann --set ann.example.test      # or: add ann --shared --hostnames ann.example.test
paseo-users render
```

- Each entry is an exact lower-case hostname, or the same with one leading dot (`.example.test` matches `example.test` and every
  subdomain). No port, scheme, path, wildcard or space. `true` and `*` are refused: they would switch the check off for everyone.
  At most 16 entries per person, no duplicates. The config refuses anything else (exit 2) and writes nothing.
- It becomes one line in that person's unit only: `Environment=PASEO_HOSTNAMES=a,b`. Other people are unaffected.
- **A running daemon does not pick it up.** `apply` reinstalls the unit, but its `enable --now` leaves a running daemon alone. The
  command prints the restart for you to run (`systemctl --user restart paseo-<name>.service`; for a separate person
  `systemctl --machine=<acct>@.host --user restart ...`, and the unit is installed by hand because a second `apply` stops at
  `useradd`). Connected apps drop and reconnect.
- The proxy or tunnel itself, and its TLS, are yours to set up; this only tells the daemon which names are expected.

Verified: the allowlist rules, the `PASEO_HOSTNAMES` name and its comma-separated format were read from the installed Paseo
0.19.0 server source (`server/hostnames.js`, `server/config.js`); the rendered unit line is covered by `test/ctl/hostnames.test.ts`.
**UNVERIFIED:** a request through a real proxy after the restart, and the separate-person install-by-hand commands.
To test the name after the restart, see [Testing the public URL](#testing-the-public-url).

## Testing the public URL

```bash
paseo-users check-url ann                                  # one exact hostname configured
paseo-users check-url bob --host bob.example.test          # several, or a ".example.test" entry
```

It sends one `GET https://<host>/api/health` and prints `PASS` or `FAIL`, a result name and what to look at.

| Result | Meaning |
| --- | --- |
| `reachable` | HTTP 200 with Paseo's health answer. |
| `invalid-host` | HTTP 403 `Invalid Host header`: the daemon does not accept the name it received. |
| `tls-failure` | The TLS handshake failed, for example a certificate that is expired, untrusted or for another name. |
| `dns-failure` | The name did not resolve. |
| `timeout` | No complete answer in 10 seconds. The message says at which step it stopped. |
| `redirect` | A 3xx answer. It is not followed. The target is shown without its query. |
| `no-connection` | The connection was refused, reset or unreachable. |
| `other-answer` | Anything else: a proxy error page, a sign-in page, another service, or no usable HTTP. |

- The host must be allowed by that person's hostnames, or nothing is sent (exit 2). Without `--host` they must have exactly
  one entry, and it must be exact. A `.example.test` entry always needs `--host`.
- It sends no password, cookie or token. It follows no redirect, reads at most 4096 bytes of the body, and prints remote
  text with everything but printable ASCII replaced and cut short.
- `--port` defaults to 443. `--http` asks over plain HTTP (port 80) for a setup without TLS.
- The certificate is checked against Node's trusted roots. For a private CA, set `NODE_EXTRA_CA_CERTS` to its file.
- The request leaves from the machine you run it on. Another device can get a different DNS answer or route.
- `reachable` does not show that the answer came from **that person's** daemon: every Paseo daemon answers the same way.
  It also does not test the password or the WebSocket connection the app uses, so a proxy that does not pass WebSockets
  still passes this check.
- It is a terminal command only. The plugin has no RPC for it.

Verified: the classification against local synthetic servers (`test/ctl/check-url.test.ts`), and `reachable` and
`invalid-host` against a disposable Paseo 0.22.1 daemon on loopback over plain HTTP (`probes/check-url.probe.ts`).
On 2026-12-23 it returned `reachable` through two real HTTPS proxies on port 443: a public hostname behind a reverse proxy,
and a Tailscale Serve name inside the tailnet. The public name over `--http` gave `redirect`, and a host outside the person's
hostnames was refused before any request. **UNVERIFIED:** `invalid-host` and `tls-failure` through a real proxy, and Cloudflare Tunnel.

## Doctor

```bash
paseo-users doctor [--config <file>]
```

It compares the version your Paseo binary prints with `requirements.paseo` in the `paseo-plugin.json` of the same
`paseo-users` package. It runs the `paseoBinary` in your config. Before `init`, it runs the first `paseo` on `PATH`.

| Result | Meaning |
| --- | --- |
| `in range` | An x.y.z release inside the range. This is the only result that exits 0. |
| `OUT OF RANGE` | An x.y.z release outside the range. |
| `PRERELEASE` | A version such as `0.22.0-beta.1`. It is not claimed as supported, even inside the range. The line also says whether Paseo would load the plugin: its loader goes by the x.y.z part. |
| `UNPARSEABLE` | `--version` printed something other than one version. The output is not shown. |
| `NOT FOUND` | The binary (or the interpreter its first line names) does not exist, or there is no `paseo` on `PATH`. |
| `unknown` | It could not tell: the run failed, took more than 10 seconds or printed more than 4 KiB, you ran it as root (it then runs nothing), or the range could not be read. |

Every result but `in range` exits 1. An invalid config exits 2.

- **Separate people show `unknown`.** Their Paseo is installed in their own account and `doctor` does not look there. The
  `paseoVersion` in the config is what was asked for, not proof of what is installed.
- Shared and sandboxed people, and account people without their own install, use the host binary.
- It reads the binary on disk. A daemon started before an upgrade may still run the older version.
- "In range" means the manifest allows the version. It is not proof that this version was tried.

Verified: unit tests in `test/ctl/doctor.test.ts`, with shell scripts standing in for `paseo`. The loader's prerelease rule
was read from `@getpaseo/protocol` 0.19.1 and 0.22.1 (`plugin-requirements.js`). It was not tried with a prerelease daemon.
On 2026-12-23 it ran on a real host with Paseo 0.22.1 (`in range`) and reported a real sandboxed and a real shared person as
using the host binary. A separate person showed `unknown`, but that was a config entry only: **UNVERIFIED** on a host that has one.

## Passwords

- `password <name>` rotates to a new random password.
- `password <name> --stdin` reads ONE line from stdin: `printf '%s\n' "$PASSPHRASE" | paseo-users password ann --stdin`.
  At least 12 characters, not the person's name, printable ASCII without leading or trailing space and without
  `" ' \ $ %` (these are special in systemd environment files). It is never taken from arguments or the environment and
  is never printed. Later `render` runs keep it. Whether the daemon accepts every allowed character is UNVERIFIED.
- Both only rewrite files in the render directory. Review the plan, then run the printed `password <name> --apply`
  command with both confirmation flags. It installs just the staged password file. Run it as the operator for shared
  mode or as root for a Unix account. The CLI drops privileges before installing an account-owned password file.
  Restart the daemon separately to load the new password.
- For a person with their own Linux account, finish with `--keep` or `--rollback` ([20](20-separate-password-rotation.md)).
  For them `password <name> --apply` needs an account that was applied and a good password file. It refuses a file that is
  missing, not 0600, or holds anything but a password, so it cannot repair one. [20](20-separate-password-rotation.md#states)
  says how to.
  Shared and sandboxed people have no backup or rollback in the CLI.

The passphrase sits in plaintext in a 0600 file, like generated passwords (see the runbook).

To use the `paseo` CLI against a person's daemon, set `PASEO_PASSWORD` and pass `--host <address>:<port>` (seen with CLI
0.19.1 and daemon 0.19.0). Do not put the password on the command line.

## Apply safety

- `apply`, `revoke --apply`, `migrate --apply` and `password --apply` need `--yes` and `--i-understand-this-changes-the-host`, and run only through the process
  runner. Root runs only privileged steps, a normal user only the others.
- `apply <name>` refuses when the render directory has no `plan.json` or it no longer matches the config. It renders the
  current plan and stops, so you read `apply.sh` before running the command again. (It does not apply what you have not seen.)
- Only that person's steps run. For a shared person the same-user prerequisites (`same-user.*`) run too, and re-running them is harmless. A separate person's apply has none of them.
  Applying a person does not restart a daemon that is already running.
- `apply` compares each staged file with the plan before it runs any command, and stops at the first failing step.
  It is not resumable: a second Unix-account apply refuses the existing home or account ([12](12-separate-installs-plan.md) section 4a). After a failed install step, run the rest by hand from `apply.sh`.
- A separate person must log in to each provider by hand, as their own account. `apply` never logs in and copies no credential.
- Separate `plan` and `migrate` steps show each provider version, registry URL and SHA-512 digest from the catalog.
  Keep the same provider IDs in your config. Review the new render when a pin changes. Apply checks the downloaded
  tarball before npm installs it. A mismatch stops the operation.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Runtime failure: a step failed during `apply`, a file-system or process error, or a `check-url` result other than `reachable` |
| 2 | Usage error, invalid config, or a refusal (missing flags, stale plan, an invalid `--separate`) |

## Verification status

Earlier runs on a real host used throwaway accounts and `claude` ([12](12-separate-installs-plan.md) section 6): `apply <name>`
for a same-user and for a separate person (`runuser`, the npm installs, `systemctl --machine`), the Claude login, agent
turns, `migrate --apply` and `revoke --apply`.

The current CLI passed separate apply, migration, service startup after restarting the container, and separate revoke
in [disposable Ubuntu with systemd](12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu). All
three pinned provider CLIs installed and reported the expected versions.

Verified on a real host on 2026-12-16: a full reboot, Claude and Codex logins and agent turns with the current pins,
and revoke plus account removal of a separate person. Still unverified on a host are OpenCode login, migration of
real-use data and same-user revoke. Tests with fakes cover `init` and `list`, config parsing and validation, plan filtering, the steps
handed to the runner, and refusals. Host trials used hand-written configurations.

### Staged files during apply

Review `apply.sh`, then use the CLI to apply the plan. The CLI validates all selected staged files before it runs commands. For a normal-user file install,
it uses a private snapshot. For an account-owned file, it passes the validated bytes on stdin to a process under that
account, creates a private temporary file in the destination directory, and renames it into place.
A staged password file must be private, have one hard link, belong to the staging owner or applying user,
and contain only the valid `PASEO_PASSWORD` entry. The generated script only runs the unprivileged phase and does not use this snapshot. Run privileged steps through the CLI.
The snapshot protects the source files. Privileged destination paths and migration source paths have
separate risks described in [the threat model](04-threat-model.md).
