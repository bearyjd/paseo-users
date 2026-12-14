# 15 — Separate file workspaces for same-user people

You want each person to have their own file workspace even though every daemon runs as one Linux user.
This page says what is built, what it does not do, and what is only a plan.

Status: level 1 (a folder each) is implemented and unit tested (`test/ctl/workspace-root.test.ts`). It has not been run on
a real host. Level 3 (a sandbox around each person's daemon) is implemented, unit tested (`test/ctl/sandbox.test.ts`) and
was tried once on one real host with two throwaway people. Level 2 is a plan only. No Paseo core code has been changed.

## The limit

Every same-user daemon and every agent it starts runs as your Linux user. Any of them can read any file that user can
read. Nothing in `tools/ctl` can change that, and a plugin cannot either (`04-threat-model.md` T3, `02`).
So a "separate workspace" under one user is one of three different things. Pick by what you need to stop.

| Level | What it gives | What it stops | Status |
| --- | --- | --- | --- |
| 1. Folder per person | Each person has their own project folder, created 0700, set as the daemon's working directory (Paseo does not use that setting, see below) | Mix-ups and tidiness. Nothing else | **Built** |
| 2. Daemon-enforced paths (core R4) | A scoped person's file, project and terminal calls must resolve inside their registered workspace; `project.add` limited to allowed roots | The Paseo UI and API wandering into someone else's folder | Plan below. **Needs your approval** (changes Paseo core) |
| 3. Sandbox per person | The person's daemon and agents see their own folders; the rest of your home is hidden | Their agents running `cat` on your files or another sandboxed person's | **Built**, needs root. Tried once on one host |

For a person you do not trust with your files, use `add <name> --separate`. That is a different Linux account, the only option here designed to hold against that person's own agents. One disposable-account host trial checked file permissions in both directions. See [verification](12-separate-installs-plan.md#6-verification).

## Level 1: what is built

```bash
paseo-users add bob --shared --workspace-root "$HOME/work/bob" --acknowledge-shared-history
paseo-users workspace ann --root "$HOME/work/ann"      # an existing person
paseo-users workspace ann --clear
```

The folder is created by your own user, so choose a place you can write to. For an existing person, applying does not
restart a running daemon: run `systemctl --user restart paseo-<name>.service` afterwards.

- Config field: `workspaceRoot` on a person. Same-user only: any other isolation is an error, never ignored.
- The plan gets a `<name>.workspace-root` step (`install -d -m 0700`) before the unit, and the unit gets
  `WorkingDirectory=<root>`. Other people's units are unchanged. **An existing folder has its mode changed to 0700.**
- Before that step, `<name>.guard-workspace-root-*` steps refuse a symbolic link at the folder or any directory above it,
  and `<name>.guard-workspace-home-*` steps cover any part of the path to your home not already checked. Links anywhere
  else are not checked. The refusals below compare paths as written, so use real paths, in `environmentPath` too.
- Refused (exit 2, config unchanged): a relative, non-normalized or unsafe path; your home or any parent of it; anything
  inside a hidden directory of your home (`.ssh`, `.config`, ...); the default `~/.paseo`, `homeBase` or any `PASEO_HOME`;
  `paseoBinary` itself or any directory above it; a common temporary or system directory outside your home, or a parent of one
  (`/tmp`, `/etc`, `/usr`, `/var` itself, `/run/user` and the like; the list is not complete); a folder that is, or contains, an
  `environmentPath` entry; and any two people's folders that
  are equal or nested.
- Verify steps: `test -d <root>`, plus a manual note that this is layout and not access control.
- Revoke and `remove` never delete the folder. Both name it.
- The person's notice page says they have a folder of their own and that it is not a lock. It names no path.
- A separate person cannot have `workspaceRoot`, so hand-editing someone to separate is refused until you clear it
  (`workspace <name> --clear`, then `migrate`). `remove` then `add --separate` drops it too. Either way the new account
  cannot open the old folder (yours, mode 0700). After the move, copy the files into the new account (needs root).
  Projects already added in Paseo still point at the old path.

**Checked on 2026-12-12, on a disposable daemon:**

- The rendered unit contains `WorkingDirectory=<folder>` and `systemd-analyze --user verify` accepts it.
- A daemon started from the folder runs with that folder as its working directory. I started it directly, not under
  systemd, so systemd honouring the line on a real host is still untested here.
- **Paseo does not use the daemon's working directory to place projects.** Every `process.cwd()` use I found in the
  installed Paseo bundle is a CLI default, such as `paseo run`, terminal, script and import. Those use the directory of
  whoever runs `paseo`, not the daemon's. I found none on the daemon side, but the search was a read of the bundle and
  not exhaustive, and I did not test whether the app defaults new projects there.

So the folder is created and kept private-by-mode, but nothing steers a person's projects into it. Each person has to add
their projects from their own folder. Paseo does not stop anyone adding another path (probe: `docs/01`, the file calls
take any absolute `cwd`). Only level 2 would enforce that.

## Level 2: plan (needs your approval)

This is R4 in `05-core-extension-requirements.md`, on the `feat/users-admission` branch of your fork.

1. For a scoped principal, `file_explorer`, `fs.*`, `file_download_token`, `project_icon`, `directory_suggestions`,
   `project.add`, `project.create_directory` and `checkout_*` resolve `cwd` into a granted workspace
   (`resolveKnownProjectRoot` already exists).
2. A configurable allowed-roots list limits where a person may register projects. The planner would write each person's
   `workspaceRoot` into that list, so level 1 becomes the source of the setting.
3. Download tokens are bound to the principal that asked.
4. Probes, on a disposable daemon only: an unregistered directory is refused for a scoped person; a path with `..` or a
   symlink out of the root is refused; the owner is unchanged.

It does not stop an agent that reads files with its own tools. It also needs developer sign-in, which core refuses today
(`07-roadmap.md`). In the per-person-daemon mode there is one principal per daemon, so level 2 only matters for the
single-daemon mode.

## Level 3: the sandbox

The person's daemon runs as your Linux user, but from a **system** unit that root installs. Inside it, the rest of your
home does not exist. Use it when you want someone on your account without their agents reading your files.

```bash
paseo-users add bob --sandboxed --workspace-root "$HOME/work/bob" --operator-account "$(id -un)" \
  --read-only-path "$HOME/.local/npm"       # wherever paseo and the provider CLIs live in your home
paseo-users render                          # read apply.sh first
paseo-users apply bob --yes --i-understand-this-changes-the-host        # as yourself
sudo env HOME="$HOME" PATH="$PATH" paseo-users apply bob --yes --i-understand-this-changes-the-host   # as root
```

The second apply keeps your `HOME` so root finds your config and rendered plan. It runs a program from your account as
root, so anything that can change that program can become root. Sandboxed people cannot; your unsandboxed agents can.

You need systemd 257 or later, `/usr/bin/setpriv`, a home under `/home`, and a group with the same name as your account.

### What the unit does

- Starts as root only long enough for `setpriv` to become your account **with no extra groups**. Plain `User=` keeps them,
  and a group such as `lxd` or `docker` can be as good as root.
- Hides `/home`, `/root`, `/run/user` (`ProtectHome=tmpfs`), the rest of `/run` except DNS, `/var/snap` and the LXD, Incus
  and Docker state folders. It gets its own `/tmp` and `/dev/shm`.
- Sees only its own processes (`PrivatePIDs=yes`), and the filesystem is read-only apart from three folders: its
  `PASEO_HOME`, a private `HOME` (`<homeBase>/.home-<name>`) and the project folder.
- Adds back, read-only, the folders you name with `--read-only-path`. Whatever you list is readable by their agents. Paths
  that usually hold keys or logins (`.ssh`, `.claude`, `.codex`, `.config`, ...) are refused.
- Reads its daemon password from `/etc/paseo-users/<name>.env` (root, 0600).

### What it does not do

- **The network is shared.** Any service on the machine that asks for no password is reachable from their agents.
- Files outside `/home` that your account can read stay readable.
- It protects your files from them, not theirs from you, and not from your unsandboxed daemons.
- It is not a boundary against kernel bugs or against root.
- It covers only people you add as sandboxed. Changing an existing same-user person is not automated, and history they
  already left in your provider folders stays there.

### Why not a user unit

On the host tried (systemd 259, Linux 7.0), directives such as `ProtectHome=` and `InaccessiblePaths=` in a **user** unit
were accepted and did nothing, and `TemporaryFileSystem=` failed to start the unit. Restricted unprivileged user
namespaces are the likely cause (not proven). Do not trust a sandbox line in a user unit without looking from inside it.

### What was checked

One run on one host, 2026-12-14: two sandboxed people added with the CLI, real Paseo daemons (0.21.1), probes run from
inside the unit's namespaces. The probes are not part of this repo.

| Check | Result |
| --- | --- |
| Both daemons answer health | Yes |
| Daemon identity | Your uid, no supplementary groups, no effective capabilities |
| A test file in your home, `~/.claude`, `~/.ssh`, the other person's folder and `PASEO_HOME` | Not readable |
| Your user manager socket, LXD, Tailscale and system bus sockets | Not there |
| Writing shell start files or the Paseo install | Refused |
| Its own project folder and private `HOME` | Writable |
| `claude` 2.1.346 and `codex-cli` 0.177.0 | Start; not signed in; write to the private `HOME` |
| Other daemons' health endpoints on loopback | Reachable (shared network, expected) |

Not checked: a provider sign-in or an agent turn inside the sandbox, OpenCode, the web UI, a reboot, revoke and migrate on
a host, any other distribution.

## Provider logins in the sandbox

Your logins are hidden on purpose, so each person signs in from their own Paseo. Sharing yours by mounting it in is not
built, because Claude and Codex keep credentials in the same folder as your conversation history.

What was tried with stand-in files on the same host: a single credential file mounted writable takes an in-place write but
not a save by rename; a folder holding only the credential takes both; a symbolic link gets replaced and the real file is
never updated. So sharing needs the credential in a folder of its own, which neither CLI was found to offer.

Two untried options share usage without sharing files: an API key, or a `claude setup-token` token, in the person's env
file. Their agents can read whatever you put there. The planner writes neither, and applying again replaces that file.
Check your provider's terms before letting another person use your subscription.

## Decisions for you

1. Everyone trusted with the files? Level 1 is enough.
2. Want their agents kept out of your files on one account? Use `--sandboxed`, and run the checks in the plan.
3. Do you approve level 2 (a core change on your fork)? It keeps the Paseo screens inside each person's folder.
4. For the strongest option here, use `--separate`.
