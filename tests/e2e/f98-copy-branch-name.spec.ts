// F98: a branch's menu in the commit graph has Copy name, as in the branches panel and a tag's menu: a local branch,
// one with its remote branch on the same commit, a remote branch on its own, and one under +N on a busy commit.
import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { commitRow, gitIn, launch, makeRepo, seed, subMenu, writeAndCommit, type Harness } from './harness'

let h: Harness
const repo = join(seed, 'copyname')

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  h = await launch('copyname', {
    open: [repo],
    setup: (env) => {
      makeRepo(env, 'copyname', [['First', { 'a.txt': 'a\n' }]])
      gitIn(env, repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
      gitIn(env, repo, 'branch', '-q', 'feature/login')
      gitIn(env, repo, 'update-ref', 'refs/remotes/origin/feature/login', 'HEAD')
      gitIn(env, repo, 'branch', '-q', '-u', 'origin/feature/login', 'feature/login')
      gitIn(env, repo, 'update-ref', 'refs/remotes/origin/only-there', 'HEAD')
      writeAndCommit(env, repo, 'Second', { 'b.txt': 'b\n' })
      gitIn(env, repo, 'branch', '-q', 'topic')
    }
  })
  await h.page.getByRole('tab', { name: 'copyname', exact: true }).click()
  await expect(commitRow(h.page, 'Second')).toBeVisible()
})
test.afterAll(() => h.close())
test.afterEach(() => h.expectClean())

const clipboard = (): Promise<string> => h.electronApp.evaluate(({ clipboard }) => clipboard.readText())
const clear = (): Promise<void> => h.electronApp.evaluate(({ clipboard }) => clipboard.writeText(''))

test('F98-H1: Copy name copies a local branch’s name', async () => {
  await clear()
  await subMenu(h.page, commitRow(h.page, 'Second'), 'topic', 'Copy name')
  await expect.poll(clipboard).toBe('topic')
})

test('F98-H2: a branch with its remote branch on the same commit: the local name', async () => {
  await clear()
  await subMenu(h.page, commitRow(h.page, 'First'), 'feature/login', 'Copy name')
  await expect.poll(clipboard).toBe('feature/login')
})

test('F98-H3: a remote branch on its own: its name with the remote', async () => {
  await clear()
  await subMenu(h.page, commitRow(h.page, 'First'), 'origin/only-there', 'Copy name')
  await expect.poll(clipboard).toBe('origin/only-there')
})

test('F98-H4: a branch under +N on a commit with several has it too', async () => {
  await clear()
  const more = commitRow(h.page, 'First').getByRole('button', { name: /more on this commit/ })
  await more.click()
  await h.page.getByRole('menuitem', { name: 'origin/only-there' }).click()
  await h.page.getByRole('menu').last().getByRole('menuitem', { name: 'Copy name', exact: true }).press('Enter')
  await expect.poll(clipboard).toBe('origin/only-there')
})
