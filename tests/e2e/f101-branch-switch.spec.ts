// F101: switching branches in a repository with many files. git writes the files with parallel checkout, the dot moves
// as soon as git is done (not after the status and graph are read again), and the repository is read once, not twice.
import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { invoke, launch, makeRepo, repoId, seed, type Harness } from './harness'

const FILES = 3000
let h: Harness
let id = ''
const repo = join(seed, 'switch-big')

/** One commit with FILES files on main; "far" rewrites all of them. */
function addFar(env: NodeJS.ProcessEnv): void {
  const path = (i: number): string => `src/d${i % 50}/f${i}.txt`
  const out: string[] = ['reset refs/heads/far', 'from refs/heads/main', '']
  const files = (tag: string): string[] =>
    Array.from({ length: FILES }, (_, i) => [
      `M 100644 inline ${path(i)}`,
      `data ${Buffer.byteLength(`${tag} ${i}\n`)}`,
      `${tag} ${i}\n`
    ]).flat()
  out.push(
    'commit refs/heads/main',
    'committer E2E <e2e@example.com> 1700000001 +0000',
    'data 5',
    'Files',
    'from refs/heads/main^0',
    ...files('main'),
    ''
  )
  out.push(
    'commit refs/heads/far',
    'committer E2E <e2e@example.com> 1700000002 +0000',
    'data 8',
    'Far away',
    'from refs/heads/main^0',
    ...files('far'),
    ''
  )
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, env, input: out.join('\n') + '\n' })
  execFileSync('git', ['reset', '-q', '--hard', 'main'], { cwd: repo, env })
}

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('switch-big', {
    open: [repo],
    setup: (env) => {
      makeRepo(env, 'switch-big', [['Start', { 'README.md': 'big\n' }]])
      addFar(env)
    }
  })
  await h.page.getByRole('tab', { name: 'switch-big', exact: true }).click()
  await expect(h.page.getByRole('row', { name: /Files/ })).toBeVisible()
  id = await repoId(h.page, repo)
})
test.afterAll(async () => {
  await h.close()
})
test.afterEach(() => h.expectClean())

type Entry = { argv: string[]; repoId: string | null; startedAt: number; finishedAt: number | null }
const branch = (name: string) =>
  h.page.getByRole('tree', { name: 'Local branches' }).getByRole('treeitem', { name: new RegExp(`^${name}`) })

/** The commands started since `t` for this repository, oldest first, once none has started for a second and a half. */
async function ranSince(t: number): Promise<Entry[]> {
  const read = async (): Promise<Entry[]> => {
    const r = await invoke<Entry[]>(h.page, 'activity.list', { limit: 1000 })
    if (!r.ok) throw new Error(r.error.message)
    return r.value.filter((e) => e.startedAt >= t && e.repoId === id).reverse()
  }
  let last = -1
  for (;;) {
    await h.page.waitForTimeout(1500)
    const ran = await read()
    if (ran.length === last) return ran
    last = ran.length
  }
}

/**
 * Switches by double-clicking the branch: what ran, and whether the branch was shown as checked out in the same change
 * that put the graph read again on screen (the dot waited for the whole reload) or before it.
 */
async function switchTo(name: string): Promise<{ withGraph: boolean; ran: Entry[] }> {
  await ranSince(Date.now())
  const head = h.page.evaluate(
    ([repoId, name]) =>
      (window as unknown as { __gcWhenHead: (r: string, b: string) => Promise<{ withGraph: boolean }> }).__gcWhenHead(repoId, name),
    [id, name] as const
  )
  const t = Date.now()
  await branch(name).dblclick()
  const { withGraph } = await head
  await expect(branch(name)).toHaveAttribute('aria-current', 'true')
  return { withGraph, ran: await ranSince(t) }
}

const isSwitch = (e: Entry): boolean => e.argv.includes('switch')
// Only a full load lists the worktrees.
const fullLoads = (ran: Entry[]): number => ran.filter((e) => e.argv.includes('worktree') && e.argv.includes('list')).length

test('F101-H1 the switch writes files with parallel checkout, and the dot moves before the graph is read again', async () => {
  const { withGraph, ran } = await switchTo('far')
  expect(ran.find(isSwitch)!.argv).toContain('checkout.workers=0')
  expect(withGraph, 'the dot waited for the graph to be read again').toBe(false)
})

test('F101-H2 a switch that rewrites thousands of files reads the repository once', async () => {
  const here = h.git(repo, 'branch', '--show-current').trim()
  for (const to of here === 'far' ? ['main', 'far'] : ['far', 'main']) {
    const { ran } = await switchTo(to)
    expect(fullLoads(ran), `switch to ${to}`).toBe(1)
  }
})

test('F101-H3 checkout.workers set in the repository is kept', async () => {
  h.git(repo, 'config', 'checkout.workers', '2')
  const { ran } = await switchTo('main')
  expect(ran.find(isSwitch)!.argv).not.toContain('checkout.workers=0')
  h.git(repo, 'config', '--unset', 'checkout.workers')
})

test('F101-H4 checking out a commit (detached) and undoing it switch the same way as a branch, with the long time limit', async () => {
  const far = h.git(repo, 'rev-parse', 'far')
  const t = Date.now()
  const r = await invoke(h.page, 'branch.checkout', { repoId: id, ref: far, opId: 'f101-h4-detach' })
  expect(r.ok).toBe(true)
  expect(h.git(repo, 'rev-parse', 'HEAD')).toBe(far)
  const undo = await invoke(h.page, 'undo.undo', { repoId: id })
  expect(undo.ok).toBe(true)
  expect(h.git(repo, 'branch', '--show-current')).toBe('main')
  // Both went through the switch a branch gets (parallel checkout here): no longer a plain switch with two minutes.
  const switches = (await ranSince(t)).filter(isSwitch)
  expect(switches.map((e) => e.argv.slice(e.argv.indexOf('switch')).join(' '))).toEqual([
    'switch --progress --detach ' + far,
    'switch main'
  ])
  for (const e of switches) expect(e.argv).toContain('checkout.workers=0')
})
