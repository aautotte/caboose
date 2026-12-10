// F100: with several repositories open, changes made outside reach the tab on screen quickly, and cost the others
// nothing until they're shown. Changes to ignored files (a build's output) aren't read at all.
import { test, expect } from '@playwright/test'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { appState, commitRow, invoke, launch, makeRepo, repoId, seed, type Harness } from './harness'

let h: Harness
const shown = join(seed, 'tabs-shown')
const hidden = join(seed, 'tabs-hidden')
let shownId = ''
let hiddenId = ''

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('tabs-refresh', {
    open: [shown, hidden],
    setup: (env) => {
      makeRepo(env, 'tabs-shown', [['Shown start', { 'a.txt': 'a\n', '.gitignore': 'out/\n' }]])
      makeRepo(env, 'tabs-hidden', [['Hidden start', { 'b.txt': 'b\n' }]])
    }
  })
  await h.page.getByRole('tab', { name: 'tabs-shown', exact: true }).click()
  await expect(commitRow(h.page, 'Shown start')).toBeVisible()
  shownId = await repoId(h.page, shown)
  hiddenId = await repoId(h.page, hidden)
  // The hidden tab is loaded too, a moment after the one on screen.
  await expect.poll(async () => !!(await appState<{ repos: Record<string, { refs: unknown }> }>(h.page)).repos[hiddenId]?.refs).toBe(true)
})
test.afterAll(async () => {
  await h.close()
})
test.afterEach(() => h.expectClean())

type Entry = { argv: string[]; repoId: string | null; startedAt: number }
type State = { repos: Record<string, { status: { changes: Array<{ path: string }> } | null }> }

/** The git commands started since `t` for one repository, once none has started for a second and a half. */
async function ranSince(t: number, id: string): Promise<string[][]> {
  const read = async (): Promise<string[][]> => {
    const r = await invoke<Entry[]>(h.page, 'activity.list', { limit: 1000 })
    if (!r.ok) throw new Error(r.error.message)
    return r.value.filter((e) => e.startedAt >= t && e.repoId === id).map((e) => e.argv.slice(1))
  }
  let last = -1
  for (;;) {
    await h.page.waitForTimeout(1500)
    const ran = await read()
    if (ran.length === last) return ran
    last = ran.length
  }
}
const statusReads = (ran: string[][]): number => ran.filter((a) => a.includes('status')).length
const changed = async (id: string): Promise<string[]> =>
  ((await appState<State>(h.page)).repos[id]?.status?.changes ?? []).map((c) => c.path)

test('F100-H1 a commit and an edit in a tab not on screen read nothing until it is shown, then show at once', async () => {
  await ranSince(Date.now(), hiddenId)
  const t = Date.now()
  writeFileSync(join(hidden, 'b.txt'), 'b changed\n')
  h.git(hidden, 'commit', '-q', '--allow-empty', '-m', 'Made in a terminal')
  // Only the watcher's quick look at whether the files are ignored.
  expect((await ranSince(t, hiddenId)).filter((a) => !a.includes('check-ignore'))).toEqual([])
  await h.page.getByRole('tab', { name: 'tabs-hidden', exact: true }).click()
  await expect(commitRow(h.page, 'Made in a terminal')).toBeVisible()
  await expect.poll(() => changed(hiddenId)).toEqual(['b.txt'])
  await h.page.getByRole('tab', { name: 'tabs-shown', exact: true }).click()
  await expect(commitRow(h.page, 'Shown start')).toBeVisible()
})

test('F100-H2 files written under an ignored folder are not read; a change next to them is', async () => {
  test.skip(process.platform === 'linux', 'On Linux the app watches only git’s own folders (src/main/watch.ts).')
  await ranSince(Date.now(), shownId)
  const t = Date.now()
  mkdirSync(join(shown, 'out'), { recursive: true })
  for (let i = 0; i < 20; i++) writeFileSync(join(shown, 'out', `bundle-${i}.js`), `// ${i}\n`)
  expect(statusReads(await ranSince(t, shownId))).toBe(0)
  writeFileSync(join(shown, 'a.txt'), 'a changed\n')
  await expect.poll(() => changed(shownId)).toEqual(['a.txt'])
})

test('F100-H3 a file written over and over shows while the writing goes on, not only once it stops', async () => {
  h.git(shown, 'checkout', '-q', '--', 'a.txt')
  await expect.poll(() => changed(shownId)).toEqual([])
  const started = Date.now()
  let seenAt = 0
  // Writes every 100 ms for 4 s: each one used to push the refresh back again.
  for (let i = 0; i < 40 && !seenAt; i++) {
    writeFileSync(join(shown, 'a.txt'), `a ${i}\n`)
    await h.page.waitForTimeout(100)
    if ((await changed(shownId)).includes('a.txt')) seenAt = Date.now()
  }
  expect(seenAt, 'shown before the writing stopped').toBeGreaterThan(0)
  expect(seenAt - started).toBeLessThan(3000)
})
