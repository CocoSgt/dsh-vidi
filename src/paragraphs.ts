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

/** A stretch with no speech as one transcript line: its time, length, and what was shown when known. */
export function interludeLine(g: { from: number; to: number; text?: string }): string {
  const clock = (s: number) => {
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = Math.floor(s % 60)
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`
  }
  const len = Math.round(g.to - g.from)
  const dur = len >= 60 ? `${Math.floor(len / 60)} 分${len % 60 ? ` ${len % 60} 秒` : ''}` : `${len} 秒`
  return `〔${clock(g.from)}–${clock(g.to)} · ${dur}没有讲话${g.text ? `：${g.text}` : ''}〕`
}
