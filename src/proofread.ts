/**
 * Three-way proofreading: the transcript, the sound and pictures from the event (photos of the slides)
 * go to one model that hears audio and reads images, a stretch at a time. It fixes names, terms and
 * numbers line by line (and words it now hears clearly), and every fix is listed so it can be checked
 * or undone.
 *
 * 1. The pictures are read once: their text and the names, terms and numbers on them.
 * 2. The finished lines are cut into stretches of about 90 s; each goes up with its own sound, the
 *    pictures whose text is closest to it, and the terms of all pictures.
 * 3. The model answers only the lines it changes; each is written back (marked edited, translated again).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Cue } from './types.ts'

const run = promisify(execFile)

/** What proofreading needs from the video. */
export interface ProofJob {
  readonly id: string
  readonly cues: Cue[]
  /** The video's folder. */
  dir(): string
  audio(from: number, to: number): Promise<Buffer>
  correctCue(id: number, text: string): Cue | undefined
  addUsage(provider: string, model: string, u: { inputTokens?: number; outputTokens?: number }): void
  glossaryText(): string
  readonly title: string
}

export interface ProofChange {
  id: number
  start: number
  before: string
  after: string
  /** Why, in the transcript's language. */
  why?: string
  /** What it was checked against: what was heard, a picture, or both. */
  source?: string
  /** Undone by the user. */
  undone?: boolean
}

export interface ProofSlide { file: string; name: string; text: string; terms: string[] }

export interface ProofState {
  status: 'idle' | 'running' | 'done' | 'stopped' | 'error'
  /** Pictures chosen (files), in order. */
  images: string[]
  model?: string
  /** 'slides' while the pictures are read, then 'lines'. */
  stage?: 'slides' | 'lines'
  done: number
  total: number
  changes: ProofChange[]
  slides?: ProofSlide[]
  error?: string
  /** Stretches that failed (the rest went on). */
  failed?: number
  startedAt?: number
  finishedAt?: number
}

const IMAGE = /\.(jpe?g|png|webp|heic|heif|gif|bmp|tiff?)$/i
const SEG_SEC = 90
const SEG_MAX_SEC = 120
const API = 'https://generativelanguage.googleapis.com/v1beta/models'

