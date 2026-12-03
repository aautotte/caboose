// F99: the branch pinned to the left of the graph is also first in the branches panel: above the folders and the
// other branches, under its full name, out of its folder. Unpinned, it goes back where it was. Remote branches too.
import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { axe, gitIn, launch, makeRepo, menu, seed, type Harness } from './harness'

let h: Harness
const repo = join(seed, 'pinontop')

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('pinontop', {
    open: [repo],
    setup: (env) => {
      makeRepo(env, 'pinontop', [['First', { 'a.txt': 'a\n' }]])
      for (const b of ['alpha', 'feature/one', 'feature/two', 'zeta']) gitIn(env, repo, 'branch', '-q', b)
      gitIn(env, repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
      for (const b of ['main', 'fix/bug', 'release']) gitIn(env, repo, 'update-ref', `refs/remotes/origin/${b}`, 'HEAD')
    }
  })
  await h.page.getByRole('tab', { name: 'pinontop', exact: true }).click()
  await expect(locals().first()).toBeVisible()
})
test.afterAll(() => h.close())
test.afterEach(() => h.expectClean())

const localTree = () => h.page.getByRole('tree', { name: 'Local branches' })
const locals = () => localTree().getByRole('treeitem')
const local = (name: string) => localTree().getByRole('treeitem', { name, exact: true })
const origin = () => h.page.getByRole('group', { name: 'origin' })
const remote = (name: string) => origin().getByRole('treeitem', { name, exact: true })

test('F99-H1: a pinned local branch is first in the list, out of its folder', async () => {
  // Before: folders first, so feature/two sits in the feature folder.
  await expect(locals().first()).toHaveAccessibleName('feature folder')
  await expect(local('feature/two')).toHaveAttribute('aria-level', '2')
  await menu(h.page, local('feature/two'), 'Pin to the left of the graph')
  await expect(locals().first()).toHaveAccessibleName('feature/two')
  await expect(locals().first()).toHaveAttribute('aria-level', '1')
  await expect(locals().first()).toContainText('feature/two')
  await expect(locals().first().getByLabel('Pinned to the left')).toBeVisible()
  // The folder keeps the rest.
  await expect(local('feature/one')).toHaveAttribute('aria-level', '2')
  await expect(locals().nth(1)).toHaveAccessibleName('feature folder')
  expect(await axe(h.page)).toEqual([])
})

test('F99-H2: unpinned, it goes back into its folder', async () => {
  await menu(h.page, local('feature/two'), 'Unpin from the left')
  await expect(locals().first()).toHaveAccessibleName('feature folder')
  await expect(local('feature/two')).toHaveAttribute('aria-level', '2')
})

test('F99-H3: pinning another branch moves that one to the top instead', async () => {
  await menu(h.page, local('zeta'), 'Pin to the left of the graph')
  await expect(locals().first()).toHaveAccessibleName('zeta')
  await menu(h.page, local('alpha'), 'Pin to the left of the graph')
  await expect(locals().first()).toHaveAccessibleName('alpha')
  // zeta, no longer pinned, is back in its place at the end.
  await expect(locals().last()).toHaveAccessibleName('zeta')
  await menu(h.page, local('alpha'), 'Unpin from the left')
})

test('F99-H4: a pinned remote branch is first among its remote’s branches', async () => {
  await expect(origin().getByRole('treeitem').first()).toHaveAccessibleName('fix folder')
  await menu(h.page, remote('release'), 'Pin to the left of the graph')
  await expect(origin().getByRole('treeitem').first()).toHaveAccessibleName('release')
  await menu(h.page, remote('release'), 'Unpin from the left')
  await expect(origin().getByRole('treeitem').first()).toHaveAccessibleName('fix folder')
})
