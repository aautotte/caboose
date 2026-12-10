// Types shared by the main process and the renderer. Git data is read live, never stored.

export interface RepoSummary {
  id: string
  path: string
  name: string
  alias: string | null
  isFavorite: boolean
  isOpen: boolean
  tabOrder: number | null
  lastOpenedAt: number | null
  missing: boolean
  groupId: string | null
}

export interface RepoGroup {
  id: string
  name: string
}

export interface RepoList {
  open: RepoSummary[]
  recent: RepoSummary[]
  favorites: RepoSummary[]
  groups: Array<RepoGroup & { repos: RepoSummary[] }>
}

export type RowKind = 'commit' | 'stash' | 'wip'

export interface CommitRow {
  sha: string
  parents: string[]
  authorName: string
  authorEmail: string
  authorTime: number // unix seconds
  summary: string
  kind: RowKind
  /** With a filter on: the parents as the graph draws them, the nearest commits it shows (the real ones stay in `parents`). */
  drawn?: string[]
}

/** Narrows the graph to commits that change this path (a file, a folder or a pattern like *.md) and whose author matches this text. */
export interface GraphFilter {
  path?: string
  author?: string
}

export interface GraphPage {
  commits: CommitRow[]
  hasMore: boolean
}

export type RefKind = 'local' | 'remote' | 'tag'

export interface Ref {
  name: string // full name, refs/heads/main
  short: string // main, origin/main, v1.0
  kind: RefKind
  sha: string // commit it points at (tags peeled)
  remote?: string
  upstream?: string // full name of the upstream ref
  ahead?: number
  behind?: number
  upstreamGone?: boolean
  isHead: boolean
  annotation?: string
  /** A local branch checked out in another worktree of this repository: that worktree's folder. */
  worktree?: string
}

export interface Stash {
  index: number
  sha: string
  base: string
  message: string
}

export interface Refs {
  head: { branch: string | null; sha: string | null; detached: boolean; unborn: boolean }
  refs: Ref[]
  stashes: Stash[]
  remotes: string[]
  /** Local branches checked out before, most recent first, from HEAD's reflog; the current one isn't among them. */
  recent: string[]
  /**
   * Where "Switch to the previous branch" goes, as `git checkout -` does: the branch (or, when HEAD was detached
   * there, the commit's full sha) last switched away from. A branch deleted since is skipped.
   */
  previous: string | null
}

/** One letter per side, as git status reports it. '.' = unchanged. */
export type StatusCode = '.' | 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?'

export interface Change {
  path: string
  origPath?: string
  index: StatusCode
  worktree: StatusCode
  conflicted: boolean
  /** .gitattributes sends this path through Git LFS. */
  lfs?: boolean
  /** A submodule: whether it's on another commit than recorded, or has changes or new files inside. */
  submodule?: { commit: boolean; modified: boolean; untracked: boolean }
}

export type OperationKind = 'none' | 'merge' | 'rebase' | 'cherry_pick' | 'revert'

/**
 * What a merge, rebase or pull would run into, worked out without touching anything: the files that would conflict
 * (none: it goes through). A rebase stops at the first commit that conflicts: `stopAt`.
 */
export interface ConflictForecast {
  files: string[]
  stopAt?: { sha: string; summary: string; step: number; total: number }
}

export interface OperationState {
  kind: OperationKind
  step?: number
  total?: number
  onto?: string
  head?: string
  /** A rebase stopped at a commit marked Edit (not on conflicts): that commit, to change before continuing. */
  edit?: { sha: string; summary: string }
}

export interface Status {
  branch: string | null
  headSha: string | null
  upstream: string | null
  ahead: number
  behind: number
  changes: Change[]
  op: OperationState
  /** A git bisect in progress (started here or in a terminal), or null. */
  bisect: BisectState | null
}

/** What git bisect knows so far. The commit being tested is HEAD. */
export interface BisectState {
  /** Where Stop goes back to: the branch (or commit) checked out when it started. */
  start: string
  bad: string | null
  good: string[]
  skipped: string[]
  /** Commits still in question, newest first (up to 5000), once there's a good and a bad one. */
  candidates: string[] | null
  /** Roughly how many more steps, and how many commits are left. */
  steps: number | null
  left: number | null
  /** Found: the first bad commit. */
  firstBad: string | null
  /** The words for the two sides (good / bad, or e.g. old / new). */
  terms: { good: string; bad: string }
}

