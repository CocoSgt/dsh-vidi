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
  // A long silence (a film, music) ends the block, so it can sit in its place between them.
  if (line.start - prev.end >= 20) return true
  // The speaker of the turn so far (a line recognition left unlabelled belongs to the turn it sits in).
  const who = [...cur].reverse().find(x => x.speaker)?.speaker
  if (who && line.speaker && line.speaker !== who) return true
  // Speakers known: a turn is one block, however long (its sentences go on lines of their own).
  if (who || line.speaker) return false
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

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/
/** Two pieces of running text: no space between CJK pieces, a space otherwise. */
export function joinPieces(a: string, b: string): string {
  const x = a.trim(), y = b.trim()
  if (!x || !y) return x || y
  return CJK.test(x.at(-1)!) || CJK.test(y[0]!) ? x + y : `${x} ${y}`
}

/**
 * The sentences of a run of lines, each with the time of the line it starts in. Lines are cut after a
 * sentence end (。！？… or . ! ? before a space), so a sentence spread over several lines comes back whole
 * and two sentences in one line come back apart.
 */
export function sentencesOf(lines: { start: number; text: string }[]): { start: number; text: string }[] {
  const out: { start: number; text: string }[] = []
  let cur: { start: number; text: string } | undefined
  for (const l of lines) {
    const parts = l.text.trim().split(/(?<=[。！？!?…]["'”’」』）)]*)|(?<=[^.\d]\.["'”’)]*)\s+(?=\S)/).filter(p => p && p.trim())
    for (const p of parts) {
      cur = cur ? { start: cur.start, text: joinPieces(cur.text, p) } : { start: l.start, text: p.trim() }
      if (endsSentence(cur.text)) { out.push(cur); cur = undefined }
    }
  }
  if (cur?.text) out.push(cur)
  return out
}
