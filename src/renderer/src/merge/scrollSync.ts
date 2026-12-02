/**
 * Scroll `to` so it shows what `from` shows: the same segment of the file at the top, at the same point within it.
 * The columns' segments (the common lines and each conflict) are their children with a `data-seg` index, and each
 * column is positioned so their offsetTop is measured from its top. A conflict can be taller in one column than in
 * another, so matching by segment keeps the lines facing each other where matching by pixels would drift apart.
 */
export function alignScroll(from: HTMLElement, to: HTMLElement): void {
  to.scrollLeft = from.scrollLeft
  const top = from.scrollTop
  if (top <= 0) {
    to.scrollTop = 0
    return
  }
  // At the end of one, the end of the others: the last lines stay reachable whichever column is the longest.
  if (top >= from.scrollHeight - from.clientHeight - 1) {
    to.scrollTop = to.scrollHeight - to.clientHeight
    return
  }
  let anchor: HTMLElement | null = null
  for (const seg of from.querySelectorAll<HTMLElement>(':scope > [data-seg]')) {
    if (seg.offsetTop > top) break
    anchor = seg
  }
  const other = anchor && to.querySelector<HTMLElement>(`:scope > [data-seg="${anchor.dataset.seg}"]`)
  if (!anchor || !other) {
    to.scrollTop = top
    return
  }
  const into = Math.min(1, (top - anchor.offsetTop) / Math.max(1, anchor.offsetHeight))
  to.scrollTop = other.offsetTop + into * other.offsetHeight
}
