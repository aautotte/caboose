import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Copy,
  FilePlus2,
  GitCommitHorizontal,
  History,
  ListPlus,
  Pencil,
  X,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  UserSearch
} from 'lucide-react'
import type { CommitDetails, CommitSignature } from '../../../shared/types'
import { Avatar, Badge, Button, Checkbox, EmptyState, IconButton, TextArea, TextInput, Tooltip } from '@/ui'
import { call } from '@/lib/api'
import { fullDate, plural, shortSha } from '@/lib/format'
import { patchRepo, useRepo } from '@/store'
import * as act from '@/actions'
import { customMenu } from '@/shell/customMenu'
import { CollapseDetailsButton } from '@/shell/PanelRails'
import { FileList } from './FileList'
import { toStatus } from './FileList'
import { filterPathEntry } from '@/graph/FilterBar'

/** A commit never changes, so its details are read once: the last ones looked at, by repository and SHA. */
const seen = new Map<string, CommitDetails>()
const remember = (key: string, d: CommitDetails): void => {
  seen.delete(key)
  seen.set(key, d)
  if (seen.size > 200) seen.delete(seen.keys().next().value!)
}
/** A selection that moves again within this long of the last one waits as long before reading the commit. */
const SETTLE_MS = 120
let lastAsked = 0

