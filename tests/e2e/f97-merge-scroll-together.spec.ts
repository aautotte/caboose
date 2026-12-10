// F97: in the merge tool, yours, the base and theirs scroll together, keeping the same lines side by side even where
// a conflict is much taller in one column than in another. A toolbar button lets each column scroll on its own.
import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { axe, gitIn, launch, makeRepo, seed, writeAndCommit, type Harness } from './harness'

let h: Harness
const repo = join(seed, 'scrolltogether')
const pad = (n: number): string => `L${String(n).padStart(3, '0')}`
// 200 lines; lines 20 and 120 changed on both sides. Theirs replaces each with 30 lines, yours with one, so the
// conflicts are far taller in theirs and the columns can't line up by pixels.
const file = (at20: string[], at120: string[]): string =>
  Array.from({ length: 200 }, (_, n) => (n === 20 ? at20 : n === 120 ? at120 : [pad(n)]))
    .flat()
    .join('\n') + '\n'
const many = (tag: string): string[] => Array.from({ length: 30 }, (_, k) => `${tag} ${k + 1}`)

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('scrolltogether', {
    open: [repo],
    setup: (env) => {
      makeRepo(env, 'scrolltogether', [['Base', { 'long.txt': file([pad(20)], [pad(120)]) }]])
      gitIn(env, repo, 'switch', '-q', '-c', 'theirs')
      writeAndCommit(env, repo, 'Theirs', { 'long.txt': file(many('THEIRS A'), many('THEIRS B')) })
      gitIn(env, repo, 'switch', '-q', 'main')
      writeAndCommit(env, repo, 'Ours', { 'long.txt': file(['OURS A'], ['OURS B']) })
      try {
        gitIn(env, repo, 'merge', '-q', 'theirs')
      } catch {
        // Conflicts, as intended.
      }
    }
  })
  await h.page.getByRole('tab', { name: 'scrolltogether', exact: true }).click()
  await h.page.getByRole('row', { name: /Uncommitted changes/ }).click()
  await h.page
    .getByRole('listbox', { name: /Not staged/ })
    .getByRole('option', { name: /long\.txt/ })
    .click()
  await tool().waitFor()
  await expect(column('Base lines')).toBeVisible()
})
test.afterAll(() => h.close())
test.afterEach(() => h.expectClean())

type Col = 'Your lines' | 'Base lines' | 'Their lines'
const tool = () => h.page.getByRole('region', { name: /Resolve conflicts in long\.txt/ })
const column = (name: Col) => tool().getByRole('group', { name, exact: true })
const together = () => tool().getByRole('button', { name: 'Scroll the columns together' })

/** How far below the top of a column's view a line is, in pixels. */
const lineY = (name: Col, text: string): Promise<number> =>
  column(name).evaluate((col, text) => {
    const walk = document.createTreeWalker(col, NodeFilter.SHOW_TEXT)
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const at = (n.textContent ?? '').indexOf(text)
      if (at < 0) continue
      const r = document.createRange()
      r.setStart(n, at)
      r.setEnd(n, at + text.length)
      return r.getBoundingClientRect().top - col.getBoundingClientRect().top
    }
    throw new Error(`${text} not found`)
  }, text)

/** Scroll a column so `text` is at the top of its view, the way the wheel or the keyboard would. */
const scrollTo = async (name: Col, text: string): Promise<void> => {
  const y = await lineY(name, text)
  await column(name).evaluate((col, y) => {
    col.scrollTop += y
  }, y)
}
const scrollTop = (name: Col): Promise<number> => column(name).evaluate((col) => col.scrollTop)

const expectFacing = async (text: string, cols: Col[]): Promise<void> => {
  await expect.poll(async () => Math.abs((await lineY(cols[0], text)) - (await lineY(cols[1], text)))).toBeLessThanOrEqual(2)
}

test('F97-H1: scrolling yours past a tall conflict keeps the same lines facing in the base and theirs', async () => {
  await expect(together()).toHaveAttribute('aria-pressed', 'true')
  await scrollTo('Your lines', 'L100')
  await expectFacing('L100', ['Your lines', 'Their lines'])
  await expectFacing('L100', ['Your lines', 'Base lines'])
  // Theirs had 29 more lines above, so it is scrolled further: matched by lines, not by pixels.
  expect(await scrollTop('Their lines')).toBeGreaterThan((await scrollTop('Your lines')) + 100)
  expect(await axe(h.page)).toEqual([])
})

test('F97-H2: scrolling theirs or the base moves the others too', async () => {
  await scrollTo('Their lines', 'L160')
  await expectFacing('L160', ['Their lines', 'Your lines'])
  await expectFacing('L160', ['Their lines', 'Base lines'])
  await scrollTo('Base lines', 'L050')
  await expectFacing('L050', ['Base lines', 'Your lines'])
  await expectFacing('L050', ['Base lines', 'Their lines'])
})

test('F97-H3: the mouse wheel over one column scrolls them all', async () => {
  await column('Your lines').evaluate((col) => {
    col.scrollTop = 0
  })
  await expect.poll(() => scrollTop('Their lines')).toBe(0)
  await column('Your lines').hover()
  await h.page.mouse.wheel(0, 800)
  await expect.poll(() => scrollTop('Their lines')).toBeGreaterThan(0)
  await expect.poll(() => scrollTop('Base lines')).toBeGreaterThan(0)
})

test('F97-H4: at the end of one column, the others are at their end too', async () => {
  await column('Your lines').evaluate((col) => {
    col.scrollTop = col.scrollHeight
  })
  // Not "L199 facing": a column with a horizontal scrollbar ends a scrollbar's height higher.
  await expect
    .poll(() => column('Their lines').evaluate((col) => col.scrollHeight - col.clientHeight - col.scrollTop))
    .toBeLessThanOrEqual(1)
})

test('F97-H5: turned off, each column scrolls on its own; turned back on, they line up again', async () => {
  await scrollTo('Your lines', 'L010')
  await expectFacing('L010', ['Your lines', 'Their lines'])
  await together().click()
  await expect(together()).toHaveAttribute('aria-pressed', 'false')
  const theirs = await scrollTop('Their lines')
  await scrollTo('Your lines', 'L140')
  // Give a follow that shouldn't happen the time to happen.
  await h.page.waitForTimeout(300)
  expect(await scrollTop('Their lines')).toBe(theirs)
  await together().click()
  await expect(together()).toHaveAttribute('aria-pressed', 'true')
  await expectFacing('L140', ['Your lines', 'Their lines'])
})

test('F97-H6: a base column shown again lines up with yours', async () => {
  const showBase = tool().getByRole('button', { name: 'Show the base (common ancestor)' })
  await showBase.click()
  await expect(column('Base lines')).toHaveCount(0)
  await scrollTo('Your lines', 'L180')
  await showBase.click()
  await expect(column('Base lines')).toBeVisible()
  await expectFacing('L180', ['Your lines', 'Base lines'])
})
