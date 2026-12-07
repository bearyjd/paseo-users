# Architecture and repository structure

Read in this order (plan for shared + separate installs: `12-separate-installs-plan.md`): `01` current Paseo auth → `02` capability matrix → `03` security architecture → `04` threat model →
`05` core-extension requirements → `06` data model → `07` roadmap/decision → `08` Profiles contract → `10` testing.
Also: `11` daemon-per-person runbook, `13` the `paseo-users` command, `14` releasing and listing, `15` file workspaces for same-user people, `16` plan for operating people from the Paseo UI.

## Components

```text
 shared/                 Zod contracts used by every runtime: permissions, data model, Profiles contract, status RPC
 server/kernel/          Identity + authorization kernel. NO Paseo dependency. Pure TS + node:crypto/fs.
   kernel.ts             UsersKernel: login, sessions, invitations, users, projects, session ownership, allowances
   authz.ts              Pure, deny-by-default decisions over a resolved Principal
   password.ts tokens.ts rate-limit.ts audit.ts json-store.ts migrations.ts clock.ts
   daemon-mapping.ts     users permissions → Paseo daemon permissions; FAILS CLOSED
   context.ts            builds the Profiles context (UsersContextV1)
 server/status.ts        plugin status (always reports what core cannot yet enforce)
 index.server.ts         plugin entry: read-only status and People RPCs. No account-mutating RPC until caller identity exists (R2)
 paseo-plugin.json       plugin manifest
 client/                 Read-only People settings screen using @getpaseo/plugin/client/ui
 server/people/           Shared provisioning config, store, provider catalog and isolation strategies
 tools/ctl/               Provisioning planner for the daemon-per-person mode (plans and renders; never executes by default)
 probes/                 disposable-daemon verification (opt-in)
 test/                   unit tests
 docs/                   findings, threat model, requirements, roadmap
```

The kernel is deliberately **not** shaped as a network service. Admission belongs to the daemon (R1); the kernel is
what an admission provider, a plugin RPC layer and a Path-B provisioning tool would all call. Keeping it free of Paseo
imports is what lets one security core serve topology A (core extension) and topology B (daemon per Unix account).

The plugin directory conventions are Paseo's: only `index.*`, `server/`, `shared/`, `client/` hold code in the plugin
root, and server code never imports client code. `test/` and `probes/` are not loaded by the plugin compiler.

## Two modes, one package

| Mode | What it is | Needs core changes | Status |
| --- | --- | --- | --- |
| **Daemon per person** (priority) | One Paseo daemon per person, each with its own `PASEO_HOME`, port and password. The CLI supports shared mode under the operator's Linux account, and Unix-account mode with either host binaries or separate installs and provider logins. | **No** | CLI and read-only People settings shipped. Prior real-host trials used throwaway accounts. See the [runbook](11-daemon-per-person-runbook.md). |
| **Single daemon, many users** | One daemon, one login, per-user visibility, via the identity kernel and a core admission provider | **Yes** (`feat/users-admission`, local) | Administrators only; developers refused until resource scoping exists |

The identity kernel serves the second mode. The first mode does not depend on it.
See the [roadmap](07-roadmap.md) for security hardening, verification and the conditions for People configuration writes.

## Separation of concerns

| Layer | Owner | Does not do |
| --- | --- | --- |
| Identity | kernel (`UsersKernel.login/authenticate`) | decide permissions |
| Authorization | `authz.ts` | authenticate; trust client-supplied ids |
| Profile | Profiles plugin | grant anything (contract `08`) |
| Sandbox | execution layer (later) | decide who may use it |
| Host | Paseo / connected hosts | — |
| Credential broker | separate component (later) | live in user records |

## Deployment separation (brief §15)

- Reusable code: this repo (`paseo-users`). Nothing here names a host, household usernames, paths or addresses; data
  directory, clock, hasher and stores are injected.
- Core changes: a feature branch of the maintainer's fork (`feat/users-admission`) — **created locally, not pushed**; see `05`.
- Host-specific configuration: belongs in the operator's own private deployment-config repository — **not part of this repo**.
- Any running Paseo daemon: **never modified**. Probes use temp homes and ephemeral ports.