export interface Person {
  name: string
  email: string
}

export interface FileChange {
  path: string
  origPath?: string
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T'
  /** The commit's .gitattributes sends this path through Git LFS. */
  lfs?: boolean
}

export interface CommitDetails {
  sha: string
  parents: string[]
  author: Person & { time: number; offset: string }
  committer: Person & { time: number }
  summary: string
  body: string
  coAuthors: Person[]
  files: FileChange[]
  /** null when the commit isn't signed. */
  signature: CommitSignature | null
}

export interface CommitSignature {
  /** good: valid and trusted key; untrusted: valid, key not trusted; bad: doesn't verify; unknown: key not on this computer; expired / revoked as named. */
  status: 'good' | 'untrusted' | 'bad' | 'unknown' | 'expired' | 'revoked'
  signer: string
  key: string
}

export interface DiffLine {
  type: 'add' | 'del' | 'ctx'
  text: string
  oldNo?: number
  newNo?: number
  noNewline?: boolean
}

export interface Hunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

/** Images a diff shows as pictures, by extension (SVG is text, so it diffs as lines). */
export const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif'
}

/** One version of an image. `data` (base64) is left out when it's larger than the app shows. */
export interface ImageSide {
  size: number
  data?: string
}

/** An image's two versions, for a binary diff; null on the side where the file isn't (added, deleted). */
export interface ImageDiff {
  mime: string
  old: ImageSide | null
  new: ImageSide | null
}

export interface FileDiff {
  path: string
  oldPath?: string
  binary: boolean
  tooLarge: boolean
  lineCount: number
  isNew: boolean
  isDeleted: boolean
  modeChange?: string
  hunks: Hunk[]
  /** Set when what changed is only an LFS pointer: the content lives in LFS, so the lines say nothing. null on the side with no file. */
  lfs?: { old: LfsPointer | null; new: LfsPointer | null }
  /** Set when the path is a submodule: which commit it pointed at and points at now, and what lies between. */
  submodule?: SubmoduleChange
}

/** A submodule's pointer moving, read in the submodule's own history when it's set up here. */
export interface SubmoduleChange {
  old: string | null
  new: string | null
  /** The submodule has changes inside that aren't committed there. */
  dirty: boolean
  /** forward: new is ahead of old; back: new is behind it (moving the pointer back); diverged: both have commits the other hasn't. */
  direction: 'forward' | 'back' | 'diverged' | 'same' | 'added' | 'removed' | 'unknown'
  /** Commits new has that old hasn't, and the other way round. */
  ahead: number
  behind: number
  /** The commits in between, newest first, at most 50: what new adds, or for "back" what it takes away. */
  commits: Array<{ sha: string; summary: string; author: string }>
  /** Why the direction is unknown. */
  reason?: 'not set up' | 'missing commits'
}

export interface LfsPointer {
  oid: string
  size: number
}

export type DiffSource =
  | { kind: 'worktree' } // unstaged: index -> worktree
  | { kind: 'index' } // staged: HEAD -> index
  | { kind: 'commit'; sha: string; parent?: string }

export interface ConflictFile {
  path: string
  /** Merged as whole files only: binary, or text that isn't UTF-8 (`notUtf8`). */
  binary: boolean
  /** Text in another encoding (Windows-1252, say): merged line by line here, every character outside ASCII was damaged. */
  notUtf8?: boolean
  base: string | null
  ours: string | null
  theirs: string | null
  merged: string // working file with markers
  /** The same conflicts with the common ancestor's lines too (diff3 style), built from the index stages; null if not available. */
  diff3: string | null
  oursLabel: string
  theirsLabel: string
}

/** Other ways git can merge a file: leaving spacing-only changes aside, or matching lines up with another diff algorithm. */
export type MergeAgainHow = 'ignore-space' | 'patience' | 'histogram'

/** A conflicted file merged again: its text with conflict markers (the base's lines kept), and how many are left. */
export interface MergeAgain {
  how: MergeAgainHow
  merged: string
  conflicts: number
}

