# 18 — Troubleshooting and FAQ

Each answer names where it comes from. Anything not tried on a real host says so.

## Connecting

**The app says `Invalid Host header` for my proxy's domain name.**
Paseo accepts only `localhost`, `*.localhost` and IP addresses unless told more names. Set the person's hostnames
(`paseo-users hostnames <name> --set a.example,b.example`, or the People screen), then restart their daemon.
Not run through a real proxy: unverified ([16](16-admin-ui-plan.md), [13](13-cli.md#hostnames-behind-a-proxy)).

**The public name does not work and I do not know why.**
On the host or another machine that has the config, run `paseo-users check-url <name>` (add `--host <host>` if it asks).
It says whether the answer was a Paseo daemon, a refused `Host` header, a TLS or DNS failure, a timeout, a redirect or
something else ([13](13-cli.md#testing-the-public-url)). A pass does not test the password or WebSockets. No real proxy
was tried: unverified.

**What do I enter in the app?**
One host entry per daemon: `<listen address>:<port>` and that person's own password. There is no shared login. Whether the
app accepts arbitrary ports on your network is unverified ([11](11-daemon-per-person-runbook.md#how-people-connect)).

**Their daemon is not running after a reboot.**
Shared daemons run in your user manager, so run `loginctl enable-linger "$(id -un)"` once as root so they start at boot.
A full reboot brought all daemons back on a real host (2026-12-16).

## Passwords

**I rotated a password and the old one still works.**
The daemon is not restarted by a rotation. Restart that person's service to load the new one
([guide](17-signed-changes-guide.md#3-rotate-a-shared-persons-password)).

**Where is the new password?**
In that person's password file in your people folder. The screen never shows it and it is not logged. For a person with
their own Linux account, the last password you staged is in `render/secrets/` in the state directory. After a rollback
that is not the one in use ([20](20-separate-password-rotation.md#which-password-a-command-uses)).

**A rotation for a person with their own Linux account is refused.**
An earlier one is waiting or was interrupted, the password file is damaged, or the person was never applied (then `apply` installs
the staged password). As root, run `paseo-users password <name> --status --config <file>`, then keep it or roll back ([20](20-separate-password-rotation.md#states)).

**Can I choose the password myself?**
From the terminal: `paseo-users password <name> --stdin`, then `--apply` with both flags. The People screen only generates one.

## The People screen

**The screen says "Configuration unavailable".** The default configuration is missing, invalid, over 1 MiB, a symlink, or under a `.paseo` folder. Before 0.6.2 it was also reported when your home was reached through a symlinked parent such as `/home` -> `/var/home` (Fedora Atomic, Bazzite); upgrade, or set `XDG_CONFIG_HOME` to the real path in the daemon's environment. A config from before the shared-history rule is also invalid; run `paseo-users list` on the host and, if it names `acknowledge-shared-history`, see [upgrading an older config](13-cli.md#upgrading-an-older-config).

**Every change is refused.** No operator key is stored on the host. See the [guide](17-signed-changes-guide.md#1-one-time-setup).

**A signature was refused (`stale`, `expired`, `bad-signature`).** The table in the [guide](17-signed-changes-guide.md#6-when-something-is-refused) lists each cause.

**The screen shows service state `unknown`.** Only shared and sandboxed people are queried. Separate people run in another
account's manager, so their state is unknown by design ([13](13-cli.md)).

**Where do I see what was changed?** Under **Recent signed changes** on the People screen ([guide](17-signed-changes-guide.md#4-see-what-was-done)). It lists only requests made through the screen, not terminal changes, and a process running as your Linux user can edit the file.

**Does signing stop an agent from changing the configuration?** No. An agent running as your Linux user can edit the file.
Signing stops someone who only holds a daemon password ([04](04-threat-model.md)).

**The service request still shows Requested.** It has been queued. On the host, list it with
`paseo-users service-request list` and use the [matching terminal command](19-signed-restart-revoke.md#terminal-workflow).

**A service request is refused during password recovery.** While a rotation backup exists, use the manual
restart step in the [password guide](17-signed-changes-guide.md#3-rotate-a-shared-persons-password).
After you keep the new password or roll back, preview a fresh service request.

**A request stays in progress after a failure.** Check the service and credential state before clearing it with
`paseo-users service-request clear <name> --yes`. Clearing records no execution result. See [recovery steps](19-signed-restart-revoke.md#terminal-workflow).

## Applying and removing

**`apply` stopped partway.** It stops at the first failure and is not resumable. A second `apply <name>` refuses. Finish the
remaining steps by hand from `apply.sh`, or remove a half-made account and start again ([12](12-separate-installs-plan.md#4a-implemented-behaviour-and-known-limits)).

**Their projects stopped working after `migrate`.** Projects under your home are out of reach for their new account.
Plan for that before you move someone ([12](12-separate-installs-plan.md#6-verification)).

**Starting a daemon used a lot of memory.** One measurement: about 270 MB running, a peak of 1.7 GB while starting. Leave
room for the peak when you start several at once ([11](11-daemon-per-person-runbook.md)).

**Can I remove someone and undo what they read?** No. Removing a person cannot undo what they or their agents already read.

## Which mode?

**Shared or separate?** Shared people use your Linux account, files and provider logins. It is not a security boundary.
Separate people get their own account, installs and logins, and need root to set up. See the
[comparison](../README.md#shared-mode-or-separate-mode).

**Is this secure multi-tenancy?** No. On stock Paseo the plugin enforces nothing (`enforcement: "none"`).

## Still stuck

Run `paseo-users plan` and `paseo-users list` and read the warnings. Report bugs on the
[issue tracker](https://github.com/bearyjd/paseo-users/issues); never paste passwords, keys or `~/.paseo` contents.
Security problems go to the private channel in [SECURITY.md](../SECURITY.md).
