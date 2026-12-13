// A soft wrap has two visual positions at the same Monaco offset. Keep
// track of which side of the break the user actually clicked or moved to.
export type VisualPosition = { offset: number; edge: 'start' | 'end' }

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function positionAtPoint(host: HTMLElement, x: number, y: number): VisualPosition | undefined {
  const range = document.createRange()
  let closest: VisualPosition | undefined
  let distance = Infinity
  function consider(rect: DOMRect, start: number, end: number) {
    if (y < rect.top || y > rect.bottom) return
    const left = Math.abs(x - rect.left)
    const right = Math.abs(x - rect.right)
    if (Math.min(left, right) >= distance) return
    distance = Math.min(left, right)
    closest = left <= right ? { offset: start, edge: 'start' } : { offset: end, edge: 'end' }
  }

  for (const run of host.children) {
    if (!(run instanceof HTMLElement)) continue
    if (run.dataset.tokenStart !== undefined) {
      consider(run.getBoundingClientRect(), Number(run.dataset.tokenStart), Number(run.dataset.tokenEnd))
      continue
    }
    const node = run.firstChild
    if (run.dataset.sourceStart === undefined || !(node instanceof Text)) continue
    const bounds = run.getBoundingClientRect()
    if (y < bounds.top || y > bounds.bottom) continue

    // Search a wrapped run by line, then by the nearest grapheme. A browser
    // caret API may be absent or return a parent node in the space after text.
    const start = Number(run.dataset.sourceStart)
    const segments = graphemes.segment(node.data)
    let low = 0
    let high = node.length
    while (low < high) {
      const { index, segment } = segments.containing(Math.floor((low + high) / 2))!
      const next = index + segment.length
      range.setStart(node, index)
      range.setEnd(node, next)
      const rect = range.getBoundingClientRect()
      consider(rect, start + index, start + next)
      if (rect.bottom < y || (rect.top <= y && rect.right < x)) low = next
      else high = index
    }
  }
  return closest
}

export function linePosition(host: HTMLElement, x: number, y: number, key?: string) {
  const style = getComputedStyle(host)
  const height = parseFloat(style.lineHeight)
  const bounds = host.getBoundingClientRect()
  const top = bounds.top + parseFloat(style.paddingTop)
  const last = Math.round((bounds.bottom - parseFloat(style.paddingBottom) - top) / height) - 1
  const row = Math.max(0, Math.min(last, Math.floor((y - top) / height)))
  const target = row + (key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0)
  if (key === 'Home' || target < 0) x = bounds.left
  if (key === 'End' || target > last) x = bounds.right
  return positionAtPoint(host, x, top + (Math.max(0, Math.min(last, target)) + 0.5) * height)
}

// Browsers disagree on which line owns an empty span between two badges.
// Anchor its stroke to the adjacent run on the chosen side of the wrap.
export function alignCaret(marker: HTMLElement, edge: VisualPosition['edge']) {
  const before = edge === 'start'
  const neighbor = before ? marker.nextElementSibling : marker.previousElementSibling
  const rects = neighbor?.getClientRects()
  if (!rects?.length) return
  const target = rects[before ? 0 : rects.length - 1]
  const origin = marker.getBoundingClientRect()
  const x = (before ? target.left : target.right) - origin.left
  const y = target.top + target.height / 2 - (origin.top + origin.height / 2)
  marker.style.setProperty('--caret-x', `${x}px`)
  marker.style.setProperty('--caret-y', `${y}px`)
}
