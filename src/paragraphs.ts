/**
 * Where a transcript paragraph ends. A new speaker starts one; otherwise only a line that finishes a
 * sentence may end one — after a pause, or once the paragraph is long. A pause in the middle of a sentence
 * (the speaker stopping to think) is not a paragraph break; a very long run without any sentence end still
 * breaks, so nothing grows without limit.
 */
export const PARA = { pause: 2.5, soft: 320, hard: 700, softSec: 45, hardSec: 120 }

/** Ends a sentence (full stop, question or exclamation mark, ellipsis), closing quotes allowed after it. */
export const endsSentence = (text: string) => /([。！？!?…]|[^.\d]\.|\.\.\.)["'”’」』）)]*\s*$/.test(text.trim())

export interface ParaLine { start: number; end: number; src: string; speaker?: string }

/** Should `line` start a new paragraph, after the paragraph `cur` (its lines so far)? */
export function breakBefore(cur: ParaLine[], line: ParaLine): boolean {
  const prev = cur.at(-1)
  if (!prev) return false
  if (line.speaker !== prev.speaker) return true
  const chars = cur.reduce((n, x) => n + x.src.length, 0)
  const secs = line.end - cur[0]!.start
  if (chars > PARA.hard || secs > PARA.hardSec) return true
  if (!endsSentence(prev.src)) return false
  return line.start - prev.end > PARA.pause || chars > PARA.soft || secs > PARA.softSec
}
