# 17 — Guide: apply changes from the People screen

Use this when you want to change people from the Paseo app without typing the change on the host. Nothing here
contains agents: an agent running as your Linux user can still edit the configuration file
([threat model](04-threat-model.md)). What it stops is someone who only holds a daemon password.

You need the plugin installed (Settings → Plugins → Paseo Users) and people in the default CLI configuration
([quick start](../README.md#quick-start)).

## 1. One-time setup

1. On **your own machine**, not the host, make a key:

   ```bash
   paseo-users keygen
   ```

   It writes a private key (mode 0600, never overwrites) and prints the public key. Keep the private key off the host.
2. On the host, store the public key:

   ```bash
   paseo-users operator-key <public-key-hex>
   ```

   With no key set, the screen refuses every change. To change a key that is set, use `--replace`; to remove it, `--clear`.

## 2. Change something

Use these steps for hostname, add-person and password changes.

1. Open Settings → Plugins → Paseo Users → People and pick the action (hostnames, add a shared person, or a password step).
2. Press preview. Nothing changes. The screen shows now and after, and the command to sign.
3. On your own machine, run that command (`paseo-users sign ...`). It shows the change in words, asks for `yes` and prints a signature.
4. Paste the signature into the screen and press Apply.

A signature is valid for 5 minutes, for that exact change and for the configuration as it is now. Change anything
in between and it is refused. A used signature cannot be used again.

## 3. Rotate a shared person's password

Applies to shared people only. Separate people are not covered.

1. Open "Rotate a shared person's password", preview, sign, paste, Apply. The host writes a new random password (24 random bytes, shown
   nowhere) to that person's password file and keeps the old file as a backup.
2. The daemon is **not** restarted. Restart it yourself to load the new password, then give them the new one.
   Read it on the host from their password file; the screen never shows it.
3. While a backup exists the screen offers two steps, each signed the same way:
   - **Keep the new password**: delete the backup. The new password stays.
   - **Roll back**: restore the old password and delete the backup.

Until you press Keep or Roll back, a second rotation is refused.

### Request a restart or revoke

In People, open **Request a restart or revoke**, select a shared person and an
action, and press **Preview**. Copy the command and run it on your signing
machine. Paste the signature and press **Queue request**. **Requested** means
your approval was recorded in the queue. Use [the terminal workflow](19-signed-restart-revoke.md#terminal-workflow)
to execute the request as your normal user on the host.

## 4. See what was done

The People screen lists the last 20 signed requests under **Recent signed changes**: the action, the person, whether it
was applied, refused (and why) or queued as **Requested**, and the time in UTC. A refused entry that repeats is shown once with a count, such as
`×3`. Use it to spot a wrong key or someone who only holds a daemon password trying changes.

It is a plugin-kept file (`history.jsonl` beside the configuration, 0600, last 200 entries) with no signature, password or
file content in it. A process running as your Linux user can edit it, and changes made in a terminal are not in it, so
treat it as a record for you, not as proof.

## 5. What is verified

- Hostname and add-person changes: checked on a phone (Android, Paseo 0.21.1) on 2026-12-13.
- Password rotation: tried through the plugin calls on a real host with a disposable daemon on 2026-12-18 (rotate,
  roll back, keep, replay and forgery refused, password never logged).
- A restarted disposable daemon takes the rotated password and refuses the old one, and the reverse after a roll back (`probes/password-restart.probe.ts`).
- The history list rendered in the Paseo 0.21.5 web app with sample entries (2026-12-19); not tried on a phone.
- The password screen on a phone (Android, Paseo 0.21.1, 2026-12-18): Check, rotate and roll back, signed on another machine. Keep was not pressed on the phone.
- Signed restart and revoke: verified with Paseo 0.22.1 RPCs and systemd 252 in a disposable container. The request form passed in Chromium and the packaged Linux desktop app. See [verification](19-signed-restart-revoke.md#disposable-systemd-probe).

## 6. When something is refused

| You see | Why | Do this |
| --- | --- | --- |
| Refused, `no-key` | No key is stored on the host | Step 1.2 |
| `stale` | The configuration or the password files changed since the preview | Preview again and sign again |
| `expired` | More than 5 minutes passed | Preview again and sign again |
| `bad-signature` | Wrong key, a different change, or a mistyped paste | Check you signed on the machine that holds the matching private key |
| `sign` refuses the key file | Other users can read it | `chmod 600` the key file |
| Rotation refused with a backup present | An earlier rotation is waiting | Keep or roll it back |
| New password does not work | The daemon was not restarted | Restart that person's service |

Steps that need root (accounts, system services, installs) stay in the terminal ([commands](13-cli.md)).
