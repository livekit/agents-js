<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Releasing agents-js

This repository releases with [verwalter](https://github.com/livekit/verwalter).
The commands that are the same in every repository are in the
[verwalter cheat sheet](https://github.com/livekit/verwalter/blob/main/docs/cheat-sheet.md).
This file holds what is specific to this repository.

## Packages

`@livekit/agents` and every public `@livekit/agents-plugin-*` package form
one fixed group in `verwalter.toml`: they always release together at one
version. A changeset for one of them bumps all of them.

| Package | Tag | Goes to |
|---|---|---|
| `@livekit/agents` | `@livekit/agents@<version>` | npm |
| `@livekit/agents-plugin-<name>` | `@livekit/agents-plugin-<name>@<version>` | npm |

`@livekit/agents-plugins-test` and `livekit-agents-examples` are private
and are not released.

## Workflows

| File | Starts when | Does |
|---|---|---|
| `changeset-check.yml` | A PR is opened or updated | Fails a PR that changes a package without a changeset. Fails the release PR when npm does not have a package yet, or when a `pnpm publish` dry run fails. |
| `release-pr.yml` | A push to `main` | Keeps the release PR `release/main` current. |
| `release-gate.yml` | A release PR is opened or reviewed | Fails the release PR until two reviewers with write access approve it. |
| `release.yml` | The release PR merges | Builds, tags, creates the GitHub releases, publishes to npm. Then, for a final release from `main`, uploads the docs and dispatches the downstream bumps. |
| `pre-release.yml` | Run by hand | Opens an rc PR from the branch it runs on. |

## Release

1. Get two approvals on the release PR, then merge it.
2. Watch the run of `release.yml`: `gh run list --workflow release.yml --limit 1`.

A release is complete when:

- each tag of the release PR has a public GitHub release
- npm has each version (the `verify` job checks both)
- for a final release, the docs at `s3://livekit-docs/agents-js` and the
  downstream bump dispatch ran (the `docs` and
  `dispatch-downstream-bumps` jobs)

A new plugin package is a first release. npm trusted publishing cannot
create a package, so `changeset-check.yml` fails the release PR until
npm has it. Publish its first version by hand. Then configure trusted
publishing for `release.yml` on npm.

## Pre-release

`gh workflow run pre-release.yml --ref main` opens an rc PR, such as
`1.12.0-rc.1`. Merging it publishes under the `next` dist-tag. The docs
and the downstream bumps do not run for an rc.

## A release failed

Find the cause first. The paths by cause are in the
[recovery section](https://github.com/livekit/verwalter/blob/main/docs/release-workflows.md#recovery).

| Situation | Command |
|---|---|
| A job failed for a transient reason | `gh run rerun <run-id> --failed` |
| The workflow file needed a fix, and the fix is on `main` | `gh workflow run release.yml -f ref=<tag>` |
| The docs upload or the downstream dispatch failed | `gh run rerun <run-id> --failed`. If a newer release uploaded docs since, do not re-run the docs upload. It overwrites the newer docs. |
| The released commit is wrong | `verwalter release --abandon <tag>`, then a changeset and the next version |

## After a release

`dispatch-downstream-bumps` sends an `agents-js-published` event to the
repository in the `TARGET_REPO` variable. That repository bumps agents-js
in the downstream repositories.
