<p align="center"><img src="assets/banner.png" alt="Paseo Users: share one machine running Paseo, without sharing everything on it" width="100%"></p>

[![CI](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml/badge.svg)](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bearyjd/paseo-users?include_prereleases)](https://github.com/bearyjd/paseo-users/releases)
[![Paseo](https://img.shields.io/badge/Paseo-0.17.4%20to%200.22-informational)](paseo-plugin.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Share one machine running [Paseo](https://paseo.sh) without sharing everything in it. Self-hosted, with no cloud or
external identity provider.

> [!WARNING]
> **Pre-release. This is not secure multi-tenancy.** The plugin enforces nothing on a stock Paseo daemon. What you can
> use today is the `paseo-users` command, and its shared mode is not a security boundary.

## Screenshots

Sample people on disposable daemons. The service request form is from the Paseo 0.22.1 web app.

<p align="center">
  <img src="assets/people-settings.png" alt="The People screen listing ann, bob and cy with service status and a hostnames preview" width="49%">
  <img src="assets/password-rotation.png" alt="A pending password rotation with rollback and keep buttons" width="49%">
</p>
<p align="center">
  <img src="assets/service-request.png" alt="A signed revoke request queued in People settings" width="64%">
  <img src="assets/people-phone.png" alt="The People screen on a phone" width="30%">
</p>

### What you will see

1. **Settings → Plugins → Paseo Users → People** lists everyone in your configuration with their mode, port and, for
   shared people, the service state and any differences from the CLI plan.
2. **Preview a change or request** to see the target, effect and command to sign.
3. **Sign on your own machine** with `paseo-users sign ...`, then paste the signature to apply the change or queue the request.
   The signature is valid for five minutes and one use.
4. **Recent signed changes** shows applied changes, refused attempts and queued requests. Run the
   [terminal command](docs/19-signed-restart-revoke.md#terminal-workflow) to execute a queued restart or revoke.
5. **After a password rotation** the screen offers **Keep the new password** or **Roll back**. The password is never
   shown: read it from the person's password file and restart their daemon.

Setup and every refusal are in the [guide](docs/17-signed-changes-guide.md); common problems in
[troubleshooting](docs/18-troubleshooting.md).

On `main` and not in a release yet: **A person's notice** shows one person's notice as plain text. It has not been
rendered in a Paseo app.

## The problem

Paseo has one owner. Everyone who holds the daemon password is that owner, with every permission. There are no accounts,
so one person can see another's projects and sessions, open files in any directory the daemon can read, and change the
daemon's settings. [`probes/blockers.probe.ts`](probes/blockers.probe.ts) reproduces this on a throwaway daemon.

## How this project solves it

| Approach | How | Paseo changes | State |
| --- | --- | --- | --- |
| **One daemon per person** | The `paseo-users` command plans a daemon for each person | None | Usable. Limited real-host use |
| **One daemon with accounts** | An identity kernel plus changes to Paseo core | Required, not published | Administrators only |

The **plugin** reports `enforcement: "none"` and what is still missing. It can also list people in the default CLI configuration.

## How it works

Each person gets their own `PASEO_HOME`, port and password, and adds their daemon as a host in the Paseo app.

```mermaid
flowchart LR
  subgraph host["One Linux host"]
    A["Daemon for ann<br/>own data, port, password"]
    B["Daemon for bob<br/>own data, port, password"]
  end
  AnnApp["ann's Paseo app"] --> A
  BobApp["bob's Paseo app"] --> B
```

1. You describe the people with `paseo-users add`.
2. `plan` shows every step and warns about the tradeoffs.
3. `render` writes systemd units, passwords, a review-only `apply.sh` and a plain-language notice for each person.
4. `apply`, with two explicit flags, runs one person's steps.

## Shared mode or separate mode

You choose for each person.

| | `--shared` | `--separate` |
| --- | --- | --- |
| Runs as | Your Linux user | Their own Linux user |
| Projects, sessions and password in Paseo | Own | Own |
| Their agents can read your files | **Yes** | No, if your file permissions deny it |
| Past conversations saved by provider tools | **Visible to each other** | Private |
| LLM logins | Yours, shared | Their own for each provider |
| Setup | Mostly without root | Root, a new account and its own installs |
| Tried on a real host | Limited | With test accounts only |

A daemon used roughly 270 MB once running, with a peak of 1.7 GB while starting (one measurement,
[runbook](docs/11-daemon-per-person-runbook.md)).

There is also a **sandboxed** option for shared-style people: they run as your Linux user, but the rest of your home is hidden from their agents. It needs root and systemd 257 or later, and was tried once on one host ([workspaces](docs/15-workspaces.md#level-3-the-sandbox)).

Pick **shared** for people you would trust with your Linux account, when you want to share logins and keep things tidy.
Pick **separate** when one person must not be able to read another's files and each can sign in to their own providers.
Check that on your host before you rely on it.

## What is secure, and what is not

| Claim | Shared | Separate | Evidence |
| --- | --- | --- | --- |
| One person's password does not open another's daemon | Yes, until an agent reads the password file | Yes | [probe](probes/two-daemons.probe.ts), same-user daemons only |
| Each daemon has its own project list | Yes | Yes | [probe](probes/two-daemons.probe.ts), same-user daemons only |
| Files are protected from other people's agents | **No** | By Linux file permissions | One [test run](docs/12-separate-installs-plan.md#6-verification): neither account could read the other's home |
| Provider history is private | **No** | Yes | Shared: [measured](docs/11-daemon-per-person-runbook.md). Separate: follows from the file permissions; not tested on its own |

- **Shared mode keeps people out of each other's way. It is not a lock.** An agent can read another daemon's password
  file, your keys, your provider logins and your own `~/.paseo`.
- **Separate mode** depends on your home not being readable by their account. The plan lists checks; you run them. It
  does not protect against root, kernel bugs or network access between daemons. See T20 in the
  [threat model](docs/04-threat-model.md) for current provisioning safeguards and residual risks.
- **Both modes:** daemon passwords are stored in plain text in owner-only files, encrypting the connection (VPN or TLS
  proxy) is up to you, and removing a person cannot undo what was already read.

### Quick start

You need Linux with systemd, Node.js 22 or later, and `paseo` and `flock` (from util-linux) on your `PATH`.

```bash
git clone https://github.com/bearyjd/paseo-users.git
cd paseo-users
npm ci
npm run ctl:build && npm link

paseo-users init --listen 127.0.0.1
paseo-users add ann --shared
paseo-users add bob --shared --acknowledge-shared-history
paseo-users plan
paseo-users render
```

These commands help too. They are on `main` and not in a release yet:

```bash
paseo-users doctor                  # is your Paseo version in the supported range?
paseo-users check-url ann           # after a proxy is set up: who answers on ann's hostname?
```

`check-url` needs a hostname for that person and sends one request with no credential. No real proxy was tried.
If you already have a config, `init --from <config> --from-render <old render directory>` keeps the passwords, and
`acknowledge-shared-history` repairs a config that lacks the shared-history acknowledgement
([command reference](docs/13-cli.md)).

For a person with their own Linux account, the unreleased `password` command also keeps the old password until you keep
the new one or roll back. It has not run on a real host ([rotation](docs/20-separate-password-rotation.md)).

None of these commands changes your services or accounts. `render` writes the unit files, passwords and a review-only
`apply.sh` for you to read. Use another `--listen` address if people connect from other devices.

Applying provisioning, migration, revocation or a staged password requires two explicit flags. Earlier separate
account, migration and revocation trials used throwaway accounts. The current CLI also passed provisioning,
migration, restart and revocation with [systemd in disposable Ubuntu](docs/12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu).
Moving someone can leave their projects out of reach. See the [runbook](docs/11-daemon-per-person-runbook.md) and
[command reference](docs/13-cli.md).

### Quick start: a separate person

Needs root, a new Linux account for them and network access to download exact Paseo and provider versions from npm.
Nothing below changes the host until the last step.

```bash
paseo-users add cy --separate --unix-account cy --providers claude,codex --paseo-version <x.y.z>
paseo-users plan cy        # every step, with warnings
paseo-users render         # read apply.sh and plan.json before you go on
paseo-users apply cy --yes --i-understand-this-changes-the-host        # as you, then again as root
```

Nothing is copied from your logins. Cy signs in to each provider by hand in their own account; the plan prints the
command for each. Then cy adds `<listen address>:<port>` as a host in the Paseo app with their own password. Tried on a
real host with throwaway accounts only. OpenCode login is unverified. See the [separate-install plan](docs/12-separate-installs-plan.md).

## The plugin

The [Paseo registry listing](https://paseo.sh/plugins/bearyjd/users).

```bash
paseo plugin add bearyjd/users
```

It registers `users.status.get`, which reports the version, `enforcement: "none"` and the daemon capabilities that are
still missing. Open Settings → Plugins → Paseo Users to view configured names, modes and ports and refresh after CLI changes. The People screen also shows shared service states, systemd warnings and installed unit differences. With an operator key set, it can apply signed hostname, add-person and password changes, and, in v0.8.0, queue signed restart and revoke requests for plain shared people ([guide](docs/17-signed-changes-guide.md)). It does not give anyone access to your daemon. Plugins are
trusted, unsandboxed code. See [OVERVIEW.md](OVERVIEW.md).

## One daemon with accounts

This is the longer-term answer: one daemon, one sign-in each, and everyone sees only their own work. A plugin cannot
build it alone, because Paseo passes plugins no caller identity and its handlers check no ownership. See the
[core changes](docs/05-core-extension-requirements.md) it needs.

On a local core branch (`feat/users-admission`, not published), administrators sign in as distinct principals and the
shared-password bypass is closed. Developer accounts are refused until core can limit what each account sees. Even there,
an agent running as the daemon's user can still read the local operator credential.

<details>
<summary>What the kernel does today (unit tested, not connected to a stock daemon)</summary>

- Accounts with scrypt password hashes, invitations and admin-assisted resets.
- Login sessions with 256-bit tokens (hash stored), idle and absolute expiry, and revocation.
- Brute-force protection, equal-work failures and an audit log.
- `administrator` and `developer` roles, a delegation bound and a last-admin guard.
- Project ownership and sharing, and coding-session ownership decisions.
- Allowances for profiles, sandboxes, providers, credential references and hosts.
- Fail-closed mapping to Paseo daemon permissions, and a read-only context for a Profiles plugin.
- JSON store with atomic writes, owner-only files, and migration with backup and rollback.

</details>

Not built: login and admin screens, per-user listings, events, terminals and files, and a link between device pairing
and users.

## Where we are going

Intent, not promises. No dates. Core changes need separate approval, and each step says what stays unverified.

```mermaid
flowchart LR
  A["Shipped<br/>daemon per person, People screen,<br/>signed changes and service requests"] --> B["Now<br/>registry review and<br/>real-host verification"]
  B --> C["Next<br/>release what is merged,<br/>probe new Paseo minors"]
  C --> D["Later<br/>one daemon with accounts,<br/>per-user limits in Paseo core"]
  D --> E["Exploring<br/>workspace isolation,<br/>SSO and passkeys"]
```

| Stage | Daemon per person (works on stock Paseo) | One daemon with accounts (needs Paseo core changes) |
| --- | --- | --- |
| **Shipped** | CLI for shared and separate daemons, migration, revoke. People screen with service diagnostics. Signed hostname, add-person and password changes, plus queued [restart and revoke requests](docs/19-signed-restart-revoke.md) and history | Identity kernel and administrator sign-in, shown on a disposable daemon with an unpublished core branch |
| **Merged, not released** | `doctor`, `check-url`, `init --from-render`, `acknowledge-shared-history`, a person's notice on the People screen, password rotation with a backup for people with their own Linux account, and a fix for restored request state | |
| **Now** | Get 0.8.0 through [registry review](https://github.com/getpaseo/plugins/pull/6615). Verify what is left on a real host: OpenCode login, proxy sign-in after a reboot, migration of real-use data, signed restart and revoke from the People screen on a real person's service, password rotation for a person with their own Linux account, and the other merged work above | None. Waiting on a decision about core changes |
| **Next** | Release what is merged. Probe each new Paseo minor before raising the range | App sign-in step and account screens |
| **Later** | | Per-user limits on projects, sessions, terminals, files and agent tokens. Developer accounts depend on this |
| **Exploring** | Stronger operator identity (needs Paseo support) | Run each workspace under its own account or container. Single sign-on, passkeys, device pairing |

Root steps (accounts, services, installs) stay in the terminal. Details and caveats are in the [roadmap](docs/07-roadmap.md).

## Develop

```bash
npm ci
npm run check                       # typecheck and unit tests
PASEO_PROBE=1 npm run test:probes   # needs `paseo` on PATH
```

Probes start a disposable daemon with a temporary home, loopback address and random port. They never touch `~/.paseo`,
port 6767 or a running daemon. [Testing and acceptance](docs/10-testing-and-acceptance.md) lists what has and has not
been verified.

## Documentation

| Topic | Read |
| --- | --- |
| Where to start | [Architecture and layout](docs/ARCHITECTURE.md) |
| Daemon per person | [Runbook](docs/11-daemon-per-person-runbook.md), [separate installs](docs/12-separate-installs-plan.md), [commands](docs/13-cli.md) |
| Security | [Threat model](docs/04-threat-model.md), [security architecture](docs/03-security-architecture.md) |
| What Paseo allows today | [Auth architecture](docs/01-current-paseo-auth-architecture.md), [capability matrix](docs/02-sdk-capability-matrix.md), [core changes](docs/05-core-extension-requirements.md) |
| Design | [Data model](docs/06-data-model.md), [Profiles contract](docs/08-profiles-integration-contract.md), [roadmap](docs/07-roadmap.md) |
| Using the People screen | [Apply signed changes and rotate passwords](docs/17-signed-changes-guide.md), [troubleshooting](docs/18-troubleshooting.md), [rotation for a person with their own Linux account](docs/20-separate-password-rotation.md) |
| Maintaining | [Testing](docs/10-testing-and-acceptance.md), [releasing](docs/14-releasing.md), [changelog](CHANGELOG.md) |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

Licensed under [Apache-2.0](LICENSE).
