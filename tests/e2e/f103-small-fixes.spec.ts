// F103: redoing a tag deletion checks the tag first; finding the commit for a fixup reads files with accented names.
import { test, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { invoke, launch, makeRepo, repoId, seed, type Harness } from './harness'

let h: Harness
let id = ''
const repo = join(seed, 'small-fixes')

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('small-fixes', {
    open: [repo],
    setup: (env) =>
      void makeRepo(env, 'small-fixes', [
        ['Base', { 'a.txt': 'a\n' }],
        ['Add the café notes', { 'docs/café.md': 'one\ntwo\nthree\n' }],
        ['Top', { 'b.txt': 'b\n' }]
      ])
  })
  await h.page.getByRole('tab', { name: 'small-fixes', exact: true }).click()
  id = await repoId(h.page, repo)
})
test.afterAll(async () => {
  await h.close()
})
test.afterEach(() => h.expectClean())

async function call<T = unknown>(
  channel: string,
  input: Record<string, unknown> = {}
): Promise<{ ok: boolean; value?: T; error?: { message: string } }> {
  return (await invoke<T>(h.page, channel, { repoId: id, ...input })) as { ok: boolean; value?: T; error?: { message: string } }
}
const sha = (rev: string): string => h.git(repo, 'rev-parse', rev)

test('F103-H1 redo of a tag deletion leaves the tag alone if it was moved since', async () => {
  h.git(repo, 'tag', 'v1', 'HEAD')
  expect((await call('tag.delete', { name: 'v1' })).ok).toBe(true)
  expect((await call('undo.undo')).ok).toBe(true)
  expect(sha('refs/tags/v1')).toBe(sha('HEAD'))
  // Moved in a terminal.
  h.git(repo, 'tag', '-f', 'v1', 'HEAD~1')
  const redo = await call('undo.redo')
  expect(redo.ok).toBe(false)
  expect(sha('refs/tags/v1')).toBe(sha('HEAD~1'))
  h.git(repo, 'tag', '-d', 'v1')
})

test('F103-H2 Find the commit these changes belong to reads a file with an accented name', async () => {
  writeFileSync(join(repo, 'docs', 'café.md'), 'one\nTWO\nthree\n')
  h.git(repo, 'add', 'docs/café.md')
  const found = await call<{ shas: string[] }>('history.fixupTarget')
  expect(found.ok).toBe(true)
  expect(found.value?.shas).toEqual([h.git(repo, 'log', '--format=%H', '-n1', '--grep=^Add the café notes$')])
  h.git(repo, 'reset', '-q', '--hard')
})
