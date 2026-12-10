import { readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RepoChangedEvent } from '../shared/types'
import type { GitRunner } from './git/runner'

type What = RepoChangedEvent['what'][number]

const DEBOUNCE_MS = 300
/**
 * Changes that keep coming (a build, an install, an editor saving as you type) pushed the debounce back for as long as
 * they lasted, and the screen stayed behind all that time. They're sent at least this often.
 */
const MAX_WAIT_MS = 1000
/** More changed files than this in one go aren't checked against .gitignore: something that big is read anyway. */
const MAX_CHECKED = 500

/**
 * On Linux, Node has no native recursive watch: it walks the whole folder and watches every directory and file
 * itself, and walks again as folders come and go. On a big repository a switch between far-apart branches rewrites
 * thousands of them, and that kept the app too busy to answer ("not responding"). There, only git's own folders are
 * watched, folder by folder (HEAD, index, refs, other worktrees' HEADs): commits, checkouts and fetches made elsewhere
 * still show at once; edits to files show when the window gets the focus back, and after any action.
 * GC_WATCH=git does the same on any system (for the tests).
 */
const GIT_ONLY = process.platform === 'linux' || process.env.GC_WATCH === 'git'
/** For the tests: no watching at all, to check what refreshes without it (window focus, fetch). */
const OFF = process.env.GC_WATCH === 'off'

/** For a .git file ("gitdir: <path>"): that git folder, and the one it shares refs with (its "commondir"), if another. */
export function linkedGitDirs(worktree: string): { gitDir: string; commonDir: string | null } | null {
  try {
    const dotGit = join(worktree, '.git')
    if (!statSync(dotGit).isFile()) return null
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))
    if (!m) return null
    const gitDir = resolve(worktree, m[1])
    let commonDir: string | null = null
    try {
      commonDir = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())
    } catch {
      // a submodule's git folder has no commondir: it keeps its refs itself
    }
    return { gitDir, commonDir }
  } catch {
    return null
  }
}

function classify(file: string): What | null {
  const f = file.split('\\').join('/')
  if (f === '.git' || f.startsWith('.git/')) {
    const rest = f.slice(5)
    if (rest.startsWith('objects') || rest.startsWith('logs') || rest.endsWith('.lock') || rest.startsWith('caboose')) return null
    if (rest === 'index') return 'index'
    if (
      rest === 'HEAD' ||
      rest.startsWith('refs') ||
      rest === 'packed-refs' ||
      /^(MERGE|CHERRY_PICK|REVERT|ORIG)_HEAD$/.test(rest) ||
      rest.startsWith('rebase-')
    )
      return 'refs'
    if (rest === 'FETCH_HEAD') return 'refs'
    // A bisect started, marked or ended (in a terminal too).
    if (rest.startsWith('BISECT_')) return 'refs'
    // Another worktree switched branches: which branches are checked out where has changed.
    if (/^worktrees\/[^/]+\/HEAD$/.test(rest)) return 'refs'
    return null
  }
  return 'worktree'
}

/**
 * Not a change: Windows reports a folder git only read (its last-access time, updated at most once an hour), and on
 * opening, reading the branches made it look as if one had moved. A real change to a ref also names its file.
 * The same goes for the working tree's folders: reading the status after a switch made them look changed, and the
 * whole repository was read a second time. A file added, changed or deleted in a folder is reported by its own name.
 */
function notRead(what: What | null, full: string): What | null {
  if (what !== 'refs' && what !== 'worktree') return what
  try {
    return statSync(full).isDirectory() ? null : what
  } catch {
    return what // gone: a ref deleted, say
  }
}

/** Older than this, a modification time says nothing about the change seen now (a file copied in with its old date). */
const RECENT_MS = 2000

/**
 * When a change was made: the file's modification time when it's recent, else now. Windows can report a write a
 * moment late, after a reload that already read it has started (our own action's reload, say); by the time it
 * arrives, that reload would look older than the change and the same change would load twice.
 */
function madeAt(full: string | undefined): number {
  const now = Date.now()
  if (!full) return now
  try {
    const m = statSync(full).mtimeMs
    return m <= now && now - m < RECENT_MS ? m : now
  } catch {
    return now // gone: deleted
  }
}

/**
 * One recursive fs.watch per open repo (native on Windows and macOS, no extra dependency).
 * Changes are debounced, and held back while our own git commands run, then flushed once.
 */
export class Watcher {
  private watchers = new Map<string, FSWatcher[]>()
  private pending = new Map<string, Set<What>>()
  private lastSeen = new Map<string, number>()
  private timers = new Map<string, NodeJS.Timeout>()
  /** When the oldest change not yet sent was seen. */
  private firstSeen = new Map<string, number>()
  /** The files changed since the last send (relative to the repository), for the .gitignore check; null: too many. */
  private files = new Map<string, Set<string> | null>()
  private paths = new Map<string, string>()
  /** Repositories whose watching is stopped while our own command runs, with their folder. */
  private paused = new Map<string, string>()