/** S06: one commit (or stash): who, when, message, and the files it changed. */
export function CommitPanel({ repoId, sha }: { repoId: string; sha: string }): React.JSX.Element {
  const [d, setD] = useState<CommitDetails | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [summary, setSummary] = useState('')
  const [body, setBody] = useState('')
  const [skipHooks, setSkipHooks] = useState(false)
  const center = useRepo(repoId, (r) => r.center)
  const rebaseFile = useRepo(repoId, (r) => r.rebaseFile)
  const headSha = useRepo(repoId, (r) => r.refs?.head.sha)
  const stash = useRepo(repoId, (r) => r.refs?.stashes.find((s) => s.sha === sha))
  const editRequest = useRepo(repoId, (r) => r.editing)
  const busy = useRepo(repoId, (r) => !!r.busy.op || !!r.busy.commit)
  const commitCount = useRepo(repoId, (r) => r.commits.length)
  const status = useRepo(repoId, (r) => r.status) // re-checks what blocks a rewrite
  const filtered = useRepo(repoId, (r) => !!act.graphFilter(r))

  useEffect(() => {
    let live = true
    setErr(null)
    setEditing(false)
    const key = `${repoId} ${sha}`
    const known = seen.get(key)
    setD(known ?? null)
    if (known) return remember(key, known)
    // Going down the graph with the keyboard, the commits passed over aren't read: only the one it stops on.
    const now = Date.now()
    const wait = now - lastAsked < SETTLE_MS ? SETTLE_MS : 0
    lastAsked = now
    const timer = setTimeout(() => {
      call('commit.details', { repoId, sha })
        .then((v) => {
          remember(key, v)
          if (live) setD(v)
        })
        .catch((e: Error) => live && setErr(e.message))
    }, wait)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [repoId, sha])

  // The graph's "Edit message…" asks for the editor once this commit has loaded.
  useEffect(() => {
    if (!d || editRequest !== d.sha) return
    patchRepo(repoId, { editing: null })
    setSummary(d.summary)
    setBody(d.body)
    setSkipHooks(false)
    setEditing(true)
  }, [d, editRequest, repoId])

  if (err) return <EmptyState icon={GitCommitHorizontal} title="Couldn’t load this commit" body={err} />
  if (!d) {
    return (
      <div className="flex flex-col gap-3 p-4" role="status" aria-label="Loading commit">
        <div className="h-4 w-2/3 rounded-sm bg-surface-raised" />
        <div className="h-3 w-1/2 rounded-sm bg-surface-raised" />
        <div className="h-3 w-1/3 rounded-sm bg-surface-raised" />
      </div>
    )
  }

  // Planning a rebase or a copy: the commits are only looked at here, not rewritten under the plan.
  const planning = center.kind === 'rebase' || center.kind === 'cherry'
  const isHead = d.sha === headSha
  const openPath =
    center.kind === 'diff'
      ? center.path
      : planning && rebaseFile?.source.kind === 'commit' && rebaseFile.source.sha === d.sha
        ? rebaseFile.path
        : null
  // Any commit on the checked-out branch's line can get a new message: the newest by amending, older ones by a reword.
  void commitCount
  void status
  const onLine = act.headLine(repoId).includes(d.sha)
  // Not while the graph is filtered: the commits it hides would be rewritten unseen.
  const canEdit = !planning && !stash && !filtered && d.parents.length <= 1 && (isHead || (onLine && d.parents.length === 1))
  const pushed = canEdit && act.alreadyPushed(repoId, [d.sha])
  // Older commits are reworded by a rebase: not past a merge (it would be flattened), and not with work in the way.
  const behindMerge = canEdit && !isHead && act.mergeAbove(repoId, d.sha)
  const blocker = canEdit && !isHead ? act.rewriteBlocker(repoId) : null
  // Whole files can be taken out of a commit of the checked-out branch (blocks and lines, from the diff).
  const canPatch = !planning && !stash && act.patchProblem(repoId, d.sha) === null
  const saveMessage = async (): Promise<void> => {
    if (!summary.trim()) return
    if (isHead) {
      const ok = await act.commit(repoId, { summary, body, amend: true, noVerify: skipHooks, push: false, messageOnly: true })
      if (ok) setEditing(false)
      return
    }
    // Busy shows while it runs; cancelling the "already pushed" question leaves the editor as it was.
    act.reword(
      repoId,
      d.sha,
      body.trim() ? `${summary.trim()}\n\n${body.trim()}` : summary.trim(),
      (ok) => ok && setEditing(false),
      skipHooks
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <CollapseDetailsButton />
        <h2 className="flex-1 text-md text-text">{stash ? 'Stash' : d.parents.length > 1 ? 'Merge commit' : 'Commit'}</h2>
        <span className="font-mono text-xs text-muted">{shortSha(d.sha)}</span>
        <Tooltip content="Copy full SHA">
          <IconButton label="Copy full SHA" size="sm" onClick={() => void navigator.clipboard.writeText(d.sha)}>
            <Copy size={14} />
          </IconButton>
        </Tooltip>
      </header>
      {/* A long message scrolls on its own, up to 60% of the panel, so the file list keeps room. */}
      <div className="flex max-h-[60%] shrink-0 flex-col gap-3 overflow-y-auto border-b border-border p-3">
        <div className="flex items-center gap-2">
          <Avatar name={d.author.name} email={d.author.email} size={28} decorative />
          <div className="min-w-0 leading-tight">
            <p className="truncate text-base text-text">{d.author.name}</p>
            <p className="truncate text-sm text-muted" title={`${fullDate(d.author.time)} (UTC${d.author.offset})`}>
              {d.author.email} · {fullDate(d.author.time)}
            </p>
          </div>
        </div>
        {d.signature ? <SignatureLine sig={d.signature} /> : null}
        {d.coAuthors.length ? <p className="text-sm text-muted">With {d.coAuthors.map((c) => c.name).join(', ')}</p> : null}
        {editing ? (
          <div className="flex flex-col gap-2">
            <TextInput aria-label="Commit summary" value={summary} onChange={(e) => setSummary(e.target.value)} autoFocus />
            <TextArea aria-label="Commit description" value={body} onChange={(e) => setBody(e.target.value)} />
            <Checkbox label="Skip hooks" checked={skipHooks} onCheckedChange={setSkipHooks} />
            {!isHead || pushed ? (
              <p className="flex items-start gap-1.5 text-sm text-muted">
                {pushed ? <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" /> : null}
                <span>
                  {isHead ? '' : 'This commit and the ones after it get new IDs. Undo puts them back. '}
                  {pushed ? 'It’s already on a remote, so the next push will need to be a force push.' : ''}
                </span>
              </p>
            ) : null}
            {blocker ? (
              <p role="alert" className="text-sm text-danger">
                {blocker}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={!summary.trim() || !!blocker} loading={busy} onClick={() => void saveMessage()}>
                Save message
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {/* The pencil sits on the summary line, right under the author, so a long message doesn't push it away. */}
            <div className="flex items-start gap-2">
              <p className="min-w-0 flex-1 text-md break-words text-text">{stash ? stash.message : d.summary}</p>
              {canEdit ? (
                <Tooltip content="Edit message">
                  <IconButton
                    label="Edit message"
                    size="sm"
                    disabled={behindMerge}
                    onClick={() => {
                      setSummary(d.summary)
                      setBody(d.body)
                      setSkipHooks(false)
                      setEditing(true)
                    }}
                  >
                    <Pencil size={14} />
                  </IconButton>
                </Tooltip>
              ) : null}
            </div>
            {d.body ? <p className="text-base break-words whitespace-pre-wrap text-muted">{d.body}</p> : null}
            {behindMerge ? (
              <p className="text-sm text-muted">
                Its message can’t be changed here: there’s a merge commit after it on this branch, and rewriting would flatten that merge.
              </p>
            ) : null}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <span>{d.parents.length === 0 ? 'First commit' : d.parents.length > 1 ? 'Parents' : 'Parent'}</span>
          {d.parents.map((p) => (
            <button
              type="button"
              key={p}
              onClick={() => act.select(repoId, p)}
              className="font-mono text-xs text-accent-text hover:underline"
            >
              {shortSha(p)}
            </button>
          ))}
          {isHead ? <Badge tone="accent">HEAD</Badge> : null}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <FileList
          title={d.parents.length > 1 ? `Changed vs first parent` : 'Changed files'}
          files={d.files.map((f) => ({ path: f.path, origPath: f.origPath, status: toStatus(f.status), lfs: f.lfs }))}
          selected={openPath}
          onOpen={(f) => act.openDiff(repoId, f.path, { kind: 'commit', sha: d.sha, parent: d.parents[0] }, f.origPath)}
          menu={(f) => [
            {
              type: 'item',
              label: 'File history',
              icon: <History size={14} />,
              onSelect: () => act.setCenter(repoId, { kind: 'history', path: f.path })
            },
            filterPathEntry(repoId, f.path),
            {
              type: 'item',
              label: 'Blame at this commit',
              icon: <UserSearch size={14} />,
              disabled: f.status === 'deleted',
              onSelect: () => act.setCenter(repoId, { kind: 'blame', path: f.path, rev: d.sha })
            },
            ...(canPatch
              ? ([
                  { type: 'separator' },
                  {
                    type: 'item',
                    label: 'Remove from this commit',
                    icon: <X size={14} />,
                    onSelect: () => act.patchOut(repoId, { sha: d.sha, path: f.path, oldPath: f.origPath, part: null }, 'remove')
                  },
                  {
                    type: 'item',
                    label: 'Move to a new commit…',
                    icon: <FilePlus2 size={14} />,
                    onSelect: () => act.patchOut(repoId, { sha: d.sha, path: f.path, oldPath: f.origPath, part: null }, 'split')
                  },
                  {
                    type: 'item',
                    label: 'Move to staged changes',
                    icon: <ListPlus size={14} />,
                    onSelect: () => act.patchOut(repoId, { sha: d.sha, path: f.path, oldPath: f.origPath, part: null }, 'stage')
                  }
                ] as const)
              : []),
            { type: 'separator' },
            { type: 'item', label: 'Copy path', onSelect: () => void navigator.clipboard.writeText(f.path) },
            ...customMenu(repoId, 'file', { file: f.path, commit: d.sha })
          ]}
          dirMenu={(_, path) => [filterPathEntry(repoId, path, true)]}
          emptyText={`No file changes (${plural(d.parents.length, 'parent')}).`}
        />
      </div>
    </div>
  )
}

const sigText: Record<CommitSignature['status'], string> = {
  good: 'Signed',
  untrusted: 'Signed, by a key you haven’t marked as trusted',
  bad: 'Signature doesn’t match this commit',
  unknown: 'Signed with a key that isn’t on this computer',
  expired: 'Signed with an expired key',
  revoked: 'Signed with a revoked key'
}

function SignatureLine({ sig }: { sig: CommitSignature }): React.JSX.Element {
  const Icon = sig.status === 'good' || sig.status === 'untrusted' ? ShieldCheck : sig.status === 'unknown' ? ShieldQuestion : ShieldAlert
  const tone = sig.status === 'good' ? 'text-success' : sig.status === 'bad' || sig.status === 'revoked' ? 'text-danger' : 'text-warning'
  return (
    <p className={`flex items-center gap-1.5 text-sm ${tone}`} title={sig.key ? `Key ${sig.key}` : undefined}>
      <Icon size={14} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">
        {sigText[sig.status]}
        {sig.signer ? <span className="text-muted"> · {sig.signer}</span> : null}
      </span>
    </p>
  )
}
