# 16 — Plan: operate people from the Paseo UI

Status: **plan only**. The screen is not built; the State column says which command-line fixes are. It records what setting up a second person by hand showed the tool is
missing, and how to move those steps into an admin screen. In the State column, evidence is a file or test path, or
**unverified**. The incidents themselves come from one by-hand run and are not recorded elsewhere.

## 1. What doing it by hand showed

Each row is a step that had to be done outside the tool, or that failed, while setting up a shared person behind a proxy.

| # | What happened | Fix | State |
| --- | --- | --- | --- |
| 1 | The daemon answered `{"error":"Invalid Host header"}` for the proxy's domain name. Paseo allows only `localhost`, `*.localhost` and IP addresses by default; more names come from `PASEO_HOSTNAMES`. | per-person `hostnames`, `paseo-users hostnames` | `docs/13`, `test/ctl/hostnames.test.ts`. Not run through a real proxy: **unverified** |
| 2 | `apply` reinstalled a unit but the running daemon kept the old environment, because the plan ends with `enable --now`. | print the restart as a separate step; the UI makes it its own confirmation | printed by `hostnames`, `workspace` and `password`; not yet by `apply` |
| 3 | A config written before the shared-history acknowledgement rule failed `parseConfig` with a long message. It was fixed by editing the JSON by hand. | an upgrade path that names the fix and records it only after you accept it | **not built** |
| 4 | Changing a passphrase was five commands (write, back up, install, restart, check) with no built-in rollback. | one operation: write, back up, install, restart on request, roll back on request | **not built** |
| 5 | The person's config and render directory sat outside the default store, so every command needed `--config` and `--out`. | `init --from` into the default store, and move the whole old render directory, `secrets/` included | **not built**. `init --from` copies the config only (`docs/13`). Without the old render directory, the next `render` generates a new password (`tools/ctl/render.ts`) that `apply` would install |
| 6 | The live unit had a drop-in the config knew nothing about. Nothing could say so. | read-only `doctor`: compare rendered files with the live unit, drop-ins and environment | **not built** |
| 7 | The check "send the proxy's `Host` header, expect 200" was improvised. | a built-in "test the public URL" check | **not built** |
| 8 | The docs said Paseo 0.17.4; the installed CLI was 0.19.0. | `doctor` reports your installed version against the versions the docs and manifest name; for separate people it shows `unknown` (their install is in their account) | **not built** |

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
- **This conflicts with a current rule.** `docs/ARCHITECTURE.md` and `index.server.ts` say there is no account-mutating
  RPC until the daemon tells the plugin who is calling (core R2). R2 alone does not stop an agent running as your user.
  Phase 3 either waits until an RPC can tell you apart from your agents, or is an explicit
  exception that you approve first. An exception updates both places, `docs/03` and `docs/04`, and adds a threat for a
  prompt-injected agent calling these RPCs.
- **Rules for every RPC.** Only narrow typed inputs, never a raw config, path or binary. Never return the contents of live
  host files, live environment values or anything from `secrets/`; the rendered plan and notice page hold no secrets and
  may be returned. Never log a secret or put one in an error or plan. A change returns its
  plan and a hash first, and the call that carries it out must send that hash back, as `apply` refuses a stale render
  today (`docs/13`).
- **One core, two front ends.** The planner now lives in `tools/ctl`, which the plugin compiler does not load. Move its
  core (config, plan, render, apply, with an injected runner) to `server/people/`, using Node built-ins and `zod` only.
  `tools/ctl` becomes a thin command-line front end and the plugin a second one. No behaviour change in that step. The
  core was written for one command at a time: it needs a lock around config writes, and a runner that does not send
  command output to the plugin log.

## 3. Phases

1. **Move the core** to `server/people/`. No UI. Existing tests pass; `ctl:build` and the injection test
   (`test/ctl/injection.test.ts`), which cover `tools/ctl` only today, are widened to the new folder.
2. **Read-only People screen.** Mode, port, running state, drift (`doctor`), warnings, the person's notice page. Adds
   read RPCs only. Drift names what differs and never shows values, because drop-ins and environments can hold passwords
   and API keys. For separate and unix-account people, state and drift show `unknown`: their files are in another
   account. A "test the public URL" button is optional; it needs a configured URL (the config holds hostnames only),
   sends no credential and makes an outbound request.
3. **Operator-level changes for shared people**, each showing what it will do and asking you to confirm: add a shared
   person, hostnames, set or rotate a passphrase with backup and rollback. Depends on the decision in section 2. A restart
   is always its own confirmation, never a side effect of another. The plugin never runs privileged steps, and refuses to
   change anything if its process is root. Unless you asked to change a password, it stops when the staged one differs from the installed one. Project folders
   (`docs/15`) stay on the command line, because RPCs take no paths.
4. **Root steps stay outside the UI.** `useradd`, `linger`, installs into another account, `migrate`, and applying changes
   to a separate or unix-account person need root. The screen shows the exact command with a copy button. Read `apply.sh` and the files it
   installs on the host before you run it: anything running as your user can edit them, and the screen is not a review. A root helper that runs a
   pre-rendered, hash-checked plan is a possible later step, with its own threat model. Not planned now.

Shipping this changes what the listed plugin does. `OVERVIEW.md`, the manifest description and `docs/14` say it only
reports status, has no screen and touches no files. Update them before releasing, expect the registry to review the file
and subprocess code, and make the plugin refuse to act on a host without systemd.

## 4. Things to decide

- **Changes without caller identity.** Wait for core R2, or approve phase 3 as an exception (section 2)?
- **Passphrase in the UI.** Typing one, or showing a generated one, sends it between the app and your daemon, encrypted
  only if that connection is. It still lands in a plaintext `0600` file. A third option sends nothing: the screen
  generates it and you read it from the file on the host. Any rollback backup is `0600` and deleted once the change is
  confirmed.
- **Restart from the UI.** A shared person's service is in your user manager, so you can restart it from a shell. Whether
  plugin code can is **unverified**. If it can, allow it behind a confirmation, or keep it a copied command?
- **Order.** Phase 2 (read-only) first, or the cheap command-line fixes (rows 2 to 6) first so the screen has something
  to call?

## 5. Not verified

- That a plugin screen can call these RPCs from the app on a phone and a desktop.
- That the daemon user can restart another person's shared service from plugin code.
- Everything in `docs/13` marked unverified for separate accounts.
