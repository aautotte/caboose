// Benchmark, not part of the suite: how long a branch switch takes to show in a big repository, and what git runs.
// Run with PERF=1 npx playwright test perf-branch-switch (after npm run build). It prints, for each switch, the time from
// the double-click to the dot on the branch, and every git command started meanwhile with its duration.
// PERF_FILES, PERF_COMMITS and PERF_FAR change the repository's size.
import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { invoke, launch, seed, type Harness } from './harness'

const FILES = Number(process.env.PERF_FILES ?? 20000)
const COMMITS = Number(process.env.PERF_COMMITS ?? 3000)
const FAR = Number(process.env.PERF_FAR ?? 10000)
const repo = join(seed, 'perf-big')
let h: Harness

/** main: FILES files, then COMMITS small commits. far: from the first commit, one commit rewriting FAR files. */
function makeBig(env: NodeJS.ProcessEnv): void {
  rmSync(repo, { recursive: true, force: true })
  mkdirSync(repo, { recursive: true })
  const git = (...a: string[]): string => execFileSync('git', a, { cwd: repo, env, encoding: 'utf8', maxBuffer: 1 << 30 })
  git('init', '-q', '-b', 'main')
  const out: string[] = []
  const path = (i: number): string => `src/d${i % 200}/f${i}.txt`
  let t = 1700000000
  const commit = (ref: string, msg: string, from: string | null, files: Array<[string, string]>): void => {
    out.push(`commit ${ref}`, `committer E2E <e2e@example.com> ${t++} +0000`, `data ${Buffer.byteLength(msg)}`, msg)
    if (from) out.push(`from ${from}`)
    for (const [p, c] of files) out.push(`M 100644 inline ${p}`, `data ${Buffer.byteLength(c)}`, c)
    out.push('')
  }
  commit(
    'refs/heads/main',
    'Start',
    null,
    Array.from({ length: FILES }, (_, i): [string, string] => [path(i), `file ${i}\n`])
  )
  out.push('reset refs/heads/far', 'from refs/heads/main', '')
  commit(
    'refs/heads/far',
    'Far away',
    null,
    Array.from({ length: FAR }, (_, i): [string, string] => [path(i), `far ${i}\n`])
  )
  for (let c = 0; c < COMMITS; c++) commit('refs/heads/main', `Commit ${c}`, null, [[path(c % FILES), `main ${c}\n`]])
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, env, input: out.join('\n') + '\n', maxBuffer: 1 << 30 })
  git('checkout', '-q', '-f', 'main')
}

test.skip(!process.env.PERF, 'a benchmark: set PERF=1 to run it')
test.describe.configure({ mode: 'serial' })
test.setTimeout(600_000)
test.beforeAll(async () => {
  test.setTimeout(600_000)
  h = await launch('perf-checkout', {
    open: [repo],
    setup: (env) => {
      if (!existsSync(join(repo, '.git')) || process.env.PERF_REMAKE) makeBig(env)
    }
  })
  await h.page.getByRole('tab', { name: 'perf-big', exact: true }).click()
  await expect(h.page.getByRole('row', { name: /Commit 2999/ })).toBeVisible({ timeout: 120_000 })
  await h.page.waitForTimeout(3000)
})
test.afterAll(async () => {
  await h?.close()
})

type Entry = { argv: string[]; startedAt: number; finishedAt: number | null }
const branch = (name: string) =>
  h.page.getByRole('tree', { name: 'Local branches' }).getByRole('treeitem', { name: new RegExp(`^${name}`) })

async function measure(to: string): Promise<void> {
  // Timed in the page: from the double-click event to the dot on the branch.
  const timing = h.page.evaluate(
    (name) =>
      new Promise<{ dot: number }>((resolve) => {
        let click = 0
        document.addEventListener('dblclick', () => (click = performance.now()), { capture: true, once: true })
        const tree = () => document.querySelector('[role="tree"][aria-label="Local branches"]')
        const check = (): void => {
          const item = [...(tree()?.querySelectorAll('[role="treeitem"]') ?? [])].find((e) =>
            (e.getAttribute('aria-label') ?? e.textContent ?? '').startsWith(name)
          )
          if (click && item?.getAttribute('aria-current') === 'true') {
            obs.disconnect()
            resolve({ dot: Math.round(performance.now() - click) })
          }
        }
        const obs = new MutationObserver(check)
        obs.observe(document.body, { subtree: true, attributes: true, childList: true })
      }),
    to
  )
  const t0 = Date.now()
  await branch(to).dblclick()
  const { dot } = await timing
  await h.page.waitForTimeout(4000)
  const r = await invoke<Entry[]>(h.page, 'activity.list', { limit: 1000 })
  if (!r.ok) throw new Error(r.error.message)
  const ran = r.value.filter((e) => e.startedAt >= t0).reverse()
  const cmd = (a: string[]): string => {
    const i = a.findIndex((x, k) => k > 0 && !x.startsWith('-') && a[k - 1] !== '-c')
    return a.slice(i, i + 2).join(' ')
  }
  const lines = ran.map(
    (e) => `${String(e.startedAt - t0).padStart(6)} +${String((e.finishedAt ?? e.startedAt) - e.startedAt).padStart(5)} ms  ${cmd(e.argv)}`
  )
  console.log(`\n=== switch to ${to}: dot moved after ${dot} ms; ${ran.length} git commands ===\n${lines.join('\n')}`)
}

test('switch to far and back', async () => {
  for (let i = 0; i < 2; i++) {
    await measure('far')
    await measure('main')
  }
})
