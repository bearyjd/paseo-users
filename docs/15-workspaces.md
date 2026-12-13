# 15 — Separate file workspaces for same-user people

You want each person to have their own file workspace even though every daemon runs as one Linux user.
This page says what is built, what it does not do, and the plan for the stronger options.

Status: level 1 is implemented and unit tested (`test/ctl/workspace-root.test.ts`, fake runner, temp directories).
**Nothing here has been run against a real host.** Levels 2 and 3 are plans only. No Paseo core code has been changed.

## The limit

Every same-user daemon and every agent it starts runs as your Linux user. Any of them can read any file that user can
read. Nothing in `tools/ctl` can change that, and a plugin cannot either (`04-threat-model.md` T3, `02`).
So a "separate workspace" under one user is one of three different things. Pick by what you need to stop.

| Level | What it gives | What it stops | Status |
| --- | --- | --- | --- |
| 1. Folder per person | Each person has their own project folder, created 0700, set as the daemon's working directory (Paseo does not use that setting, see below) | Mix-ups and tidiness. Nothing else | **Built** |
| 2. Daemon-enforced paths (core R4) | A scoped person's file, project and terminal calls must resolve inside their registered workspace; `project.add` limited to allowed roots | The Paseo UI and API wandering into someone else's folder | Plan below. **Needs your approval** (changes Paseo core) |
| 3. Per-agent sandbox | Each agent sees only its own folder | An agent that runs `cat` on another folder | Research. Unverified, and may not be possible under one user |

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

## Level 3: sandbox, research first

Only this stops an agent reading another person's folder under one Linux user. Two ideas, neither tried here:

- **systemd unit directives** (`InaccessiblePaths=` the other people's folders, or `TemporaryFileSystem=`). Cheap and part
  of the unit the planner already writes. Whether they work in a user manager depends on unprivileged user namespaces,
  which some distributions restrict (on one host the existing `PrivateTmp=yes` line had no effect, `docs/11`). **Reasoned, not
  tested:** an agent can usually ask the user's systemd manager to start a process outside the restriction, so this may
  not hold against a determined agent.
- **A container or bubblewrap per agent**, with only that person's folder mounted. Stronger, but Paseo launches the provider
  CLIs, and I have not found how to put them in a sandbox without a change in Paseo or each provider.

Before building either, the question to answer is whether a sandboxed daemon can still reach the provider logins in your
home, since sharing those is the point of same-user mode.

## Decisions for you

1. Is level 1 enough, because everyone is trusted with the files? Then you are done once you set folders.
2. Do you approve level 2 (a core change on your fork)? Say so and I will do it on the branch, with probes.
3. For anyone who must not read your files, use `--separate`.