/** Picture files from a list of files and folders (folders: their pictures, by name; not recursive). */
export function imageFiles(paths: string[]): string[] {
  const out: string[] = []
  for (const p of paths) {
    try {
      const st = statSync(p)
      if (st.isDirectory()) {
        out.push(...readdirSync(p).filter(n => IMAGE.test(n) && !n.startsWith('.')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map(n => join(p, n)))
      } else if (IMAGE.test(p)) out.push(p)
    } catch {}
  }
  return [...new Set(out)]
}

/** Stretches of finished lines, about `sec` long, cut between lines. */
export function stretches(cues: Cue[], sec = SEG_SEC, max = SEG_MAX_SEC): Cue[][] {
  const out: Cue[][] = []
  let cur: Cue[] = []
  for (const c of cues.filter(x => x.final && x.src.trim())) {
    if (cur.length && (c.end - cur[0]!.start > max || (c.start - cur[0]!.start >= sec))) { out.push(cur); cur = [] }
    cur.push(c)
  }
  if (cur.length) out.push(cur)
  return out
}

/** Character pairs of a text (letters and digits, lower case), for a rough "same words" score that works for Chinese too. */
function pairs(text: string): Set<string> {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')
  const out = new Set<string>()
  for (const w of t.split(' ')) {
    const cs = Array.from(w)
    if (cs.length === 1) out.add(w)
    for (let i = 0; i + 1 < cs.length; i++) out.add(cs[i]! + cs[i + 1]!)
  }
  return out
}

/** The pictures closest to a stretch's text (shared character pairs), at most `n`, best first. */
export function closestSlides(slides: ProofSlide[], text: string, n = 4): ProofSlide[] {
  const want = pairs(text)
  const scored = slides.map(s => {
    const have = pairs(`${s.text} ${s.terms.join(' ')}`)
    let hit = 0
    for (const p of have) if (want.has(p)) hit++
    return { s, score: hit / Math.sqrt(have.size + 4) }
  }).filter(x => x.score > 0.4).sort((a, b) => b.score - a.score)
  return scored.slice(0, n).map(x => x.s)
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

/**
 * Whether a fix brings in words of a neighbouring line (8 characters or more in a row that the line did
 * not have but the line before or after does): the model moved speech across lines, which would say it twice.
 */
export function borrowsFrom(before: string, after: string, neighbours: string[], run = 8): boolean {
  const cs = Array.from(after.replace(/\s+/g, ''))
  const had = before.replace(/\s+/g, '')
  const near = neighbours.map(n => n.replace(/\s+/g, ''))
  for (let i = 0; i + run <= cs.length; i++) {
    const w = cs.slice(i, i + run).join('')
    if (!had.includes(w) && near.some(n => n.includes(w))) return true
  }
  return false
}

/** The change list as Markdown (for the article folder or a reviewer). */
export function changesMarkdown(title: string, st: ProofState): string {
  const kept = st.changes.filter(c => !c.undone)
  const head = `# ${title} · 三方校对\n\n${st.model ?? ''} · ${st.images.length} 张图片 · 改了 ${kept.length} 处\n\n`
  return head + kept.map(c => `- **${clock(c.start)}** ~~${c.before}~~ → ${c.after}${c.why ? `（${c.why}）` : ''}`).join('\n') + '\n'
}

type Part = { text: string } | { inline_data: { mime_type: string; data: string } }

export class Proofreader {
  state: ProofState
  private abort?: AbortController
  private readonly file: string

  constructor(
    private readonly job: ProofJob,
    private readonly deps: {
      key: () => string | undefined
      /** The model to use ("large" = the large Gemini the key can use). */
      model: () => Promise<string>
      log: (m: string) => void
      onState: (s: ProofState) => void
    },
  ) {
    this.file = join(job.dir(), 'proofread.json')
    let saved: ProofState | undefined
    try { saved = JSON.parse(readFileSync(this.file, 'utf8')) as ProofState } catch {}
    this.state = saved ? { ...saved, status: saved.status === 'running' ? 'stopped' : saved.status } : { status: 'idle', images: [], done: 0, total: 0, changes: [] }
  }

  private save(): void {
    try { writeFileSync(this.file, JSON.stringify(this.state, null, 1)) } catch {}
    try { writeFileSync(join(this.job.dir(), 'proofread.md'), changesMarkdown(this.job.title, this.state)) } catch {}
    this.deps.onState(this.view())
  }

  /** The state for the page (without the pictures' full text). */
  view(): ProofState {
    return { ...this.state, slides: this.state.slides?.map(s => ({ ...s, text: s.text.slice(0, 200) })) }
  }

  /** Remember which pictures to use (files or folders). */
  setImages(paths: string[]): ProofState {
    const files = imageFiles(paths)
    if (files.join('\n') !== this.state.images.join('\n')) { this.state.images = files; this.state.slides = undefined }
    this.save()
    return this.view()
  }

  stop(): void { this.abort?.abort() }

  /** Put a changed line back as it was. */
  undo(id: number): boolean {
    const ch = this.state.changes.filter(c => c.id === id && !c.undone).at(-1)
    if (!ch) return false
    this.job.correctCue(id, ch.before)
    ch.undone = true
    this.save()
    return true
  }

  /** Proofread every finished line (or those from `from` seconds on). Runs in the background. */
  start(opts: { images?: string[]; from?: number } = {}): ProofState {
    if (this.state.status === 'running') return this.view()
    if (!this.deps.key()) throw new Error('Proofreading needs a Google Gemini key (settings → transcription → Google)')
    if (opts.images) this.setImages(opts.images)
    const segs = stretches(this.job.cues).filter(s => s.at(-1)!.end > (opts.from ?? 0))
    if (!segs.length) throw new Error('no finished lines to proofread yet')
    this.abort = new AbortController()
    this.state = { ...this.state, status: 'running', stage: 'slides', done: 0, total: segs.length, error: undefined, failed: 0, startedAt: Date.now(), finishedAt: undefined }
    this.save()
    void this.run(segs, this.abort.signal)
    return this.view()
  }

  private async run(segs: Cue[][], signal: AbortSignal): Promise<void> {
    try {
      const model = await this.deps.model()
      this.state.model = model
      if (!this.state.slides && this.state.images.length) this.state.slides = await this.readSlides(model, signal)
      this.state.stage = 'lines'
      this.save()
      // Two stretches at a time; each writes its fixes as soon as it is back.
      let next = 0
      const worker = async () => {
        while (!signal.aborted && next < segs.length) {
          const seg = segs[next++]!
          try { await this.stretch(model, seg, signal) } catch (err) {
            if (signal.aborted) return
            this.state.failed = (this.state.failed ?? 0) + 1
            this.deps.log(`[${this.job.id}] proofread ${clock(seg[0]!.start)}: ${(err as Error).message}`)
          }
          this.state.done++
          this.save()
        }
      }
      await Promise.all([worker(), worker()])
      this.state.status = signal.aborted ? 'stopped' : 'done'
    } catch (err) {
      this.state.status = signal.aborted ? 'stopped' : 'error'
      if (!signal.aborted) this.state.error = (err as Error).message
      this.deps.log(`[${this.job.id}] proofread: ${(err as Error).message}`)
    }
    this.state.finishedAt = Date.now()
    this.save()
  }

  /** A picture, made small enough to send (long side 1600 px, JPEG); kept in the video's folder. */
  /** The chosen pictures, made small enough to send (for reference proofreading). */
  async pictures(): Promise<{ name: string; mime: string; data: Buffer }[]> {
    const out: { name: string; mime: string; data: Buffer }[] = []
    for (const [i, f] of this.state.images.entries()) {
      try { out.push({ name: basename(f), ...await this.picture(f, i) }) } catch {}
    }
    return out
  }

  private async picture(file: string, i: number): Promise<{ mime: string; data: Buffer }> {
    const dir = join(this.job.dir(), 'proofread')
    mkdirSync(dir, { recursive: true })
    const out = join(dir, `slide-${String(i + 1).padStart(3, '0')}.jpg`)
    if (!existsSync(out)) {
      try {
        await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-frames:v', '1', '-vf', "scale='min(1600,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease", '-pix_fmt', 'yuvj420p', '-q:v', '4', out], { timeout: 60_000 })
      } catch {
        // ffmpeg without HEIF: macOS can convert it.
        try { await run('sips', ['-s', 'format', 'jpeg', '-Z', '1600', file, '--out', out], { timeout: 60_000 }) } catch {}
      }
    }
    if (existsSync(out)) return { mime: 'image/jpeg', data: readFileSync(out) }
    const ext = extname(file).slice(1).toLowerCase()
    return { mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`, data: readFileSync(file) }
  }

  private async ask(model: string, parts: Part[], signal: AbortSignal): Promise<any> {
    const key = this.deps.key()
    if (!key) throw new Error('no Google Gemini key')
    let last: Error | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
      })
      if (!r.ok) {
        const body = await r.text().catch(() => '')
        last = new Error(`${r.status} ${(() => { try { return JSON.parse(body).error?.message } catch { return body.slice(0, 200) } })()}`)
        if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, 5000)); continue }
        throw last
      }
      const j = await r.json() as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } }
      if (j.usageMetadata) this.job.addUsage('gemini', model, { inputTokens: j.usageMetadata.promptTokenCount, outputTokens: (j.usageMetadata.candidatesTokenCount ?? 0) + (j.usageMetadata.thoughtsTokenCount ?? 0) })
      const out = (j.candidates?.[0]?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('')
      try { return JSON.parse(out.match(/[[{][\s\S]*[\]}]/)?.[0] ?? 'null') } catch { last = new Error('answer was not JSON') }
    }
    throw last ?? new Error('no answer')
  }

  /** Read each picture once: its text, and the names, terms and numbers on it. Eight to a request. */
  private async readSlides(model: string, signal: AbortSignal): Promise<ProofSlide[]> {
    const files = this.state.images
    const out: ProofSlide[] = []
    for (let i = 0; i < files.length && !signal.aborted; i += 8) {
      const batch = files.slice(i, i + 8)
      const parts: Part[] = []
      for (const [k, f] of batch.entries()) {
        const p = await this.picture(f, i + k)
        parts.push({ text: `Picture ${k + 1}:` }, { inline_data: { mime_type: p.mime, data: p.data.toString('base64') } })
      }
      parts.push({ text: [
        'These are photos taken at a talk or event (mostly slides on a screen, maybe name cards or signs).',
        'For each picture, copy the readable text (titles, bullet points, labels, captions) and list the names, product names, technical terms and numbers with their units exactly as written.',
        'Skip text you cannot read with confidence. Reply with JSON: [{"picture":1,"text":"…","terms":["…"]}]',
      ].join('\n') })
      const ans = await this.ask(model, parts, signal) as { picture?: number; text?: string; terms?: string[] }[] | null
      for (const [k, f] of batch.entries()) {
        const a = Array.isArray(ans) ? ans.find(x => x.picture === k + 1) ?? ans[k] : undefined
        out.push({ file: f, name: basename(f), text: String(a?.text ?? '').slice(0, 3000), terms: Array.isArray(a?.terms) ? a!.terms!.map(String).slice(0, 60) : [] })
      }
      this.state.done = Math.min(files.length, i + 8)
      this.save()
    }
    this.state.done = 0
    return out
  }

  /** One stretch: its sound, the closest pictures and its lines; the fixes go back into the subtitles. */
  private async stretch(model: string, seg: Cue[], signal: AbortSignal): Promise<void> {
    const from = Math.max(0, seg[0]!.start - 0.5), to = seg.at(-1)!.end + 0.5
    const wav = await this.job.audio(from, to)
    const text = seg.map(c => c.src).join(' ')
    const slides = this.state.slides ?? []
    const near = closestSlides(slides, text)
    const parts: Part[] = [{ text: 'The sound of this stretch:' }, { inline_data: { mime_type: 'audio/wav', data: wav.toString('base64') } }]
    for (const [k, s] of near.entries()) {
      const p = await this.picture(s.file, slides.indexOf(s))
      parts.push({ text: `Picture ${k + 1} (${s.name}):` }, { inline_data: { mime_type: p.mime, data: p.data.toString('base64') } })
    }
    // Every picture's terms (the slides shown earlier or later may hold the spelling too).
    const catalog = [...new Set(slides.flatMap(s => s.terms))].join(', ').slice(0, 4000)
    const glossary = this.job.glossaryText().slice(0, 2000)
    const lines = seg.map(c => ({ id: c.id, at: clock(c.start - from), text: c.src }))
    parts.push({ text: [
      `You proofread a transcript of "${this.job.title}" against its sound and photos taken at the event (slides, name cards).`,
      'Check every line: listen to the sound, read the pictures, and fix what the transcript got wrong:',
      '- names of people, companies and products, technical terms and numbers: when the speaker says something that is written on a picture or in the term lists, spell it exactly as written there;',
      '- words misheard: write what is actually said; fill in [听不清]/[inaudible] only if the sound is clear enough now.',
      'Rules: keep each line covering the same stretch of speech (do not move words to another line, do not merge, split or drop lines); keep the spoken wording (do not rewrite into written style, do not summarise, keep fillers as they are); transcribe only the main speaker (the stage, the venue sound), not chatter near the microphone; when unsure, leave the line as it is.',
      catalog ? `Terms on all the pictures: ${catalog}` : '',
      glossary ? `Glossary of this video: ${glossary}` : '',
      `Lines (at = time within this sound): ${JSON.stringify(lines)}`,
      'Reply with JSON listing only the lines you change: {"fixes":[{"id":0,"text":"the whole corrected line","why":"what changed and why, short, in the language of the transcript","source":"audio|picture|both"}]}',
    ].filter(Boolean).join('\n') })
    const ans = await this.ask(model, parts, signal) as { fixes?: { id?: number; text?: string; why?: string; source?: string }[] } | null
    if (signal.aborted) return
    for (const f of ans?.fixes ?? []) {
      const cue = seg.find(c => c.id === Number(f.id))
      const after = String(f.text ?? '').trim()
      if (!cue || !after || after === cue.src) continue
      // A "fix" that throws most of the line away is a mistake, not a correction.
      if (Array.from(after).length < Array.from(cue.src).length * 0.4) continue
      const i = this.job.cues.indexOf(cue)
      if (borrowsFrom(cue.src, after, [this.job.cues[i - 1]?.src ?? '', this.job.cues[i + 1]?.src ?? ''])) {
        this.deps.log(`[${this.job.id}] proofread: line ${cue.id} left as it was (the fix repeats a neighbouring line)`)
        continue
      }
      const before = cue.src
      if (!this.job.correctCue(cue.id, after)) continue
      this.state.changes.push({ id: cue.id, start: cue.start, before, after, why: f.why ? String(f.why).slice(0, 200) : undefined, source: f.source ? String(f.source) : undefined })
    }
    this.state.changes.sort((a, b) => a.start - b.start)
  }
}
