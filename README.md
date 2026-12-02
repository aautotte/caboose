<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.png">
    <img src="docs/images/logo.png" width="320" alt="Caboose Git Client logo: a red caboose with eyes riding the rails, surrounded by colorful Git branches">
  </picture>
</p>

<p align="center">A desktop Git client with a commit graph, built on the git you already have.</p>

![The commit graph, with branches on the left and uncommitted changes on the right](docs/images/graph.png)

Caboose runs **your installed git**, with your config, your SSH setup, your credential manager and your hooks.
Every command it runs is listed in the Git log view, ready to copy. There's no account and no subscription. It
works offline, and it doesn't phone home.

## What it does

### Repositories and tabs

- Open a folder, clone a URL or start a new repository. A clone can be shallow (recent history only) or check out
  only some folders (sparse checkout). The folder picker opens where you last picked a folder.
- Each repository opens in its own tab. The Repositories tab lists recent ones, with favourites and groups.
- Open the repository in your editor, terminal or file manager.
- Changes made outside the app (a commit, a new branch, a checkout in the terminal) show up when you come back to it.

### Commit graph

- Branches, tags, stashes and remotes, laid out in lanes, with the uncommitted changes on top.
- Focus on one branch, show only one commit's history, hide the branches and tags you don't care about, pin a
  branch to the left.
- Search the whole history by message, SHA or author.
- Filter it to the commits that change a file, a folder or a pattern, by an author, or both, with the lines
  joining what's left.
- Columns can be shown, hidden, reordered and resized, Graph and Branch / tag included. A wide graph scrolls
  sideways. The widths are saved per repository.
- Move with J / K, or Ctrl+Home / Ctrl+End.

### Staging and diffs

- Changed files as a flat list or a folder tree, in Not staged and Staged.
- Stage or unstage files, blocks or single lines, with the mouse or the keyboard. Discard them too, with undo.
- Clean up the working tree: remove untracked files, ignored ones, or everything back to the last commit, with
  undo.
- Inline or side by side, with as many lines around each change as you like, whitespace hidden or not, long lines
  wrapped or not, your code size and tab width.
- Find in the open file (Ctrl+F), with every match highlighted.
- Binary files, Git LFS files and submodule pointers each get a diff that says what changed.
- Ignore files from their menu, one or several at once: the file, its extension or its folder. For everyone
  (`.gitignore`) or on this computer only (`.git/info/exclude`).
- After a commit leaves nothing to commit, you're back on the commit list.

### Commits

- Summary and description, with your commit message template. Amend the last commit, sign commits, push after
  committing.
- Start from a recent message, add co-authors from the history, and wrap the description at 72 characters.
- Commit rules per repository: a summary length, Conventional Commits, an issue to mention. Warn, or hold back the
  commit until the message fits.
- Edit any commit's message, squash several into one (every message kept, ready to edit), move a commit up or down,
  revert, cherry-pick one or several, reset (soft, mixed or hard).
- Change who commits are by: reset the author to you, set another author, or add a co-author.
- Take changes out of any commit on the branch, a whole file, a block or a few lines: drop them, move them to a new
  commit right after it (to split a commit), or move them to your staged changes.
- Fix up older commits: amend the staged changes into any commit on the branch (your other changes stay put), or
  make `fixup!` commits and squash them in later. Caboose can find the commit your changes belong to.
- Git hooks run when history is rewritten, unless you tick Skip hooks.
- Copy or save commits as a patch (`git format-patch`), or your changes as a diff. Apply a patch, pasted or from a
  file, to your files, staged, or as commits with their authors. It's checked first, and undo takes it back.

### Branches and tags

- Create a branch from any commit, rename, check out, delete. Go back to the previous branch (Ctrl+Shift+B, like
  `git checkout -`) or a recent one from the branch name in the toolbar. Pick several branches or tags and push or delete
  them at once, on the remote too. The dialog says that undo only brings back the local side.
- Pull requests on GitHub, in the branches panel: checks, reviews and drafts, a `#12` on their branch in the graph,
  and a double-click to check one out, from a fork too. Create one from a branch's menu or right after a push: the
  title and description come from its commits, and the branch is pushed first if it needs to be. Signing in happens
  in the browser: no token to make.
- Merge or rebase by dragging one branch onto another. Merge with a merge commit every time (`--no-ff`), or squash
  a branch into one commit.
- Git Flow without installing anything: start and finish features, releases and hotfixes. Releases are tagged, and
  a finish that stops on conflicts carries on once they're resolved.
- Pull or fast-forward a branch without switching to it. Double-click a remote branch to fast-forward the local one
  and check it out, or reset it when it can't fast-forward.
- Reset a local branch to a remote branch from its menu.
- "/" in branch names becomes folders. Collapse or expand every folder or every section at once. Filter the list
  (Ctrl+Alt+F).
- Tags: create, delete, push to one remote or to all of them.

### Interactive rebase

- Keep, reword, edit, squash, fixup, drop or reorder, for a whole branch or only the commits you pick. Edit stops
  at a commit so you can change it, then continue.
- Branches stacked on the rewritten commits can move along (`--update-refs`).
- Move only a branch's own commits onto another branch (`--onto`).

### Conflicts

- A three-way merge tool: yours, the common ancestor and theirs side by side, scrolling together. Pick lines, edit
  the result and save.
- A paused merge, rebase or cherry-pick says what's left, with Continue and Abort.
- Open a conflict in your own merge tool instead, if you prefer.

### Sync

