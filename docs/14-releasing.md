# 14 — Releasing and listing

How to cut a release and list the plugin in the Paseo plugin registry. The first submission was approved in
[registry review #4591](https://github.com/getpaseo/plugins/pull/4591), and the
[public listing](https://paseo.sh/plugins/bearyjd/users) pinned `v0.2.1` at publication.
See the [publishing guide](https://paseo.sh/docs/plugins/publishing.md) and
[registry review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md) for the current process.

## Pre-release status

On stock Paseo the plugin enforces nothing and `users.status.get` reports `enforcement: "none"`. Do not
describe it as secure multi-tenancy. `OVERVIEW.md` says the same, and the registry shows that file to users.

## What the reviewer checks

- The pinned commit has a valid manifest and the entry files. Reviewers read the code and do not run it.
- The security review covers the whole source, including `tools/ctl`: subprocesses, file writes and software downloads.
  The overview has to explain downloads, and they need explicit user confirmation (`apply` needs two flags).
- No lockfile concern: the plugin has no `dependencies` and no manifest `build`. Paseo provides `zod`.
- The People screen needs a current English screenshot with sample accounts for its registry listing.
- No written rule rejects a plugin that enforces nothing. The stated expectation is approval for "useful, legitimate
  plugins", so a reviewer may still question it.

## Cut a release

1. Move `[Unreleased]` entries in `CHANGELOG.md` under a dated `## [x.y.z]` heading.
2. Set the version in **both** `package.json` and `PLUGIN_VERSION` in `server/status.ts`. They are not linked.
3. Update `requirements.paseo` in `paseo-plugin.json` if the supported Paseo range changed. A new Paseo minor is
   excluded by the upper bound until you probe it and raise the bound.
4. `npm run check` and `PASEO_PROBE=1 npm run test:probes`, then `npm pack --dry-run --ignore-scripts` and confirm `OVERVIEW.md` and `paseo-plugin.json` are in it.
5. Merge to `main` through a pull request.
6. Tag the merge commit on `main`: `git tag -a vX.Y.Z -m "paseo-users X.Y.Z"` then `git push origin vX.Y.Z`.
   Tag after the merge. A tag on a branch commit can point at a commit a squash merge removes.
7. Create a GitHub release from the tag with the changelog section as the notes, including the pre-release warning.

## List in the registry

1. The GitHub repository must be public.
2. `OVERVIEW.md` sits beside `paseo-plugin.json` at the tagged commit. No install commands (`paseo plugin add`,
   `npm install`, `npm i`; the validator rejects them), no em dashes, no marketing.
3. `paseo-plugin.json` has a one-sentence `description`.
4. Open <https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml>. The form has two fields: **Source**
   (`https://github.com/bearyjd/paseo-users` followed by `ref: vX.Y.Z` on a new line) and **Categories**
   (`Daemon management`). Use `Paseo Users` as the issue title.
5. Answer review comments. Git listings do not update by themselves: resubmit for a later version.

`package.json` keeps `"private": true`. The Git route does not need it removed. Publishing to npm would also need
`npm pkg delete private`, a name you own on npm, and an `npm-shrinkwrap.json` if runtime dependencies are added.
