# PLAN: discard and Git lookup fixes (uncommitted)

> Branch: `fix/discard-filtered-files` (from `main`) · Date: 2026-12-23 · Status: Implemented. All local checks and the full `test:e2e` pass (Linux).
>
> Also checked in throwaway vaults with real git-lfs 3.7.1 (Obsidian 1.8.3 and 1.15.1): 7 of 7 cases pass, and the old code fails 5 of them. Not run on Windows or macOS.
>
> The finished QA audit plan is preserved in git history.

## Summary

| # | Problem | Severity | Evidence |
|---|---|---|---|
| 1 | Discard writes Git LFS pointer text instead of the real file | High: wrong file content | Reproduced with a stand-in filter |
| 2 | Discard corrupts text files that are not UTF-8 | Medium: wrong file content | Code reading |
| 3 | New files fail to load when Git's messages are not in English | Medium: feature blocked, nothing damaged | Reproduced |
| 4 | A failed E2E run is not retried | Low: CI only | Run history |

## Findings

### 1. Discard writes the stored blob, not the checked-out content (`src/changes/git-status.ts:191-200`, `src/changes/discard.ts:89-123`)

**Exists:** yes. `GitStatusReader` and `performDiscard` were run on a scratch repository with a clean/smudge filter and a file-backed vault stub. Both a modified and a deleted file ended up holding the pointer text. `git checkout -- <file>` restored the real content. Not tried with git-lfs itself or inside Obsidian.

**Cause:** two steps combine.

- `readHeadBlob` runs `git cat-file blob HEAD:<path>`. That returns the object as stored, before smudge filters, end-of-line conversion or `working-tree-encoding`. For LFS that is a small text pointer.
- `git diff --numstat` compares the *cleaned* contents, so Git reports the file as text and `ChangedFile.binary` is `false`. Discard takes the text branch and writes the pointer with `Vault.process` or `Vault.create`.

The pointer matches `HEAD`, so the file then disappears from the changes list and looks correctly restored.

**Affected:** LFS, git-crypt and any other `filter=`; also `working-tree-encoding`. With `core.autocrlf` the restored file gets LF line endings, which is harmless.

### 2. Text restore goes through a UTF-8 string (`src/changes/discard.ts:102`, `:121`)

**Exists:** yes, from reading. `head.toString('utf8')` replaces every invalid byte with U+FFFD, and that string is written back. A Latin-1 `.csv` or `.txt` has no NUL byte, so Git calls it text and it takes this path.

**Cause:** the write path is chosen from numstat's binary flag, not from whether the bytes survive a UTF-8 round trip.

### 3. A missing path is recognized by an English message (`src/changes/git-status.ts:196-197`)

**Exists:** yes. With `LC_ALL=zh_CN.UTF-8`, `readHeadBlob` on a new file throws instead of returning `null`. German messages do not match the pattern either.

**Cause:** Git translates `stderr`, and the code matches English phrases in it. The environment at line 82 does not fix the language.

**Effect:** the dialog for an added or untracked file shows a Git error and keeps **Discard** disabled. The plain diff shows the same error.

`src/git.ts` is not affected: it uses `ls-files`, `ls-tree` and exit codes.

### 4. A failed E2E run is not retried (`.github/workflows/check-new-obsidian.yml:23-39`)

**Exists:** yes, seen in run history. QMD's dispatched E2E run failed on 2026-12-03 and the next dispatch was on 2026-12-10, for a later version update. The workflow file is byte-identical in all seven plugin repos.

**Cause:** the daily job asks for the last successful run of `GITHUB_WORKFLOW_REF`, which is the check workflow itself. That run succeeds as soon as it dispatches E2E, whatever E2E then does. The next day it looks as if the new Obsidian version was already tested.

**Current state:** in the 2026-12-22 run only the macOS desktop job did not pass. GitHub cancelled it because no hosted macOS runner was available. That is not evidence of a macOS bug, but macOS is untested for that Obsidian update.

**Fix:** compare against E2E itself.

1. Fetch recent `e2e.yml` runs with `branch: 'main'`, and keep those created after `lastObsidianUpdateTime` (with the existing 15-minute margin).
2. Any run succeeded: log and stop.
3. Any run is queued or in progress: log and stop.
4. Three or more runs failed: log and stop, so a real incompatibility does not send a failure email every day forever.
5. Otherwise dispatch `e2e.yml` on `main`.

Keep `permissions: actions: write`; it already covers reading runs. Keep the timestamp validation.

**Not changed:** the `check` job in `e2e.yml` crashes with `KeyError: 'abandoned'` on such a run, inside the third-party `alls-green` action. The run is red either way, which is correct.

**Verify:** after merging, start the check by hand (it now has a `workflow_dispatch` trigger) and read its log. The workflow only runs from `main`, so it cannot be fully checked on this branch. Apply the same file to all seven repos so they stay identical.

## Fix design

### A. Look up the object without reading messages (fixes 3)

