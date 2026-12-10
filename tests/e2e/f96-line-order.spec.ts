// F96: picking some of the replaced lines in a block keeps the file's lines in order. git lists a block's removed
// lines before its added ones; a pick of only the first pair used to stage "b A" where the file means "A b".
import { test, expect } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dialog, launch, makeRepo, openWip, seed, type Harness } from './harness'

let h: Harness
const repo = join(seed, 'lineorder')
const file = (two: string, three: string): string => ['line 0', 'line 1', two, three, 'line 4', 'line 5'].join('\n') + '\n'

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('lineorder', {
    open: [repo],
    setup: (env) => {
      makeRepo(env, 'lineorder', [['Start', { 'a.txt': file('line 2', 'line 3') }]])
    }
  })
  await h.page.getByRole('tab', { name: 'lineorder', exact: true }).click()
})
test.afterAll(async () => {
  await h.close()
})
test.afterEach(() => h.expectClean())
test.beforeEach(async () => {
  h.git(repo, 'reset', '-q', '--hard')
  // Lines 2 and 3 both replaced: one block, "-line 2 -line 3 +TWO +THREE".
  writeFileSync(join(repo, 'a.txt'), file('TWO', 'THREE'))
  await h.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await openWip(h.page)
  await list('Not staged')
    .getByRole('option', { name: /a\.txt$/ })
    .click()
  await expect(view()).toContainText('THREE')
})

const list = (name: 'Not staged' | 'Staged') => h.page.getByRole('listbox', { name: new RegExp(`^${name}`) })
const view = () => h.page.getByRole('region', { name: 'Changes in a.txt' })
const pickLine = (text: string) =>
  view()
    .getByRole('row')
    .filter({ hasText: new RegExp(`^\\s*\\d*\\s*\\d*\\s*[+−]?\\s*${text}$`) })
    .getByRole('cell')
    .first()
    .dispatchEvent('mousedown')

test('F96-H1: staging the first of two replaced lines stages it in its place', async () => {
  await pickLine('line 2')
  await pickLine('TWO')
  await view().getByRole('button', { name: 'Stage 2 lines' }).click()
  await expect.poll(() => h.git(repo, 'show', ':a.txt')).toBe(file('TWO', 'line 3').trim())
  // What's left unstaged is the other pair, and the file is as it was.
  expect(h.git(repo, 'diff', '--', 'a.txt')).toMatch(/^-line 3\n\+THREE$/m)
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe(file('TWO', 'THREE'))
})

test('F96-H2: discarding the second of two replaced lines brings the old line back in its place', async () => {
  await pickLine('line 3')
  await pickLine('THREE')
  await view().getByRole('button', { name: 'Discard 2 lines' }).click()
  await dialog(h.page).getByRole('button', { name: 'Discard' }).click()
  await expect.poll(() => readFileSync(join(repo, 'a.txt'), 'utf8')).toBe(file('TWO', 'line 3'))
})
