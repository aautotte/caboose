// F102: file names git would read as patterns ([id], *, ?) are taken as they are. `app/[id]/page.tsx` also matched
// `app/i/page.tsx` and `app/d/page.tsx`: a diff showed another file's changes, staging lines took them from it, and a
// discard saved the others too, so undoing it failed.
import { test, expect } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { invoke, launch, makeRepo, repoId, seed, type Harness } from './harness'

let h: Harness
let id = ''
const repo = join(seed, 'literal-paths')
const ID = 'app/[id]/page.tsx'
const I = 'app/i/page.tsx'

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('literal-paths', {
    open: [repo],
    setup: (env) => void makeRepo(env, 'literal-paths', [['Pages', { [ID]: 'id page\n', [I]: 'i page\n' }]])
  })
  await h.page.getByRole('tab', { name: 'literal-paths', exact: true }).click()
  id = await repoId(h.page, repo)
})
test.afterAll(async () => {
  await h.close()
})
test.afterEach(() => h.expectClean())

const edit = (path: string, text: string): void => writeFileSync(join(repo, path), text)
const read = (path: string): string => readFileSync(join(repo, path), 'utf8').replace(/\r\n/g, '\n')
/** Staged (index) and unstaged (worktree) letters per file, e.g. 'M.' staged, '.M' not. */
const status = (): string[] =>
  h
    .git(repo, 'status', '--porcelain=v2')
    .split('\n')
    .filter((l) => l.startsWith('1 '))
    .map((l) => `${l.split(' ')[1]} ${l.split(' ').slice(8).join(' ')}`)
async function ok<T>(channel: string, input: Record<string, unknown>): Promise<T> {
  const r = await invoke<T>(h.page, channel, { repoId: id, ...input })
  if (!r.ok) throw new Error(`${channel}: ${r.error.message}`)
  return r.value
}

test('F102-H1 the diff of [id]/page.tsx is its own, not another file the name matches as a pattern', async () => {
  edit(I, 'i page\nchanged\n')
  edit(ID, 'id page\nmine\n')
  const d = await ok<{ path: string; hunks: Array<{ lines: Array<{ text: string }> }> }>('diff.get', {
    path: ID,
    source: { kind: 'worktree' }
  })
  const text = d.hunks.flatMap((x) => x.lines.map((l) => l.text)).join('\n')
  expect(text).toContain('mine')
  expect(text).not.toContain('changed')
})

test('F102-H2 staging [id]/page.tsx stages only it, and unstaging it leaves the other staged', async () => {
  await ok('index.stage', { paths: [ID] })
  expect(status()).toEqual(['M. app/[id]/page.tsx', '.M app/i/page.tsx'])
  await ok('index.stage', { paths: [I] })
  await ok('index.unstage', { paths: [ID] })
  expect(status()).toEqual(['.M app/[id]/page.tsx', 'M. app/i/page.tsx'])
  await ok('index.unstage', { paths: 'all' })
})

test('F102-H3 discarding [id]/page.tsx keeps the other file’s changes, and Undo brings it back', async () => {
  await ok('worktree.discard', { paths: [ID] })
  expect(read(ID)).toBe('id page\n')
  expect(read(I)).toBe('i page\nchanged\n')
  // The discard saved only this file: putting it back doesn't trip over the other one's changes.
  await ok('undo.undo', {})
  expect(read(ID)).toBe('id page\nmine\n')
  expect(read(I)).toBe('i page\nchanged\n')
})
