// Builds a patch for part of one file's diff: one hunk, or some of its lines.
// Works on git's own diff text, so line endings and bytes stay exactly as git produced them.

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

interface RawHunk {
  header: string
  oldStart: number
  body: string[]
}

export function splitDiff(raw: string): { head: string[]; hunks: RawHunk[] } {
  const lines = raw.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const head: string[] = []
  const hunks: RawHunk[] = []
  for (const line of lines) {
    const m = HUNK.exec(line)
    if (m) hunks.push({ header: line, oldStart: Number(m[1]), body: [] })
    else if (hunks.length) hunks[hunks.length - 1].body.push(line)
    else head.push(line)
  }
  return { head, hunks }
}

/** One +/-/context line of a hunk, with the "\ No newline" marker that follows it, if any. */
interface BodyLine {
  tag: string
  line: string
  /** Its index among the hunk's +/-/context lines, as the picks count them. */
  n: number
  marker?: string
}

/**
 * The patch that applies only the chosen lines of hunk `index`.
 * `lines` are indexes into the hunk's +/-/context lines (the "\ No newline" markers don't count); null = the whole hunk.
 * `reverse` builds it for `git apply --reverse` (unstage, discard): unchosen added lines become context
 * and unchosen removed lines drop out, the mirror of the forward case.
 *
 * Within a run of changes git lists every removed line, then every added one. The kth added line is taken to replace
 * the kth removed one, and each such pair is written together. Otherwise a removed line left in place (as context)
 * would end up on the wrong side of an added line picked from the same run: picking only the first of two replaced
 * lines would turn "a b" into "b A" instead of "A b".
 * Returns null when nothing would change.
 */
export function buildPartialPatch(
  raw: string,
  index: number,
  lines: number[] | null,
  reverse: boolean
): { patch: string; header: string } | null {
  const { head, hunks } = splitDiff(raw)
  const h = hunks[index]
  if (!h || !head.length) return null
  const chosen = lines ? new Set(lines) : null
  const body: BodyLine[] = []
  for (const line of h.body) {
    const tag = line[0]
    if (tag === '\\') {
      if (body.length) body[body.length - 1].marker = line
    } else if (tag === ' ' || tag === '+' || tag === '-') body.push({ tag, line, n: body.length })
  }
  // The patch's lines, as what they become ("as") and the line they come from.
  const kept: { as: string; from: BodyLine }[] = []
  // A removed or added line, picked: as it is. Not picked: kept as context on the side where it still is, or left out.
  const place = (l: BodyLine | undefined): void => {
    if (!l) return
    if (!chosen || chosen.has(l.n)) kept.push({ as: l.tag, from: l })
    else if ((l.tag === '-') !== reverse) kept.push({ as: ' ', from: l })
  }
  for (let i = 0; i < body.length; ) {
    if (body[i].tag === ' ') {
      kept.push({ as: ' ', from: body[i] })
      i++
      continue
    }
    const removed: BodyLine[] = []
    const added: BodyLine[] = []
    for (; i < body.length && body[i].tag !== ' '; i++) (body[i].tag === '-' ? removed : added).push(body[i])
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      place(removed[k])
      place(added[k])
    }
  }
  if (!kept.some((k) => k.as !== ' ')) return null

  // "\ No newline at end of file" goes after the last line of a side that ends without one. Which line that is depends
  // on the pick, so the markers are placed here rather than copied along. The side the patch applies to is the file
  // as it is, so it ends as it did. The side it makes ends as both did when they agreed; when they didn't (the
  // newline itself changed), as the side its last line comes from did.
  const marker = body.find((l) => l.marker)?.marker
  const noNewline = { '-': body.some((l) => l.marker && l.tag !== '+'), '+': body.some((l) => l.marker && l.tag !== '-') }
  const lastOld = kept.map((k) => k.as !== '+').lastIndexOf(true)
  const lastNew = kept.map((k) => k.as !== '-').lastIndexOf(true)
  const made = reverse ? lastOld : lastNew
  const madeNo = noNewline['-'] === noNewline['+'] ? noNewline['-'] : made >= 0 && noNewline[kept[made].from.tag === '+' ? '+' : '-']
  const oldNo = reverse ? madeNo : noNewline['-']
  const newNo = reverse ? noNewline['+'] : madeNo
  // A context line that ends only one side, or both but with a newline on only one, becomes a removed and an added
  // copy, each with its own ending, as git writes it.
  const out: string[] = []
  let oldCount = 0
  let newCount = 0
  kept.forEach(({ as, from }, i) => {
    const text = from.line.slice(1)
    const endOld = i === lastOld && oldNo
    const endNew = i === lastNew && newNo
    if (as === ' ' && endOld !== endNew) {
      out.push('-' + text, ...(endOld ? [marker!] : []), '+' + text, ...(endNew ? [marker!] : []))
    } else {
      out.push(as + text)
      if (endOld || endNew) out.push(marker!)
    }
    if (as !== '+') oldCount++
    if (as !== '-') newCount++
  })
  const fileHead = head.filter((l) => !/^(similarity|rename|copy|dissimilarity) /.test(l))
  const start = h.oldStart
  const hunkHeader = `@@ -${start},${oldCount} +${oldCount === 0 && start === 0 ? 1 : start},${newCount} @@`
  return { patch: [...fileHead, hunkHeader, ...out].join('\n') + '\n', header: h.header }
}