  constructor(
    private runner: GitRunner,
    private emit: (e: RepoChangedEvent) => void
  ) {
    runner.on('busy', (repoId: string, busy: boolean) => {
      // Our own command is about to change files: stop watching until it's done. A switch between far-apart branches
      // rewrites thousands of files, and handling each one's event slowed git itself; some arrived after it ended, too
      // late to be held, and the whole repository was read a second time. Everything is read once after it anyway.
      if (busy && !GIT_ONLY && this.watchers.has(repoId)) {
        this.paused.set(repoId, this.paths.get(repoId)!)
        for (const w of this.watchers.get(repoId) ?? []) w.close()
        this.watchers.delete(repoId)
      }
      if (!busy && this.paused.has(repoId)) {
        const path = this.paused.get(repoId)!
        this.paused.delete(repoId)
        this.start(repoId, path)
      }
      if (!busy) {
        // Our own command finished: always refresh everything once.
        const set = this.pending.get(repoId) ?? new Set<What>()
        set.add('refs').add('index').add('worktree')
        this.pending.set(repoId, set)
        this.lastSeen.set(repoId, Date.now())
        this.schedule(repoId)
      }
    })
  }

  start(repoId: string, path: string): void {
    if (this.watchers.has(repoId)) return
    this.paths.set(repoId, path)
    // Opened again while our own command runs: watching starts when it ends.
    if (this.runner.isBusy(repoId) && !GIT_ONLY && !OFF) return void this.paused.set(repoId, path)
    const note = (what: What | null, full?: string, file?: string): void => {
      if (!what) return
      if (what === 'worktree') this.noteFile(repoId, file)
      const set = this.pending.get(repoId) ?? new Set<What>()
      set.add(what)
      this.pending.set(repoId, set)
      // Only git's own files are dated (a few): a checkout can change thousands of the others, each one an event.
      const when = what === 'worktree' ? Date.now() : madeAt(full)
      this.lastSeen.set(repoId, Math.max(this.lastSeen.get(repoId) ?? 0, when))
      if (!this.runner.isBusy(repoId)) this.schedule(repoId)
    }
    const list: FSWatcher[] = []
    if (OFF) return
    if (GIT_ONLY) {
      this.startGitOnly(path, note, list)
      if (list.length) this.watchers.set(repoId, list)
      return
    }
    try {
      const w = watch(
        path,
        { recursive: true },
        (_event, file) => file && note(notRead(classify(String(file)), join(path, String(file))), join(path, String(file)), String(file))
      )
      // A watch can fail (on Windows, a folder it covers gets deleted by a checkout, say): watching stopped for good
      // then, and nothing done outside the app showed. Start again, and refresh everything once.
      w.on('error', () => this.restart(repoId, path))
      list.push(w)
      // A linked worktree (or a submodule) has a .git file pointing at its own git folder elsewhere: HEAD, index and
      // rebase state live there, and refs in the folder it shares with the main worktree.
      const dirs = linkedGitDirs(path)
      if (dirs) {
        const own = watch(
          dirs.gitDir,
          { recursive: true },
          (_event, file) =>
            file && note(notRead(classify(`.git/${String(file)}`), join(dirs.gitDir, String(file))), join(dirs.gitDir, String(file)))
        )
        own.on('error', () => {})
        list.push(own)
        if (dirs.commonDir) {
          const shared = watch(dirs.commonDir, { recursive: true }, (_event, file) => {
            const f = file ? String(file).split('\\').join('/') : ''
            // What every worktree shares, and the other worktrees' HEADs (which branch is checked out where); their
            // index and files are their own business.
            if (f.startsWith('refs') || f === 'packed-refs' || f === 'HEAD' || /^worktrees\/[^/]+\/HEAD$/.test(f))
              note(notRead('refs', join(dirs.commonDir!, f)), join(dirs.commonDir!, f))
          })
          shared.on('error', () => {})
          list.push(shared)
        }
      }
    } catch {
      // Watching is best effort; the UI still refreshes after every action and on focus.
    }
    if (list.length) this.watchers.set(repoId, list)
  }