- Run `ls-tree --full-tree -z <head> -- <path>`, as `src/git.ts` does. Empty output means the path is not in `HEAD`: return `null`. Any failure is a real error. `ls-tree` is on the allowed command list.
- Corrected: the first plan used `rev-parse --verify --quiet HEAD:<path>`. Checked with Git 2.56.1, it reads a file named `v..HEAD` next to a file `v` as a revision range and reports it as missing. It also gives no file mode, which step B needs.
- Do not set `LC_ALL=C`. It would also reach filter programs started by Git and could change how they read non-ASCII paths.

### B. Read the content as Git would check it out (fixes 1)

- Read with `cat-file --filters --path=<path> <oid>`, using the object ID from step A. Do this for regular files only. Given an object ID, Git does not know the mode: it would filter a symlink target and print a folder as raw bytes. Other entries keep using `cat-file blob`.
- Pass `-c lfs.url=file:///dev/null` for that call. The repo forbids network requests, and an LFS smudge otherwise downloads a missing object. Checked with git-lfs 3.7.1 and a local request logger: a locally stored object is restored; a missing one fails with exit code 128 and no request.
- Also pass `-c lfs.file:///dev/null.standalonetransferagent=lfs-standalone-file`. Without it, a transfer program set in `lfs.standalonetransferagent` is still started, and it could use the network.
- Do not use `GIT_LFS_SKIP_SMUDGE=1` or `lfs.fetchexclude=*`. Both were tried, and both return the pointer even when the object is stored locally.
- When that call fails, or the result is still an LFS pointer (under 1024 bytes, starting with `version https://git-lfs.github.com/spec/`; this is what Git returns when git-lfs is not installed), show a clear error, for example: "This file's committed content isn't available locally. Use Git in a terminal for this file." Never write a pointer.
- Keep the 32 MiB output limit. Larger files already fail safely, but the message says "too large to list changes"; give this call its own wording.

### C. Choose the write path from the bytes (fixes 1 and 2)

Add a pure helper in `discard.ts`:

```ts
/** True when the content can be written as a string without changing a byte. */
function isPlainText(buffer: Buffer): boolean {
  return !buffer.includes(0) && Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer);
}
```

| Case | Write |
|---|---|
| Modified, plain text, open in the editor | Editor transaction, as today (keeps undo) |
| Modified, plain text, not open | `Vault.process`, as today |
| Modified, anything else | `Vault.modifyBinary` |
| Deleted, plain text | `Vault.create`, as today |
| Deleted, anything else | `Vault.createBinary` |

`capture()` must make the same choice, so the freshness check compares size and modification time for byte writes and text for text writes. `Snapshot` records the choice for a modified file: `stat` is set for byte writes and `text` for text writes. A deleted file has nothing to capture, so its choice is made once, when it is written. Files that Git reports as binary always use byte writes, as before.

### D. Plain diff view (`src/changes/plain-diff-view.ts`)

It shares `headBlob`, so it will receive real content. When either side contains a NUL byte, use the existing binary summary. Without this, an LFS image shows "File is too large to diff".

## Out of scope

- `src/git.ts:156` also reads raw blobs, for the Markdown diff panel and per-change restore. It matters only for Markdown under a filter such as git-crypt. It is upstream code, and its cache assumes that content depends on the blob alone. Add a README limitation instead; decide separately whether to fix it.
- Symlinks and submodules keep their current behavior.

## Order of work

1. `[x]` Find a git-lfs setting that never downloads, in a scratch repository.
2. `[x]` A: locale-independent lookup, with tests.
3. `[x]` B and C together: filtered read and byte-safe writes, with tests. Do not ship B alone: real binary content would then go through the string path.
4. `[x]` D: plain diff view, with tests.
5. `[x]` README: say in Privacy and security that Git may run the repository's configured filters, and add the Markdown limitation.
6. `[x]` CI workflow. Its decisions were tested against simulated runs; check its log after merging.

One commit per step.

## Tests to add

- `tests/changes/git-status.test.ts`: a repository with a clean/smudge filter returns smudged bytes; a pointer result is refused; a missing path returns `null` when a fake Git executable prints a non-English message (do not rely on installed locales; keep the test text Latin).
- `tests/changes/discard.test.ts`: `binary: false` with NUL bytes, and with Latin-1 bytes, restores byte for byte for modified and deleted files; UTF-8 notes still use the editor or `Vault.process`; a stale file still aborts.
- `tests/changes/plain-diff-view.test.ts`: binary content marked as text shows the binary summary.

The filter command in tests must also run on Windows; use `node` rather than `sh`.

## Verification

- `npm run check` and `npm run check:mobile`
- `npm run test:e2e:fast`
- By hand, in a test vault with git-lfs: discard a modified image and restore a deleted one, then compare hashes with `git show HEAD:<path> | git lfs smudge`.

## Risks

- `--filters` runs the filter programs configured for the repository. `git status` and `git diff` already run their clean side, so this adds no new kind of trust, but the README should say it.
- An optional filter (`required` not set) that fails returns the stored content, exactly as `git checkout` does. Only Git LFS pointers can be recognized and refused.
- A slow filter can reach the 8-second timeout. That fails safely with an error.