- Fetch, pull (fast-forward when possible, fast-forward only, or rebase), push, force push with lease.
- With several remotes, push the current branch or a tag to whichever one you pick.
- Set upstreams, add, rename and remove remotes, change their URLs (a separate push URL too), fetch just one.
- Fetch in the background, every 1 to 60 minutes, without ever asking for a password.
- When your changes are in a pull's way, stash or discard them from the same dialog.
- Long operations show git's own progress: the percentage and the count, for example 45% (58234/129384).
- Open the repository, a branch or a commit on GitHub, GitLab, Bitbucket or Azure DevOps, start a pull request for a
  branch, or copy a link to it.

### Stashes

- Stash your changes (new files too, if you want), only the staged ones, or some files; keep the staged changes in
  the folder if you like. Apply, pop, rename, delete one or several, or make a branch from a stash.
- Stash one hunk or a few lines of a file. The stash holds only what you picked, some files included, and pop puts
  it back even when the file has other changes since.

### Bisect

- Find the commit that broke something: mark commits good, bad or skipped by hand, or let a test command decide.

### Submodules

- List them, set them up (shallow, nested ones too), and pick a mode for each: Follow keeps it at the commit the
  branch expects, Manual moves it only when you ask, and Working in it never moves it while it has unpushed work.
- A pointer change says what it means: the commits it moves by, or a warning when it moves back.
- Add a submodule, change its URL, or remove it from the repository.
- Checks before pushing, and can push submodules first.

### Worktrees

- List, open, create (also from a branch's menu), remove, lock and unlock them, and forget the ones whose folders
  are gone.

### Git LFS

- A badge on LFS files, and a diff that says how the file changed.
- Track or stop tracking a file, or all files with its extension, from the file's menu. Says when LFS isn't
  installed or turned on, and turns it on for you.

### Undo

- Most actions can be undone (Ctrl+Z) and redone (Ctrl+Y), even after a restart. Caboose refuses safely if the
  repository changed in between.

### History and blame

- The history of a file, blame for the current version or at any commit, and back and forth between the two.
- Compare any two branches or commits: the files that differ with their diffs, and the commits only one side has.
  "Since they split" shows only what one side did, as a pull request does. A branch compares with its upstream too.
- The reflog: everywhere HEAD has been, with the commits no branch leads to any more marked, ready to bring back
  with a branch, a reset or a cherry-pick.

### Profiles

- Separate tabs, settings and identity for work and personal projects: name, email, signing key and the SSH key
  used to fetch and push. Caboose can create an SSH key, add it to ssh-agent, open your host's page for it, and
  test that the host accepts it.
- Repository settings can override your global ones (signing, for example).

### Everything else

- A Git activity log with every command Caboose ran and its output, ready to copy.
- A command palette (Ctrl+P) and keyboard shortcuts for most things (Ctrl+/ lists them). Change any shortcut in
  Settings.
- Your own git commands, with questions, on the menus of the commit, branch or file they run on and in the
  palette.
- Light and dark themes, or follow the system.
- Side panels collapse to thin rails (Ctrl+J, Ctrl+K) and remember it.
- Your own editor, terminal, diff tool and merge tool.
- Falls back to software rendering when graphics acceleration doesn't work.

![A diff with block and line staging](docs/images/diff.png)

![The merge tool, with yours, the common ancestor and theirs side by side](docs/images/merge.png)

## User guide

How to do each of these, step by step, is in the [user guide](docs/README.md): getting started, the graph, staging,
branches, syncing, rewriting history, conflicts, bisect, submodules, worktrees, Git LFS, undo, settings,
keyboard shortcuts and your own commands.

## Requirements

- **Git 2.30 or newer** on your `PATH` (tested with 2.47).
- **Node.js 24** to build it (`.nvmrc` has the version; `nvm use` picks it up).
- Windows, macOS or Linux. Day-to-day development happens on Windows; please report anything that breaks elsewhere.

## Run it from source

```bash
git clone https://github.com/aautotte/caboose.git
cd caboose
nvm use          # or install Node 24 another way
npm ci
npm run dev
```

## Build your own launcher

No prebuilt binaries are published. You build your own copy:

```bash
npm ci
npm run dist
```

That builds for the system you're on, into `dist/`:

| system | what you get |
| --- | --- |
| Windows | `Caboose-Setup-<version>.exe` (installer: Start menu entry, uninstaller, no admin rights needed) and `Caboose-<version>-portable.exe` (one file, no install) |
| macOS | a `.dmg` (build it on a Mac) |
| Linux | an `.AppImage` (build it on Linux) |

Your build isn't code-signed, so the first launch shows a warning:

- **Windows:** "Windows protected your PC". Click **More info**, then **Run anyway**.
- **macOS:** right-click the app, choose **Open**, then **Open** again.

Settings, profiles and the repository list live in your user data folder (for example `%APPDATA%\Caboose`). They
survive reinstalls, and a newer build picks them up. Git still has to be installed, since Caboose uses yours.

## Tests

```bash
npm run typecheck
npm run e2e         # builds, then runs the Playwright end-to-end suite against throwaway repositories
```

The end-to-end tests launch the real app against repositories they create under `.seed/`, with their own home
folder and git config, so they never touch yours. A full run takes about twenty minutes.

## Project layout

```
src/main/        Electron main process: git runner, repository operations, undo, IPC, settings (SQLite)
src/preload/     the bridge the window uses to call the main process
src/renderer/    the React app: screens, store, design primitives
src/shared/      types and the IPC contract shared by both sides
design/          design tokens (colour roles, type, spacing) for dark and light
scripts/         seed repositories, screenshots, token and icon generators, contrast check
tests/e2e/       Playwright end-to-end tests
resources/       the app icon (SVG masters and generated PNG / ICO)
```

## Troubleshooting

See [Troubleshooting](docs/troubleshooting.md) in the user guide, including what to do when `npm run dev` stops
with "Error: Electron uninstall".

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). For security problems, see
[SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

[MIT](LICENSE). Use it, change it, share it.