/** The commits on one side that changed a conflict's lines since the two sides split, newest first. */
export interface ConflictWhy {
  commits: Array<{ sha: string; summary: string; author: string; time: number }>
  /** More than these. */
  more: boolean
}

export type PullMode = 'ff' | 'ff-only' | 'rebase'

/** How the app treats a submodule once it's set up. */
export type SubmoduleMode = 'follow' | 'manual' | 'working'

/** One submodule of the checked-out commit, as .gitmodules, the index and its own folder say. */
export interface Submodule {
  /** Its name in .gitmodules (stays the same when its path moves). */
  name: string
  path: string
  url: string | null
  /** The commit the repository expects (the index's pointer). */
  expected: string | null
  /** Its folder has a checkout. */
  setUp: boolean
  /** The commit it's on, when set up. */
  current: string | null
  /** The branch it's on; null when detached or not set up. */
  branch: string | null
  /** Set for this submodule in the repository's .git/config; null means the repository's default. */
  mode: SubmoduleMode | null
}

/** Per-repository submodule settings. */
export interface SubmoduleSettings {
  /** Off: the app treats submodules as plain git does and doesn't list them. */
  on: boolean
  mode: SubmoduleMode
  shallow: boolean
  nested: boolean
  /** How many at once (git's submodule.fetchJobs). */
  jobs: number
  /** Ask before a commit that moves a submodule's pointer back. */
  warnBack: boolean
  /** After a checkout, remove the folders git leaves behind for submodules the new commit doesn't have (when clean). */
  tidy: boolean
  /** Before pushing: off, check that the submodule commits it points at are pushed, or push those submodules first. */
  pushCheck: 'off' | 'check' | 'push'
}

/** One working tree of the repository, as `git worktree list` reports it. */
export interface Worktree {
  path: string
  /** The main working tree, the one that holds the .git folder. */
  main: boolean
  /** The worktree this tab shows. */
  current: boolean
  /** Short name of the branch checked out there; null when detached. */
  branch: string | null
  head: string | null
  /** Locked against pruning and removal; the reason, or '' when none was given. */
  locked: string | null
  /** Its folder is gone; `git worktree prune` forgets it. */
  missing: boolean
}

/** What happened to the submodules after HEAD moved. */
export interface SubmoduleSyncResult {
  updated: string[]
  restored: string[]
  removed: string[]
  /** Left alone: changes inside, or (Working in it) on a branch. */
  skipped: Array<{ path: string; why: 'changes' | 'branch' }>
}

/** Git LFS in one repository, as the system git sees it. */
export interface LfsState {
  /** A tracked .gitattributes sends some files through the LFS filter. */
  uses: boolean
  /** `git lfs` runs. */
  installed: boolean
  /** LFS's filters are in git's config (what `git lfs install` sets up); without them files commit and check out raw. */
  on: boolean
  /** The LFS rules in the root .gitattributes (where `git lfs track` writes), as written there. */
  patterns: string[]
}

export interface OpResult {
  /** dirty: uncommitted changes are in the way (a pull that would overwrite them). paused: a rebase stopped at a commit to edit. */
  result: 'ok' | 'conflicts' | 'rejected' | 'needsUpstream' | 'nothing' | 'stale' | 'dirty' | 'paused'
  message?: string
  /** A fast-forward refused: how many commits the branch has that the target doesn't. */
  ahead?: number
}

export interface UndoPeek {
  undo: { label: string } | null
  redo: { label: string } | null
}

export interface ActivityEntry {
  id: string
  repoId: string | null
  opId: string
  argv: string[]
  status: 'running' | 'ok' | 'error' | 'cancelled'
  exitCode: number | null
  stderrTail: string | null
  startedAt: number
  finishedAt: number | null
}

export interface GcError {
  code: 'git' | 'invalid' | 'not_repo' | 'busy' | 'auth' | 'changed_outside' | 'internal'
  message: string
  detail?: string
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: GcError }

export interface RepoChangedEvent {
  repoId: string
  what: Array<'refs' | 'index' | 'worktree'>
  /** When the last of these changes was seen (ms since the epoch): anything read after it shows them all. */
  at: number
}

