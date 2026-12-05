Paseo Users is a pre-release identity and authorization kernel for running Paseo with more than one person. It is not an access boundary. Installed on a stock Paseo daemon, it enforces nothing, and it says so. There is no screen, command or setting: installing it adds one status call.

## What the installed plugin does

The plugin registers one read-only call, `users.status.get`. It reports the plugin version, `enforcement: "none"`, and the daemon capabilities that are still missing. It does not create accounts or sessions, change your daemon's logins, or restrict what anyone can see.

The repository also holds code for accounts, roles, login sessions, project ownership and sharing, and an audit log. That code is covered by unit tests and is not connected to a stock daemon. Paseo admits one shared owner with every permission and gives plugin handlers no caller identity, so a plugin cannot change that on its own.

Install it if you want to review the design or follow the work. Do not install it expecting to add users to your daemon.

## Other parts of the repository

Installing the plugin does not build or run either of these.

- **One daemon per person.** A separate command line tool, `paseo-users`, plans one Paseo daemon per person on the same Linux host, under your own Linux user or under separate ones. You build it from a clone of the repository (see `docs/13-cli.md`). Its setup and planning commands do not change the host. Its `apply` and `migrate --apply` commands do, only with two explicit confirmation flags, and can create accounts and system services. For a person with separate installs, they download the Paseo CLI (at a version you choose) and provider CLIs (latest, not pinned) from npm. Real-host use has been limited. Treat the `apply` and `migrate` commands, separate accounts and revocation as unverified.
- **One daemon for many users.** Needs a patched Paseo core, which is not published. The repository documents the required changes. On a local branch, administrators sign in as distinct principals and developer accounts are refused.

## Setup

- Paseo 0.17.4 up to, but not including, 0.20. Plugin loading was checked on 0.17.4, 0.18.2 and 0.19.1.
- Node.js 22 or later. Paseo 0.19 itself needs 22.16 or later.
- No settings, accounts, tokens or external tools.
- Tested on Linux only.

## Data and permissions

- The installed plugin reads no files, writes no files, makes no network calls, and sends nothing to agents or providers.
- Calling `users.status.get` needs the daemon's management permission.
- If you load the account code into a patched daemon, it stores accounts and an audit log in the daemon's plugin data folder with owner-only permissions. Passwords are stored as scrypt hashes and session tokens as hashes.
- Like every Paseo plugin, it runs as trusted code without a sandbox.

## Limits

- This is not secure multi-tenancy. Even with the core changes, agents that run under the same Unix account can read each other's files. Real isolation needs separate accounts, containers or virtual machines.
- There is no login or admin screen, no per-user listings or events, no revocation of live connections on a stock daemon, and no link between device pairing and users.
- The threat model and the full list of required core changes are in the `docs` folder of the repository.
