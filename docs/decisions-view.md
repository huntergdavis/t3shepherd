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
- **Commit-only attribution.** The commit is resolved once and the tree is listed and read by that commit, never by the
  moving name `HEAD`. The page shows the full SHA the records were read at and says nothing about a branch: no branch name,
  and no "detached" or "unknown" label.
- **Git never fetches.** Lazy fetching is disabled (git 2.44 or newer), so an object missing from a partial clone makes the
  project's read fail closed ("could not be read") instead of reaching a remote; a damaged object does the same.
- **The project's own repository only.** The project folder (from T3) must itself be the top of a git repository; a
  project inside a larger repository, or not a repository, is reported and nothing is read.
- **A record is shown as its exact raw text**, in its original order, escaped and pre-wrapped: nothing in it is parsed,
  re-flowed or clipped, so an owner's answer keeps its line breaks, blank lines, tabs and indentation (a record is already
  bounded: a file over 64 KiB is not read). Only the heading and the first word of its `- State:` line are picked out, for
  the list header (title, date, file, state).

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