export interface ProgressEvent {
  opId: string
  phase: string
  percent?: number
  /** How far, as git counts it (files, objects): "45% (58234/129384)". */
  done?: number
  total?: number
}

export interface FileHistoryEntry extends CommitRow {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T'
  /** The file's name in this commit (it can differ from today's name after a rename). */
  path: string
  oldPath?: string
}

/** Two commits (or branches) side by side: what changed from one to the other, and the commits only one has. */
export interface Comparison {
  /** Full SHAs of the two sides as asked. */
  base: string
  target: string
  /** What the files are compared from: `base`, or where the two split (their merge base) for "since they split". */
  from: string
  /** null when the two have no commit in common. */
  mergeBase: string | null
  files: FileChange[]
  /** Commits only `target` has, and only `base` has, newest first (at most 200 of each). */
  targetOnly: RebaseRow[]
  baseOnly: RebaseRow[]
  /** The full counts, which can be more than the lists hold. */
  targetCount: number
  baseCount: number
}

/** One move of HEAD, newest first, as git's reflog recorded it (HEAD@{index}). */
export interface ReflogEntry {
  sha: string
  index: number
  /** When HEAD moved (unix seconds). */
  time: number
  /** git's own words for the move: "checkout: moving from main to dev", "commit: Add x", "reset: moving to HEAD~1". */
  message: string
  /** The commit HEAD moved to. */
  summary: string
  authorName: string
  /** On no branch, tag or stash any more: only the reflog still knows it. */
  lost: boolean
}

export interface BlameCommit {
  sha: string
  author: string
  email: string
  time: number
  summary: string
  uncommitted: boolean
}

export interface BlameLine {
  sha: string
  line: number
  text: string
}

export interface Blame {
  path: string
  lines: BlameLine[]
  commits: Record<string, BlameCommit>
}

export type ResetMode = 'soft' | 'mixed' | 'hard'

/** Who commits are by: you as the author, someone else, or a co-author added. `author` is "Name <email>". */
export type AuthorChange = { kind: 'reset' } | { kind: 'set'; author: string } | { kind: 'coAuthor'; author: string }

/** What cleaning up the working tree can remove. Ignored folders come as one entry each (node_modules/). */
export interface CleanPreview {
  tracked: string[]
  untracked: string[]
  ignored: string[]
  /** Conflicted files: nothing can be put aside until they're resolved. */
  conflicted: boolean
}

export type RebaseAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop'

export interface RebaseRow {
  sha: string
  summary: string
  body: string
  authorName: string
  authorEmail: string
  authorTime: number
  /** How big it is: files changed, lines added and removed (binary files count as files, with no lines). */
  stat?: { files: number; adds: number; dels: number }
}

export interface RebaseStep {
  sha: string
  action: RebaseAction
  /** New message for reword. */
  message?: string
}

export interface RebasePreview {
  branch: string | null
  onto: string
  rows: RebaseRow[]
  /** Merge commits in the range: interactive rebase here would flatten them, so it's refused. */
  merges: number
  /** Other local branches that point at commits in the range (stacked on them): a rebase can move them along. */
  stacked: Array<{ name: string; sha: string }>
  /** git config rebase.updateRefs: whether git moves stacked branches by default. */
  updateRefs: boolean
}

export interface GitIdentity {
  name: string | null
  email: string | null
}

/** A patch to apply: text pasted in, or a file picked (read as is, so CRLF lines survive). */
export type PatchSource = { kind: 'text'; text: string } | { kind: 'file'; path: string }
/** Where a patch goes: the working files, the staged changes (and the files with them), or new commits (git am). */
export type PatchTarget = 'worktree' | 'index' | 'commits'

export interface PatchPreview {
  /** The files it changes; added / removed are null for a binary file. */
  files: { path: string; added: number | null; removed: number | null }[]
  /** One per commit, oldest first, when it's a mailbox from git format-patch. Empty for a plain diff. */
  commits: { subject: string; author: string }[]
  /** Why it can't be applied there, in git's words; null when it applies. */
  problem: string | null
}

export interface RefViewState {
  hidden: string[]
  soloed: string[]
  /** Full ref name of the branch pinned to the left of the graph. */
  pinned: string | null
}

export interface Remote {
  name: string
  fetchUrl: string
  pushUrl: string
}

