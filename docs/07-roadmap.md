# 07 — Project roadmap

The current priority is one daemon per person on a Linux host. Shared and separate modes use the same CLI.
A separate, experimental track adds individual sign-in to one daemon through changes to Paseo core.
The [capability matrix](02-sdk-capability-matrix.md) and [threat model](04-threat-model.md) define the
security boundaries for each approach.

## Available now

- **Stock Paseo plugin.** The registry lists v0.5.2 (review
  [#5583](https://github.com/getpaseo/plugins/pull/5583), 2026-12-14), supporting Paseo `>=0.17.4 <0.22.0`. The latest
  release is v0.8.0 (2026-12-21), supporting Paseo `>=0.17.4 <0.23.0`; its registry review is open
  ([#6615](https://github.com/getpaseo/plugins/pull/6615)). The v0.7.0 submission was withdrawn on 2026-12-22 in favour of it.
  Releases since the listing added signed password rotation for shared people (v0.6.0), a fix for hosts where `/home`
  is a symlink (v0.6.2), Paseo 0.22 support (v0.6.3), the signed-change history (v0.7.0) and signed restart and revoke
  requests (v0.8.0).
  Settings → Plugins → Paseo Users shows the people in the default CLI configuration, their mode and configured port,
  [service diagnostics](16-admin-ui-plan.md) for shared daemons (state and differences from the CLI plan), and two
  previews (a hostnames change and adding a shared person) that return a terminal command. With an operator key set
  (v0.5.0 and later), the screen can apply either change when you paste a signature made off the host; the
  confirm RPCs report `enforcement: "operator-signature"`. Refresh reads the configuration again.
  `users.status.get` still reports `enforcement: "none"`: on stock Paseo the plugin enforces no access between
  people. It ran on the Android app against a 0.21.1 daemon (see [16](16-admin-ui-plan.md#5-not-verified)).
- **Merged, not released.** These are on `main` and in no release or registry listing yet: `doctor`,
  `check-url`, `init --from-render` and `acknowledge-shared-history` in the CLI ([13](13-cli.md)), password rotation with a
  backup for people with their own Linux account ([20](20-separate-password-rotation.md)), the notice view on the
  People screen, and the restored-state and interrupted-request fixes for signed restart and revoke
  ([19](19-signed-restart-revoke.md#crashes-and-restored-copies)). See [Unreleased](../CHANGELOG.md#unreleased) for what
  each was tested against.
- **One daemon per person.** The CLI plans and applies shared or separate daemons and supports migration
  from shared to separate. People in shared mode use the same Linux account and provider logins. Separate
  mode uses a different Linux account, installs and provider logins. The default plan keeps host changes
  behind explicit flags. The [runbook](11-daemon-per-person-runbook.md) and
  [separate-install verification](12-separate-installs-plan.md#6-verification) distinguish prior host
  trials from current code verified in tests.
- **Experimental single-daemon sign-in.** The kernel implements accounts, sessions, roles and authorization
  decisions. The local `feat/users-admission` core branch demonstrated administrator sign-in and revocation
  on a disposable daemon. Developer admission needs R3 and R7, and the app connection flow still needs
  sign-in and temporary-password setup. This is independent of the People settings screen.

## Where we are going

| Stage | Daemon per person | One daemon with accounts |
| --- | --- | --- |
| Built | [Signed restart and revoke requests](19-signed-restart-revoke.md) for plain shared people, with terminal execution and queue history (released in 0.8.0). Verified with disposable systemd, Paseo 0.22.1 RPCs, Chromium and the Linux desktop app, and on a real host's user systemd with a throwaway shared person ([docs/19](19-signed-restart-revoke.md#real-host-2026-12-22)). Merged, not released: `doctor`, `check-url`, `init --from-render`, `acknowledge-shared-history`, rotation with a backup for people with their own Linux account, the notice view and the restored-state fix | Administrator sign-in on the unpublished core branch |
| Now | Registry review of 0.8.0 (the releases since the 0.5.2 listing). The real-host checks below | Paused until core changes are approved |
| Next | Probe and support new Paseo minors | App sign-in step, account screens |
| Later | | Per-user resource limits (R3-R7), developer accounts |
| Exploring | Stronger operator identity | Workspace isolation, SSO, passkeys |

Items marked Next and Later are proposed intent. Each needs its own design note, threat-model update and
real-host check before it ships. A same-UID agent can still edit the config, so none of the daemon-per-person work
contains agents.

## Next for the CLI and People screen

1. **Release what is merged.** No version or tag contains it yet. Follow [14](14-releasing.md). The separate-mode
   rotation check in item 2 is required first ([20](20-separate-password-rotation.md#verification)).
2. **Finish the real-host checks.** Fresh provisioning, migration, restart and revocation passed with
   [systemd in disposable Ubuntu](12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu)
   on Paseo 0.19.1 and again on 0.20.3. Shared mode with synthetic people also came up, passed health checks and was
   revoked on a real host (2026-12-13). A real host passed a full reboot, Claude and Codex logins and agent turns with
   the pins of that date, and a native app connection (2026-12-16). Restart, revoke and replay refusal passed by RPC and
   CLI on a real host's user systemd with a throwaway shared person
   ([docs/19](19-signed-restart-revoke.md#real-host-2026-12-22), 2026-12-22). Still open:
   - Password rotation for a person with their own Linux account, with a real daemon: the printed restart command, then
     sign-in with the new password and, after a rollback, the old one.
   - OpenCode login.
   - A proxy sign-in after a reboot.
   - Migration of data that has been in real use.
   - Signed restart and revoke from the People screen, signed on a second machine, against a real person's service.
   - `check-url` through a real proxy or tunnel.
   - `init --from-render` with a real person's render directory.
   - `acknowledge-shared-history` on a real config.
   - `doctor` on a host with a separate or sandboxed person.
   - The notice view in any Paseo app.
3. **Make more actions signable.** Hostnames, adding a shared person, password rotation and restart and revoke requests
   are signed (see the [guide](17-signed-changes-guide.md)). A same-UID agent can still edit the config, so this does not
   contain agents. Core caller context (option C in [16](16-admin-ui-plan.md#4-things-to-decide)) would be a stronger
   operator identity. Restarts and root steps stay in the terminal.

## Later for one daemon with individual accounts

1. **Sign-in and account administration.** Add the app connection flow, temporary-password setup and account
   screens. Keep the provider in the daemon as the sole account-store writer. Profiles RPCs need a verified caller.
2. **Resource scoping.** Implement [R3–R7](05-core-extension-requirements.md) for projects, agents, terminals,
   files, notifications and per-agent MCP credentials. Verify admission, per-device revocation and direct
   access across supported transports before admitting developers.
3. **Execution isolation.** Run workspaces under separate Unix accounts or containers. Bind credential references
   to those workspaces. An agent running as the daemon UID can still reach daemon-owned data and credentials.
4. **Identity providers.** Explore OIDC, passkeys and device pairing tied to an individual account.

The [acceptance criteria](10-testing-and-acceptance.md) define what must be verified before calling the shared-daemon
mode secure multi-tenancy. This roadmap records intent. Core or production changes need separate approval.
