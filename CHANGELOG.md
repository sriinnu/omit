# Changelog

Earlier releases are described on the GitHub releases page; this file starts at 0.10.0.

## 0.10.0

### Changed

- **A merge being committed is judged on its own changes, plus the incoming commits nobody has published.** `omit gate` scans the lines that differ from every parent, not the whole of the other branch. A dependency counts when no parent declared it, and lint reads the files the resolution touched. Each incoming commit that no ref under `refs/remotes/` reaches is then scanned on its own change, for secrets and TLS bypass only, by HEAD's allowlist: a branch committed with hooks skipped no longer gets in through a merge, even when a later commit removed the secret. The parents come from `MERGE_HEAD`, or under `--merge` from the `GITHEAD_<sha>` variables git sets for `pre-merge-commit`. Other commits are judged as before.
- **`omit hook install` writes two hooks.** `pre-commit` runs `omit gate`, and `pre-merge-commit`, which git runs for a merge without conflicts, runs `omit gate --merge`. Run it again in repos that already have the gate.
- **Findings say where and why, never what.** The gate and `omit audit` name each finding as `path:line  type [rule] reason`, `omit check` and the hazard sentinel in their own layouts. `--json` verdict findings carry `path` and `line`. No finding carries any text of its line any more: `omit check`, `omit audit --json` and the hazard sentinel used to print the line as written. The hazard sentinel counts the line within what the edit or command adds.
- **The remedy fits the finding.** A secret in a range or in an incoming commit no longer says "restage": it says to rewrite those commits, and names them for a merge.
- **A credential field copied from the same-named field of another object is not a secret.** `apiKey: input.apiKey,` and `password: cfg.password,` in code files no longer trip `unquoted-credential`: the value must be a member expression whose last segment is the field's own name. Bare identifiers, other dotted values, config files (YAML, `.env`), quoted literals and token-shaped segments are still flagged.

### Added

- **`.omit-allowlist`**: reviewed exceptions to the secret rules, one exact line each, in git-danger-hook's `PATH|SHA256|REASON` format. Exact path, exact trimmed-line hash, no globs, and a reason with at least one letter or digit. A change that leaves the file malformed is blocked; one that repairs a malformed committed file goes through, with no exception applied to it. Each suppression prints a note and is listed under `allowlisted` in `--json`. The committed allowlist judges a change (HEAD's for the pre-commit gate and `omit audit --session`, the base's for `--range` and `omit audit --base`), so an entry added alongside the line it covers does not count yet. Locally `git commit --amend` can fold an entry and its line into one commit; `--range` is where the separation holds.
- **`omit gate --merge`**, for the `pre-merge-commit` hook, and a `merge` key in the `--json` verdict: the other parents and how many incoming commits were scanned, or `null`.

### Fixed

- Git settings and attributes no longer decide what is scanned: a `textconv` or external diff driver, a `-diff` attribute, `diff.context` and `diff.renames` could hide an added line, move its line number or stop the gate.
- A local `git replace` or grafts file changes nothing omit reads. It could show the gate another commit, manifest or allowlist than the one a push sends.
- A file replaced by a symlink holding the same text no longer stops the gate.
- A commit that adds more than about 512 MB no longer crashes the gate: it is read file by file, which is slow (measured: 37 s for 560 MB of binaries). A single file whose change is larger than that, or that is itself over 1 GB, still blocks, and the message names it, but not when a merge only brings it along. What a deleted file held is no longer read, and neither is a whole file just to see whether it is still there.
- `GIT_DIFF_OPTS` in the environment no longer blocks a clean change.
- A key in a UTF-16 file is found, and so is a dependency added to a UTF-16 manifest, which Windows PowerShell 5 writes for `pip freeze > requirements.txt`.
- A line of many million characters, such as a large value after `secret:` or a long string on a line marked `omit-allow:`, no longer crashes the scan. One long token full of dots no longer stalls it.
- An `omit-allow:` marker no longer covers a line after it, or counts from inside a string, when a quoted string runs over a line break.
- `omit audit` reads every untracked file. One with a NUL byte was left out, and shown as clean with a key in it; a link to a folder, or a nested repository, stopped the audit. The Final Draft gate counts the same files and dependencies, and accepts a file count with or without the binary ones.
- `omit hook install` works in a linked worktree, accepts a shared script that has the line it asks for, does not mistake a gate in a comment or in printed text for an installed one, makes a hook executable when git would ignore it, writes nothing through a dead link, and installs nothing next to a `pre-merge-commit` that runs `pre-commit`, which gated a merge twice and blocked it.
- `rulesHash` covers the TLS rules.
- A commit with more than about 120,000 findings is reported instead of crashing the gate.
- File names are printed quoted when they hold a newline, a control character or a quote, so a name cannot forge a line in a CI log or a PR comment. In `omit audit --markdown` they are code, so `__tests__` is not bold and `@name` notifies nobody.
- `omit audit --fail-on` no longer tells you to rewrite commits for a key that is in none.