/** A profile: its own tabs, recent list and settings, and optionally its own author and keys. Null = Git's config. */
export interface Profile {
  id: string
  name: string
  authorName: string | null
  authorEmail: string | null
  /** GPG key ID used when signing (user.signingkey). */
  signingKey: string | null
  /** A private key file name in ~/.ssh, used for fetch and push (core.sshCommand). */
  sshKey: string | null
  isActive: boolean
}

/** Who the next commit will be by, and where that comes from. */
export interface EffectiveIdentity {
  name: string
  email: string
  from: 'repo' | 'profile' | 'git'
}

export interface GpuState {
  /** Graphics acceleration in use now. */
  enabled: boolean
  /** On at the next start. */
  nextStart: boolean
  /** It crashed last time, so this start is drawing without it (reported once). */
  fellBack: boolean
}

export interface SshKey {
  name: string
  type: string
  comment: string
  publicKey: string
}

/** What ssh-agent holds: whether one answers at all, and the public keys it has ("type base64", no comment). */
export interface AgentState {
  running: boolean
  keys: string[]
}

export interface SshTest {
  ok: boolean
  /** What the host said, in a sentence: who you're signed in as, or why not. */
  message: string
  output: string
}

export type SshHost = 'github' | 'gitlab' | 'bitbucket' | 'azure'

export interface GitHubUser {
  login: string
  name: string | null
}

/** What a new pull request for a branch starts with, and what pushing it needs first. */
export interface PullDraft {
  title: string
  body: string
  /** Commits on the branch that the base doesn't have; GitHub turns down a pull request with none. */
  commits: number
  /**
   * none: not on the GitHub remote yet; ahead: there, with commits still to push; pushed: up to date there.
   */
  push: 'none' | 'ahead' | 'pushed'
  /** The branch's name on the remote: what the pull request is from. */
  head: string
  /** Pushing it should also make it track the remote branch: it tracks nothing yet. */
  track: boolean
}

/** Step one of signing in to GitHub: the code to type at its page. */
export interface DeviceCode {
  userCode: string
  verificationUri: string
  /** Seconds before the code runs out. */
  expiresIn: number
}

export interface PullRequest {
  number: number
  title: string
  url: string
  author: string
  draft: boolean
  /** ISO time of the last activity. */
  updatedAt: string
  /** The branch it's from, on its own repository (a fork's, when fromFork). */
  head: string
  headSha: string
  base: string
  fromFork: boolean
  /** The checks on its last commit, all together; null when there are none. */
  checks: 'success' | 'failure' | 'pending' | null
  review: 'approved' | 'changes' | 'required' | null
}

/** A repository's pull requests, or why there are none to show. */
export type PullsResult =
  | { state: 'none' } // no remote on github.com
  | { state: 'signedOut'; repo: string }
  | { state: 'ok'; repo: string; remote: string; defaultBranch: string; pulls: PullRequest[] }
  | { state: 'error'; repo: string; message: string }

export type GraphColumnKey = 'author' | 'date' | 'sha'

export interface GraphColumn {
  key: GraphColumnKey
  width: number
  visible: boolean
}

/** Git config keys the app reads and writes (Settings). */
export type GitConfigKey = 'user.signingkey' | 'commit.gpgsign' | 'commit.template' | 'diff.tool' | 'merge.tool'

/** Git Flow's three kinds of short-lived branch. */
export type FlowKind = 'feature' | 'release' | 'hotfix'

/** Git Flow's settings, from the same git config keys the git-flow tool uses (gitflow.branch.*, gitflow.prefix.*). */
export interface FlowConfig {
  /** Where releases land: gitflow.branch.master. */
  production: string
  /** Where features land: gitflow.branch.develop. */
  develop: string
  prefix: Record<FlowKind, string>
  /** Put in front of a release's or hotfix's version to make its tag (gitflow.prefix.versiontag), often "" or "v". */
  tagPrefix: string
}

export interface FlowFinished {
  /** The branches it was merged into, in order; one it was already in is left out. */
  merged: string[]
  tag: string | null
  deleted: boolean
}

export interface AuthPromptEvent {
  promptId: string
  prompt: string
  secret: boolean
}
