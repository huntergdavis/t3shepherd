# Decisions view (issue #76)

A read-only desk page, reached from the **Decisions** link beside Memory and Questions audit in the Projects panel
(`#decisions`). It lists the decision records that a project has **committed to its own git repository** under
`docs/decisions/`.

## What it reads

- **Committed records only.** Files are read from the project checkout's `HEAD` through git's object database
  (`ls-tree`, `cat-file`). Working-tree files are never read, so records that exist only on disk or are excluded with
  `.git/info/exclude` (every project today) are invisible, and an edit that is not committed does not change what is shown.
- **Regular, correctly named, small files only:** `docs/decisions/YYYY-MM-DD-slug.md`, mode 100644, at most 64 KiB, newest 500.
  Symlinks, executables, nested folders and oddly named files are skipped and counted, never followed.
- **The project's own repository only.** The project folder (from T3) must itself be the top of a git repository; a
  project inside a larger repository, or not a repository, is reported and nothing is read.
- A record is shown as its title, date, state (`active`, `superseded`, `withdrawn`, else `unspecified`) and its
  `- Label: value` fields (question, owner's verbatim answer, scope, source, ...). A file that does not follow the shape
  is shown as text, never dropped.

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
- Projects that are not opted in appear by **name only**; their folders are not touched.
- The desk never writes this file. Editing it is the owner's act.

## Kept separate

Writing decision records and the policy for committing them (who commits, with which review) are separate decisions
and are not part of this view. It has no control that writes a record, commits one or opts a project in.

## Access

The page's server read (`GET /desk/api/decisions`) requires the owner desk session, like Memory and the other desk
reads. It sends no filesystem paths to the browser, uses fixed read-only git subcommands with a scrubbed environment
(no ambient `GIT_DIR`, no user or system git config), and caps time and size.
