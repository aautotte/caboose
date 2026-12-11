import { isUtf8 } from 'node:buffer'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  AuthorChange,
  Blame,
  CommitDetails,
  CommitSignature,
  Comparison,
  FileHistoryEntry,
  RebasePreview,
  RebaseRow,
  ConflictForecast,
  RebaseStep,
  RefViewState,
  Remote,
  ResetMode,
  CommitRow,
  ConflictFile,
  ConflictWhy,
  MergeAgain,
  MergeAgainHow,
  DiffSource,
  FileDiff,
  ImageDiff,
  ImageSide,
  GraphFilter,
  PatchPreview,
  PatchSource,
  PatchTarget,
  GraphPage,
  LfsState,
  Submodule,
  SubmoduleMode,
  SubmoduleChange,
  OperationState,
  CleanPreview,
  OpResult,
  PullDraft,
  PullMode,
  ReflogEntry,
  Refs,
  Status,
  BisectState,
  Worktree
} from '../../shared/types'
import { IMAGE_TYPES } from '../../shared/types'
import { GcFail, invalid } from '../errors'
import type { GitRunner, RunOptions, RunResult } from './runner'
import { buildPartialPatch } from './patch'
import { HOST_NAMES, webRepo, webUrl, type HostKind, type WebTarget } from './hosting'
import { githubRepo } from '../github'
import {
  HISTORY_FORMAT,
  LOG_FORMAT,
  RS,
  REF_FORMAT,
  STASH_FORMAT,
  US,
  parseCoAuthors,
  parseBlame,
  parseDiff,
  parseFileHistory,
  parseLog,
  parseNameStatus,
  parseCheckouts,
  parseMailbox,
  parseRefs,
  parseStashes,
  parseStatus,
  parseWorktrees,
  submodulePointers
} from './parse'

/** Same folder? Windows paths ignore case and slash direction. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b)
}

export interface RepoCtx {
  id: string
  path: string
}

/** A step of a rebase the app builds itself: `exec` runs shell commands right after the commit is picked. */
type Step = RebaseStep & { exec?: string[] }

/** One argument for git's shell (sh) in a rebase exec line, single-quoted; backslashes in paths become slashes. */
const shq = (p: string): string => "'" + p.split('\\').join('/').split("'").join("'\\''") + "'"
/** "Name <email>", as git's --author and a Co-authored-by trailer want it. */
const PERSON = /^[^<>\n]+ <[^<>\s]+>$/

/** An image larger than this shows its size only: base64 through IPC, it would hold the window up. */
const MAX_IMAGE_BYTES = 20_000_000
const MAX_DIFF_BYTES = 1_000_000
const MAX_DIFF_LINES = 20_000
/** --unified for a diff: the whole file, or `context` lines around each change (git's own default when unset). */
const unified = (full: boolean | undefined, context: number | undefined): string[] =>
  full ? ['--unified=1000000'] : context === undefined ? [] : [`--unified=${context}`]
const MAX_PATCH_BYTES = 50_000_000
/**
 * A path from a diff header as git wrote it: in double quotes, C-style, when it has a tab, a quote or a backslash (or,
 * without core.quotePath=false, any character outside ASCII, as octal bytes).
 */
export function unquotePath(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s
  const bytes: number[] = []
  const named: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  // Whole characters (an emoji is two UTF-16 units), escapes as the bytes they stand for.
  const body = Array.from(s.slice(1, -1))
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const octal = body.slice(i + 1, i + 4).join('')
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8))
      i += 3
    } else {
      const next = body[i + 1] ?? ''
      bytes.push(...(next in named ? [named[next]] : Buffer.from(next, 'utf8')))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}
/**
 * A path as git should take it: as it is. git reads `[`, `*` and `?` in a path as a pattern, so a file named
 * `app/[id]/page.tsx` also matched `app/i/page.tsx`: its diff showed the other file's changes, and a discard saved
 * both, so undoing it failed. (Not through GIT_LITERAL_PATHSPECS: hooks would inherit it.)
 */
