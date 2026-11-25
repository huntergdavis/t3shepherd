# Decisions view (issue #76)

A read-only desk page, reached from the **Decisions** link beside Memory and Questions audit in the Projects panel
(`#decisions`). It lists the decision records that a project has **committed to its own git repository** under
`docs/decisions/`.

## What it reads

- **Committed records only.** Files are read from the project checkout's `HEAD` through git's object database
  (`ls-tree`, `cat-file`). Working-tree files are never read, so records that exist only on disk or are excluded with
  `.git/info/exclude` (every project today) are invisible, and an edit that is not committed does not change what is shown.
- **Regular, correctly named, small files only:** `docs/decisions/YYYY-MM-DD-slug.md`, mode 100644, at most 64 KiB each,
  newest 500 and at most 8 MiB in all; when a budget is reached the newest records that fit are shown and the page says it is
  truncated. Symlinks, executables, nested folders and oddly named files are skipped and counted, never followed.
- **One consistent snapshot, and no guessed branch.** The commit is resolved once (from the branch's own ref when `HEAD` is on a
  branch) and the tree is listed and read by that commit, never by the moving name `HEAD`. The page names a branch only when
  the same ref still resolves to the same commit after the read and `HEAD` is still on it; otherwise it says `branch: unknown`
  (or `detached HEAD`), always with the short SHA that was actually read.
- **Git never fetches.** Lazy fetching is disabled (git 2.44 or newer), so an object missing from a partial clone makes the
  project's read fail closed ("could not be read") instead of reaching a remote; a damaged object does the same.
- **The project's own repository only.** The project folder (from T3) must itself be the top of a git repository; a
  project inside a larger repository, or not a repository, is reported and nothing is read.
- A record is shown as its title, date, state (`active`, `superseded`, `withdrawn`, else `unspecified`) and its
  `- Label: value` fields (question, owner's verbatim answer, scope, source, ...), **whole and unclipped** (a record is
  already capped at 64 KiB), with their line breaks, blank lines and indentation as written (only the two-space list
  indent of a continuation line is removed; the page shows them pre-wrapped). Lines that are not part of a field are
  kept and shown as text, and a file that does not follow the shape is shown whole; nothing is dropped. Line endings are
  normalised to `\n`.

## Opt-in is explicit and is not this feature

A project is read **only** if the owner listed it in `decisions-optin.json` in the desk's data folder
(`DESK_DATA`, default `~/.local/share/t3shepard/desk/`):

```json
{"projects": [{"environmentId": "<T3 environment id>", "project": "<T3 project id>"}]}
```

- No file means nobody is opted in. A file that is not valid, or has a malformed entry, opts **nobody** in (it fails
  closed) and the page says so.
- Nothing is inferred from the repository (a committed `docs/decisions` folder does not opt a project in), there is no
  backfill, and the existing projects are not listed.
- Projects that are not opted in appear by **name only**. The Decisions read opens only opted-in projects' folders (a test
  spies on it). The desk's regular bootstrap, which every page performs and which this feature does not change, still records
  project names and measures workspace disk usage for all projects; that is unrelated to decision records.
- The desk never writes this file. Editing it is the owner's act.

## Kept separate

Writing decision records and the policy for committing them (who commits, with which review) are separate decisions
and are not part of this view. It has no control that writes a record, commits one or opts a project in.

## Access

The page's server read (`GET /desk/api/decisions`) requires the owner desk session, like Memory and the other desk
reads. It sends no filesystem paths to the browser, uses fixed read-only git subcommands with a scrubbed environment
(no ambient `GIT_DIR`, no user or system git config), and caps time and size.
