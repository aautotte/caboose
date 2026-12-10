# AGENTS.md

Caboose is a desktop Git client (Electron + React + TypeScript) for Windows, macOS and Linux. It drives the user's
installed `git` (their config, SSH, credential helper and hooks) rather than a bundled library, and draws a commit
graph on top. App data lives in SQLite through `node:sqlite`. Day-to-day development happens on Windows.

## Commands

Requirements: Node 24 (`.nvmrc`) and Git 2.30 or newer.

```bash
nvm use
npm ci
npm run dev            # electron-vite dev server with hot reload
npm run build          # compile main, preload and renderer into out/
npm run typecheck      # tsc: main/preload/shared, renderer, tests (tsconfig.test.json), scripts (tsconfig.scripts.json)
npm run contrast       # every token text/background pair must pass WCAG AA
npm run e2e            # build, then the whole Playwright suite (~20-25 min, one worker)
npm run build && npx playwright test tests/e2e/<file>.spec.ts   # one spec; needs a fresh out/
npm run seed           # recreate the demo repos in .seed/ (the e2e harness also does this)
npm run tokens         # regenerate CSS from design/tokens.json + tokens.light.json
npm run icons          # regenerate PNG/ICO/ICNS from resources/*.svg
npm run dist           # electron-builder for the current OS only, into dist/
```

`npm run dist` makes, on Windows, an NSIS installer and a portable `.exe`; on macOS a `.dmg`; on Linux an `.AppImage`.
It can't cross-build: each one has to be built on its own OS. Nothing is code-signed.

`npm run lint` (`biome check`) checks lint rules and formatting; `npm run format` fixes the formatting. Several
recommended rules are off on purpose (see `biome.json`); don't turn them back on in passing.

CI (`.github/workflows/ci.yml`):
- `typecheck`, `lint` and `contrast` run once, on Ubuntu.
- The e2e suite runs in four shards per OS. Pull requests run Windows and Linux; pushes to `main`, the nightly run
  and manual runs add macOS (GitHub has few macOS runners). Linux runs under `xvfb-run`.
- The `main` ruleset requires the `test` job, which passes only when every other job passed.

## Architecture

- **`src/main/`**: the Electron main process. `index.ts` creates the window and registers IPC. The rest is git, undo
  (`undo.ts`), settings (`settings.ts`), the repo watcher (`watch.ts`), credential prompts (`askpass.ts`), and
  SQLite with numbered migrations in `db/` (`00N_*.sql`, listed in order in `db/index.ts`).
- **`src/preload/index.ts`**: the only bridge. It exposes `window.gc` with `platform`, `invoke(channel, input)` and
  `on(event, cb)` for a fixed set of events.
- **`src/renderer/src/`**: the React app, with zustand state in `store.ts`, user actions in `actions.ts` and UI
  primitives in `ui/`. The `@/` alias points here.
- **`src/shared/`**: `api.ts` is the IPC contract (each channel's `in` and `out` types) and `types.ts` holds the
  shared types.

### IPC

- Adding a channel takes three steps:
  1. Add its types to `src/shared/api.ts`.
  2. Add `handle('<area>.<verb>', zodSchema, fn)` in `src/main/ipc/index.ts`, with the zod schemas defined inline in
     that file.
  3. Call it from the renderer with `call(channel, input)` from `src/renderer/src/lib/api.ts`.
- Each handler checks the sender, validates its input with zod, and returns a `Result` (`{ ok, value }` or
  `{ ok: false, error }`).
- Throw `GcFail` or `invalid()` from `src/main/errors.ts` for errors the user should see.

### Git

- Every git call goes through `GitRunner` (`src/main/git/runner.ts`). It takes an argument array (never a shell
  string), queues writes per repository, and logs each command to the activity log.
- New operations go in `RepoOps` (`src/main/git/ops.ts`):
  - `git()` reads, `tryGit()` returns null on failure, and `mut()` changes the repo.
  - Wrap user-supplied paths in `lit()` (`:(literal)` pathspec).
- Git Flow lives in `git/flow.ts`, output parsing in `git/parse.ts` and patches in `git/patch.ts`.
- An action that rewrites history or discards work should be undoable through `src/main/undo.ts`.

## Conventions

- TypeScript is strict. Biome formats the code: 2-space indentation, single quotes, no semicolons, 140 columns.
- Comments explain why. Use `/** */` on exported helpers.
- UI never uses raw colours or pixel values; it uses token classes (`bg-surface`, `text-muted`) or `var(--gc-…)`.
  A new value goes in `design/tokens.json` and `tokens.light.json`, followed by `npm run tokens` and then
  `npm run contrast`.
- Every control has an accessible label and works from the keyboard. The e2e suite runs axe on each screen.
- UI text uses plain words and git's own terms. Errors and destructive actions stay calm and specific.
- Commit subjects are one plain sentence describing the effect, such as "Keep commit message lines that start with
  #". There's no type prefix. GitHub allows rebase merges only, and each PR holds one change.

## Before calling a change done

- Run `npm run typecheck` and `npm run lint`.
- Add or update an e2e test in `tests/e2e/` that selects by role and label, not by CSS class.
- A bug fix starts with a test that fails without the fix.
- Run the spec files you touched (after `npm run build`). CI runs the full suite.
- Tests use `tests/e2e/harness.ts` (`launch`, `makeRepo`, `invoke`, `h.git`). It isolates HOME, the git config and
  app data under `.seed/`, and `h.expectClean()` fails a test on any console or main-process error.

## Boundaries

- Don't edit by hand:
  - `out/` and `dist/` (build output).
  - `src/renderer/src/styles/tokens.css` and `tailwind.theme.css`, which are generated by `npm run tokens`.
  - The PNG, ICO and ICNS files in `resources/`, which are generated by `npm run icons`.
  - `.seed/`, which holds test data.
- Don't change an existing migration in `src/main/db/`; add the next numbered file instead.
- Leave the `build` section of `package.json` (electron-builder) and `.github/` alone unless the task is about them.
- Keep the window's security as it is in `src/main/index.ts`:
  - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
  - Navigation is blocked, and only `http(s)` links open, in the system browser.
  - IPC accepts only the app's own frame (`isTrustedSender`).
  - The CSP in `src/renderer/index.html` is `script-src 'self'`.
- Never store or log credentials:
  - Askpass answers go straight back to git.
  - The GitHub token is kept only through `safeStorage`.
  - See `SECURITY.md`.

## Cross-platform

- `.gitattributes` forces LF on checkout (`eol=lf`), so generated files match what is committed.
- Paths:
  - Compare them with `samePath()` (`git/ops.ts`), which is case-insensitive on Windows.
  - Spawn with `windowsHide: true`.
  - Cancelling a run kills the whole process tree with `taskkill /T` on Windows.
- Askpass uses a named pipe on Windows and a Unix socket elsewhere, and sets `SSH_ASKPASS` only off Windows.
- Git runs with `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0` and `GIT_EDITOR=true`, so parsers can rely on English output
  and git never waits on a terminal.
- On Linux the app watches only git's own folders (`src/main/watch.ts`), so edits to working files show when the
  window gets focus back. After a test writes a file itself, call `seeEdits(page)` (`openWip` already does).
- In tests, multi-select clicks use `modifiers: ['ControlOrMeta']`, because on a Mac Ctrl-click is a right-click.