const lit = (path: string): string => `:(literal)${path}`
/** How long a command that rewrites the working tree (a switch, a hard reset) may take: far jumps in big repositories. */
export const SWITCH_TIMEOUT_MS = 30 * 60_000
/** git's empty tree: what "all changes" are diffed against before the first commit. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** git apply's or git am's complaint, without the noise: which file, and why. */
function patchProblem(out: string): string {
  const own = /^error: (.+): does not match index$/m.exec(out)
  if (own) return `${own[1]} has changes of its own. Commit or stash them first.`
  const lines = out
    .split(/\r?\n/)
    .map((l) => l.replace(/^(error|fatal): /, '').trim())
    .filter(
      (l) =>
        l &&
        !/^(hint:|Patch failed at|Use 'git am|When you have resolved|If you prefer|To restore the original|The copy of the patch)/.test(l)
    )
  return lines.length ? `It doesn’t apply: ${lines.slice(0, 2).join('. ')}.`.replace(/\.\./g, '.') : 'It doesn’t apply here.'
}

/** Where undo safety refs live. Refs from before the renames (refs/mergatroid/, refs/gitclone/) are still hidden and pruned. */
export const UNDO_REFS = 'refs/caboose/undo/'
const OWN_REFS = ['refs/caboose/', 'refs/mergatroid/', 'refs/gitclone/']
const EXCLUDE_OWN = OWN_REFS.map((r) => `--exclude=${r}*`)
/**
 * What the graph and the search show: branches, remote branches and tags, as the sidebar lists them. Other refs (a
 * tool's checkpoints such as refs/cline/, notes, the stash, our own undo refs) don't bring commits in. A remote's HEAD
 * is only an alias for one of its branches. HEAD itself is added when it points at a commit, for a detached HEAD.
 */
const SHOWN = ['--branches', '--exclude=*/HEAD', '--remotes', '--tags']

/** The author filter's map of the history, per repository: rebuilt when a branch moves or the filter changes. */
const nearestCache = new Map<string, { key: string; nearest: Map<string, string[]> }>()

/**
 * The branches being read right now, per repository: a full refresh asks twice at once (the list, and the graph for
 * its tips), and both get the one answer. Never across one of our own changes: a read started before it is stale.
 */
const refsReading = new Map<string, { writes: number; refs: Promise<Refs> }>()

/** Git operations for one repository. Mutating calls go through the runner's per-repo queue. */
/** What one of your commands may print before the rest is left out. */
const CUSTOM_OUTPUT = 1024 * 1024

export class RepoOps {
  private gitDir: string | null = null

  constructor(
    private runner: GitRunner,
    public repo: RepoCtx
  ) {}

  git(args: string[], opts: Partial<RunOptions> = {}): Promise<string> {
    return this.runner.run({ cwd: this.repo.path, repoId: this.repo.id, args, ...opts }).then((r) => r.stdout)
  }

  /** Like git() but returns null instead of throwing on a non-zero exit. */
  async tryGit(args: string[], opts: Partial<RunOptions> = {}): Promise<string | null> {
    try {
      return await this.git(args, opts)
    } catch {
      return null
    }
  }

  mut(args: string[], opts: Partial<RunOptions> = {}): Promise<string> {
    return this.git(args, { mutating: true, ...opts })
  }

  /** Runs git and hands back its output and exit code whatever they are, for reading git's own messages. */
  private raw(args: string[], opts: Partial<RunOptions> = {}): Promise<RunResult> {
    return this.runner.run({
      cwd: this.repo.path,
      repoId: this.repo.id,
      args,
      okCodes: Array.from({ length: 128 }, (_, i) => i + 1),
      ...opts
    })
  }

  // ---------- validation ----------

  /** A path from the renderer must stay inside the repo. Returns it repo-relative with forward slashes. */
  safePath(p: string): string {
    if (!p || p.includes('\0')) throw invalid('Empty file path.')
    const abs = resolve(this.repo.path, p)
    const rel = relative(this.repo.path, abs)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw invalid(`Path is outside the repository: ${p}`)
    return rel.split('\\').join('/')
  }

  safePaths(paths: string[]): string[] {
    if (paths.length === 0) throw invalid('No files selected.')
    return paths.map((p) => this.safePath(p))
  }

  /** Branch, tag or commit-ish. Blocks option injection like "--upload-pack=...". */
  safeRev(rev: string): string {
    if (!rev || rev.startsWith('-') || /[\s\0~^:?*[\\]|\.\.|@\{/.test(rev)) throw invalid(`Not a valid reference: ${rev}`)
    return rev
  }

  async safeBranchName(name: string): Promise<string> {
    if (!name || name.startsWith('-')) throw invalid('Branch names can’t start with “-”.')
    const ok = await this.tryGit(['check-ref-format', '--branch', name])
    if (ok === null) throw invalid(`“${name}” isn’t a valid branch name. Avoid spaces, “..”, “~”, “^”, “:” and a trailing “/” or “.lock”.`)
    return name
  }

  // ---------- reads ----------

  async absGitDir(): Promise<string> {
    if (!this.gitDir) this.gitDir = (await this.git(['rev-parse', '--absolute-git-dir'])).trim()
    return this.gitDir
  }

  async lfsState(): Promise<LfsState> {
    const listed = (await this.tryGit(['ls-files', '-z', '--', ':(glob)**/.gitattributes'])) ?? ''
    const uses = listed
      .split('\0')
      .filter(Boolean)
      .some((f) => {
        try {
          return /\sfilter=lfs(\s|$)/m.test(readFileSync(join(this.repo.path, f), 'utf8'))
        } catch {
          return false // listed but deleted from the working copy
        }
      })
    // Asked even where LFS isn't used yet: the file menus offer to start tracking with it.
    const installed = (await this.tryGit(['lfs', 'version'], { plain: true })) !== null
    const on =
      installed &&
      (!!(await this.tryGit(['config', '--get', 'filter.lfs.process']))?.trim() ||
        !!(await this.tryGit(['config', '--get', 'filter.lfs.clean']))?.trim())
    return { uses, installed, on, patterns: this.lfsPatterns() }
  }

  /** The first field of each root .gitattributes line that sends files through LFS. */
  private lfsPatterns(): string[] {
    let text = ''
    try {
      text = readFileSync(join(this.repo.path, '.gitattributes'), 'utf8')
    } catch {
      return []
    }
    return text
      .split(/\r?\n/)
      .filter((l) => !l.trimStart().startsWith('#') && /\sfilter=lfs(\s|$)/.test(l))
      .map((l) => l.trim().split(/\s+/)[0])
  }

  /** `git lfs track`: a glob, or with `exact` one file by its name (git-lfs escapes it). Writes the root .gitattributes. */
  async lfsTrack(pattern: string, exact: boolean): Promise<void> {
    await this.mut(['lfs', 'track', ...(exact ? ['--filename'] : []), '--', this.safeLfsPattern(pattern)])
  }

  /**
   * Takes the rule out of the root .gitattributes by hand: `git lfs untrack` can't remove the escaped rules its own
   * `--filename` writes (a space becomes [[:space:]]). Other lines and the file's line endings stay as they were.
   */
  async lfsUntrack(pattern: string): Promise<void> {
    const file = join(this.repo.path, '.gitattributes')
    const text = readFileSync(file, 'utf8')
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    const lines = text.split(/\r?\n/)
    const kept = lines.filter((l) => !(l.trim().split(/\s+/)[0] === pattern && /\sfilter=lfs(\s|$)/.test(l)))
    if (kept.length === lines.length) throw invalid(`.gitattributes has no Git LFS rule “${pattern}”.`)
    writeFileSync(file, kept.join(eol))
  }

  private safeLfsPattern(p: string): string {
    if (!p || p.startsWith('-') || /[\0\r\n]/.test(p)) throw invalid(`Not a pattern Git LFS can track: ${p}`)
    return p
  }

  /**
   * The paths .gitattributes sends through Git LFS: the working copy's attributes, or a commit's (`source`).
   * Plain git reads the attributes, so this works whether or not git-lfs is installed.
   */
  async lfsPaths(paths: string[], source?: string): Promise<Set<string>> {
    const found = new Set<string>()
    if (!paths.length) return found
    const out = await this.tryGit(['check-attr', '-z', '--stdin', ...(source ? [`--source=${this.safeRev(source)}`] : []), 'filter'], {
      stdin: paths.join('\0') + '\0'
    })
    // -z: path NUL attribute NUL value NUL, for each path.
    const parts = (out ?? '').split('\0')
    for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] === 'lfs') found.add(parts[i])
    return found
  }

  /** `git lfs install` (git's global config, and this repository's hooks), then the large files' content in place of their pointers. */
  async lfsTurnOn(opId: string, onProgress: RunOptions['onProgress']): Promise<void> {
    await this.mut(['lfs', 'install'], { opId })
    await this.mut(['lfs', 'pull'], { opId, onProgress, timeoutMs: 600_000 })
  }

  // ---------- submodules ----------

  /** `git config -z --get-regexp` output as [section.subsection, variable, value]; a submodule's name can hold dots. */
  private async configEntries(args: string[], pattern: string): Promise<Array<{ sub: string; key: string; value: string }>> {
    const out = (await this.tryGit(['config', '-z', ...args, '--get-regexp', pattern])) ?? ''
    return out
      .split('\0')
      .filter(Boolean)
      .map((e) => {
        const nl = e.indexOf('\n')
        const full = nl < 0 ? e : e.slice(0, nl)
        const first = full.indexOf('.')
        const last = full.lastIndexOf('.')
        return { sub: full.slice(first + 1, last), key: full.slice(last + 1), value: nl < 0 ? '' : e.slice(nl + 1) }
      })
  }

  /** Whether the index has any submodule, without reading anything else. */
  async hasSubmodules(): Promise<boolean> {
    return (await this.git(['ls-files', '-z', '-s'])).split('\0').some((e) => e.startsWith('160000 '))
  }

  /**
   * The submodules of the checked-out commit: .gitmodules as staged (else the file), the pointers in the index, this
   * repository's own config, and for each one that's set up, the commit and branch it's on. A few git calls in all,
   * plus one per submodule that's set up.
   */
  async submodules(): Promise<Submodule[]> {
    const links = new Map<string, string>()
    for (const e of (await this.git(['ls-files', '-z', '-s'])).split('\0'))
      if (e.startsWith('160000 ')) links.set(e.slice(e.indexOf('\t') + 1), e.split(' ')[1])
    if (!links.size) return []
    const staged = await this.tryGit(['cat-file', '-e', ':.gitmodules'])
    const declared = await this.configEntries(
      staged !== null ? ['--blob', ':.gitmodules'] : ['--file', join(this.repo.path, '.gitmodules')],
      '^submodule\\.'
    )
    const local = await this.configEntries(['--local'], '^caboose-submodule\\.')
    const byName = new Map<string, { path?: string; url?: string }>()
    for (const d of declared) {
      const s = byName.get(d.sub) ?? {}
      if (d.key === 'path') s.path = d.value
      if (d.key === 'url') s.url = d.value
      byName.set(d.sub, s)
    }
    const nameOf = new Map([...byName].filter(([, s]) => s.path).map(([name, s]) => [s.path!, name]))
    const modes = new Map(local.filter((e) => e.key === 'mode').map((e) => [e.sub, e.value]))
    return Promise.all(
      [...links]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(async ([path, expected]): Promise<Submodule> => {
          const name = nameOf.get(path) ?? path
          const setUp = existsSync(join(this.repo.path, path, '.git'))
          const head = setUp ? (await this.tryGit(['-C', path, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']))?.split('\n') : undefined
          const mode = modes.get(name)
          return {
            name,
            path,
            url: byName.get(name)?.url ?? null,
            expected,
            setUp: !!head?.[0],
            current: head?.[0] || null,
            branch: head?.[1] && head[1] !== 'HEAD' ? head[1] : null,
            mode: mode === 'follow' || mode === 'manual' || mode === 'working' ? mode : null
          }
        })
    )
  }

  /**
   * Sets up submodules (all of them, or these paths) at the commits the repository expects. One submodule failing
   * doesn't stop the others; git reports them at the end.
   */
  async submoduleSetup(
    paths: string[] | 'all',
    o: { shallow: boolean; nested: boolean; jobs: number },
    opId: string,
    onProgress: RunOptions['onProgress']
  ): Promise<void> {
    // Not queued: it can take minutes, and it only writes inside the submodules' folders, .git/modules and .git/config.
    await this.git(
      [
        'submodule',
        'update',
        '--init',
        '--progress',
        `--jobs=${o.jobs}`,
        ...(o.nested ? ['--recursive'] : []),
        ...(o.shallow ? ['--depth=1'] : []),
        '--',
        ...(paths === 'all' ? [] : this.safePaths(paths))
      ],
      { opId, onProgress, timeoutMs: 3_600_000 }
    )
  }

  /** Refuses when a submodule has changes inside, so updating or removing it can't lose work. */
  private async submodulesClean(paths: string[]): Promise<void> {
    for (const p of paths) {
      if (!existsSync(join(this.repo.path, p, '.git'))) continue
      const out = await this.git(['-C', p, 'status', '--porcelain', '--ignore-submodules=none'])
      if (out.trim()) throw invalid(`${p} has changes inside. Commit or discard them there first.`)
    }
  }

  /** Moves set-up submodules to the commits the repository expects. */
  async submoduleUpdate(
    paths: string[],
    o: { nested: boolean; jobs: number },
    opId: string,
    onProgress: RunOptions['onProgress']
  ): Promise<void> {
    const safe = this.safePaths(paths)
    await this.submodulesClean(safe)
    await this.git(['submodule', 'update', '--progress', `--jobs=${o.jobs}`, ...(o.nested ? ['--recursive'] : []), '--', ...safe], {
      opId,
      onProgress,
      timeoutMs: 3_600_000
    })
  }

  /** Empties submodules' folders (git keeps their data under .git/modules, so setting them up again is quick). */
  async submoduleRemove(paths: string[]): Promise<void> {
    const safe = this.safePaths(paths)
    await this.submodulesClean(safe)
    await this.mut(['submodule', 'deinit', '--', ...safe])
  }

  private safeUrl(url: string): string {
    const u = url.trim()
    if (!u || u.startsWith('-') || /[\s\0]/.test(u)) throw invalid('That doesn’t look like a repository URL or path.')
    return u
  }

  private async knownSubmodule(path: string): Promise<Submodule> {
    const p = this.safePath(path)
    const m = (await this.submodules()).find((s) => s.path === p)
    if (!m) throw invalid(`${p} isn’t a submodule of this repository.`)
    return m
  }

  /**
   * git submodule add: clones `url` into `path` and stages it with .gitmodules. Git keeps a removed submodule's
   * history under .git/modules, and won't clone over it: then the new one gets a name of its own (path-2, …).
   */
  async submoduleAdd(
    input: { url: string; path: string; branch?: string },
    opId: string,
    onProgress: RunOptions['onProgress']
  ): Promise<string> {
    const url = this.safeUrl(input.url)
    const path = this.safePath(input.path)
    if (input.branch) await this.safeBranchName(input.branch)
    const modules = join(resolve(this.repo.path, (await this.git(['rev-parse', '--git-common-dir'])).trim()), 'modules')
    const staged = await this.tryGit(['cat-file', '-e', ':.gitmodules'])
    const declared = new Set(
      (
        await this.configEntries(
          staged !== null ? ['--blob', ':.gitmodules'] : ['--file', join(this.repo.path, '.gitmodules')],
          '^submodule\\..*\\.path$'
        )
      ).map((e) => e.sub)
    )
    let name = path
    for (let i = 2; existsSync(join(modules, name)) || declared.has(name); i++) name = `${path}-${i}`
    await this.mut(
      [
        'submodule',
        'add',
        '--progress',
        ...(name !== path ? ['--name', name] : []),
        ...(input.branch ? ['-b', input.branch] : []),
        '--',
        url,
        path
      ],
      {
        opId,
        onProgress,
        timeoutMs: 3_600_000
      }
    )
    return path
  }

  /** Points a submodule at another URL: .gitmodules (staged, to commit) and, where it's set up, its own remote. */
  async submoduleSetUrl(path: string, url: string): Promise<void> {
    const m = await this.knownSubmodule(path)
    const u = this.safeUrl(url)
    await this.mut(['submodule', 'set-url', '--', m.path, u])
    await this.mut(['add', '--', '.gitmodules'])
  }

  /**
   * Takes a submodule out of the repository: its pointer and its .gitmodules entry (both staged, to commit), its
   * folder, and its settings here. Its history stays under .git/modules, which older commits still need.
   */
  async submoduleDelete(path: string): Promise<void> {
    const m = await this.knownSubmodule(path)
    await this.submodulesClean([m.path])
    // git rm and deinit refuse while .gitmodules has unstaged changes; they'd be committed with the removal anyway.
    if (existsSync(join(this.repo.path, '.gitmodules'))) await this.mut(['add', '--', '.gitmodules'])
    if (m.setUp) await this.mut(['submodule', 'deinit', '--', m.path])
    await this.mut(['rm', '-q', '--', m.path])
    if (!/[\0\r\n"\\]/.test(m.name)) {
      await this.tryGit(['config', '--local', '--remove-section', `submodule.${m.name}`])
      await this.tryGit(['config', '--local', '--remove-section', `caboose-submodule.${m.name}`])
    }
    // The last one gone: an empty .gitmodules goes too (-f: git rm just staged it, and it's empty).
    const gm = join(this.repo.path, '.gitmodules')
    if (existsSync(gm) && !readFileSync(gm, 'utf8').trim()) await this.mut(['rm', '-q', '-f', '--', '.gitmodules'])
  }

  /** Submodule pointers that differ between two commits: moved, only in `to` (added), or only in `from` (removed). */
  private async pointerChanges(from: string, to: string): Promise<Array<{ path: string; from: string | null; to: string | null }>> {
    const out =
      (await this.tryGit([
        'diff',
        '--raw',
        '--no-abbrev',
        '-z',
        '--no-renames',
        '--ignore-submodules=none',
        this.safeRev(from),
        this.safeRev(to)
      ])) ?? ''
    const parts = out.split('\0')
    const found: Array<{ path: string; from: string | null; to: string | null }> = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [srcMode, dstMode, src, dst] = parts[i].slice(1).split(' ')
      if (srcMode !== '160000' && dstMode !== '160000') continue
      found.push({ path: parts[i + 1], from: srcMode === '160000' ? src : null, to: dstMode === '160000' ? dst : null })
    }
    return found
  }

  /** Names (and modes) of submodules as a commit's .gitmodules has them. */
  private async namesAt(rev: string): Promise<Map<string, string>> {
    const declared = await this.configEntries(['--blob', `${this.safeRev(rev)}:.gitmodules`], '^submodule\\..*\\.path$')
    return new Map(declared.map((d) => [d.value, d.sub]))
  }

  private async dirty(path: string): Promise<boolean> {
    return !!(await this.tryGit(['-C', path, 'status', '--porcelain', '--ignore-submodules=none']))?.trim()
  }

  /**
   * After HEAD moved from one commit to another (checkout, pull, merge, rebase, reset, undo, or a terminal), brings
   * along only the submodules whose pointer changed, and only where it's safe:
   * - set up and exactly at the old pointer (in step before): Follow updates it; Working in it only when it's not on
   *   a branch; Manual never. With changes inside it's left alone. One the user moved elsewhere is left alone too.
   * - only in the new commit: set up again from git's own copy under .git/modules, if it was set up before (Follow).
   * - only in the old commit: its leftover folder is removed when it has no changes (tidy), as git leaves it behind.
   */
  async submoduleSync(
    from: string,
    to: string,
    o: { mode: SubmoduleMode; nested: boolean; jobs: number; tidy: boolean },
    opId: string,
    onProgress: RunOptions['onProgress']
  ): Promise<{ updated: string[]; restored: string[]; removed: string[]; skipped: Array<{ path: string; why: 'changes' | 'branch' }> }> {
    const r = {
      updated: [] as string[],
      restored: [] as string[],
      removed: [] as string[],
      skipped: [] as Array<{ path: string; why: 'changes' | 'branch' }>
    }
    // No submodule was ever set up here (git keeps each one's history under .git/modules): nothing to bring along.
    const modules = join(resolve(this.repo.path, (await this.git(['rev-parse', '--git-common-dir'])).trim()), 'modules')
    if (!existsSync(modules)) return r
    const changes = await this.pointerChanges(from, to)
    if (!changes.length) return r
    // What the index records now. After a soft reset (undoing a commit) HEAD moved but the newer pointer is still
    // staged: then the submodule stays with the index, not the commit.
    const staged = new Map<string, string>()
    for (const e of (await this.git(['ls-files', '-z', '-s'])).split('\0'))
      if (e.startsWith('160000 ')) staged.set(e.slice(e.indexOf('\t') + 1), e.split(' ')[1])
    const [namesTo, local] = await Promise.all([this.namesAt(to), this.configEntries(['--local'], '^caboose-submodule\\.')])
    const modeOf = (name: string): SubmoduleMode => {
      const m = local.find((e) => e.sub === name && e.key === 'mode')?.value
      return m === 'follow' || m === 'manual' || m === 'working' ? m : o.mode
    }
    for (const c of changes) {
      const setUp = existsSync(join(this.repo.path, c.path, '.git'))
      if (c.to && staged.get(c.path) !== c.to) continue
      if (c.from && c.to) {
        if (!setUp) continue
        const head = (await this.tryGit(['-C', c.path, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']))?.split('\n')
        if (!head?.[0] || head[0] !== c.from) continue // already there, or moved by the user
        const mode = modeOf(namesTo.get(c.path) ?? c.path)
        if (mode === 'manual') continue
        if (await this.dirty(c.path)) r.skipped.push({ path: c.path, why: 'changes' })
        else if (mode === 'working' && head[1] && head[1] !== 'HEAD') r.skipped.push({ path: c.path, why: 'branch' })
        else r.updated.push(c.path)
      } else if (c.to) {
        const name = namesTo.get(c.path) ?? c.path
        if (!setUp && existsSync(join(modules, name)) && modeOf(name) === 'follow') r.restored.push(c.path)
      } else if (o.tidy && setUp) {
        // Gone from this commit: git left the folder. Its history stays under .git/modules, so only changes could be lost.
        const tracked = (await this.git(['ls-files', '-z', '--', lit(c.path)])).length > 0
        if (tracked) continue
        if (await this.dirty(c.path)) r.skipped.push({ path: c.path, why: 'changes' })
        else {
          rmSync(join(this.repo.path, this.safePath(c.path)), { recursive: true, force: true })
          r.removed.push(c.path)
        }
      }
    }
    const move = [...r.updated, ...r.restored]
    if (move.length) {
      await this.git(
        [
          'submodule',
          'update',
          '--init',
          '--progress',
          `--jobs=${o.jobs}`,
          ...(o.nested ? ['--recursive'] : []),
          '--',
          ...this.safePaths(move)
        ],
        {
          opId,
          onProgress,
          timeoutMs: 3_600_000
        }
      )
    }
    return r
  }

  /** Before switching to `to`: set-up submodules with changes inside that the switch would move or take away. */
  async submodulesAtRisk(to: string): Promise<string[]> {
    const head = await this.headSha()
    if (!head || !existsSync(join(resolve(this.repo.path, (await this.git(['rev-parse', '--git-common-dir'])).trim()), 'modules')))
      return []
    const at: string[] = []
    for (const c of await this.pointerChanges(head, to)) {
      if (existsSync(join(this.repo.path, c.path, '.git')) && (await this.dirty(c.path))) at.push(c.path)
    }
    return at
  }

  /**
   * Before pushing `branch`: submodules whose pointer, in the commits about to go out, names commits that aren't on
   * any of the submodule's remotes, so nobody else could get them. Only submodules set up here can be checked.
   * `canPush`: it's on a branch with an upstream that holds the commit, so a plain push in it sends it.
   */
  async submodulesUnpushed(branch: string | null): Promise<Array<{ path: string; count: number; canPush: boolean }>> {
    const b = branch ? this.safeRev(branch) : (await this.status()).branch
    if (!b) return []
    const upstream = (await this.tryGit(['rev-parse', '--abbrev-ref', `${b}@{upstream}`]))?.trim()
    const range = upstream ? [`${upstream}..${b}`] : [b, '--not', '--remotes']
    // Newest first: the first pointer seen for a path is the one this push leaves it at.
    const out = (await this.tryGit(['log', '--format=', '--raw', '--no-abbrev', '-z', '--no-renames', ...range, '--'])) ?? ''
    const newest = new Map<string, string>()
    const parts = out.split('\0')
    for (let i = 0; i + 1 < parts.length; i++) {
      const meta = parts[i].replace(/^\n+/, '')
      if (!meta.startsWith(':')) continue
      const [, dstMode, , dst] = meta.slice(1).split(' ')
      const path = parts[++i]
      if (dstMode === '160000' && !newest.has(path)) newest.set(path, dst)
    }
    const found: Array<{ path: string; count: number; canPush: boolean }> = []
    for (const [path, sha] of newest) {
      if (
        !existsSync(join(this.repo.path, path, '.git')) ||
        (await this.tryGit(['-C', path, 'cat-file', '-e', `${sha}^{commit}`])) === null
      )
        continue
      const count = Number((await this.tryGit(['-C', path, 'rev-list', '--count', sha, '--not', '--remotes']))?.trim() ?? 0)
      if (!count) continue
      const onBranch = (await this.tryGit(['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
      const tracks = onBranch && onBranch !== 'HEAD' ? await this.tryGit(['-C', path, 'rev-parse', '--abbrev-ref', '@{upstream}']) : null
      const holds = tracks ? (await this.tryGit(['-C', path, 'merge-base', '--is-ancestor', sha, 'HEAD'])) !== null : false
      found.push({ path, count, canPush: holds })
    }
    return found
  }

  /** `git push` inside a submodule, to its branch's upstream. */
  async submodulePush(path: string, opId: string, onProgress: RunOptions['onProgress']): Promise<void> {
    await this.mut(['-C', this.safePath(path), 'push', '--progress'], { opId, onProgress, timeoutMs: 300_000 })
  }

  /** The repository this one is a submodule of, or null. */
  async superproject(): Promise<string | null> {
    return (await this.tryGit(['rev-parse', '--show-superproject-working-tree']))?.trim() || null
  }

  // ---------- worktrees ----------

  /** Every working tree of this repository, the main one first. Bare entries can't be opened, so they're left out. */
  async worktrees(): Promise<Worktree[]> {
    const out = (await this.tryGit(['worktree', 'list', '--porcelain', '-z'])) ?? ''
    return (
      parseWorktrees(out)
        .filter((w) => !w.bare)
        // git writes C:/x on Windows; paths read as the system writes them.
        .map(({ bare: _bare, ...w }) => ({ ...w, path: resolve(w.path), current: samePath(w.path, this.repo.path) }))
    )
  }

  /** A path from the renderer must be one of this repository's worktrees (never the one this tab shows, nor the main one, for removal). */
  private async knownWorktree(path: string): Promise<Worktree> {
    const w = (await this.worktrees()).find((x) => samePath(x.path, path))
    if (!w) throw invalid(`${path} isn’t a worktree of this repository.`)
    return w
  }

  /** git worktree add: an existing branch, a new branch from `at`, or `at` detached. Not queued: it can take a while, and it only writes the new folder and its own corner of .git. */
  async worktreeAdd(
    input: { path: string; branch?: string; newBranch?: string; at?: string; track?: boolean },
    opId: string
  ): Promise<string> {
    const path = resolve(input.path)
    if (!isAbsolute(input.path)) throw invalid('Choose a full folder path for the worktree.')
    if (existsSync(path) && readdirSync(path).length) throw invalid(`${path} already exists and isn’t empty. Choose another folder.`)
    const args = ['worktree', 'add']
    if (input.newBranch) {
      await this.safeBranchName(input.newBranch)
      args.push(...(input.track ? ['--track'] : []), '-b', input.newBranch, path, this.safeRev(input.at ?? 'HEAD'))
    } else if (input.branch) args.push(path, this.safeRev(input.branch))
    else args.push('--detach', path, this.safeRev(input.at ?? 'HEAD'))
    await this.git(args, { opId, timeoutMs: 1_800_000 })
    return path
  }

  /** Without force, a worktree with uncommitted changes (untracked files included) stays, and the answer says so. */
  async worktreeRemove(path: string, force: boolean, beforeRemove: (path: string) => void): Promise<{ removed: boolean; dirty: boolean }> {
    const w = await this.knownWorktree(path)
    if (w.main) throw invalid('The main worktree holds the repository itself, so it can’t be removed.')
    if (w.current) throw invalid('That’s the worktree this tab shows. Remove it from another tab.')
    if (!w.missing && !force && ((await this.tryGit(['-C', w.path, 'status', '--porcelain'])) ?? '').trim())
      return { removed: false, dirty: true }
    beforeRemove(w.path)
    // A locked worktree needs two --force; asking to remove it is taken as meaning it.
    await this.mut([
      'worktree',
      'remove',
      ...(force || w.locked !== null ? ['--force'] : []),
      ...(w.locked !== null ? ['--force'] : []),
      w.path
    ])
    return { removed: true, dirty: false }
  }

  async worktreeLock(path: string, locked: boolean): Promise<void> {
    const w = await this.knownWorktree(path)
    if (w.main) throw invalid('The main worktree can’t be locked.')
    await this.mut(['worktree', locked ? 'lock' : 'unlock', w.path])
  }

  /** Forgets worktrees whose folders are gone (locked ones stay). */
  async worktreePrune(): Promise<void> {
    await this.mut(['worktree', 'prune'])
  }

  /** "<repo>-<branch>" next to the main worktree, with a number added if that's taken. */
  async worktreeSuggestPath(branch: string): Promise<string> {
    const main = (await this.worktrees()).find((w) => w.main)?.path ?? this.repo.path
    const base = `${resolve(main)}-${branch.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree'}`
    let p = base
    for (let i = 2; existsSync(p); i++) p = `${base}-${i}`
    return p
  }

  /** A submodule's mode in this repository's .git/config; null goes back to the repository's default. */
  async submoduleSetMode(names: string[], mode: SubmoduleMode | null): Promise<void> {
    for (const n of names) {
      if (!n || /[\0\r\n"\\]/.test(n)) throw invalid(`Not a submodule name: ${n}`)
      if (mode) await this.mut(['config', '--local', `caboose-submodule.${n}.mode`, mode])
      else await this.tryGit(['config', '--local', '--unset', `caboose-submodule.${n}.mode`])
    }
  }

  /** git's submodule.fetchJobs, which `git submodule update` also uses. */
  async submoduleJobs(): Promise<number | null> {
    const v = Number((await this.tryGit(['config', '--local', '--get', 'submodule.fetchJobs']))?.trim())
    return Number.isInteger(v) && v > 0 ? v : null
  }

  async setSubmoduleJobs(n: number): Promise<void> {
    await this.mut(['config', '--local', 'submodule.fetchJobs', String(n)])
  }

  async headSha(): Promise<string | null> {
    return (await this.tryGit(['rev-parse', '-q', '--verify', 'HEAD^{commit}']))?.trim() || null
  }

  async graph(
    skip: number,
    limit: number,
    stashes: Refs['stashes'],
    view: RefViewState = { hidden: [], soloed: [], pinned: null },
    filter: GraphFilter = {}
  ): Promise<GraphPage> {
    // Soloed branches replace "everything"; hidden ones are left out of it. HEAD always shows.
    // A remote's HEAD (origin/HEAD) is only an alias for one of its branches, so it never brings commits in itself:
    // otherwise hiding that branch would leave all its commits on screen. Likewise, while anything is hidden, tags
    // only label commits that shown branches bring in; a tag on a hidden branch's commit would keep it in view.
    // Those refs go to git on stdin, not the command line: hundreds of them would pass Windows' limit of about
    // 32,000 characters per command line, and git wouldn't start at all (an empty graph).
    const revs = view.soloed.length
      ? [...view.soloed, 'HEAD']
      : view.hidden.length
        ? [...(await this.shownRefs(view.hidden)), 'HEAD']
        : null
    let which = revs ? ['--stdin'] : [...SHOWN, 'HEAD']
    const stdin = revs ? `${revs.join('\n')}\n` : undefined
    // Typed in the filter bar: "." is the whole repository, and a path outside it changes in none of its commits.
    const rel = filter.path ? relative(this.repo.path, resolve(this.repo.path, filter.path)) : ''
    if (rel.startsWith('..') || isAbsolute(rel)) return { commits: [], hasMore: false }
    const path = rel ? [this.safePath(rel)] : []
    const author = filter.author ? ['-i', '--fixed-strings', `--author=${filter.author}`] : []
    const filtered = path.length > 0 || author.length > 0
    // --parents: with a path, git rewrites each commit's parents to the nearest commits that change it too.
    const log = (w: string[]): Promise<string | null> =>
      this.tryGit(
        [
          'log',
          '--topo-order',
          `--format=${LOG_FORMAT}`,
          ...(filtered ? ['--parents'] : []),
          ...author,
          ...w,
          `--skip=${skip}`,
          `--max-count=${limit + 1}`,
          '--',
          ...path
        ],
        { stdin }
      )
    let out = await log(which)
    // An unborn HEAD (no commit yet on the checked-out branch) isn't a revision: the branches alone. Tried after,
    // not checked first, so loading the graph runs no extra git command.
    if (out === null && !revs) out = await log((which = SHOWN))
    if (out === null) return { commits: [], hasMore: false } // unborn repo
    const commits = parseLog(out)
    const hasMore = commits.length > limit
    if (hasMore) commits.pop()
    if (filtered) {
      // Git doesn't rewrite parents for an author: those come from the whole history, nearest shown commits first.
      // The graph draws these; everything else (menus, revert, the details) keeps the real parents.
      const nearest = author.length ? await this.nearestShown(which, stdin, path, author) : null
      const real = await this.realParents(commits.map((c) => c.sha))
      for (const c of commits) {
        c.drawn = nearest ? [...new Set(c.parents.flatMap((p) => nearest.get(p) ?? []))] : c.parents
        c.parents = real.get(c.sha) ?? []
      }
      return { commits, hasMore } // stashes sit on commits the filter may leave out
    }
    // Stashes are drawn as their own rows, right above the commit they were made on.
    const byBase = new Map<string, CommitRow[]>()
    for (const s of stashes) {
      const row: CommitRow = {
        sha: s.sha,
        parents: [s.base],
        authorName: '',
        authorEmail: '',
        authorTime: 0,
        summary: s.message,
        kind: 'stash'
      }
      byBase.set(s.base, [...(byBase.get(s.base) ?? []), row])
    }
    const rows: CommitRow[] = []
    for (const c of commits) {
      const st = byBase.get(c.sha)
      if (st) rows.push(...st)
      rows.push(c)
    }
    return { commits: rows, hasMore }
  }

  /** Local and remote branches that aren't hidden, leaving out remotes' HEAD aliases. */
  private async shownRefs(hidden: string[]): Promise<string[]> {
    const skip = new Set(hidden)
    const out = await this.git(['for-each-ref', '--format=%(refname) %(symref)', 'refs/heads', 'refs/remotes'])
    return out
      .split('\n')
      .map((line) => line.split(' '))
      .filter(([name, symref]) => name && !symref && !skip.has(name))
      .map(([name]) => name)
  }

  /**
   * For every commit of the history (with a path, of the commits that change it), the nearest commits at or below it
   * that the author matches. Read whole once, then kept until a branch moves or the filter changes.
   */
  private async nearestShown(which: string[], stdin: string | undefined, path: string[], author: string[]): Promise<Map<string, string[]>> {
    const tips = await this.git(['for-each-ref', '--format=%(objectname)'])
    const key = JSON.stringify([which, stdin, path, author, tips, await this.headSha()])
    const cached = nearestCache.get(this.repo.path)
    if (cached?.key === key) return cached.nearest
    const [topo, matched] = await Promise.all([
      this.git(['rev-list', '--topo-order', '--parents', ...which, '--', ...path], { stdin }),
      this.git(['rev-list', ...author, ...which, '--', ...path], { stdin })
    ])
    const shown = new Set(matched.split('\n').filter(Boolean))
    const rows = topo.split('\n').filter(Boolean)
    const nearest = new Map<string, string[]>()
    // Oldest first, so each commit's parents are already done; a commit with one parent shares its list.
    for (let i = rows.length - 1; i >= 0; i--) {
      const [sha, ...parents] = rows[i].split(' ')
      if (shown.has(sha)) nearest.set(sha, [sha])
      else if (parents.length === 1) nearest.set(sha, nearest.get(parents[0]) ?? [])
      else nearest.set(sha, [...new Set(parents.flatMap((p) => nearest.get(p) ?? []))])
    }
    nearestCache.set(this.repo.path, { key, nearest })
    return nearest
  }

  /** The parents of these commits as they really are. */
  private async realParents(shas: string[]): Promise<Map<string, string[]>> {
    if (!shas.length) return new Map()
    const out = await this.git(['log', '--no-walk=unsorted', '--format=%H %P', '--stdin'], { stdin: `${shas.join('\n')}\n` })
    return new Map(
      out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha, ...parents] = line.trim().split(' ')
          return [sha, parents.filter(Boolean)]
        })
    )
  }

  refs(): Promise<Refs> {
    const writes = this.runner.writes(this.repo.id)
    const reading = refsReading.get(this.repo.path)
    if (reading?.writes === writes) return reading.refs
    const refs = this.readRefs()
    refsReading.set(this.repo.path, { writes, refs })
    const done = (): void => {
      if (refsReading.get(this.repo.path)?.refs === refs) refsReading.delete(this.repo.path)
    }
    refs.then(done, done)
    return refs
  }

  private async readRefs(): Promise<Refs> {
    const [remotesOut, symbolic, head, stashOut, moves, refsOut] = await Promise.all([
      this.git(['remote']),
      this.tryGit(['symbolic-ref', '-q', 'HEAD']),
      this.headSha(),
      this.tryGit(['stash', 'list', `--format=${STASH_FORMAT}`]),
      // The last switches, from this worktree's HEAD reflog (none yet in a new repository).
      this.tryGit(['log', '-g', '--format=%gs', '--grep-reflog=checkout: moving from ', '-n', '300', 'HEAD']),
      this.git(['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags'])
    ])
    const remotes = remotesOut.split('\n').filter(Boolean)
    const branch = symbolic?.trim().replace(/^refs\/heads\//, '') || null
    const refs = parseRefs(refsOut, remotes).map((r) => (r.worktree ? { ...r, worktree: resolve(r.worktree) } : r))
    const local = new Set(refs.filter((r) => r.kind === 'local').map((r) => r.short))
    const left = parseCheckouts(moves ?? '').filter((x) => x !== branch && x !== head && (local.has(x) || /^[0-9a-f]{40}$/.test(x)))
    return {
      head: { branch, sha: head, detached: !branch && !!head, unborn: !!branch && !head },
      refs,
      stashes: stashOut ? parseStashes(stashOut) : [],
      remotes,
      recent: [...new Set(left.filter((x) => local.has(x)))].slice(0, 10),
      previous: left[0] ?? null
    }
  }

  async opState(): Promise<OperationState> {
    const dir = await this.absGitDir()
    const read = (f: string): string | undefined => {
      try {
        return readFileSync(join(dir, f), 'utf8').trim()
      } catch {
        return undefined
      }
    }
    for (const d of ['rebase-merge', 'rebase-apply']) {
      if (existsSync(join(dir, d))) {
        const step = Number(read(`${d}/msgnum`) ?? read(`${d}/next`) ?? 0)
        const total = Number(read(`${d}/end`) ?? read(`${d}/last`) ?? 0)
        const state: OperationState = {
          kind: 'rebase',
          step,
          total,
          onto: read(`${d}/onto`),
          head: read(`${d}/head-name`)?.replace(/^refs\/heads\//, '')
        }
        // Stopped by an Edit step (git writes `amend` for those, not for conflicts), and nothing conflicts.
        const amend = read(`${d}/amend`)
        if (amend && /^[0-9a-f]{40}$/.test(amend) && !(await this.tryGit(['ls-files', '-u']))?.trim()) {
          state.edit = { sha: amend, summary: (await this.tryGit(['log', '-1', '--format=%s', amend]))?.trim() ?? '' }
        }
        return state
      }
    }
    if (existsSync(join(dir, 'MERGE_HEAD'))) return { kind: 'merge', head: read('MERGE_MSG')?.split('\n')[0] }
    if (existsSync(join(dir, 'CHERRY_PICK_HEAD'))) return { kind: 'cherry_pick', head: read('CHERRY_PICK_HEAD') }
    if (existsSync(join(dir, 'REVERT_HEAD'))) return { kind: 'revert', head: read('REVERT_HEAD') }
    return { kind: 'none' }
  }

  async status(): Promise<Status> {
    const [out, op, bisect] = await Promise.all([
      this.git(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']),
      this.opState(),
      this.bisectState()
    ])
    const s = parseStatus(out)
    const lfs = await this.lfsPaths(s.changes.map((c) => c.path))
    return { ...s, changes: lfs.size ? s.changes.map((c) => (lfs.has(c.path) ? { ...c, lfs: true } : c)) : s.changes, op, bisect }
  }

  // ---------- bisect ----------

  /** git bisect's own state (its files and refs/bisect), so one started in a terminal shows too. Null when none. */
  async bisectState(): Promise<BisectState | null> {
    const dir = await this.absGitDir()
    const read = (f: string): string | null => {
      try {
        return readFileSync(join(dir, f), 'utf8').trim()
      } catch {
        return null
      }
    }
    const start = read('BISECT_START')
    if (start === null) return null
    const [badTerm = 'bad', goodTerm = 'good'] = (read('BISECT_TERMS') ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const refs = ((await this.tryGit(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/bisect/'])) ?? '')
      .split('\n')
      .filter(Boolean)
    let bad: string | null = null
    const good: string[] = []
    const skipped: string[] = []
    for (const line of refs) {
      const [name, sha] = line.split(' ')
      if (name === `refs/bisect/${badTerm}`) bad = sha
      else if (name.startsWith(`refs/bisect/${goodTerm}-`)) good.push(sha)
      else if (name.startsWith('refs/bisect/skip-')) skipped.push(sha)
    }
    // git notes the answer at the end of its log.
    const found = /^# first (?:bad|\S+) commit: \[([0-9a-f]{40})\]/m.exec((await this.tryGit(['bisect', 'log'])) ?? '')
    let candidates: string[] | null = null
    let steps: number | null = null
    let left: number | null = null
    if (bad && good.length) {
      const range = [bad, '--not', ...good]
      candidates = ((await this.tryGit(['rev-list', '--max-count=5000', ...range])) ?? '').split('\n').filter(Boolean)
      const vars = (await this.tryGit(['rev-list', '--bisect-vars', ...range])) ?? ''
      const num = (k: string): number | null => {
        const m = new RegExp(`^${k}=(\\d+)`, 'm').exec(vars)
        return m ? Number(m[1]) : null
      }
      steps = num('bisect_steps')
      left = num('bisect_all')
    }
    return {
      start: start.replace(/^refs\/heads\//, ''),
      bad,
      good,
      skipped,
      candidates,
      steps,
      left,
      firstBad: found ? found[1] : null,
      terms: { good: goodTerm, bad: badTerm }
    }
  }

  /** Starts a bisect between a bad commit and a good one; git checks out the first one to test. */
  async bisectStart(bad: string, good: string): Promise<void> {
    this.safeRev(bad)
    this.safeRev(good)
    if (await this.bisectState()) throw invalid('A bisect is already going on. Finish it, or stop it first.')
    if (await this.hasTrackedChanges()) throw invalid('Commit or stash your changes before bisecting: each step checks out another commit.')
    await this.mut(['bisect', 'start', bad, good, '--'], { timeoutMs: 30 * 60_000 })
  }

  /** Marks a commit (the one being tested, by default) as good, bad, or skipped; git checks out the next one. */
  async bisectMark(verdict: 'good' | 'bad' | 'skip', sha?: string): Promise<void> {
    const state = await this.bisectState()
    if (!state) throw invalid('There’s no bisect going on.')
    if (sha) this.safeRev(sha)
    const word = verdict === 'skip' ? 'skip' : state.terms[verdict]
    await this.mut(['bisect', word, ...(sha ? [sha] : [])], { timeoutMs: 30 * 60_000 })
  }

  /**
   * git bisect run: git tests each step with `command` (run by git's shell, in the repository's folder) until it finds
   * the first bad commit. Exit 0 is good, 125 skip, anything else bad. Cancelling leaves the bisect where it got to.
   */
  async bisectRun(command: string, opId: string, onOutput: (line: string) => void): Promise<void> {
    if (!(await this.bisectState())) throw invalid('Start a bisect first.')
    if (!command.trim()) throw invalid('Give a command to test each commit with.')
    // bisect run takes a program and its arguments: the command line goes through git's shell, as typed.
    await this.mut(['bisect', 'run', 'sh', '-c', command], { opId, onOutput, timeoutMs: 12 * 60 * 60_000 })
  }

  /**
   * One of your own commands (Settings › Your commands), as the arguments it was split into: no shell. Waits up to
   * an hour, lets you cancel it, and hands back what it printed whatever its exit code.
   */
  async runCustom(
    args: string[],
    opId: string,
    onOutput: (line: string) => void
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    if (!args.length) throw invalid('Give the command to run.')
    const r = await this.raw(args, { mutating: true, opId, onOutput, stdin: '', timeoutMs: 60 * 60_000 })
    const cap = (t: string): string =>
      t.length > CUSTOM_OUTPUT ? `${t.slice(0, CUSTOM_OUTPUT)}\n… (cut short: it printed more than 1 MB)` : t
    return { code: r.code, stdout: cap(r.stdout), stderr: cap(r.stderr) }
  }

  /** Ends the bisect and checks out what was checked out when it started. */
  async bisectReset(): Promise<void> {
    await this.mut(['bisect', 'reset'], { timeoutMs: 30 * 60_000 })
  }

  /** Full messages of several commits, in the order given, with one git call. */
  async messages(shas: string[]): Promise<{ sha: string; message: string }[]> {
    for (const s of shas) this.safeRev(s)
    // Records end with \x1e; the sha and the message are split by \x1f (neither appears in a message).
    const out = await this.git(['log', '--no-walk=unsorted', '--format=%H%x1f%B%x1e', ...shas])
    const bySha = new Map(
      out
        .split('\x1e')
        .map((rec) => rec.replace(/^\n/, ''))
        .filter((rec) => rec.includes('\x1f'))
        .map((rec) => {
          const [sha, message] = rec.split('\x1f')
          return [sha, message.trim()] as const
        })
    )
    return shas.map((sha) => ({ sha, message: bySha.get(sha) ?? '' }))
  }

  async details(sha: string): Promise<CommitDetails> {
    this.safeRev(sha)
    const fmt = ['%H', '%P', '%an', '%ae', '%at', '%ai', '%cn', '%ce', '%ct', '%G?', '%GS', '%GK', '%B'].join('%x1f')
    const out = await this.git(['show', '-s', `--format=${fmt}`, sha, '--'])
    const [full, parents, an, ae, at, ai, cn, ce, ct, sig, signer, sigKey, ...bodyParts] = out.split(US)
    const message = bodyParts.join(US).replace(/\n+$/, '')
    const [summary, ...rest] = message.split('\n')
    const parentList = parents ? parents.split(' ') : []
    const filesOut = parentList.length
      ? await this.git(['diff-tree', '-r', '-M', '-z', '--name-status', '--no-commit-id', parentList[0], full])
      : await this.git(['diff-tree', '-r', '-M', '-z', '--name-status', '--no-commit-id', '--root', full])
    const files = parseNameStatus(filesOut)
    const lfs = await this.lfsPaths(
      files.map((f) => f.path),
      full
    )
    return {
      sha: full,
      parents: parentList,
      author: { name: an, email: ae, time: Number(at), offset: ai.slice(-5) },
      committer: { name: cn, email: ce, time: Number(ct) },
      summary,
      body: rest.join('\n').trim(),
      coAuthors: parseCoAuthors(message),
      files: lfs.size ? files.map((f) => (lfs.has(f.path) ? { ...f, lfs: true } : f)) : files,
      signature: parseSignature(sig, signer, sigKey)
    }
  }

  async diff(
    rawPath: string,
    rawOld: string | undefined,
    source: DiffSource,
    force = false,
    full = false,
    ignoreWs = false,
    context?: number
  ): Promise<FileDiff> {
    const path = this.safePath(rawPath)
    const old = rawOld ? this.safePath(rawOld) : undefined
    const specs = old && old !== path ? ['--', lit(old), lit(path)] : ['--', lit(path)]
    // --submodule=short whatever diff.submodule says: a submodule's diff is then its two commits, read below.
    const base = [
      '--no-color',
      '--no-ext-diff',
      '--submodule=short',
      '-M',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      ...unified(full, context),
      ...(ignoreWs ? ['-w'] : [])
    ]
    let out: string
    if (source.kind === 'worktree') {
      const tracked = (await this.git(['ls-files', '-z', '--', lit(path)])).length > 0
      out = tracked
        ? await this.git(['diff', ...base, ...specs])
        : await this.git(['diff', ...base, '--no-index', '--', '/dev/null', path], { okCodes: [1] })
    } else if (source.kind === 'index') {
      out = await this.git(['diff', '--cached', ...base, ...specs])
    } else {
      const sha = this.safeRev(source.sha)
      const parent = source.parent ? this.safeRev(source.parent) : (await this.details(sha)).parents[0]
      out = parent
        ? await this.git(['diff', ...base, parent, sha, ...specs])
        : await this.git(['show', '--format=', ...base, sha, ...specs])
    }
    const lineCount = out.split('\n').length
    if (!force && (out.length > MAX_DIFF_BYTES || lineCount > MAX_DIFF_LINES)) {
      return { path, oldPath: old, binary: false, tooLarge: true, lineCount, isNew: false, isDeleted: false, hunks: [] }
    }
    const d = parseDiff(out, path)
    if (old && !d.oldPath && old !== path) d.oldPath = old
    const pointers = submodulePointers(d.hunks)
    if (pointers) d.submodule = await this.submoduleChange(path, pointers)
    return d
  }

  /**
   * An image's two versions, for its binary diff, as the diff compares them: the staged one and the file on disk,
   * HEAD's and the staged one, or the commit's parent's and the commit's. One too large to show comes with its size.
   */
  async images(rawPath: string, rawOld: string | undefined, source: DiffSource): Promise<ImageDiff> {
    const path = this.safePath(rawPath)
    const old = rawOld ? this.safePath(rawOld) : path
    const mime = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? '']
    if (!mime) throw invalid(`Caboose can’t show ${path} as an image.`)
    const side = (bytes: Buffer): ImageSide =>
      bytes.length > MAX_IMAGE_BYTES ? { size: bytes.length } : { size: bytes.length, data: bytes.toString('base64') }
    // A version that isn't there (a new file has no old one) is a failed read, not an error.
    const blob = async (spec: string): Promise<ImageSide | null> => {
      const r = await this.raw(['cat-file', 'blob', spec])
      return r.code === 0 ? side(r.bytes) : null
    }
    const onDisk = (): ImageSide | null => {
      try {
        const full = join(this.repo.path, path)
        const size = statSync(full).size
        return size > MAX_IMAGE_BYTES ? { size } : side(readFileSync(full))
      } catch {
        return null
      }
    }
    if (source.kind === 'worktree') return { mime, old: await blob(`:0:${path}`), new: onDisk() }
    if (source.kind === 'index') {
      const [before, after] = await Promise.all([blob(`HEAD:${old}`), blob(`:0:${path}`)])
      return { mime, old: before, new: after }
    }
    const sha = this.safeRev(source.sha)
    const parent = source.parent ? this.safeRev(source.parent) : `${sha}^`
    const [before, after] = await Promise.all([blob(`${parent}:${old}`), blob(`${sha}:${path}`)])
    return { mime, old: before, new: after }
  }

  /**
   * What a submodule's pointer moving means, from the submodule's own history: forward or back, and the commits in
   * between. Only possible where it's set up and has both commits.
   */
  async submoduleChange(path: string, p: { old: string | null; new: string | null; dirty: boolean }): Promise<SubmoduleChange> {
    const none = { ...p, ahead: 0, behind: 0, commits: [] }
    if (!p.old) return { ...none, direction: 'added' }
    if (!p.new) return { ...none, direction: 'removed' }
    if (p.old === p.new) return { ...none, direction: 'same' }
    if (!/^[0-9a-f]+$/.test(p.old + p.new)) return { ...none, direction: 'unknown' }
    if (!existsSync(join(this.repo.path, path, '.git'))) return { ...none, direction: 'unknown', reason: 'not set up' }
    const counts = await this.tryGit(['-C', path, 'rev-list', '--left-right', '--count', `${p.old}...${p.new}`])
    if (!counts) return { ...none, direction: 'unknown', reason: 'missing commits' }
    // Left: only in old (what moving to new leaves behind); right: only in new.
    const [behind, ahead] = counts.trim().split(/\s+/).map(Number)
    const direction = ahead && !behind ? 'forward' : behind && !ahead ? 'back' : 'diverged'
    const range = direction === 'back' ? `${p.new}..${p.old}` : `${p.old}..${p.new}`
    const log = (await this.tryGit(['-C', path, 'log', '-n', '50', '--format=%H%x1f%s%x1f%an', range])) ?? ''
    const commits = log
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [sha, summary, author] = l.split('\x1f')
        return { sha, summary, author }
      })
    return { ...p, direction, ahead, behind, commits }
  }

  /** Staged submodule pointers that would move back if committed now (only where the submodule is set up here). */
  async submodulesGoingBack(): Promise<Array<{ path: string; behind: number }>> {
    const out = (await this.tryGit(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', 'HEAD'])) ?? ''
    const parts = out.split('\0')
    const found: Array<{ path: string; behind: number }> = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [srcMode, dstMode, from, to] = parts[i].slice(1).split(' ')
      if (srcMode !== '160000' || dstMode !== '160000') continue
      const c = await this.submoduleChange(parts[i + 1], { old: from, new: to, dirty: false })
      if (c.direction === 'back') found.push({ path: parts[i + 1], behind: c.behind })
    }
    return found
  }

  async searchCommits(query: string): Promise<string[]> {
    const q = query.trim()
    if (!q) return []
    const common = ['log', '--format=%H', ...SHOWN, ...((await this.headSha()) ? ['HEAD'] : []), '-n', '500']
    const [byMsg, byAuthor] = await Promise.all([
      this.git([...common, '-i', '--fixed-strings', `--grep=${q}`]),
      this.git([...common, '-i', '--fixed-strings', `--author=${q}`])
    ])
    const shas = new Set([...byMsg.split('\n'), ...byAuthor.split('\n')].filter(Boolean))
    if (/^[0-9a-f]{4,40}$/i.test(q)) {
      const hit = await this.tryGit(['rev-parse', '-q', '--verify', `${q}^{commit}`])
      if (hit) shas.add(hit.trim())
    }
    return [...shas]
  }

  // ---------- staging and commits ----------

  async stage(paths: string[] | 'all'): Promise<void> {
    if (paths === 'all') await this.mut(['add', '-A'])
    else await this.mut(['add', '-A', '--', ...this.safePaths(paths).map(lit)])
  }

  async unstage(paths: string[] | 'all'): Promise<void> {
    const spec = paths === 'all' ? ['.'] : this.safePaths(paths).map(lit)
    if (await this.headSha()) await this.mut(['restore', '--staged', '--', ...spec])
    else await this.mut(['rm', '--cached', '-r', '-q', '--', ...spec]) // no commits yet: nothing to restore from
  }

  async commit(summary: string, body: string, amend: boolean, noVerify: boolean, messageOnly = false): Promise<string> {
    const s = summary.trim()
    if (!s) throw invalid('Add a summary first.')
    const msg = body.trim() ? `${s}\n\n${body.trim()}\n` : `${s}\n`
    // Kept as typed, apart from blank lines and trailing spaces. "strip" also dropped every line starting with #: a
    // summary like "#482 crash on startup" left nothing and the commit failed; "#123" lines and Markdown headings in
    // the description vanished. Every message here is the user's own (never one with git's # instructions), and the
    // same goes for squash merges, rewording and splitting below.
    const args = ['commit', '-F', '-', '--cleanup=whitespace']
    if (amend) args.push('--amend')
    if (amend && messageOnly) args.push('--only') // reword HEAD without taking staged changes
    if (noVerify) args.push('--no-verify')
    await this.mut(args, { stdin: msg })
    return (await this.headSha())!
  }

  /**
   * Discards changes by stashing them (untracked files included, and ignored ones with `ignored`) and dropping the
   * stash entry, so the user's stash list stays clean but the snapshot can be restored by undo.
   * Returns the snapshot commit, or null if there was nothing to discard.
   */
  async discard(paths: string[] | 'all', snapshotRef: string, ignored = false): Promise<string | null> {
    const before = await this.tryGit(['rev-parse', '-q', '--verify', 'refs/stash'])
    // Paths go on stdin: a long list would overflow the command line.
    const spec = paths === 'all' ? [] : ['--pathspec-from-file=-', '--pathspec-file-nul']
    const stdin = paths === 'all' ? undefined : this.safePaths(paths).map(lit).join('\0')
    await this.mut(['stash', 'push', ignored ? '--all' : '--include-untracked', '-q', '-m', 'Caboose: discarded changes', ...spec], {
      stdin
    })
    const after = await this.tryGit(['rev-parse', '-q', '--verify', 'refs/stash'])
    if (!after || after === before) return null
    const sha = after.trim()
    await this.mut(['update-ref', snapshotRef, sha])
    await this.mut(['stash', 'drop', '-q', 'stash@{0}'])
    return sha
  }

  /** What cleaning up the working tree would remove: changed tracked files, untracked files, ignored files. */
  async cleanPreview(): Promise<CleanPreview> {
    const st = await this.status()
    const tracked = st.changes.filter((c) => c.worktree !== '?').flatMap((c) => (c.origPath ? [c.path, c.origPath] : [c.path]))
    const untracked = st.changes.filter((c) => c.worktree === '?').map((c) => c.path)
    const ignored = (await this.git(['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'])).split('\0').filter(Boolean)
    return { tracked, untracked, ignored, conflicted: st.changes.some((c) => c.conflicted) }
  }

  async restoreSnapshot(sha: string): Promise<void> {
    try {
      await this.mut(['stash', 'apply', '-q', '--index', sha])
    } catch {
      await this.mut(['stash', 'apply', '-q', sha])
    }
  }

  // ---------- branches ----------

  async createBranch(name: string, at: string): Promise<void> {
    await this.safeBranchName(name)
    this.safeRev(at)
    await this.mut(['branch', name, at])
  }

  /** Accepts a local branch, a remote branch (creates a tracking branch), a tag or a sha (detached). */
  /**
   * A switch between far-apart branches of a big repository rewrites a lot of files: it reports its progress, and isn't
   * cut off after the usual two minutes (killing it halfway would leave the files half switched).
   */
  async checkout(ref: string, opId?: string, onProgress?: RunOptions['onProgress']): Promise<void> {
    this.safeRev(ref)
    const [workers, local] = await Promise.all([this.checkoutWorkers(), this.tryGit(['rev-parse', '-q', '--verify', `refs/heads/${ref}`])])
    const run = (args: string[]): Promise<void> => this.switchTo(args, { opId, onProgress, workers })
    if (local) return void (await run([ref]))
    const remote = await this.tryGit(['rev-parse', '-q', '--verify', `refs/remotes/${ref}`])
    if (remote) {
      const { remotes } = await this.refs()
      const r = remotes.find((x) => ref.startsWith(x + '/'))
      const name = r ? ref.slice(r.length + 1) : ref
      const exists = await this.tryGit(['rev-parse', '-q', '--verify', `refs/heads/${name}`])
      if (exists) return void (await run([name]))
      return void (await run(['-c', name, '--track', ref]))
    }
    await run(['--detach', ref])
  }

  /** Parallel checkout (one worker per core): on Windows it writes the files of a far jump about a quarter faster. */
  private async checkoutWorkers(): Promise<string[]> {
    // A repository or user that set checkout.workers keeps its own setting.
    return (await this.tryGit(['config', '--get', 'checkout.workers'])) ? [] : ['-c', 'checkout.workers=0']
  }

  /**
   * `git switch` as a far jump in a big repository needs it: parallel checkout, git's progress when there's somewhere to
   * show it, and half an hour, not the two minutes other commands get. Stopped halfway, a switch leaves the files
   * half-written. Checking out a tag or commit, undoing a switch and Git Flow's switches all went through the short
   * limit.
   */
  async switchTo(args: string[], o: { opId?: string; onProgress?: RunOptions['onProgress']; workers?: string[] } = {}): Promise<void> {
    const workers = o.workers ?? (await this.checkoutWorkers())
    await this.mut([...workers, 'switch', ...(o.onProgress ? ['--progress'] : []), ...args], {
      opId: o.opId,
      onProgress: o.onProgress,
      timeoutMs: SWITCH_TIMEOUT_MS
    })
  }

  async renameBranch(name: string, newName: string): Promise<void> {
    this.safeRev(name)
    await this.safeBranchName(newName)
    // git moves the upstream with the branch, still under the old name: feature/auth would track origin/feature/login.
    // One that tracked its own name on a remote follows the rename (the remote branch comes with the next push); one
    // that tracks another name, or a local branch ('.'), keeps it.
    const remote = (await this.tryGit(['config', '--get', `branch.${name}.remote`]))?.trim()
    const merge = (await this.tryGit(['config', '--get', `branch.${name}.merge`]))?.trim()
    await this.mut(['branch', '-m', name, newName])
    if (remote && remote !== '.' && merge === `refs/heads/${name}`)
      await this.mut(['config', `branch.${newName}.merge`, `refs/heads/${newName}`])
  }

  async deleteBranch(name: string, force: boolean): Promise<string> {
    this.safeRev(name)
    const sha = (await this.git(['rev-parse', '--verify', `refs/heads/${name}`])).trim()
    try {
      await this.mut(['branch', force ? '-D' : '-d', name])
    } catch (e) {
      if (e instanceof GcFail && /not fully merged/.test(e.detail ?? '')) {
        throw new GcFail('git', `“${name}” has commits that aren’t merged anywhere else. Delete it anyway?`, e.detail)
      }
      throw e
    }
    return sha
  }

  /** Deletes `branch` on `remote` (git push --delete). Git also drops our remote-tracking copy. Returns where it was. */
  async deleteRemoteBranch(remote: string, branch: string, opId: string): Promise<string | null> {
    this.safeRev(remote)
    this.safeRev(branch)
    const sha = (await this.tryGit(['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${branch}`]))?.trim() || null
    await this.mut(['push', remote, '--delete', `refs/heads/${branch}`], { opId, timeoutMs: 300_000 })
    return sha
  }

  /** Deletes several branches on `remote` in one push. */
  async deleteRemoteBranches(remote: string, names: string[], opId: string): Promise<void> {
    this.safeRev(remote)
    for (const n of names) this.safeRev(n)
    await this.mut(['push', remote, '--delete', ...names.map((n) => `refs/heads/${n}`)], { opId, timeoutMs: 300_000 })
  }

  /** `noFf`: a merge commit even when the branch could just move forward. */
  async merge(source: string, noFf = false): Promise<OpResult> {
    this.safeRev(source)
    try {
      const out = await this.mut(['merge', '--no-edit', ...(noFf ? ['--no-ff'] : []), source])
      if (/Already up to date/i.test(out)) return { result: 'nothing', message: 'Already up to date.' }
      return { result: 'ok' }
    } catch (e) {
      if ((await this.opState()).kind === 'merge') return { result: 'conflicts' }
      throw e
    }
  }

  /** The commits a merge of `source` into `target` brings in, oldest first, merges left out. */
  async mergePreview(source: string, target: string): Promise<RebaseRow[]> {
    return this.rangeRows(['--no-merges', `${this.safeRev(target)}..${this.safeRev(source)}`])
  }

  /**
   * Squash merge: everything `source` brings in, as one new commit on the current branch (one parent, so the branch
   * isn't marked merged). Conflicts put everything back: with no merge in progress, there'd be nothing to continue.
   */
  async squashMerge(source: string, message: string, noVerify: boolean): Promise<OpResult> {
    this.safeRev(source)
    if (!message.trim()) throw invalid('Add a summary first.')
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    if (await this.hasTrackedChanges()) throw invalid('Commit or stash your changes before a squash merge.')
    // A commit clears git's squash message; going back has to, or the next commit in a terminal would start with it.
    const back = async (): Promise<void> => {
      await this.mut(['reset', '-q', '--hard', 'HEAD'])
      rmSync(join(await this.absGitDir(), 'SQUASH_MSG'), { force: true })
    }
    try {
      const out = await this.mut(['merge', '--squash', source])
      if (/Already up to date/i.test(out)) return { result: 'nothing', message: 'Already up to date.' }
    } catch (e) {
      if (!(await this.tryGit(['ls-files', '-u']))?.trim()) throw e
      await back()
      throw invalid(
        `${source} conflicts with this branch, so nothing changed. Merge it normally to sort the conflicts out, or rebase it first.`
      )
    }
    if ((await this.tryGit(['diff', '--cached', '--quiet'])) !== null) {
      await back()
      return { result: 'nothing', message: 'Those changes are already on this branch.' }
    }
    try {
      await this.mut(['commit', '-F', '-', '--cleanup=whitespace', ...(noVerify ? ['--no-verify'] : [])], { stdin: message.trim() + '\n' })
    } catch (e) {
      await back()
      throw e
    }
    return { result: 'ok' }
  }

  /** Rebases `branch` (named explicitly, so a checkout from elsewhere in between can't change which branch moves). */
  async rebase(onto: string, branch?: string): Promise<OpResult> {
    this.safeRev(onto)
    if (branch) this.safeRev(branch)
    try {
      const out = await this.mut(['rebase', onto, ...(branch ? [branch] : [])])
      if (/is up to date/i.test(out)) return { result: 'nothing', message: 'Already up to date.' }
      return { result: 'ok' }
    } catch (e) {
      if ((await this.opState()).kind === 'rebase') return { result: 'conflicts' }
      throw e
    }
  }

  async setUpstream(name: string, upstream: string): Promise<void> {
    await this.mut(['branch', '-u', this.safeRev(upstream), this.safeRev(name)])
  }

  // ---------- sync ----------

  /** A background fetch never asks for credentials: no askpass, and Git Credential Manager stays non-interactive. */
  async fetch(opId: string, onProgress: RunOptions['onProgress'], interactive = true): Promise<void> {
    const quiet = interactive ? undefined : { GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never' }
    await this.mut(['fetch', '--all', '--prune', '--progress'], { opId, onProgress, timeoutMs: 300_000, extraEnv: quiet })
  }

  async pull(mode: PullMode, opId: string, onProgress: RunOptions['onProgress'], autostash = false): Promise<OpResult> {
    const flag = mode === 'ff' ? ['--ff', '--no-rebase', '--no-edit'] : mode === 'ff-only' ? ['--ff-only'] : ['--rebase']
    try {
      const out = await this.mut(['pull', '--progress', ...flag, ...(autostash ? ['--autostash'] : [])], {
        opId,
        onProgress,
        timeoutMs: 300_000
      })
      if (/autostash resulted in conflicts/i.test(out)) {
        return { result: 'ok', message: 'Your changes came back with conflicts. Sort them out in the files; they’re also kept in a stash.' }
      }
      if (/Already up to date/i.test(out)) return { result: 'nothing', message: 'Already up to date.' }
      return { result: 'ok' }
    } catch (e) {
      const blocked = e instanceof GcFail ? blockingFiles(e.detail ?? '') : null
      if (blocked) return { result: 'dirty', message: inTheWay(blocked, 'the pull') }
      const op = await this.opState()
      if (op.kind === 'merge' || op.kind === 'rebase') return { result: 'conflicts' }
      if (e instanceof GcFail && /no tracking information/i.test(e.detail ?? '')) {
        throw new GcFail('git', 'This branch doesn’t track a remote branch yet. Push it first, or set its upstream.', e.detail)
      }
      if (e instanceof GcFail && /Not possible to fast-forward/i.test(e.detail ?? '')) {
        return { result: 'rejected', message: 'Can’t fast-forward: both sides have new commits. Pull with merge or rebase instead.' }
      }
      throw e
    }
  }

  /**
   * Moves local branch `name` forward to `to` (default: its upstream), without checking it out; with `fetch`, gets
   * that remote branch first. Refuses anything but a fast-forward. The checked-out branch moves with merge --ff-only
   * (so its files follow); one checked out in another worktree is left for that worktree.
   */
  async fastForward(
    name: string,
    opts: { to?: string; fetch: boolean; create?: boolean; opId: string },
    onProgress: RunOptions['onProgress']
  ): Promise<OpResult> {
    this.safeRev(name)
    const target = opts.to ? this.safeRev(opts.to) : (await this.tryGit(['rev-parse', '--abbrev-ref', `${name}@{upstream}`]))?.trim()
    if (!target) throw invalid(`${name} doesn’t track a remote branch. Set its upstream first.`)
    if (opts.fetch) {
      const { remotes } = await this.refs()
      const remote = remotes.find((r) => target.startsWith(`${r}/`))
      if (remote) {
        const branch = target.slice(remote.length + 1)
        await this.mut(['fetch', '--progress', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], {
          opId: opts.opId,
          onProgress,
          timeoutMs: 300_000
        })
      }
    }
    const next = (await this.git(['rev-parse', '--verify', `${target}^{commit}`])).trim()
    const cur = (await this.tryGit(['rev-parse', '-q', '--verify', `refs/heads/${name}`]))?.trim()
    if (!cur) {
      if (!opts.create) throw invalid(`There’s no local branch ${name}.`)
      await this.safeBranchName(name)
      await this.mut(['branch', '--track', name, target])
      return { result: 'ok', message: `Created ${name}, tracking ${target}` }
    }
    if (cur === next) return { result: 'nothing', message: `${name} is already up to date with ${target}.` }
    if ((await this.tryGit(['merge-base', '--is-ancestor', cur, next])) === null) {
      const ahead = Number((await this.git(['rev-list', '--count', `${next}..${cur}`])).trim())
      return {
        result: 'rejected',
        ahead,
        message: `Can’t fast-forward ${name}: it has commits that ${target} doesn’t. Check it out to merge or rebase.`
      }
    }
    const here = await this.status()
    if (here.branch === name) {
      await this.mut(['merge', '--ff-only', '-q', next])
    } else {
      const elsewhere = (await this.worktrees()).find((w) => w.branch === name)
      if (elsewhere) return { result: 'rejected', message: `${name} is checked out in the worktree ${elsewhere.path}. Pull it there.` }
      await this.mut(['update-ref', '-m', `fast-forward to ${target}`, `refs/heads/${name}`, next, cur])
    }
    return { result: 'ok', message: `Fast-forwarded ${name} to ${target}` }
  }

  /** Points local branch `name`, which isn't checked out anywhere, at `to`. Returns where it was and where it is now. */
  async moveBranch(name: string, to: string): Promise<{ from: string; to: string }> {
    this.safeRev(name)
    this.safeRev(to)
    const from = (await this.git(['rev-parse', '--verify', `refs/heads/${name}`])).trim()
    const next = (await this.git(['rev-parse', '--verify', `${to}^{commit}`])).trim()
    if ((await this.status()).branch === name) throw invalid(`${name} is checked out: reset it instead.`)
    const elsewhere = (await this.worktrees()).find((w) => w.branch === name)
    if (elsewhere) throw invalid(`${name} is checked out in the worktree ${elsewhere.path}. Reset it there.`)
    if (from !== next) await this.mut(['update-ref', '-m', `reset: moving to ${to}`, `refs/heads/${name}`, next, from])
    return { from, to: next }
  }

  async push(
    opts: { opId: string; remote?: string; branch?: string; setUpstream?: boolean; force?: boolean },
    onProgress: RunOptions['onProgress']
  ): Promise<OpResult> {
    const st = await this.status()
    const branch = opts.branch ? this.safeRev(opts.branch) : st.branch
    if (!branch) throw invalid('You’re not on a branch (detached HEAD). Create a branch to push these commits.')
    // Another branch than the current one: its own upstream, e.g. origin/feature (empty when it tracks nothing).
    const upstream =
      opts.branch && opts.branch !== st.branch
        ? (await this.tryGit(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]))?.trim() || null
        : st.upstream
    if (!upstream && !opts.setUpstream) return { result: 'needsUpstream' }
    const { remotes } = await this.refs()
    const remote = opts.remote ? this.safeRev(opts.remote) : upstream ? remotes.find((r) => upstream.startsWith(r + '/')) : remotes[0]
    if (!remote) throw invalid('This repository has no remote to push to. Add one first.')
    const args = ['push', '--progress']
    if (opts.setUpstream) args.push('-u')
    if (opts.force) args.push('--force-with-lease')
    args.push(remote, branch)
    try {
      await this.mut(args, { opId: opts.opId, onProgress, timeoutMs: 300_000 })
      return { result: 'ok' }
    } catch (e) {
      // --force-with-lease refuses when the remote moved since our last fetch: those commits were never seen here.
      if (opts.force && e instanceof GcFail && /stale info|\[rejected\]/i.test(e.detail ?? '')) {
        return {
          result: 'stale',
          message:
            'Someone pushed to this branch since your last fetch. Fetch to see their commits first; a force push only replaces commits you’ve seen.'
        }
      }
      if (e instanceof GcFail && /\[rejected\]|non-fast-forward|fetch first|stale info/i.test(e.detail ?? '')) {
        return { result: 'rejected', message: 'The remote has commits you don’t have. Pull first, or force push to overwrite them.' }
      }
      throw e
    }
  }

  // ---------- conflicts and paused operations ----------

  async conflict(rawPath: string): Promise<ConflictFile> {
    const path = this.safePath(rawPath)
    // As bytes first: text that isn't UTF-8 can't go through the merge tool's strings and come back the same.
    const stage = (n: number): Promise<Buffer | null> =>
      this.runner.run({ cwd: this.repo.path, repoId: this.repo.id, args: ['show', `:${n}:${path}`] }).then(
        (r) => r.bytes,
        () => null
      )
    const [baseB, oursB, theirsB, op] = await Promise.all([stage(1), stage(2), stage(3), this.opState()])
    const abs = join(this.repo.path, path)
    const mergedB = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs) : Buffer.alloc(0)
    const all = [baseB, oursB, theirsB, mergedB].filter((b): b is Buffer => b !== null)
    const hasNul = all.some((b) => b.includes(0))
    const notUtf8 = !hasNul && !all.every((b) => isUtf8(b))
    const binary = hasNul || notUtf8
    const text = (b: Buffer | null): string | null => (b === null ? null : b.toString('utf8'))
    const [base, ours, theirs, merged] = [text(baseB), text(oursB), text(theirsB), mergedB.toString('utf8')]
    const st = await this.status()
    const theirsLabel =
      op.kind === 'merge'
        ? (/Merge (?:remote-tracking )?branch '?([^'\s]+)'?/.exec(op.head ?? '')?.[1] ?? 'Incoming')
        : op.kind === 'rebase'
          ? 'Commit being replayed'
          : op.kind === 'cherry_pick'
            ? 'Cherry-picked commit'
            : 'Incoming'
    const oursLabel = op.kind === 'rebase' ? (op.onto?.slice(0, 7) ?? 'Base') : (st.branch ?? 'HEAD')
    const diff3 = !binary && base !== null && ours !== null && theirs !== null ? await this.diff3(base, ours, theirs) : null
    return { path, binary, ...(notUtf8 ? { notUtf8 } : {}), base, ours, theirs, merged, diff3, oursLabel, theirsLabel }
  }

  /**
   * The files a merge of `theirs` into `ours` (commits, or a tree for `ours`) would leave conflicted, and the tree it
   * makes otherwise, from git merge-tree: nothing is written to the working tree or the index.
   */
  private async mergeTree(ours: string, theirs: string, base?: string): Promise<{ tree: string; files: string[] }> {
    const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', ...(base ? [`--merge-base=${base}`] : []), ours, theirs]
    const r = await this.runner.run({ cwd: this.repo.path, repoId: this.repo.id, args, okCodes: [1] })
    const [tree, ...rest] = r.stdout.split('\n')
    const end = rest.indexOf('')
    return { tree: tree.trim(), files: r.code === 1 ? [...new Set(end < 0 ? rest : rest.slice(0, end))] : [] }
  }

  /** Commits a rebase of `branch` onto `onto` replays one by one, as far as the first that conflicts. */
  private async rebaseForecast(branch: string, onto: string): Promise<ConflictForecast> {
    const out = await this.git(['rev-list', '--reverse', '--no-merges', '--cherry-pick', '--right-only', `${onto}...${branch}`])
    const shas = out.split('\n').filter(Boolean)
    // A very long branch: what it would look like all at once.
    if (shas.length > 200) return { files: (await this.mergeTree(onto, branch)).files }
    let cur = onto
    for (const [i, sha] of shas.entries()) {
      const parent = (await this.tryGit(['rev-parse', '--verify', '-q', `${sha}^`]))?.trim()
      if (!parent) continue
      const r = await this.mergeTree(cur, sha, parent)
      if (r.files.length) {
        const summary = (await this.git(['log', '-1', '--format=%s', sha])).trim()
        return { files: r.files, stopAt: { sha, summary, step: i + 1, total: shas.length } }
      }
      cur = r.tree
    }
    return { files: [] }
  }

  async forecast(
    p: { kind: 'merge'; into: string; from: string } | { kind: 'rebase'; branch: string; onto: string } | { kind: 'pull'; rebase: boolean }
  ): Promise<ConflictForecast> {
    if (p.kind === 'merge') return { files: (await this.mergeTree(this.safeRev(p.into), this.safeRev(p.from))).files }
    if (p.kind === 'rebase') return this.rebaseForecast(this.safeRev(p.branch), this.safeRev(p.onto))
    // As of the last fetch: the remote branch as it was then.
    const up = (await this.tryGit(['rev-parse', '--verify', '-q', '@{upstream}']))?.trim()
    if (!up) return { files: [] }
    return p.rebase ? this.rebaseForecast('HEAD', up) : { files: (await this.mergeTree('HEAD', up)).files }
  }

  /** Re-merges the three versions in a temp folder with the ancestor's lines kept (git merge-file --diff3). */
  private async diff3(base: string, ours: string, theirs: string): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), 'caboose-merge-'))
    try {
      const f = (name: string, text: string): string => {
        const p = join(dir, name)
        writeFileSync(p, text)
        return p
      }
      const args = [
        'merge-file',
        '-p',
        '--diff3',
        '-L',
        'ours',
        '-L',
        'base',
        '-L',
        'theirs',
        f('ours', ours),
        f('base', base),
        f('theirs', theirs)
      ]
      // Exit code = number of conflicts (capped at 127).
      const r = await this.runner.run({ cwd: dir, args, okCodes: Array.from({ length: 127 }, (_, i) => i + 1) })
      return r.stdout
    } catch {
      return null
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async resolve(rawPath: string, content: string): Promise<void> {
    const path = this.safePath(rawPath)
    // The merge tool's text is UTF-8: written over a file in another encoding, every character outside ASCII turned
    // into U+FFFD, not only in the conflicts. (Those files are offered as whole versions; this is the safety net.)
    const abs = join(this.repo.path, path)
    if (existsSync(abs) && !isUtf8(readFileSync(abs)))
      throw invalid(
        `${path} isn’t UTF-8 text, so saving it from here would damage its characters. Keep one whole version, or use your merge tool.`
      )
    writeFileSync(abs, content)
    await this.mut(['add', '--', lit(path)])
  }

  async take(rawPath: string, side: 'ours' | 'theirs'): Promise<void> {
    const path = this.safePath(rawPath)
    // In a delete / modify conflict the deleting side has no version: taking it means deleting the file.
    const has = await this.tryGit(['cat-file', '-e', `:${side === 'ours' ? 2 : 3}:${path}`])
    if (has === null) {
      await this.mut(['rm', '-q', '--', lit(path)])
      return
    }
    await this.mut(['checkout', side === 'ours' ? '--ours' : '--theirs', '--', lit(path)])
    await this.mut(['add', '--', lit(path)])
  }

  /**
   * The file merged again from the same two sides, each other way git can (git merge-tree with a strategy option, in
   * memory: the working tree and the index stay as they are). The markers keep the base's lines, diff3 style. For a
   * rebase or a cherry-pick, the commit is merged against its parent, as git does.
   */
  async mergeAgain(rawPath: string): Promise<MergeAgain[]> {
    const path = this.safePath(rawPath)
    const op = await this.opState()
    const incoming = { merge: 'MERGE_HEAD', rebase: 'REBASE_HEAD', cherry_pick: 'CHERRY_PICK_HEAD' }[op.kind as string]
    const theirs = incoming ? (await this.tryGit(['rev-parse', '--verify', '-q', incoming]))?.trim() : undefined
    if (!theirs) return []
    const base = op.kind === 'merge' ? [] : [`--merge-base=${theirs}^`]
    const options: Record<MergeAgainHow, string> = {
      'ignore-space': 'ignore-space-change',
      patience: 'diff-algorithm=patience',
      histogram: 'diff-algorithm=histogram'
    }
    const out: MergeAgain[] = []
    for (const how of Object.keys(options) as MergeAgainHow[]) {
      const args = [
        '-c',
        'merge.conflictStyle=diff3',
        'merge-tree',
        '--write-tree',
        '--no-messages',
        ...base,
        '-X',
        options[how],
        'HEAD',
        theirs
      ]
      const r = await this.runner.run({ cwd: this.repo.path, repoId: this.repo.id, args, okCodes: [1] }).catch(() => null)
      const tree = r?.stdout.split('\n')[0].trim()
      const merged = tree ? await this.tryGit(['cat-file', '-p', `${tree}:${path}`]) : null
      if (merged === null || merged.includes('\0')) continue
      out.push({ how, merged, conflicts: (merged.match(/^<<<<<<<( |$)/gm) ?? []).length })
    }
    return out
  }

  /**
   * Why each side has the lines it has: the commits on that side, since the two split, that changed them (git log
   * -L). Ours is HEAD; theirs is what's being merged, replayed or picked. Null where it can't be told.
   */
  async conflictWhy(
    rawPath: string,
    ranges: Array<{ ours: [number, number] | null; theirs: [number, number] | null }>
  ): Promise<Array<{ ours: ConflictWhy | null; theirs: ConflictWhy | null }>> {
    const path = this.safePath(rawPath)
    const op = await this.opState()
    const incoming = { merge: 'MERGE_HEAD', rebase: 'REBASE_HEAD', cherry_pick: 'CHERRY_PICK_HEAD' }[op.kind as string]
    const theirs = incoming ? (await this.tryGit(['rev-parse', '--verify', '-q', incoming]))?.trim() : undefined
    const base = theirs ? (await this.tryGit(['merge-base', 'HEAD', theirs]))?.trim() : undefined
    if (!theirs || !base) return ranges.map(() => ({ ours: null, theirs: null }))
    const log = async (tip: string, r: [number, number] | null): Promise<ConflictWhy | null> => {
      if (!r) return null
      const out = await this.tryGit([
        'log',
        '-s',
        '-n',
        '4',
        '--format=%H%x1f%s%x1f%an%x1f%at',
        `-L${r[0]},${r[1]}:${path}`,
        `${base}..${tip}`
      ])
      if (out === null) return null
      const commits = out
        .split('\n')
        .filter((l) => l.includes('\x1f'))
        .map((l) => {
          const [sha, summary, author, at] = l.split('\x1f')
          return { sha, summary, author, time: Number(at) }
        })
      return { commits: commits.slice(0, 3), more: commits.length > 3 }
    }
    const out: Array<{ ours: ConflictWhy | null; theirs: ConflictWhy | null }> = []
    for (const r of ranges) out.push({ ours: await log('HEAD', r.ours), theirs: await log(theirs, r.theirs) })
    return out
  }

  async continueOp(): Promise<OpResult> {
    const op = await this.opState()
    const st = await this.status()
    if (st.changes.some((c) => c.conflicted)) throw invalid('Some files still have conflicts. Resolve them first.')
    const cmd: Record<string, string[]> = {
      merge: ['commit', '--no-edit'],
      rebase: ['rebase', '--continue'],
      cherry_pick: ['cherry-pick', '--continue'],
      revert: ['revert', '--continue']
    }
    if (op.kind === 'none') return { result: 'nothing' }
    // Stopped to edit a commit: git would only say to resolve conflicts there aren't.
    if (op.edit && (await this.tryGit(['diff', '--quiet'])) === null) {
      throw invalid('Stage or discard your changes first. Staged changes go into this commit when you continue.')
    }
    try {
      await this.mut(cmd[op.kind])
    } catch (e) {
      if ((await this.opState()).kind !== 'none') return this.stopped()
      throw e
    }
    return (await this.opState()).kind === 'none' ? { result: 'ok' } : this.stopped()
  }

  /** A rebase that stopped again: at a commit to edit, or on conflicts. */
  private async stopped(): Promise<OpResult> {
    return (await this.opState()).edit ? { result: 'paused' } : { result: 'conflicts' }
  }

  async abortOp(): Promise<void> {
    const op = await this.opState()
    const cmd: Record<string, string[]> = {
      merge: ['merge', '--abort'],
      rebase: ['rebase', '--abort'],
      cherry_pick: ['cherry-pick', '--abort'],
      revert: ['revert', '--abort']
    }
    if (op.kind !== 'none') await this.mut(cmd[op.kind])
  }

  async skipOp(): Promise<OpResult> {
    const op = await this.opState()
    if (op.kind !== 'rebase') throw invalid('Only a rebase can skip a commit.')
    try {
      await this.mut(['rebase', '--skip'])
    } catch (e) {
      if ((await this.opState()).kind !== 'none') return this.stopped()
      throw e
    }
    return (await this.opState()).kind === 'none' ? { result: 'ok' } : this.stopped()
  }

  // ---------- partial staging and ignore ----------

  /** Stages, unstages or discards one hunk or some of its lines. Returns the patch applied (for undo). */
  async applyPartial(input: {
    path: string
    source: 'worktree' | 'index'
    hunk: number
    header: string
    lines: number[] | null
    action: 'stage' | 'unstage' | 'discard'
    full: boolean
    context?: number
  }): Promise<string> {
    const path = this.safePath(input.path)
    if ((input.action === 'unstage') !== (input.source === 'index'))
      throw invalid('Stage and discard work on unstaged changes; unstage works on staged ones.')
    const untracked = input.source === 'worktree' && (await this.git(['ls-files', '-z', '--', lit(path)])).length === 0
    if (untracked && input.action === 'discard')
      throw invalid('This file is new, so there’s no earlier version to go back to. Discard the whole file instead.')
    // A new file needs an (empty) index entry before part of it can be staged.
    if (untracked) await this.mut(['add', '-N', '--', lit(path)])
    const base = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', ...unified(input.full, input.context)]
    const raw = await this.git(
      input.source === 'index' ? ['diff', '--cached', ...base, '--', lit(path)] : ['diff', ...base, '--', lit(path)]
    )
    const undoIntent = async (): Promise<void> => {
      if (untracked) await this.mut(['rm', '--cached', '-q', '--', lit(path)])
    }
    if (/^(rename from|Binary files|GIT binary patch)/m.test(raw)) {
      await undoIntent()
      throw invalid('Renamed and binary files can only be staged as a whole.')
    }
    const built = buildPartialPatch(raw, input.hunk, input.lines, input.action !== 'stage')
    if (!built || built.header !== input.header) {
      await undoIntent()
      throw new GcFail('changed_outside', 'This file changed since it was shown. Look at it again, then retry.')
    }
    const args =
      input.action === 'stage'
        ? ['apply', '--cached', '--recount', '--whitespace=nowarn', '-']
        : input.action === 'unstage'
          ? ['apply', '--cached', '--reverse', '--recount', '--whitespace=nowarn', '-']
          : ['apply', '--reverse', '--recount', '--whitespace=nowarn', '-']
    await this.mut(args, { stdin: built.patch })
    return built.patch
  }

  /** Re-applies (or reverses again) a patch from a line discard, for undo / redo. */
  async applyWorktreePatch(patch: string, reverse: boolean): Promise<void> {
    await this.mut(['apply', ...(reverse ? ['--reverse'] : []), '--recount', '--whitespace=nowarn', '-'], { stdin: patch })
  }

  /** The root .gitignore, or null when there isn't one. */
  readGitignore(): string | null {
    const file = join(this.repo.path, '.gitignore')
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }

  writeGitignore(text: string | null): void {
    const file = join(this.repo.path, '.gitignore')
    if (text === null) rmSync(file, { force: true })
    else writeFileSync(file, text)
  }

  /** .git/info/exclude: ignore rules for this copy of the repository only (shared by its worktrees), never committed. */
  private async excludeFile(): Promise<string> {
    return resolve(this.repo.path, (await this.git(['rev-parse', '--git-path', 'info/exclude'])).trim())
  }

  async readExclude(): Promise<string | null> {
    const file = await this.excludeFile()
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }

  async writeExclude(text: string | null): Promise<void> {
    const file = await this.excludeFile()
    if (text === null) rmSync(file, { force: true })
    else {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
    }
  }

  /** Tracked files that the ignore rules cover (files someone added on purpose, or that are about to stop being tracked). */
  private async trackedIgnored(): Promise<Set<string>> {
    return new Set((await this.git(['ls-files', '-z', '-c', '-i', '--exclude-standard'])).split('\0').filter(Boolean))
  }

  /** Stops tracking these files (they stay on disk), whatever is staged for them. */
  async untrack(paths: string[]): Promise<void> {
    if (!paths.length) return
    const spec = this.safePaths(paths)
      .map((p) => `:(literal)${p}\0`)
      .join('')
    await this.mut(['rm', '--cached', '-f', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: spec })
  }

  /** Index entries for these paths, as `git update-index --index-info` reads them back. */
  async indexEntries(paths: string[]): Promise<string> {
    const want = new Set(paths)
    return (await this.git(['ls-files', '-z', '-s']))
      .split('\0')
      .filter((e) => want.has(e.slice(e.indexOf('\t') + 1)))
      .map((e) => `${e}\0`)
      .join('')
  }

  /** Puts back index entries saved by indexEntries, skipping any path that's tracked again. */
  async restoreIndex(entries: string): Promise<void> {
    const tracked = new Set((await this.git(['ls-files', '-z'])).split('\0'))
    const back = entries.split('\0').filter((e) => e && !tracked.has(e.slice(e.indexOf('\t') + 1)))
    if (back.length) await this.mut(['update-index', '-z', '--index-info'], { stdin: back.map((e) => `${e}\0`).join('') })
  }

  /**
   * Adds lines to the root .gitignore, then stops tracking the tracked files they now cover: without that,
   * .gitignore doesn't apply to them. Returns what an undo needs to put both back.
   * `local`: to .git/info/exclude instead, for this computer only. Tracked files stay tracked: untracking them
   * would be committed, and reach everyone.
   */
  async ignore(patterns: string[], local = false): Promise<{ before: string | null; after: string; untracked: string[]; index: string }> {
    const lines = patterns.map((p) => p.trim())
    if (!lines.length || lines.some((p) => !p || /[\r\n\0]/.test(p))) throw invalid('Enter one pattern per line.')
    const name = local ? '.git/info/exclude' : '.gitignore'
    const before = local ? await this.readExclude() : this.readGitignore()
    const cur = before ?? ''
    const have = new Set(cur.split(/\r?\n/))
    const add = [...new Set(lines)].filter((p) => !have.has(p))
    if (!add.length) throw invalid(lines.length === 1 ? `${name} already has “${lines[0]}”.` : `${name} already has those lines.`)
    const eol = cur.includes('\r\n') ? '\r\n' : '\n'
    const after = cur + (cur && !cur.endsWith('\n') ? eol : '') + add.map((p) => p + eol).join('')
    if (local) {
      await this.writeExclude(after)
      return { before, after, untracked: [], index: '' }
    }
    const already = await this.trackedIgnored()
    this.writeGitignore(after)
    const untracked = [...(await this.trackedIgnored())].filter((p) => !already.has(p))
    const index = await this.indexEntries(untracked)
    await this.untrack(untracked)
    return { before, after, untracked, index }
  }

  // ---------- patches ----------

  /** These commits as one mailbox of patches (git format-patch), oldest first, each with its author and message. */
  async formatPatch(shas: string[]): Promise<string> {
    const revs = shas.map((s) => this.safeRev(s))
    if ((await this.git(['rev-list', '--no-walk', '--merges', ...revs])).trim()) throw invalid('Merge commits can’t be made into patches.')
    // One commit alone would mean "everything since it": -1 says just it.
    return this.git(['format-patch', '--stdout', '--binary', ...(revs.length === 1 ? ['-1'] : ['--no-walk']), ...revs])
  }

  /** Uncommitted changes as a plain diff: the staged ones, the rest (new files included), or all of them. */
  async changesPatch(scope: 'staged' | 'unstaged' | 'all', paths?: string[]): Promise<string> {
    const spec = paths ? ['--', ...this.safePaths(paths).map((p) => `:(literal)${p}`)] : []
    const base = ['--no-color', '--no-ext-diff', '--binary', '-M', '--src-prefix=a/', '--dst-prefix=b/']
    // Before the first commit, "all" is everything against an empty tree.
    const head = (await this.headSha()) ?? EMPTY_TREE
    let out = await this.git(
      scope === 'staged'
        ? ['diff', '--cached', ...base, ...spec]
        : scope === 'all'
          ? ['diff', ...base, head, ...spec]
          : ['diff', ...base, ...spec]
    )
    if (scope !== 'staged') {
      const untracked = (await this.git(['ls-files', '-z', '--others', '--exclude-standard', ...spec])).split('\0').filter(Boolean)
      for (const p of untracked) out += await this.git(['diff', ...base, '--no-index', '--', '/dev/null', p], { okCodes: [1] })
    }
    if (!out.trim()) throw invalid('There are no changes there to make a patch of.')
    return out
  }

  /**
   * The patch's text. git writes its own lines (diff --git, From <sha>) with LF; when those end in CRLF, something
   * on the way (a browser, an editor, the Windows clipboard) turned every line into CRLF, and it's turned back.
   */
  private patchText(source: PatchSource): string {
    const text = source.kind === 'text' ? source.text : this.readPatchFile(source.path)
    return /^(diff --git |From [0-9a-f]{40} )[^\n]*\r\n/m.test(text) ? text.replace(/\r\n/g, '\n') : text
  }

  private readPatchFile(path: string): string {
    let size: number
    try {
      size = statSync(path).size
    } catch {
      throw invalid(`Couldn’t read ${path}.`)
    }
    if (size > MAX_PATCH_BYTES) throw invalid('That file is too big for a patch (over 50 MB).')
    return readFileSync(path, 'utf8')
  }

  /** What a patch changes, and whether it applies to `target` as things are now. */
  async patchCheck(source: PatchSource, target: PatchTarget): Promise<PatchPreview> {
    const text = this.patchText(source)
    const commits = parseMailbox(text)
    const stat = await this.raw(['apply', '--numstat', '-'], { stdin: text })
    const files = stat.code
      ? []
      : stat.stdout
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [a, r, ...p] = l.split('\t')
            return { path: p.join('\t'), added: a === '-' ? null : Number(a), removed: r === '-' ? null : Number(r) }
          })
    if (!files.length) return { files, commits, problem: 'This isn’t a patch git can read.' }
    if (target === 'commits') {
      if (!commits.length)
        return { files, commits, problem: 'This patch has no commits in it, only changes. Apply it to your working files instead.' }
      const op = await this.opState()
      if (op.kind !== 'none') return { files, commits, problem: `Finish or abort the ${op.kind.replace('_', '-')} first.` }
      if (await this.headSha()) {
        const staged = await this.raw(['diff', '--cached', '--quiet'])
        if (staged.code)
          return {
            files,
            commits,
            problem: 'Commit or unstage your staged changes first: the patch’s commits are made from a clean index.'
          }
      }
    }
    const check = await this.raw(['apply', '--check', ...(target === 'worktree' ? [] : ['--index']), '-'], { stdin: text })
    return { files, commits, problem: check.code ? patchProblem(check.stderr) : null }
  }

  /**
   * Applies a patch: to the working files, to the staged changes and the files, or as new commits with their
   * authors and messages (git am; stopped and undone if one doesn't apply). Returns the text applied, for undo.
   */
  async applyPatchSource(source: PatchSource, target: PatchTarget): Promise<{ text: string; commits: number }> {
    const text = this.patchText(source)
    const pre = await this.patchCheck({ kind: 'text', text }, target)
    if (pre.problem) throw invalid(pre.problem)
    if (target !== 'commits') {
      await this.mut(['apply', ...(target === 'index' ? ['--index'] : []), '--whitespace=nowarn', '-'], { stdin: text })
      return { text, commits: 0 }
    }
    // Without --keep-cr, git am drops every line's CR, which breaks patches to CRLF files (patchText fixed any CRLF mailbox).
    const r = await this.raw(['am', '--quiet', '--whitespace=nowarn', '--keep-cr'], { stdin: text, mutating: true })
    if (r.code) {
      await this.tryGit(['am', '--abort'], { mutating: true })
      throw invalid(patchProblem(`${r.stderr}\n${r.stdout}`))
    }
    return { text, commits: pre.commits.length }
  }

  /** Takes an applied patch back out (undo), or puts it in again (redo). */
  async reapplyPatch(text: string, cached: boolean, reverse: boolean): Promise<void> {
    await this.mut(['apply', ...(cached ? ['--index'] : []), ...(reverse ? ['--reverse'] : []), '--whitespace=nowarn', '-'], {
      stdin: text
    })
  }

  // ---------- stash ----------

  async stashIndex(sha: string): Promise<number> {
    this.safeRev(sha)
    const out = (await this.tryGit(['stash', 'list', '--format=%H'])) ?? ''
    const i = out.split('\n').indexOf(sha)
    if (i < 0) throw new GcFail('changed_outside', 'That stash is gone. It may have been applied or dropped elsewhere.')
    return i
  }

  /**
   * Stashes the uncommitted changes. With `paths`, only those files; the stash is then narrowed so it holds only
   * them (see narrowStash).
   */
  async stashSave(message: string, stagedOnly: boolean, includeUntracked: boolean, paths?: string[], keepIndex = false): Promise<OpResult> {
    const before = await this.tryGit(['rev-parse', '-q', '--verify', 'refs/stash'])
    const args = ['stash', 'push', '-q']
    if (message.trim()) args.push('-m', message.trim())
    if (stagedOnly) args.push('--staged')
    else {
      if (includeUntracked) args.push('--include-untracked')
      if (keepIndex) args.push('--keep-index')
    }
    // Paths go on stdin: a long list would overflow the command line. They're file names, not patterns: a "*" or
    // ":" in one means only itself.
    if (paths) args.push('--pathspec-from-file=-', '--pathspec-file-nul')
    await this.mut(args, paths ? { stdin: this.safePaths(paths).join('\0'), extraEnv: { GIT_LITERAL_PATHSPECS: '1' } } : undefined)
    const after = await this.tryGit(['rev-parse', '-q', '--verify', 'refs/stash'])
    if (!after || after === before)
      return {
        result: 'nothing',
        message: paths ? 'Those files have no changes to stash.' : stagedOnly ? 'Nothing staged to stash.' : 'No changes to stash.'
      }
    if (paths) await this.narrowStash(after.trim(), this.safePaths(paths))
    return { result: 'ok' }
  }

  /**
   * git stash push with paths takes only those files out of the working copy, but records the whole index in the
   * stash, so the other staged files would show up in it (and come back with it). The newest stash is rewritten
   * to hold only `paths`: its index and files are HEAD with only those paths changed. New files are already only those.
   */
  private async narrowStash(stash: string, paths: string[]): Promise<void> {
    const [, head, index, untracked] = (await this.git(['rev-list', '--parents', '-n1', stash])).trim().split(' ')
    const literal = { GIT_LITERAL_PATHSPECS: '1' }
    const dir = mkdtempSync(join(tmpdir(), 'caboose-stash-'))
    const treeOf = async (from: string): Promise<string> => {
      const env = { extraEnv: { ...literal, GIT_INDEX_FILE: join(dir, 'index') } }
      await this.git(['read-tree', head], env)
      // mode, object and path for each path the stash has; mode 0 takes a path out (it isn't in that side).
      const has = new Map<string, string>()
      for (const entry of (await this.git(['ls-tree', '-z', '-r', from, '--', ...paths], env)).split('\0').filter(Boolean)) {
        const tab = entry.indexOf('\t')
        const [mode, , sha] = entry.slice(0, tab).split(' ')
        has.set(entry.slice(tab + 1), `${mode} ${sha}`)
      }
      const zero = '0'.repeat(40)
      const info = [...new Set([...paths, ...has.keys()])].map((p) => `${has.get(p) ?? `0 ${zero}`}\t${p}`)
      await this.git(['update-index', '-z', '--index-info'], { ...env, stdin: info.join('\0') + '\0' })
      return (await this.git(['write-tree'], env)).trim()
    }
    try {
      const message = (await this.git(['log', '-1', '--format=%gs', '-g', 'refs/stash'])).trim()
      const subject = (sha: string): Promise<string> => this.git(['log', '-1', '--format=%B', sha])
      const newIndex = (
        await this.git(['commit-tree', '--no-gpg-sign', await treeOf(index), '-p', head], { stdin: await subject(index) })
      ).trim()
      const parents = ['-p', head, '-p', newIndex, ...(untracked ? ['-p', untracked] : [])]
      const narrowed = (
        await this.git(['commit-tree', '--no-gpg-sign', await treeOf(stash), ...parents], { stdin: await subject(stash) })
      ).trim()
      await this.stashStore(narrowed, message)
      await this.mut(['stash', 'drop', '-q', 'stash@{1}'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /**
   * Stashes one block, or some of its lines, of a file's unstaged changes, and takes them out of the file.
   * The stash is built by hand so it holds only those lines: its index part is HEAD, and its files are HEAD with
   * the lines applied, in a temporary index. That needs the file's index to match HEAD, so a file with staged
   * changes, or a new one, is stashed whole instead.
   */
  async stashLines(input: {
    path: string
    hunk: number
    header: string
    lines: number[] | null
    full: boolean
    context?: number
    message: string
  }): Promise<OpResult> {
    const path = this.safePath(input.path)
    const head = (await this.headSha()) ?? null
    if (!head) throw invalid('There’s no commit yet to stash against. Make the first commit, then stash.')
    if ((await this.git(['ls-files', '-z', '--', lit(path)])).length === 0)
      throw invalid('This file is new, so only all of it can be stashed. Stash the whole file from its menu.')
    if ((await this.tryGit(['diff', '--cached', '--quiet', '--no-ext-diff', 'HEAD', '--', lit(path)])) === null)
      throw invalid(
        'Part of this file is staged, so only all of it can be stashed. Unstage it first, or stash the whole file from its menu.'
      )
    // The same diff the window shows, so the hunk and its lines are the ones picked.
    const base = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', ...unified(input.full, input.context)]
    const raw = await this.git(['diff', ...base, '--', lit(path)])
    if (/^(new file mode|rename from|Binary files|GIT binary patch)/m.test(raw))
      throw invalid('New, renamed and binary files can only be stashed as a whole.')
    const forward = buildPartialPatch(raw, input.hunk, input.lines, false)
    const reverse = buildPartialPatch(raw, input.hunk, input.lines, true)
    if (!forward || !reverse || forward.header !== input.header)
      throw new GcFail('changed_outside', 'This file changed since it was shown. Look at it again, then retry.')

    // The stash's files: HEAD plus the lines, in an index of its own so the real one isn't touched.
    const dir = mkdtempSync(join(tmpdir(), 'caboose-stash-'))
    let tree: string
    try {
      const env = { extraEnv: { GIT_INDEX_FILE: join(dir, 'index') } }
      await this.git(['read-tree', head], env)
      await this.git(['apply', '--cached', '--recount', '--whitespace=nowarn', '-'], { ...env, stdin: forward.patch })
      tree = (await this.git(['write-tree'], env)).trim()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    // The messages git stash itself writes.
    const branch = (await this.tryGit(['symbolic-ref', '-q', '--short', 'HEAD']))?.trim() || '(no branch)'
    const subject = (await this.git(['log', '-1', '--format=%h %s', head])).trim()
    const name = input.message.trim() ? `On ${branch}: ${input.message.trim()}` : `WIP on ${branch}: ${subject}`
    const headTree = (await this.git(['rev-parse', `${head}^{tree}`])).trim()
    const index = (
      await this.git(['commit-tree', '--no-gpg-sign', headTree, '-p', head], { stdin: `index on ${branch}: ${subject}\n` })
    ).trim()
    const stash = (await this.git(['commit-tree', '--no-gpg-sign', tree, '-p', head, '-p', index], { stdin: name + '\n' })).trim()
    await this.stashStore(stash, name)
    // Out of the file, as Discard does. If that fails, the stash goes again: nothing has changed.
    try {
      await this.mut(['apply', '--reverse', '--recount', '--whitespace=nowarn', '-'], { stdin: reverse.patch })
    } catch (e) {
      const i = await this.stashIndex(stash).catch(() => -1)
      if (i >= 0) await this.tryGit(['stash', 'drop', '-q', `stash@{${i}}`], { mutating: true })
      throw e
    }
    return { result: 'ok' }
  }

  /** git stash branch: a new branch at the commit the stash was made on, checked out, the stash applied and deleted. */
  async stashBranch(sha: string, name: string): Promise<void> {
    await this.safeBranchName(name)
    const index = await this.stashIndex(sha)
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    if (await this.hasTrackedChanges()) throw invalid('Commit or stash your changes first: the new branch starts from an older commit.')
    await this.mut(['stash', 'branch', name, `stash@{${index}}`])
  }

  async stashApply(sha: string, pop: boolean): Promise<OpResult> {
    const index = await this.stashIndex(sha)
    try {
      await this.mut(['stash', 'apply', '-q', '--index', sha])
    } catch (e) {
      // git won't apply a stash over files with local changes, even far from its lines: the usual case after
      // stashing some lines of a file. A stash of unstaged changes only can be merged into the files one by one instead.
      if (e instanceof GcFail && /would be overwritten/.test(e.detail ?? '')) {
        if (!(await this.applyStashOnto(sha)))
          throw invalid(
            'The stash changes files you’ve changed since, in the same places or with staged changes. Commit or stash those changes first, then try again.'
          )
        if (pop) await this.mut(['stash', 'drop', '-q', `stash@{${index}}`])
        return { result: 'ok' }
      }
      const st = await this.status()
      if (st.changes.some((c) => c.conflicted)) {
        return { result: 'conflicts', message: pop ? 'The stash was kept, because applying it hit conflicts.' : undefined }
      }
      // --index fails when the staged part no longer applies cleanly ("conflicts in index. Try without --index."):
      // retry without restoring the index. Not on any message that says "index": "could not write index" (another
      // process held the lock) retried this way and dropped the staged part for nothing.
      if (e instanceof GcFail && /conflicts in index|could not restore untracked/i.test(e.detail ?? ''))
        await this.mut(['stash', 'apply', '-q', sha])
      else throw e
    }
    if (pop) await this.mut(['stash', 'drop', '-q', `stash@{${index}}`])
    return { result: 'ok' }
  }

  /**
   * Merges a stash's changes into the files, one three-way merge per file (base HEAD, ours the file on disk,
   * theirs the stash), as git stash apply would if it didn't refuse files with local changes. Only for a stash
   * with no staged part and no new files, and only when every file merges cleanly; otherwise nothing is written.
   * True when it did.
   */
  private async applyStashOnto(sha: string): Promise<boolean> {
    const [, head, index, untracked] = (await this.git(['rev-list', '--parents', '-n1', sha])).trim().split(' ')
    if (untracked) return false
    const [headTree, indexTree] = (await this.git(['rev-parse', `${head}^{tree}`, `${index}^{tree}`])).trim().split('\n')
    if (headTree !== indexTree) return false
    const changed = (await this.git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', head, sha])).split('\0').filter(Boolean)
    const paths: string[] = []
    for (let i = 0; i < changed.length; i += 2) {
      // Only changed files: one the stash adds or deletes would need more than a merge of lines.
      if (changed[i] !== 'M') return false
      paths.push(this.safePath(changed[i + 1]))
    }
    if (!paths.length) return true
    const dir = mkdtempSync(join(tmpdir(), 'caboose-stash-'))
    try {
      // Each side checked out by git into a folder of its own, so the bytes (and line endings) are git's.
      const side = async (name: string, rev: string): Promise<string> => {
        const out = join(dir, name)
        mkdirSync(out)
        const env = { extraEnv: { GIT_INDEX_FILE: join(dir, `${name}.index`), GIT_LITERAL_PATHSPECS: '1' } }
        await this.git(['read-tree', rev], env)
        await this.git([`--work-tree=${out}`, 'checkout-index', '-f', '--', ...paths], env)
        return out
      }
      const base = await side('base', head)
      const theirs = await side('theirs', sha)
      const merged = join(dir, 'ours')
      for (const p of paths) {
        const mine = join(this.repo.path, p)
        if (!existsSync(mine)) return false
        const out = join(merged, p)
        mkdirSync(join(out, '..'), { recursive: true })
        copyFileSync(mine, out)
        // Non-zero on conflicts (or a binary file): then leave everything as it is.
        if ((await this.tryGit(['merge-file', '-q', out, join(base, p), join(theirs, p)])) === null) return false
      }
      for (const p of paths) copyFileSync(join(merged, p), join(this.repo.path, p))
      return true
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async stashDrop(sha: string): Promise<string> {
    const index = await this.stashIndex(sha)
    const message = (await this.git(['log', '-1', '--format=%gs', '-g', `stash@{${index}}`])).trim()
    await this.mut(['stash', 'drop', '-q', `stash@{${index}}`])
    return message
  }

  /** git has no stash rename: drop the entry and store the same commit again with the new message (it moves to the top). */
  async stashRename(sha: string, message: string): Promise<void> {
    const m = message.trim()
    if (!m || /[\r\n]/.test(m)) throw invalid('Give the stash a one-line name.')
    const index = await this.stashIndex(sha)
    await this.mut(['stash', 'drop', '-q', `stash@{${index}}`])
    await this.stashStore(sha, m)
  }

  async stashStore(sha: string, message: string): Promise<void> {
    await this.mut(['stash', 'store', '-q', '-m', message, this.safeRev(sha)])
  }

  // ---------- tags ----------

  async safeTagName(name: string): Promise<string> {
    if (!name || name.startsWith('-')) throw invalid('Tag names can’t start with “-”.')
    if ((await this.tryGit(['check-ref-format', `refs/tags/${name}`])) === null) throw invalid(`“${name}” isn’t a valid tag name.`)
    return name
  }

  async createTag(name: string, at: string, message: string | null): Promise<void> {
    await this.safeTagName(name)
    this.safeRev(at)
    if (await this.tryGit(['rev-parse', '-q', '--verify', `refs/tags/${name}`])) throw invalid(`A tag called “${name}” already exists.`)
    if (message?.trim()) await this.mut(['tag', '-a', '-F', '-', name, at], { stdin: message.trim() + '\n' })
    else await this.mut(['tag', name, at])
  }

  /** Deletes a local tag; returns the object it pointed at so undo can put it back. */
  async deleteTag(name: string): Promise<string> {
    this.safeRev(name)
    const obj = (await this.git(['rev-parse', '--verify', `refs/tags/${name}`])).trim()
    await this.mut(['tag', '-d', name])
    return obj
  }

  async pushTag(name: string, remote: string, opId: string, del: boolean): Promise<void> {
    this.safeRev(name)
    this.safeRev(remote)
    const spec = `refs/tags/${name}`
    await this.mut(del ? ['push', remote, '--delete', spec] : ['push', remote, spec], { opId, timeoutMs: 300_000 })
  }

  /** Pushes several tags in one go, or deletes them on `remote` (`del`). */
  async pushTags(names: string[], remote: string, opId: string, del: boolean): Promise<void> {
    this.safeRev(remote)
    const specs = names.map((n) => `refs/tags/${this.safeRev(n)}`)
    await this.mut(del ? ['push', remote, '--delete', ...specs] : ['push', remote, ...specs], { opId, timeoutMs: 300_000 })
  }

  // ---------- history edits ----------

  async reset(target: string, mode: ResetMode): Promise<void> {
    this.safeRev(target)
    await this.mut(['reset', '-q', `--${mode}`, target])
  }

  /** Snapshot of uncommitted work (tracked files) pinned under a ref, or null if the tree is clean. */
  async pinWork(ref: string): Promise<string | null> {
    const sha = (await this.git(['stash', 'create'])).trim()
    if (!sha) return null
    await this.mut(['update-ref', ref, sha])
    return sha
  }

  private async sequencerResult(e: unknown, kind: 'cherry_pick' | 'revert'): Promise<OpResult> {
    const op = await this.opState()
    if (op.kind === kind) {
      // An empty pick (the change is already here) stops too; skip it rather than leave the user stuck.
      if (e instanceof GcFail && /now empty|nothing to commit/i.test(e.detail ?? '')) {
        const st = await this.status()
        if (!st.changes.some((c) => c.conflicted)) {
          await this.mut([kind === 'cherry_pick' ? 'cherry-pick' : 'revert', '--skip'])
          if ((await this.opState()).kind === 'none') return { result: 'nothing', message: 'Those changes are already on this branch.' }
        }
      }
      return { result: 'conflicts' }
    }
    throw e
  }

  async revert(sha: string): Promise<OpResult> {
    this.safeRev(sha)
    const parents = (await this.git(['rev-list', '--parents', '-n', '1', sha])).trim().split(' ').length - 1
    try {
      await this.mut(['revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), sha])
      return { result: 'ok' }
    } catch (e) {
      return this.sequencerResult(e, 'revert')
    }
  }

  async cherryPick(shas: string[]): Promise<OpResult> {
    if (!shas.length) throw invalid('Pick at least one commit.')
    for (const s of shas) this.safeRev(s)
    try {
      await this.mut(['cherry-pick', ...shas])
      return { result: 'ok' }
    } catch (e) {
      return this.sequencerResult(e, 'cherry_pick')
    }
  }

  private async rangeRows(range: string[]): Promise<RebaseRow[]> {
    const out = await this.git(['log', '--reverse', '--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e', ...range, '--'])
    return out
      .split(RS)
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [sha, authorName, authorEmail, at, summary, body] = r.split(US)
        return { sha, authorName, authorEmail, authorTime: Number(at), summary, body: (body ?? '').trim() }
      })
  }

  /** The rows with their size: files changed, lines added and removed. */
  async withStats(rows: RebaseRow[]): Promise<RebaseRow[]> {
    const stats = new Map<string, RebaseRow['stat']>()
    // A few hundred commits at a time keep the command line short.
    for (let i = 0; i < rows.length; i += 200) {
      const out = await this.git([
        'log',
        '--no-walk=unsorted',
        '--format=%x1e%H',
        '--shortstat',
        ...rows.slice(i, i + 200).map((r) => r.sha),
        '--'
      ])
      for (const part of out.split(RS)) {
        const [sha, ...rest] = part.trim().split('\n')
        if (!sha) continue
        const line = rest.join(' ')
        const n = (re: RegExp): number => Number(re.exec(line)?.[1] ?? 0)
        stats.set(sha.trim(), { files: n(/(\d+) files? changed/), adds: n(/(\d+) insertions?\(\+\)/), dels: n(/(\d+) deletions?\(-\)/) })
      }
    }
    return rows.map((r) => ({ ...r, stat: stats.get(r.sha) ?? { files: 0, adds: 0, dels: 0 } }))
  }

  /** Commits on `tip` that HEAD doesn't have, oldest first, merges left out. */
  async cherryPreview(tip: string): Promise<RebaseRow[]> {
    this.safeRev(tip)
    return this.rangeRows(['--no-merges', '--cherry-pick', '--right-only', `HEAD...${tip}`])
  }

  async rebasePreview(onto: string): Promise<RebasePreview> {
    this.safeRev(onto)
    const st = await this.status()
    const merges = Number((await this.git(['rev-list', '--count', '--min-parents=2', `${onto}..HEAD`])).trim())
    const rows = await this.rangeRows(['--no-merges', `${onto}..HEAD`])
    const updateRefs = (await this.tryGit(['config', '--type=bool', 'rebase.updateRefs']))?.trim() === 'true'
    return { branch: st.branch, onto, rows, merges, stacked: await this.stackedOn(rows, st.branch), updateRefs }
  }

  /**
   * Local branches other than `current` whose tips are among `rows`: stacked on those commits. One checked out in
   * another worktree is left out, as git leaves it.
   */
  private async stackedOn(rows: RebaseRow[], current: string | null): Promise<Array<{ name: string; sha: string }>> {
    const shas = new Set(rows.map((r) => r.sha))
    const out = await this.git(['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(worktreepath)', 'refs/heads'])
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\0'))
      .filter(([name, sha, wt]) => name !== current && shas.has(sha) && !wt)
      .map(([name, sha]) => ({ name, sha }))
  }

  /** Local branch tips but `except`'s (the one being rebased), for undo to put back any a rebase moved along. */
  async branchTips(except: string | null): Promise<Array<{ name: string; sha: string }>> {
    const out = await this.git(['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'])
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\0'))
      .filter(([name]) => name !== except)
      .map(([name, sha]) => ({ name, sha }))
  }

  /**
   * Moves the commits after `from` (an older commit on the current branch) onto `onto`: git rebase --onto. With
   * `updateRefs`, branches stacked on those commits move along.
   */
  async rebaseFrom(from: string, onto: string, updateRefs: boolean): Promise<OpResult> {
    this.safeRev(from)
    this.safeRev(onto)
    const st = await this.status()
    if (!st.branch) throw invalid('Check out a branch first: these commits move with it.')
    if (st.op.kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    if ((await this.tryGit(['merge-base', '--is-ancestor', from, 'HEAD'])) === null) throw invalid(`That commit isn’t on ${st.branch}.`)
    if (await this.hasTrackedChanges()) throw invalid('Commit or stash your changes before rebasing.')
    try {
      const out = await this.mut(['rebase', updateRefs ? '--update-refs' : '--no-update-refs', '--onto', onto, from, st.branch])
      if (/is up to date/i.test(out)) return { result: 'nothing', message: 'Already up to date.' }
      return { result: 'ok' }
    } catch (e) {
      if ((await this.opState()).kind === 'rebase') return { result: 'conflicts' }
      throw e
    }
  }

  /**
   * Runs `git rebase -i` with our own todo list. Rewording uses an `exec git commit --amend` step after the pick,
   * so git never opens an editor. Squash keeps both messages (comment lines stripped). Hooks run (pre-rebase, and
   * pre-commit and commit-msg on a reword) unless `noVerify`, as for a commit; one that refuses stops it all, and the
   * branch is put back as it was.
   */
  async rebaseInteractive(
    onto: string,
    plan: Step[],
    tmpDir: string,
    noVerify = false,
    autostash = false,
    updateRefs = false
  ): Promise<OpResult> {
    this.safeRev(onto)
    const preview = await this.rebasePreview(onto)
    if (preview.merges) throw invalid('This range has merge commits. Interactive rebase here would flatten them, so it isn’t offered.')
    const known = new Set(preview.rows.map((r) => r.sha))
    if (plan.length !== known.size || plan.some((s) => !known.has(s.sha))) {
      throw new GcFail('changed_outside', 'The branch changed since the list was made. Open it again.')
    }
    const firstKept = plan.find((s) => s.action !== 'drop')
    if (firstKept && (firstKept.action === 'squash' || firstKept.action === 'fixup')) {
      throw invalid('The first kept commit can’t be squashed: there’s nothing above it to squash into.')
    }
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    if (!autostash && (await this.hasTrackedChanges())) throw invalid('Commit or stash your changes before rebasing.')
    // Each stacked branch moves to wherever its commit ends up (our todo replaces git's, so its own update-ref lines too).
    const stacked = updateRefs ? preview.stacked : []
    rmSync(tmpDir, { recursive: true, force: true })
    mkdirSync(tmpDir, { recursive: true })
    const lines: string[] = []
    plan.forEach((s, i) => {
      if (s.action === 'reword') {
        const msgFile = join(tmpDir, `msg-${i}.txt`)
        writeFileSync(msgFile, (s.message ?? '').trim() + '\n')
        lines.push(
          `pick ${s.sha}`,
          `exec git commit --amend --only -q ${noVerify ? '--no-verify ' : ''}--cleanup=whitespace -F ${shq(msgFile)}`
        )
      } else lines.push(`${s.action} ${s.sha}`)
      for (const c of s.exec ?? []) lines.push(`exec ${c}`)
      for (const b of stacked) if (b.sha === s.sha) lines.push(`update-ref refs/heads/${b.name}`)
    })
    const todo = join(tmpDir, 'todo.txt')
    writeFileSync(todo, lines.join('\n') + '\n')
    try {
      await this.mut(['rebase', '-i', ...(noVerify ? ['--no-verify'] : []), ...(autostash ? ['--autostash'] : []), onto], {
        extraEnv: { GIT_SEQUENCE_EDITOR: `cp ${shq(todo)}`, GIT_EDITOR: 'true' },
        timeoutMs: 300_000
      })
      // An Edit step stops the rebase without failing.
      return (await this.opState()).kind === 'rebase' ? { result: 'paused' } : { result: 'ok' }
    } catch (e) {
      const detail = e instanceof GcFail ? (e.detail ?? '') : ''
      // What the hook itself printed, without git's own lines around it.
      const said = detail
        .split('\n')
        .map((l) => l.trim())
        .filter(
          (l) =>
            l &&
            !/^(Executing:|warning:|error:|hint:|fatal:|You can fix|git rebase|Stopped at|Rebasing|Execution failed|The pre-rebase hook refused)/i.test(
              l
            )
        )
        .slice(0, 3)
        .join(' ')
      const quote = said ? ` It said: “${said}”` : ''
      if (/pre-rebase hook refused/i.test(detail)) {
        throw new GcFail('git', `The pre-rebase hook refused, so nothing changed.${quote} Tick Skip hooks to rebase anyway.`, detail)
      }
      if ((await this.opState()).kind === 'rebase') {
        // Changes taken out of a commit that no longer apply there: nothing to resolve by hand. Put it all back.
        if (/Execution failed: git apply/i.test(detail)) {
          await this.mut(['rebase', '--abort'])
          throw invalid('Those changes can’t be taken out of the commit cleanly, so nothing changed.')
        }
        // A reword's commit stopped by a hook (pre-commit, commit-msg): not a conflict to sort out. Put it all back.
        if (/Execution failed: git commit/i.test(detail)) {
          await this.mut(['rebase', '--abort'])
          throw new GcFail('git', `A hook refused the new message, so nothing changed.${quote} Tick Skip hooks to go ahead anyway.`, detail)
        }
        return { result: 'conflicts' }
      }
      throw e
    } finally {
      // Reword messages for steps after a conflict are still needed; keep the folder until the rebase ends.
      if ((await this.opState()).kind !== 'rebase') rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  // ---------- rewriting the current branch (reword, squash, move) ----------

  /** The current branch's first-parent line, oldest first. */
  private async headLine(): Promise<string[]> {
    return (await this.git(['rev-list', '--reverse', '--first-parent', 'HEAD'])).split('\n').filter(Boolean)
  }

  private async parentOf(sha: string): Promise<string | null> {
    return (await this.tryGit(['rev-parse', '-q', '--verify', `${this.safeRev(sha)}^`]))?.trim() || null
  }

  /** Replays everything after `onto` with a plan made from the commits (oldest first). */
  private async rewrite(
    onto: string,
    tmpDir: string,
    build: (rows: RebaseRow[]) => Step[],
    noVerify = false,
    autostash = false
  ): Promise<OpResult> {
    const preview = await this.rebasePreview(onto)
    if (preview.merges)
      throw invalid('There are merge commits after this one on the branch, so this can’t be rewritten without flattening them.')
    return this.rebaseInteractive(onto, build(preview.rows), tmpDir, noVerify, autostash)
  }

  /** A commit on the current branch's own line that can be rewritten: full SHA and its parent. */
  private async rewritable(sha: string): Promise<{ full: string; onto: string }> {
    const full = (await this.tryGit(['rev-parse', '-q', '--verify', `${this.safeRev(sha)}^{commit}`]))?.trim()
    if (!full || !(await this.headLine()).includes(full)) throw invalid('That commit isn’t on the current branch’s own line of history.')
    const onto = await this.parentOf(full)
    if (!onto) throw invalid('The very first commit can’t be changed here.')
    if ((await this.rebasePreview(onto)).merges)
      throw invalid('There are merge commits after this one on the branch, so it can’t be changed without flattening them.')
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    return { full, onto }
  }

  private async hasStaged(): Promise<boolean> {
    return !!(await this.git(['diff', '--cached', '--name-only'])).trim()
  }

  // ---------- custom patches: taking changes out of a commit ----------

  /**
   * Takes some of a commit's changes out of it (lazygit's custom patches): a whole file, one block, or some lines.
   * `remove` drops them; `split` puts them in a new commit right after it, so the files end up the same; `stage`
   * takes them out and stages them on top of the branch. The commits after it are replayed.
   *
   * The patch is built the way unstaging builds one (unpicked added lines kept as context), so `git apply -R` takes
   * it out of the commit and `git apply` puts it back on top of what's left. Needs a clean working copy.
   */
  async patchOut(
    input: {
      sha: string
      path: string
      oldPath?: string
      part: { hunk: number; header: string; lines: number[] | null; full: boolean; context?: number } | null
      action: 'remove' | 'split' | 'stage'
      message?: string
    },
    tmpDir: string
  ): Promise<OpResult & { staged?: boolean }> {
    const { full, onto } = await this.rewritable(input.sha)
    if (await this.hasTrackedChanges())
      throw invalid('Commit or stash your changes first: taking changes out of a commit needs a clean working copy.')
    const message = input.message?.trim()
    if (input.action === 'split' && !message) throw invalid('Add a summary for the new commit.')
    const path = this.safePath(input.path)
    const old = input.oldPath ? this.safePath(input.oldPath) : undefined
    const specs = old && old !== path ? ['--', lit(old), lit(path)] : ['--', lit(path)]
    const base = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M']
    let patch: string
    if (!input.part) {
      patch = await this.git(['diff', ...base, '--binary', onto, full, ...specs])
      if (!patch.trim()) throw invalid(`This commit doesn’t change ${path}.`)
    } else {
      const raw = await this.git(['diff', ...base, ...unified(input.part.full, input.part.context), onto, full, ...specs])
      if (/^(rename from|Binary files|GIT binary patch)/m.test(raw))
        throw invalid('Renamed and binary files can only be taken out as a whole.')
      const built = buildPartialPatch(raw, input.part.hunk, input.part.lines, true)
      if (!built || built.header !== input.part.header)
        throw new GcFail('changed_outside', 'This commit changed since it was shown. Look at it again, then retry.')
      patch = built.patch
    }
    // Not in tmpDir: the rebase empties that.
    const dir = `${tmpDir}-patch`
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const patchFile = join(dir, 'change.patch')
    writeFileSync(patchFile, patch)
    const shq = (p: string): string => "'" + p.split('\\').join('/').split("'").join("'\\''") + "'"
    // On the index only, which holds git's own bytes (line-ending conversion would trip an apply to the files);
    // the files follow with a reset, safe mid-rebase where nothing else is changed.
    const exec = [
      `git apply --cached -R --whitespace=nowarn ${shq(patchFile)} && git commit --amend -q --no-edit --no-verify --allow-empty && git reset -q --hard`
    ]
    if (input.action === 'split') {
      const msgFile = join(dir, 'message.txt')
      writeFileSync(msgFile, message + '\n')
      exec.push(
        `git apply --cached --whitespace=nowarn ${shq(patchFile)} && git commit -q --no-verify --cleanup=whitespace -F ${shq(msgFile)} && git reset -q --hard`
      )
    }
    try {
      const result = await this.rewrite(onto, tmpDir, (rows) =>
        rows.map((r) => (r.sha === full ? { sha: r.sha, action: 'pick', exec } : { sha: r.sha, action: 'pick' }))
      )
      if (result.result === 'conflicts' && input.action === 'stage') {
        // The commits after it build on those lines: staging them on top wouldn't make sense. Put it all back.
        await this.mut(['rebase', '--abort'])
        throw invalid(
          'The commits after this one change the same lines, so they can’t be moved out to the staged changes. Nothing changed.'
        )
      }
      if (result.result !== 'ok' || input.action !== 'stage') return result
      // Back on top, staged: into the index (if the later commits moved the lines, a three-way apply may still place
      // them), then the files from the index. Nothing else is changed, so overwriting them is safe.
      const paths = [...new Set([path, ...(old ? [old] : [])])]
      const applied =
        (await this.tryGit(['apply', '--cached', '--whitespace=nowarn', patchFile])) !== null ||
        (await this.tryGit(['apply', '--cached', '--3way', '--whitespace=nowarn', patchFile])) !== null
      if (!applied) {
        await this.tryGit(['reset', '-q', '--', ...paths.map(lit)])
        return { ...result, staged: false }
      }
      for (const p of paths) {
        if ((await this.git(['ls-files', '-z', '--', lit(p)])).length) await this.mut(['checkout', '-q', '--', lit(p)])
        else rmSync(join(this.repo.path, p), { force: true })
      }
      return { ...result, staged: true }
    } finally {
      if ((await this.opState()).kind !== 'rebase') rmSync(dir, { recursive: true, force: true })
    }
  }

  // ---------- fixups ----------

  /**
   * Puts the staged changes into an older commit of the current branch (lazygit's "amend commit with staged
   * changes"). They're committed on top first (`temp`, which undo needs), then folded into the commit by a rebase.
   * Unstaged changes are set aside and put back (--autostash). If the rebase can't start, the changes are staged
   * again as they were.
   */
  async amendInto(sha: string, tmpDir: string): Promise<{ result: OpResult; temp: string }> {
    const { full, onto } = await this.rewritable(sha)
    if (!(await this.hasStaged())) throw invalid('Stage the changes to put into the commit first.')
    const before = (await this.headSha())!
    await this.mut(['commit', '-q', '--no-verify', '--no-gpg-sign', '-m', `fixup! ${full}`])
    const temp = (await this.headSha())!
    try {
      const result = await this.rewrite(
        onto,
        tmpDir,
        (rows) =>
          rows
            .filter((r) => r.sha !== temp)
            .flatMap((r): RebaseStep[] =>
              r.sha === full
                ? [
                    { sha: r.sha, action: 'pick' },
                    { sha: temp, action: 'fixup' }
                  ]
                : [{ sha: r.sha, action: 'pick' }]
            ),
        false,
        true
      )
      return { result, temp }
    } catch (e) {
      if ((await this.headSha()) === temp && (await this.opState()).kind === 'none') await this.mut(['reset', '-q', '--soft', before])
      throw e
    }
  }

  /** git commit --fixup: the staged changes as a "fixup! <summary>" commit, to squash into `sha` later. */
  async fixupCommit(sha: string, noVerify: boolean): Promise<void> {
    const full = (await this.tryGit(['rev-parse', '-q', '--verify', `${this.safeRev(sha)}^{commit}`]))?.trim()
    if (!full) throw invalid('That commit isn’t here any more.')
    if (!(await this.hasStaged())) throw invalid('Stage the changes for the fixup commit first.')
    await this.mut(['commit', '-q', `--fixup=${full}`, ...(noVerify ? ['--no-verify'] : [])])
  }

  /**
   * The fixup!, squash! and amend! commits on the current branch's line, newest first, each with the commit it names
   * (by summary or SHA, as git's --autosquash matches them), when that commit is on the line before it.
   */
  async fixups(): Promise<Array<{ sha: string; target: string | null }>> {
    const out = await this.git(['log', '--first-parent', '-n2000', `--format=%H${US}%s`, 'HEAD', '--'])
    const rows = out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [sha, summary] = l.split(US)
        return { sha, summary }
      })
    const marker = /^(?:(?:fixup|squash|amend)! )+/
    const found: Array<{ sha: string; target: string | null }> = []
    rows.forEach((r, i) => {
      if (!marker.test(r.summary)) return
      const want = r.summary.replace(marker, '')
      const bySha = want.length >= 4 && /^[0-9a-f]+$/.test(want)
      const t = rows.slice(i + 1).find((o) => !marker.test(o.summary) && (o.summary.startsWith(want) || (bySha && o.sha.startsWith(want))))
      found.push({ sha: r.sha, target: t?.sha ?? null })
    })
    return found
  }

  /** git rebase -i --autosquash from the oldest commit a fixup names: each fixup goes into its commit. */
  async autosquash(): Promise<OpResult> {
    const list = await this.fixups()
    if (!list.length) throw invalid('There are no fixup! commits on this branch.')
    const targets = list.map((f) => f.target).filter((t): t is string => !!t)
    if (!targets.length) throw invalid('None of the fixup! commits names a commit on this branch.')
    const line = await this.headLine()
    const oldest = targets.reduce((a, b) => (line.indexOf(a) < line.indexOf(b) ? a : b))
    const onto = await this.parentOf(oldest)
    if (!onto) throw invalid('A fixup for the very first commit can’t be squashed here.')
    if ((await this.rebasePreview(onto)).merges)
      throw invalid('There are merge commits after those commits on the branch, so they can’t be squashed without flattening them.')
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    try {
      await this.mut(['rebase', '-i', '--autosquash', '--autostash', onto], {
        extraEnv: { GIT_SEQUENCE_EDITOR: 'true', GIT_EDITOR: 'true' },
        timeoutMs: 300_000
      })
      return { result: 'ok' }
    } catch (e) {
      if ((await this.opState()).kind === 'rebase') return { result: 'conflicts' }
      throw e
    }
  }

  /**
   * Which commits the lines being changed come from (lazygit's "find base commit for fixup"): the staged changes, or
   * the unstaged ones when nothing is staged, blamed in HEAD. Added lines with nothing removed say nothing; `addOnly`
   * tells when some were left out for that. `summaries`: each commit's, from the blame, for when the graph hasn't
   * loaded it yet.
   */
  async fixupTarget(): Promise<{ shas: string[]; summaries: Record<string, string>; addOnly: boolean }> {
    const staged = await this.hasStaged()
    // Names as they are (café.md, not "caf\303\251.md"): blame was given the quoted one and found nothing.
    const raw = await this.git([
      '-c',
      'core.quotePath=false',
      'diff',
      ...(staged ? ['--cached'] : []),
      '-U0',
      '--no-color',
      '--no-ext-diff',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/'
    ])
    const shas = new Set<string>()
    const summaries: Record<string, string> = {}
    let addOnly = false
    let path: string | null = null
    for (const line of raw.split('\n')) {
      if (line.startsWith('--- ')) {
        path = line === '--- /dev/null' ? null : unquotePath(line.slice(4)).slice(2)
        continue
      }
      const h = /^@@ -(\d+)(?:,(\d+))? /.exec(line)
      if (!h || !path) continue
      const count = h[2] === undefined ? 1 : Number(h[2])
      if (!count) {
        addOnly = true
        continue
      }
      const out = (await this.tryGit(['blame', '--porcelain', '-L', `${h[1]},+${count}`, 'HEAD', '--', path])) ?? ''
      let sha = ''
      for (const l of out.split('\n')) {
        const m = /^([0-9a-f]{40}) \d+ \d+/.exec(l)
        if (m) sha = m[1]
        if (m && !/^0+$/.test(m[1])) shas.add(m[1])
        else if (sha && l.startsWith('summary ')) summaries[sha] = l.slice(8)
      }
    }
    return { shas: [...shas], summaries, addOnly }
  }

  async reword(sha: string, message: string, tmpDir: string, noVerify = false): Promise<OpResult> {
    const m = message.trim()
    if (!m) throw invalid('Add a summary first.')
    const full = (await this.git(['rev-parse', '--verify', `${this.safeRev(sha)}^{commit}`])).trim()
    if (full === (await this.headSha())) {
      const [summary, ...rest] = m.split('\n')
      await this.commit(summary, rest.join('\n'), true, noVerify, true)
      return { result: 'ok' }
    }
    if (!(await this.headLine()).includes(full)) throw invalid('That commit isn’t on the current branch’s own line of history.')
    const onto = await this.parentOf(full)
    if (!onto) throw invalid('The very first commit can’t be reworded here.')
    return this.rewrite(
      onto,
      tmpDir,
      (rows) => rows.map((r) => (r.sha === full ? { sha: r.sha, action: 'reword', message: m } : { sha: r.sha, action: 'pick' })),
      noVerify
    )
  }

  /**
   * Changes who commits on the current branch are by: you as the author (as the next commit would be, dated now),
   * someone else, or a co-author added to the message (not twice). The newest commit alone is amended, which leaves
   * staged changes out; otherwise everything after the oldest one is replayed with an amend after each of them.
   * Hooks don't run: the changes and the message stay as they were.
   */
  async setAuthorship(shas: string[], change: AuthorChange, tmpDir: string): Promise<OpResult> {
    if (change.kind !== 'reset' && !PERSON.test(change.author.trim())) throw invalid('Write it as Name <email>.')
    if (change.kind === 'reset' && (await this.tryGit(['var', 'GIT_AUTHOR_IDENT'])) === null)
      throw invalid('Set your name and email in Settings first.')
    const amend = ['commit', '--amend', '--only', '--no-edit', '--no-verify', '--allow-empty', '-q']
    if (change.kind === 'reset') amend.push('--reset-author')
    else if (change.kind === 'set') amend.push(`--author=${change.author.trim()}`)
    else {
      amend.unshift('-c', 'trailer.ifexists=addIfDifferent')
      amend.push('--trailer', `Co-authored-by: ${change.author.trim()}`)
    }
    const line = await this.headLine()
    const full = await Promise.all(shas.map(async (s) => (await this.git(['rev-parse', '--verify', `${this.safeRev(s)}^{commit}`])).trim()))
    const idx = full.map((s) => line.indexOf(s)).sort((a, b) => a - b)
    if (!idx.length || idx[0] < 0) throw invalid('Only commits on the current branch’s own line of history can be changed.')
    if ((await this.opState()).kind !== 'none') throw invalid('Finish or abort the operation in progress first.')
    if (idx.length === 1 && idx[0] === line.length - 1) {
      await this.mut(amend)
      return { result: 'ok' }
    }
    const onto = await this.parentOf(line[idx[0]])
    if (!onto) throw invalid('The very first commit can’t be changed here.')
    const chosen = new Set(full)
    const exec = `git ${amend.map(shq).join(' ')}`
    return this.rewrite(onto, tmpDir, (rows) =>
      rows.map((r) => ({ sha: r.sha, action: 'pick', ...(chosen.has(r.sha) ? { exec: [exec] } : {}) }))
    )
  }

  /** Squashes commits that sit next to each other on the current branch into one, with the given message. */
  async squash(shas: string[], message: string, tmpDir: string, noVerify = false): Promise<OpResult> {
    const m = message.trim()
    if (!m) throw invalid('Add a summary first.')
    if (shas.length < 2) throw invalid('Pick at least two commits to squash.')
    const line = await this.headLine()
    const full = await Promise.all(shas.map(async (s) => (await this.git(['rev-parse', '--verify', `${this.safeRev(s)}^{commit}`])).trim()))
    const idx = full.map((s) => line.indexOf(s)).sort((a, b) => a - b)
    if (idx[0] < 0) throw invalid('Some of these commits aren’t on the current branch’s own line of history.')
    if (idx.some((v, i) => i > 0 && v !== idx[i - 1] + 1)) throw invalid('Pick commits that sit next to each other to squash them.')
    const chosen = new Set(full)
    const first = line[idx[0]]
    const onto = await this.parentOf(first)
    if (!onto) throw invalid('Squashing into the very first commit isn’t supported here.')
    return this.rewrite(
      onto,
      tmpDir,
      (rows) =>
        rows.map((r) =>
          r.sha === first
            ? { sha: r.sha, action: 'reword', message: m }
            : chosen.has(r.sha)
              ? { sha: r.sha, action: 'fixup' }
              : { sha: r.sha, action: 'pick' }
        ),
      noVerify
    )
  }

  /** Swaps a commit with its newer (up) or older (down) neighbour on the current branch. */
  async move(sha: string, direction: 'up' | 'down', tmpDir: string): Promise<OpResult> {
    const line = await this.headLine()
    const full = (await this.git(['rev-parse', '--verify', `${this.safeRev(sha)}^{commit}`])).trim()
    const i = line.indexOf(full)
    if (i < 0) throw invalid('That commit isn’t on the current branch’s own line of history.')
    const j = direction === 'up' ? i + 1 : i - 1
    if (j >= line.length) throw invalid('This is already the newest commit.')
    if (j < 0) throw invalid('This is already the oldest commit.')
    const lower = Math.min(i, j)
    if (lower === 0) throw invalid('A commit can’t be moved below the very first commit.')
    const a = line[lower]
    const b = line[lower + 1]
    return this.rewrite(line[lower - 1], tmpDir, (rows) => {
      const order = rows.map((r) => r.sha)
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      if (ia < 0 || ib < 0) throw invalid('These commits can’t be swapped (one of them is a merge).')
      ;[order[ia], order[ib]] = [order[ib], order[ia]]
      return order.map((s) => ({ sha: s, action: 'pick' as const }))
    })
  }

  // ---------- remotes ----------

  /** The remote on github.com that pull requests come from: origin if it's there, else the first; its fetch or push URL. */
  async githubRemote(): Promise<{ remote: string; repo: string } | null> {
    // The URLs as written too, before url.<base>.insteadOf rewrites them: a mirror or a local copy can stand in for GitHub.
    const written = new Map<string, string[]>()
    for (const line of ((await this.tryGit(['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'])) ?? '').split('\n')) {
      const m = /^remote\.(.+)\.(?:url|pushurl) (.+)$/.exec(line.trim())
      if (m) written.set(m[1], [...(written.get(m[1]) ?? []), m[2]])
    }
    const found = (await this.remotes())
      .map((r) => ({ remote: r.name, repo: [r.fetchUrl, r.pushUrl, ...(written.get(r.name) ?? [])].map(githubRepo).find(Boolean) ?? null }))
      .filter((r): r is { remote: string; repo: string } => !!r.repo)
    return found.find((r) => r.remote === 'origin') ?? found[0] ?? null
  }

  /**
   * A pull request's branch, fetched: from this repository, its remote branch (remote/head); from a fork, GitHub's
   * refs/pull/<n>/head into a local pr/<n>. That one only moves forward: commits made on it here are never dropped.
   */
  async fetchPull(remote: string, n: number, head: string, fork: boolean): Promise<{ ref: string; fork: boolean }> {
    this.safeRev(remote)
    if (!fork) {
      await this.safeBranchName(head)
      await this.mut(['fetch', '--no-tags', remote, `+refs/heads/${head}:refs/remotes/${remote}/${head}`], { timeoutMs: 300_000 })
      return { ref: `${remote}/${head}`, fork: false }
    }
    const local = `pr/${n}`
    try {
      if ((await this.status()).branch === local) {
        await this.mut(['fetch', '--no-tags', remote, `refs/pull/${n}/head`], { timeoutMs: 300_000 })
        await this.mut(['merge', '--ff-only', '-q', 'FETCH_HEAD'])
      } else await this.mut(['fetch', '--no-tags', remote, `refs/pull/${n}/head:refs/heads/${local}`], { timeoutMs: 300_000 })
    } catch (e) {
      if (e instanceof GcFail && /non-fast-forward|rejected|Not possible to fast-forward/i.test(e.detail ?? ''))
        throw invalid(
          `${local} has commits of its own that the pull request doesn’t. Rename or delete ${local} to check the pull request out fresh.`
        )
      throw e
    }
    return { ref: local, fork: true }
  }

  /**
   * A new pull request for `branch` into `base`: with one commit, its message; with several, a title from the
   * branch's name and their subjects as a list. Also whether the branch is on `remote` yet, and up to date there.
   */
  async pullDraft(remote: string, branch: string, base: string): Promise<PullDraft> {
    this.safeRev(remote)
    await this.safeBranchName(branch)
    await this.safeBranchName(base)
    const up = (await this.tryGit(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]))?.trim() ?? ''
    const there = up.startsWith(`${remote}/`) && !!(await this.tryGit(['rev-parse', '-q', '--verify', `refs/remotes/${up}`]))
    const push = !there
      ? 'none'
      : Number((await this.git(['rev-list', '--count', `refs/remotes/${up}..refs/heads/${branch}`])).trim()) > 0
        ? 'ahead'
        : 'pushed'
    const baseRef = (await this.tryGit(['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${base}`]))
      ? `refs/remotes/${remote}/${base}`
      : `refs/heads/${base}`
    const log = (await this.tryGit(['log', '--no-merges', '--reverse', '--format=%s%x1f%b%x1e', `${baseRef}..refs/heads/${branch}`])) ?? ''
    const commits = log
      .split('\x1e')
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const [subject, body = ''] = c.split('\x1f')
        return { subject: subject.trim(), body: body.trim() }
      })
    const fromName = (): string => {
      const words = (branch.split('/').pop() ?? branch).replace(/[-_]+/g, ' ').trim()
      return words ? words[0].toUpperCase() + words.slice(1) : branch
    }
    return {
      title: commits.length === 1 ? commits[0].subject : fromName(),
      body: commits.length === 1 ? commits[0].body : commits.map((c) => `- ${c.subject}`).join('\n'),
      commits: commits.length,
      push,
      head: there ? up.slice(remote.length + 1) : branch,
      track: !up
    }
  }

  async remotes(): Promise<Remote[]> {
    const out = await this.git(['remote', '-v'])
    const m = new Map<string, Remote>()
    for (const line of out.split('\n')) {
      const hit = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line)
      if (!hit) continue
      const r = m.get(hit[1]) ?? { name: hit[1], fetchUrl: '', pushUrl: '' }
      if (hit[3] === 'fetch') r.fetchUrl = hit[2]
      else r.pushUrl = hit[2]
      m.set(hit[1], r)
    }
    return [...m.values()]
  }

  private async safeRemoteName(name: string): Promise<void> {
    if (!name || name.startsWith('-') || (await this.tryGit(['check-ref-format', `refs/remotes/${name}/x`])) === null) {
      throw invalid(`“${name}” isn’t a valid remote name.`)
    }
    if ((await this.remotes()).some((r) => r.name === name)) throw invalid(`There’s already a remote called “${name}”.`)
  }

  async addRemote(name: string, url: string, pushUrl?: string): Promise<void> {
    await this.safeRemoteName(name)
    const u = this.safeUrl(url)
    await this.mut(['remote', 'add', '--', name, u])
    if (pushUrl && pushUrl !== u) await this.mut(['remote', 'set-url', '--push', '--', name, pushUrl])
  }

  /**
   * Renames a remote (git moves its remote branches, and the branches tracking them follow) and sets its URLs. A push
   * URL that's the fetch URL, or empty, is dropped, so pushes go to the fetch URL. Returns the remote as it was.
   */
  async editRemote(name: string, next: Remote): Promise<Remote> {
    const r = (await this.remotes()).find((x) => x.name === name)
    if (!r) throw invalid(`No remote called “${name}”.`)
    const url = this.safeUrl(next.fetchUrl)
    const push = next.pushUrl.trim() ? this.safeUrl(next.pushUrl) : url
    if (next.name !== name) {
      await this.safeRemoteName(next.name)
      await this.mut(['remote', 'rename', '--', name, next.name])
    }
    if (url !== r.fetchUrl) await this.mut(['remote', 'set-url', '--', next.name, url])
    if (push !== url) {
      if (push !== r.pushUrl || url !== r.fetchUrl) await this.mut(['remote', 'set-url', '--push', '--', next.name, push])
    } else if ((await this.tryGit(['config', '--get-all', `remote.${next.name}.pushurl`])) !== null) {
      await this.mut(['config', '--unset-all', `remote.${next.name}.pushurl`])
    }
    return r
  }

  /** Fetches one remote, pruning remote branches deleted there. */
  async fetchRemote(name: string, opId: string, onProgress: RunOptions['onProgress']): Promise<void> {
    if (!(await this.remotes()).some((r) => r.name === name)) throw invalid(`No remote called “${name}”.`)
    await this.mut(['fetch', '--prune', '--progress', '--', name], { opId, onProgress, timeoutMs: 300_000 })
  }

  async removeRemote(name: string): Promise<Remote> {
    const r = (await this.remotes()).find((x) => x.name === name)
    if (!r) throw invalid(`No remote called “${name}”.`)
    await this.mut(['remote', 'remove', '--', name])
    return r
  }

  /**
   * "Focus on this branch": the checked-out branch, what it tracks, and the repo's main line
   * (the remote's default branch, else a local main / master). Full ref names.
   */
  async focusRefs(refs: Refs): Promise<string[]> {
    const out = new Set<string>()
    const head = refs.refs.find((r) => r.isHead)
    if (head) {
      out.add(head.name)
      if (head.upstream) out.add(head.upstream)
    }
    const remoteHead = (await this.tryGit(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']))?.trim()
    if (remoteHead) out.add(remoteHead)
    for (const n of ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
      if (refs.refs.some((r) => r.name === n)) out.add(n)
    }
    return [...out]
  }

  // ---------- on the web ----------

  /**
   * The web page for the repository, a branch, a commit or a new pull request, on the git host of the remote it's
   * on. A local branch goes by its upstream, so it must be pushed; a commit by the checked-out branch's remote (else
   * origin, else the first), where it must already be.
   */
  async webPage(t: WebTarget): Promise<{ url: string; site: string }> {
    const remotes = await this.remotes()
    if (!remotes.length) throw invalid('This repository has no remote, so it has no page on the web.')
    const names = remotes.map((r) => r.name).sort((a, b) => b.length - a.length)
    /** "origin/feature/x" → origin, feature/x (remote names can hold slashes, so the longest that fits). */
    const split = (short: string): { remote: string; branch: string } | null => {
      const r = names.find((n) => short.startsWith(`${n}/`))
      return r ? { remote: r, branch: short.slice(r.length + 1) } : null
    }
    const onRemote = async (name: string): Promise<{ remote: string; branch: string }> => {
      this.safeRev(name)
      if (await this.tryGit(['rev-parse', '-q', '--verify', `refs/remotes/${name}`])) {
        const s = split(name)
        if (s) return s
      }
      const up = (await this.tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{upstream}`]))?.trim()
      const s = up ? split(up) : null
      if (!s) throw invalid(`${name} isn’t on a remote yet. Push it first.`)
      return s
    }
    let remote: string
    let target = t
    if (t.kind === 'branch' || t.kind === 'pr') {
      const s = await onRemote(t.kind === 'branch' ? t.name : t.branch)
      remote = s.remote
      target = t.kind === 'branch' ? { kind: 'branch', name: s.branch } : { kind: 'pr', branch: s.branch }
    } else {
      const up = (await this.tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']))?.trim()
      remote = (up && split(up)?.remote) || (names.includes('origin') ? 'origin' : remotes[0].name)
      if (t.kind === 'commit') {
        this.safeRev(t.sha)
        const there = (
          await this.tryGit(['for-each-ref', '--count=1', '--format=%(refname)', `--contains=${t.sha}`, `refs/remotes/${remote}/`])
        )?.trim()
        if (!there) throw invalid(`${t.sha.slice(0, 7)} isn’t on ${remote} yet, so it has no page there. Push it first.`)
      }
    }
    const url = remotes.find((r) => r.name === remote)!.fetchUrl
    const set = (await this.tryGit(['config', '--get', 'caboose.hosting']))?.trim()
    const kind = set && set in HOST_NAMES ? (set as HostKind) : null
    const repo = webRepo(url, kind)
    if (!repo) {
      throw invalid(
        `Caboose doesn’t know which site ${remote} (${url}) is on. It knows GitHub, GitLab, Bitbucket and Azure DevOps; for a server of your own, set the git config caboose.hosting to github, gitlab, bitbucket or azure.`
      )
    }
    return { url: webUrl(repo, target), site: HOST_NAMES[repo.kind] }
  }

  // ---------- housekeeping ----------

  /** Deletes undo safety refs that no undo entry points at any more (entries are capped at 100 per repo). */
  async pruneUndoRefs(keep: Set<string>): Promise<number> {
    const out = await this.git([
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      UNDO_REFS,
      'refs/mergatroid/undo/',
      'refs/gitclone/undo/'
    ])
    let n = 0
    for (const line of out.split('\n').filter(Boolean)) {
      const [name, sha] = line.split(' ')
      if (keep.has(sha)) continue
      await this.mut(['update-ref', '-d', name])
      n++
    }
    return n
  }

  /** The commit message template from git config (commit.template), without comment lines. */
  /**
   * The last messages written on this branch, newest first, each once: to start a new one from. Merges and
   * fixup! / squash! / amend! commits are left out.
   */
  async recentMessages(limit: number): Promise<{ summary: string; body: string }[]> {
    const out = (await this.tryGit(['log', '--no-merges', '-n', String(limit * 3), '--format=%B%x00', 'HEAD'])) ?? ''
    const seen = new Set<string>()
    const list: { summary: string; body: string }[] = []
    for (const raw of out.split('\0')) {
      const message = raw.trim()
      if (!message || seen.has(message) || /^(fixup|squash|amend)! /.test(message)) continue
      seen.add(message)
      const [summary, ...rest] = message.split('\n')
      list.push({ summary, body: rest.join('\n').trim() })
      if (list.length === limit) break
    }
    return list
  }

  async commitTemplate(): Promise<string | null> {
    const file = (await this.tryGit(['config', '--type=path', '--get', 'commit.template']))?.trim()
    if (!file) return null
    const abs = isAbsolute(file) ? file : join(this.repo.path, file)
    if (!existsSync(abs) || statSync(abs).size > 64_000) return null
    const text = readFileSync(abs, 'utf8')
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('#'))
      .join('\n')
      .trim()
    return text || null
  }

  /** Runs the user's configured diff or merge tool (git difftool / mergetool). Waits until it closes. */
  async externalTool(kind: 'diff' | 'merge', rawPath: string, staged: boolean): Promise<void> {
    const path = this.safePath(rawPath)
    const tool =
      (await this.tryGit(['config', '--get', kind === 'diff' ? 'diff.tool' : 'merge.tool']))?.trim() ||
      (await this.tryGit(['config', '--get', 'merge.tool']))?.trim()
    if (!tool) throw invalid(`No external ${kind} tool is set. Choose one in Settings, under External tools.`)
    const args =
      kind === 'diff'
        ? ['difftool', '--no-prompt', ...(staged ? ['--cached'] : []), '--', lit(path)]
        : ['mergetool', '--no-prompt', '--', lit(path)]
    // Not queued as a repo change: the tool can stay open for hours while the user keeps working.
    await this.git(args, { timeoutMs: 8 * 3600_000 })
  }

  // ---------- file history and blame ----------

  async fileHistory(rawPath: string, limit: number): Promise<FileHistoryEntry[]> {
    const path = this.safePath(rawPath)
    const out = await this.git([
      'log',
      '--follow',
      '-M',
      `--format=${HISTORY_FORMAT}`,
      '--name-status',
      '-z',
      `-n${limit}`,
      'HEAD',
      '--',
      lit(path)
    ])
    const rows = parseFileHistory(out)
    // Merge commits list no files; they keep the name from the commit after them.
    let last = path
    for (const r of rows) {
      if (!r.path) r.path = last
      last = r.oldPath ?? r.path
    }
    return rows
  }

  async blame(rawPath: string, rev: string | null): Promise<Blame> {
    const path = this.safePath(rawPath)
    if (rev) this.safeRev(rev)
    const out = await this.git(['blame', '--porcelain', '-w', ...(rev ? [rev] : []), '--', path], { timeoutMs: 120_000 })
    return parseBlame(out, path)
  }

  // ---------- compare ----------

  /**
   * What changed from `base` to `target`, file by file, and the commits only one side has. With `sinceSplit`, the
   * files are compared from where the two split instead (git diff base...target): only what `target`'s side did.
   */
  async compare(baseRev: string, targetRev: string, sinceSplit: boolean): Promise<Comparison> {
    const commitOf = async (rev: string): Promise<string> => {
      const sha = (await this.tryGit(['rev-parse', '-q', '--verify', `${this.safeRev(rev)}^{commit}`]))?.trim()
      if (!sha) throw invalid(`“${rev}” isn’t a branch, tag or commit here.`)
      return sha
    }
    const [base, target] = await Promise.all([commitOf(baseRev), commitOf(targetRev)])
    const mergeBase = (await this.tryGit(['merge-base', base, target]))?.trim() || null
    if (sinceSplit && !mergeBase) throw invalid('These two have no commit in common, so there’s no point where they split.')
    const from = sinceSplit ? mergeBase! : base
    const files = parseNameStatus(await this.git(['diff-tree', '-r', '-M', '-z', '--name-status', '--no-commit-id', from, target]))
    const lfs = await this.lfsPaths(
      files.map((f) => f.path),
      target
    )
    const [counts, targetOnly, baseOnly] = await Promise.all([
      this.git(['rev-list', '--left-right', '--count', `${base}...${target}`]),
      this.rangeRows(['-n200', `${base}..${target}`]),
      this.rangeRows(['-n200', `${target}..${base}`])
    ])
    const [baseCount, targetCount] = counts.trim().split(/\s+/).map(Number)
    return {
      base,
      target,
      from,
      mergeBase,
      files: lfs.size ? files.map((f) => (lfs.has(f.path) ? { ...f, lfs: true } : f)) : files,
      targetOnly: targetOnly.reverse(),
      baseOnly: baseOnly.reverse(),
      targetCount,
      baseCount
    }
  }

  // ---------- reflog ----------

  /**
   * Where HEAD has been, newest first. A commit is "lost" when no branch, tag or stash leads to it any more (the
   * app's own undo refs don't count): the reflog is then the only way back to it.
   */
  async reflog(limit: number): Promise<ReflogEntry[]> {
    const out =
      (await this.tryGit(['log', '-g', '--date=unix', `-n${limit}`, `--format=%H${US}%gd${US}%gs${US}%s${US}%an${RS}`, 'HEAD', '--'])) ?? ''
    const rows = out
      .split(RS)
      .map((r) => r.replace(/^\n/, ''))
      .filter((r) => r.includes(US))
      .map((r, index) => {
        const [sha, selector, message, summary, authorName] = r.split(US)
        return { sha, index, time: Number(/@\{(\d+)\}/.exec(selector)?.[1] ?? 0), message, summary, authorName, lost: false }
      })
    if (!rows.length) return rows
    const shas = [...new Set(rows.map((r) => r.sha))]
    const unreachable = new Set(
      ((await this.tryGit(['rev-list', '--no-walk', '--stdin', '--not', ...EXCLUDE_OWN, '--all'], { stdin: shas.join('\n') + '\n' })) ?? '')
        .split('\n')
        .filter(Boolean)
    )
    return rows.map((r) => (unreachable.has(r.sha) ? { ...r, lost: true } : r))
  }

  async hasTrackedChanges(): Promise<boolean> {
    const st = await this.status()
    return st.changes.some((c) => c.worktree !== '?' || c.index !== '.')
  }
}

/**
 * The files git says are in the way of a checkout, merge or pull: it lists them one per line, indented with a tab.
 * `untracked` when they're files git doesn't track (git's "untracked working tree files would be overwritten").
 */
export function blockingFiles(detail: string): { what: string; count: number; untracked: boolean } | null {
  if (
    !/would be overwritten by (merge|checkout)|cannot pull with rebase|commit your changes or stash them|You have unstaged changes/i.test(
      detail
    )
  )
    return null
  const files = [...detail.matchAll(/^\t(.+)$/gm)].map((m) => m[1].trim())
  const what = files.length
    ? files.length > 5
      ? `${files.slice(0, 5).join(', ')} and ${files.length - 5} more`
      : files.join(', ')
    : 'Some files'
  return { what, count: files.length, untracked: /untracked working tree files? would be/i.test(detail) }
}

/** "a.txt has uncommitted changes the pull would overwrite." or, for files git doesn't track, what to do with them. */
export function inTheWay(b: { what: string; count: number; untracked: boolean }, by: string): string {
  const one = b.count === 1
  return b.untracked
    ? `${b.what} ${one ? 'isn’t' : 'aren’t'} tracked, and ${by} would overwrite ${one ? 'it' : 'them'}. Move or delete ${one ? 'it' : 'them'} first.`
    : `${b.what} ${one ? 'has' : 'have'} uncommitted changes ${by} would overwrite.`
}

const SIG: Record<string, CommitSignature['status']> = {
  G: 'good',
  U: 'untrusted',
  B: 'bad',
  E: 'unknown',
  X: 'expired',
  Y: 'expired',
  R: 'revoked'
}

/** `%G?` `%GS` `%GK`; N (no signature) gives null. */
export function parseSignature(code: string, signer: string, key: string): CommitSignature | null {
  const status = SIG[code]
  return status ? { status, signer, key } : null
}
