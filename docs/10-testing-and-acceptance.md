# 10 — Testing and acceptance criteria

## Layers

| Layer | Command | Runs against | In CI |
| --- | --- | --- | --- |
| Unit / kernel | `npm test` | In-memory and temp-dir stores, real scrypt (cheap params + one production-param test), fake clock | ✔ |
| Typecheck | `npm run typecheck` | `tsc --noEmit`, strict + `noUncheckedIndexedAccess` | ✔ |
| Probes | `PASEO_PROBE=1 npm run test:probes` | **Disposable daemon** (temp `PASEO_HOME`, loopback ephemeral port, relay off, synthetic password, no agents): blocker confirmation + plugin-load check; plus a static SDK check | daemon probes opt-in (need a Paseo install); the static SDK check always runs |
| Core-branch end-to-end | `PASEO_PROBE=1 PASEO_CORE_DIR=<worktree> npm run test:probes` (after `npm run build` here and the server build there) | **Real daemon built from `feat/users-admission`** loading this provider via `PASEO_ADMISSION_MODULE`, driven over HTTP and WebSocket (`probes/core-branch.probe.ts`, 11 tests) | opt-in |
| Core unit/e2e (in the fork) | `npx vitest run <file>` per Paseo's rules | In-process daemon with a fake provider | fork CI (not run) |

Safety rules for any test touching a daemon: temp home only; never port 6767; never `paseo daemon stop/restart`
without an explicit disposable `--home`; synthetic credentials; teardown kills only the spawned process group.
Production Paseo is never a test target. `probes/daemon-harness.ts` enforces the first three.

## Coverage vs. the brief's §13 list

Status: ✔ implemented and passing · ◐ kernel-level only (daemon enforcement pending) · ✘ not yet possible.

