---
name: rbackup-release
description: Prepare an rbackup desktop release, write its GitHub release notes, validate the tagged build, and push or start the draft workflow when requested.
---

# Release rbackup

1. Check the working tree, branch, and release tags. Review changes since the previous release tag and keep unrelated working-tree edits out of the release commit.
2. Set the chosen version in `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, the `rbackup` package entry in `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json`. Write user-facing Markdown in `docs/releases/<version>.md` and include it in the release commit.
3. Run `npm test`, `npm run build`, and `cargo test --locked --manifest-path src-tauri/Cargo.toml`. See [build and test instructions](../../../docs/build-and-test.md) for opt-in Restic and desktop checks.
4. When authorized to commit and push, tag the tested commit as `rbackup-<version>` and push the branch and exact tag to both `server-pi3` and `stxlogic`. Verify both remotes point at the intended commit. Preserve existing tags.
5. When asked to start the draft, dispatch `release.yml` from the pushed workflow branch in `stxlogic/rbackup` with `tag=rbackup-<version>`. The workflow uses the notes from the tagged commit. For manual dispatch, give the user the tag and workflow link. Publish or monitor the draft only when requested.