  /** git's folders only, each watched on its own (see GIT_ONLY): a few hundred at most, even with thousands of branches. */
  private startGitOnly(path: string, note: (what: What | null) => void, list: FSWatcher[]): void {
    const linked = linkedGitDirs(path)
    const gitDir = linked?.gitDir ?? join(path, '.git')
    const common = linked?.commonDir ?? gitDir
    const watched = new Set<string>()
    const watchDir = (dir: string, onFile: (file: string) => void): boolean => {
      if (watched.has(dir)) return false
      try {
        const w = watch(dir, (_event, file) => file && onFile(String(file)))
        w.on('error', () => {})
        list.push(w)
        watched.add(dir)
        return true
      } catch {
        return false
      }
    }
    const subdirs = (dir: string): string[] => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => join(dir, e.name))
      } catch {
        return []
      }
    }
    // A folder and everything under it, each folder on its own; new ones are picked up as they appear.
    const watchTree = (dir: string, onChange: () => void): void => {
      const added = watchDir(dir, (file) => {
        onChange()
        const sub = join(dir, file)
        try {
          if (statSync(sub).isDirectory()) watchTree(sub, onChange)
        } catch {
          // gone again
        }
      })
      if (added) for (const sub of subdirs(dir)) watchTree(sub, onChange)
    }
    // HEAD, index, MERGE_HEAD, rebase-merge… sit right in git's folder (a linked worktree's own one).
    watchDir(gitDir, (file) => note(classify(`.git/${file}`)))
    if (common !== gitDir) watchDir(common, (file) => (file === 'packed-refs' || file === 'HEAD' ? note('refs') : undefined))
    watchTree(join(common, 'refs'), () => note('refs'))
    // Which branch each other worktree has checked out.
    const worktrees = join(common, 'worktrees')
    watchDir(worktrees, () => note('refs'))
    for (const dir of subdirs(worktrees)) watchDir(dir, (file) => (file === 'HEAD' ? note('refs') : undefined))
  }

  private restart(repoId: string, path: string): void {
    this.stop(repoId)
    setTimeout(() => {
      if (this.watchers.has(repoId)) return
      this.start(repoId, path)
      this.emit({ repoId, what: ['refs', 'index', 'worktree'], at: Date.now() })
    }, 1000)
  }

  stop(repoId: string): void {
    for (const w of this.watchers.get(repoId) ?? []) w.close()
    this.watchers.delete(repoId)
    this.paused.delete(repoId)
    this.paths.delete(repoId)
    clearTimeout(this.timers.get(repoId))
    this.timers.delete(repoId)
    this.pending.delete(repoId)
    this.lastSeen.delete(repoId)
    this.firstSeen.delete(repoId)
    this.files.delete(repoId)
  }

  /** A file of the working tree changed; unnamed, or too many, and the change can't be ruled out as ignored. */
  private noteFile(repoId: string, file: string | undefined): void {
    const set = this.files.has(repoId) ? this.files.get(repoId)! : new Set<string>()
    if (!set || !file || set.size >= MAX_CHECKED) return void this.files.set(repoId, null)
    set.add(file.split('\\').join('/'))
    this.files.set(repoId, set)
  }

  /**
   * Whether every file changed is one git ignores (a build's output, node_modules): nothing on screen shows them, and
   * on a big repository reading the status for them again and again kept the app busy. One check-ignore for them all.
   */
  private async allIgnored(repoId: string, files: Set<string>): Promise<boolean> {
    const cwd = this.paths.get(repoId)
    if (!cwd || files.size === 0) return false
    try {
      // Tracked files are never "ignored" here (check-ignore asks the index), so a change to one is always shown.
      const r = await this.runner.run({
        cwd,
        repoId,
        args: ['check-ignore', '-z', '--stdin'],
        stdin: [...files].join('\0') + '\0',
        okCodes: [0, 1]
      })
      const ignored = new Set(r.stdout.split('\0').filter(Boolean))
      return [...files].every((f) => ignored.has(f))
    } catch {
      return false
    }
  }

  stopAll(): void {
    for (const id of new Set([...this.watchers.keys(), ...this.paused.keys()])) this.stop(id)
  }

  private schedule(repoId: string): void {
    clearTimeout(this.timers.get(repoId))
    const now = Date.now()
    if (!this.firstSeen.has(repoId)) this.firstSeen.set(repoId, now)
    const wait = Math.max(0, Math.min(DEBOUNCE_MS, this.firstSeen.get(repoId)! + MAX_WAIT_MS - now))
    this.timers.set(
      repoId,
      setTimeout(() => {
        const set = this.pending.get(repoId)
        const at = this.lastSeen.get(repoId) ?? Date.now()
        const files = this.files.get(repoId)
        this.pending.delete(repoId)
        this.lastSeen.delete(repoId)
        this.firstSeen.delete(repoId)
        this.files.delete(repoId)
        this.timers.delete(repoId)
        if (!set || !set.size) return
        // Only files changed, all of them ignored: nothing to show.
        if (set.size === 1 && set.has('worktree') && files) {
          void this.allIgnored(repoId, files).then((ignored) => {
            if (!ignored && this.watchers.has(repoId)) this.emit({ repoId, what: ['worktree'], at })
          })
          return
        }
        this.emit({ repoId, what: [...set], at })
      }, wait)
    )
  }
}
