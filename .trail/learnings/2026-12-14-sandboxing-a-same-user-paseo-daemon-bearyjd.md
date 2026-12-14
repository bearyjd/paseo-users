---
title: Sandboxing a same-user Paseo daemon
author: bearyjd
date: 2026-12-14
branch: feat/same-user-sandbox
id: l-acb7dd02
scope: repo
status: active
src: agent
touches:
  - server/people/isolation/shared.ts
---

The sandboxed unit is a root-installed SYSTEM unit because user units did not work on the host tried (systemd 259, Linux 7.0): ProtectHome= and InaccessiblePaths= were accepted and silently did nothing, and TemporaryFileSystem= failed with 226/NAMESPACE. Restricted unprivileged user namespaces are the likely cause, not proven. Check any sandbox line by looking from inside the unit.

The unit drops to the account with setpriv --clear-groups, not User=, because User= keeps supplementary groups and lxd or docker group membership is as good as root. nsenter -S/-G drops groups by itself, so an nsenter probe cannot show this: read Groups in the daemon's /proc/PID/status.

A probe script that pipes sudo plus timeout into a tool that touches the terminal gets the tool stopped (state T) and hangs: run it with setsid -w and </dev/null.

Sharing provider logins by bind mount was dropped: a single file bound writable takes in-place writes but not write-then-rename, and Claude and Codex keep credentials in the same folder as history.