| Required test area | Status | Where |
| --- | --- | --- |
| Authentication success and failure | ✔ | `test/auth.test.ts` |
| Password storage | ✔ | `test/password.test.ts`, `auth.test.ts` (no plaintext/hash leakage) |
| Password workload limits and overload response | ✔ | `test/password.test.ts`, `test/admission.test.ts` |
| Temporary-password restrictions and setup session revocation | ✔ | `test/admission.test.ts`. Current flow unverified in a live daemon and the app. |
| Session expiration and revocation | ✔ | `auth.test.ts` (idle, absolute, logout, admin revoke, password change) |
| Disabled accounts | ✔ | `auth.test.ts` (equal error, sessions killed, no resurrection) |
| Role enforcement | ✔ | `authz.test.ts` (all admin ops denied to developer) |
| Privilege escalation | ✔ | `authz.test.ts` (self-promotion, delegation, takeover, last admin) |
| Cross-user session access | ◐ | `authz.test.ts` decisions; daemon handlers don't call them (R3) |
| Cross-user project access | ◐ | same |
| Direct RPC authorization bypass | ◐ | Against the installed 0.17.4 daemon the bypass is confirmed (`blockers.probe.ts`). On the branch: shared password, header bearer, anonymous and forged tokens are rejected (`core-branch.probe.ts`). Not covered: same-uid agent reading `local-credential`, shared `/mcp/agents` token |
| Unauthorized WebSocket subscriptions | ✘ | needs R3 outbound filtering; probe shows global visibility |
| Unauthorized terminal and file access | ✘ | probe shows arbitrary-`cwd` file listing; needs R4 |
| Unauthorized profile and sandbox selection | ✔ (decision) | `context-and-mapping.test.ts` |
| Credential disclosure | ✔ | `authz.test.ts` (store + audit scanned for secrets) |
| Audit retention and compaction recovery | ✔ | `test/store.test.ts` (legacy logs, concurrent writes in one process, retry after a failed compaction) |
| Plugin management restrictions | ✔ today / ◐ | probe: non-`daemon.manage` sessions denied `plugin.*`; mapping never grants it to developers |
| Single-user compatibility | ◐ | `probes/plugin-load.probe.ts` covers the stock plugin bundle, read-only RPCs and `enforcement: "none"`, and that the signed confirm RPCs refuse without a configuration or a valid signature. The packaged 0.19.1 web app loaded and refreshed People settings at desktop and phone widths. On 2026-12-11 the packaged 0.20.2 web app also rendered the diagnostics and both preview sections at desktop and phone widths, with synthetic service states (`docs/16`, section 5). Native app rendering and long-running use with real agents remain unverified. |
| Signed password rotation | ◐ | `test/ctl/password-rotate.test.ts` (25 tests, mutation-checked), `probes/plugin-load.probe.ts` for the RPCs. Tried by RPC on a real host with a disposable daemon on 2026-12-18 (`docs/04`, T28). `probes/password-restart.probe.ts` shows a restarted disposable daemon takes the new password and refuses the old one, and the reverse after a rollback. On a phone (2026-12-18) Check, rotate and roll back were done; Keep was not. A systemd restart of a real person's service and a real person's file are unverified. |
| Password rotation for people with their own Linux account | ◐ | `test/ctl/separate-password-rotation.test.ts`, a disposable container without systemd or Paseo ([20](20-separate-password-rotation.md#verification)), and a real host with a real daemon and a throwaway account ([result](20-separate-password-rotation.md#real-host-2026-12-22)). An account in real use is unverified. |
| Signed-change history | ◐ | `test/ctl/history.test.ts` (cap, fold, symlink, bad file, no secret fields), `test/ctl/signed-confirm.test.ts`, `probes/plugin-load.probe.ts`. Rendered in the Paseo 0.21.5 web app with sample entries on 2026-12-19. Not tried on a phone or with a real operator's use. |
| Signed restart and revoke requests | ◐ | `test/ctl/service-request-cli.test.ts`, `request-crash.test.ts` (SIGKILL at each step) and `request-restore.test.ts` (restored state file). A real host's user systemd with a throwaway shared person ([docs/19](19-signed-restart-revoke.md#real-host-2026-12-22)). Power loss, a snapshot rollback and a real person's service are unverified. |
| CLI commands and notice view added in 0.9.0 | ◐ | `test/ctl/doctor.test.ts`, `check-url.test.ts`, `init-from-render.test.ts`, `acknowledge-shared-history.test.ts`, `notice-preview.test.ts`; `probes/check-url.probe.ts` (loopback, plain HTTP). By hand on 2026-12-23: `doctor` with a real sandboxed person, `check-url` through two real HTTPS proxies, and the notice section in the Paseo 0.22.1 web app with synthetic people. `init --from-render` and `acknowledge-shared-history` passed on copies of real files. Not tried: `doctor` with a real separate person, the notice in the native apps. |
| Migration and rollback | ✔ | `test/store.test.ts` (backup, restore bytes, failing step, invalid shape, newer-version refusal) |
| Integration tests on an isolated instance | ◐ | Disposable daemon and container checks. Full shared-daemon acceptance needs resource scoping and execution isolation. |
| People service diagnostics | ✔ | `test/ctl/people-summary.test.ts` covers the query boundary and response. Disposable Ubuntu with systemd covered an active unit, a pending reload, drop-ins and a missing unit. The Paseo 0.19.1 web screen displayed fixture statuses at desktop and phone widths, including dark mode. |
| Installed shared-unit drift | ✔ | `test/ctl/people-summary.test.ts` covers a stale unit and refuses linked and oversized files. A disposable Ubuntu systemd check detected drift after a CLI port change. The Paseo 0.19.1 web screen displayed the warning at desktop and phone widths, including dark mode. |
| Separate provisioning, migration and revocation | ✔ | [Disposable Ubuntu systemd trial](12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu). A real host (2026-12-16) passed a full reboot, Claude and Codex logins with agent turns, the account-isolation check and a native app connection ([section 6](12-separate-installs-plan.md#real-host-2026-12-16)). OpenCode login and turns, a proxy sign-in after reboot and real-use migration remain unverified. |

## Acceptance criteria for "secure multi-user" (must all hold before the claim is made)

1. A developer principal cannot, over any transport (WS, `/mcp/agents`, file download, service proxy, relay), list,
   read, subscribe to or control another user's agents, workspaces, terminals, files, schedules or notifications.
2. A request with a stale, revoked, expired or forged credential is rejected at admission; live sockets are closed
   within one second of revoke/disable.
3. Developers never hold `daemon.manage`/`access.manage`/`tunnel.manage`/`automation.manage`/`hub.execute`.
4. Every inbound/outbound message type is classified for scope (exhaustiveness test fails the build otherwise).
5. Agents of different users run under different Unix accounts or containers, and a developer agent **cannot read**
   the operator's `PASEO_HOME`, `users.json` or credentials (tested by attempting the read from a wrapped agent).
6. No credential value appears in user/profile records, audit logs, agent snapshots or logs.
7. Single-user deployments (feature off) behave byte-for-byte as before: same admission, same permissions.
8. Migration forward and rollback tested on a copy of real-shaped data, never production.

Until 1, 2, 4, 5 and the corresponding disposable-instance tests pass, documentation and UI must say the release
**does not provide secure multi-tenancy**.

## Paseo 0.22.3 probe run (2026-12-22)

`@getpaseo/cli` 0.22.3 was installed into a temporary prefix and put first on `PATH`; the installed `paseo` was not
changed. A temporary extra check, not committed, got `server_info.version` `0.22.3` from a disposable daemon started the
way the probes start one. During the first run below, the sampled daemon, plugin compiler and plugin processes ran from
that prefix.

| Run | `@getpaseo/plugin` | Result |
| --- | --- | --- |
| 1 | 0.19.1 (pinned) | Exit 0. 20 passed, 0 failed, 11 skipped (31) |
| 2 | 0.22.3, installed without saving | **Exit 1.** 20 passed, 0 failed, 11 skipped, but `password-restart.probe.ts` failed as a file: teardown could not remove its temporary home (`ENOTEMPTY`). The load average was about 94 just after the run |
| 3 | 0.22.3, installed without saving | **Exit 1.** 10 passed, 1 failed, 20 skipped: a daemon not ready in time, a hook timeout, a test timeout and another `ENOTEMPTY`. The load average was 90 at the start and 149 at the end, from other work on the host |

Typecheck, build, `ctl:build` and the unit suite (1038 tests in 52 files) passed with both SDK versions. No run was
repeated with SDK 0.22.3 on a quiet host, so **a clean exit with that SDK is not shown**. The failures in runs 2 and 3
are timeouts and cleanup errors, and heavy load is the likely cause, not a proven one. After run 3 two probe daemons
were left running and had to be stopped by hand: a timeout in a probe's setup or in its test can leave its daemons behind.

No capability change was seen: the blocker probes passed on the 0.22.3 daemon in runs 1 and 2, and
`PluginHandlerContext` in SDK 0.22.3 still has only `paseo`. The supported range in `paseo-plugin.json` stays
`>=0.17.4 <0.23.0`.

Not tried on 0.22.3: the core-branch probe (the 11 skips in runs 1 and 2; no `PASEO_CORE_DIR`), the web, desktop or
phone app, systemd installs, signed restart and revoke against a service, provider logins, agents, the relay, an
upgrade of an existing home and a real person's daemon. Paseo 0.22.2 was not run.

## Unverified (honest list)

- The core branch was verified with scoped installs of the server workspaces only. The full upstream suite, the app, the CLI package (its build failed here on a `commander` typings mismatch caused by the scoped install) and the desktop shell were **not** run. Run Paseo CI before any PR.
- Open sockets outlive login-token idle expiry: the token is checked at connect and on API calls, not on every frame. Revocation (disable, logout, admin revoke) closes sockets; plain expiry does not.
- Provider-mode behaviour with the relay, Hub and connected-host paths beyond reading source.

- Behavior on Paseo versions other than 0.17.4 runtime / 0.17.5 source, except: plugin load and `blockers.probe.ts` also pass on
  0.18.2 and 0.19.1 (run 2026-12-04), and the plugin-load, `blockers.probe.ts` and `two-daemons.probe.ts` probes pass on 0.20.2 (16 checks, run 2026-12-11, `@getpaseo/plugin` still pinned to 0.19.1). The same probes, typecheck, build and unit suite also passed on 0.20.3 with `@getpaseo/plugin` 0.20.3 installed without saving (CLI installed to a temporary prefix). `two-daemons.probe.ts` passes on 0.19.1. Not run on 0.20.2: the core-branch probe, the web app rendering, separate-account installs and provider logins. `core-branch.probe.ts` passes (11 checks) against
  the existing core branch, which was not rebased. The probe suite also passed on 0.22.0 and 0.22.1
  ([docs/16](16-admin-ui-plan.md#5-not-verified)). For 0.22.3, see [the run above](#paseo-0223-probe-run-2026-12-22).
- Real-world scrypt latency on the target host's CPU (N=2^17 measured ~230 ms on the development machine).
- Whether plugin processes can read `users.json` by design on the target host (they can; same uid) — covered by T9, not tested.
- The mobile app's connect flow (needed for R1's sign-in step); not inspected.
- Windows/macOS file-mode semantics (the store sets POSIX modes only).
