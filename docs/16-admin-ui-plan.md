# 16 — Plan: operate people from the Paseo UI

Status: **plan only**. Nothing here is built. It records what setting up a second person by hand showed the tool is
missing, and how to move those steps into an admin screen. Evidence is marked: a file or test path, or **unverified**.

## 1. What doing it by hand showed

Each row is a step that had to be done outside the tool, or that failed, while setting up a shared person behind a proxy.

| # | What happened | Fix | State |
| --- | --- | --- | --- |
| 1 | The daemon answered `{"error":"Invalid Host header"}` for the proxy's domain name. Paseo allows only `localhost` and IP addresses by default; more names come from `PASEO_HOSTNAMES`. | per-person `hostnames`, `paseo-users hostnames` | `docs/13`, `test/ctl/hostnames.test.ts`. Not run through a real proxy: **unverified** |
| 2 | `apply` reinstalled a unit but the running daemon kept the old environment, because the plan ends with `enable --now`. | print the restart as a separate step; the UI makes it its own confirmation | printed by `hostnames`; not yet by `apply` |
| 3 | A config written before the shared-history acknowledgement rule failed `parseConfig` with a long message. It was fixed by editing the JSON by hand. | an upgrade path that names the fix and records it only after you accept it | **not built** |
| 4 | Changing a passphrase was five commands (write, back up, install, restart, check) with no built-in rollback. | one operation: write, back up, install, restart on request, roll back on request | **not built** |
| 5 | The person's config and render directory sat outside the default store, so every command needed `--config` and `--out`. | `init --from` into the default store | exists (`docs/13`); not applied to this person |
| 6 | The live unit had a drop-in the config knew nothing about. Nothing could say so. | read-only `doctor`: compare rendered files with the live unit, drop-ins and environment | **not built** |
| 7 | The check "send the proxy's `Host` header, expect 200" was improvised. | a built-in "test the public URL" check | **not built** |
| 8 | The docs said Paseo 0.17.4; the installed CLI is 0.19.0. | `doctor` reports the installed version against `paseoVersion` | **not built** |

Not fixable here: the daemon has no non-interactive `set-password`, so passwords stay in plaintext `0600` files
(`docs/11`). That needs a change upstream.

## 2. Where it runs

- **On the operator's own daemon, as a plugin screen.** The plugin client can add screens, sidebar items and settings
  (`docs/02`, row 16). A person's own daemon has its own `PASEO_HOME`, so it never loads this plugin.
- **Only the operator can call it.** `plugin.rpc.invoke` requires `daemon.manage` (`docs/02`, row 4, probe-verified).
  Before any mutating RPC is added, `docs/03` and `docs/04` must say that the caller is the operator because of that gate,
  and not because of a user id sent by the client. Today the plugin has one read-only RPC on purpose.
- **One core, two front ends.** The planner now lives in `tools/ctl`, which the plugin compiler does not load. Move its
  core (config, plan, render, apply, with an injected runner) to `server/people/`, using Node built-ins and `zod` only.
  `tools/ctl` becomes a thin command-line front end and the plugin a second one. No behaviour change in that step.

## 3. Phases

1. **Move the core** to `server/people/`. All 700-odd existing tests stay green and unchanged. No UI.
2. **Read-only People screen.** Mode, port, running state, drift (`doctor`), warnings, the person's notice page, a "test
   the public URL" button. Adds read RPCs only.
3. **Operator-level changes**, each showing what it will do and asking you to confirm: add a shared person, hostnames, set or
   rotate a passphrase with backup and rollback. A restart is always its own confirmation, never a side effect of another.
4. **Root steps stay outside the UI.** `useradd`, installs into another account, and `migrate` need root. The screen shows the
   exact command with a copy button and the output to compare against, as the by-hand run did. A root helper that runs a
   pre-rendered, hash-checked plan is a possible later step, with its own threat model. Not planned now.

## 4. Things to decide

- **Passphrase entry in the UI.** Typing one sends it to your daemon over your connection to it, and it still lands in a
  plaintext `0600` file. Is that acceptable, or should the screen only generate and show a random one?
- **Restart from the UI.** Your own user's `systemctl --user restart` on another person's service is possible for shared people
  (same Linux user). Allow it behind a confirmation, or keep it a copied command?
- **Order.** Phase 2 (read-only) first, or the cheap command-line fixes (rows 2 to 4, 6, 7) first so the screen has something to call?

## 5. Not verified

- That a plugin screen can call these RPCs from the app on a phone and a desktop.
- That the daemon user can restart another person's shared service from plugin code.
- Everything in `docs/13` marked unverified for separate accounts.
