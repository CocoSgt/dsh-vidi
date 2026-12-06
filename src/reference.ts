/**
 * Proofreading from a reference text: a stenographer's notes or an official transcript is the base,
 * checked against the recording and the event photos. On a talk recorded from the audience the
 * recognised text missed most key facts (8 of 32 against the stenograph) and invented names, so it
 * cannot be the base; a human transcript can: its words and order are right, its faults are
 * homophones, misspelt names, words left out and now and then a whole sentence missed.
 *
 * The model listens to the recording, reads the pictures and returns the transcript sentence by
 * sentence with times (so it can become the subtitles) and a list of every change with its basis.
 * Long recordings go in parts of about 30 minutes, the reference text cut in proportion.
 */
import { execFile } from 'node:child_process'
import { request } from 'node:https'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { exportCues, type ExportFormat } from './export.ts'
import type { Cue } from './types.ts'

const run = promisify(execFile)
const API = 'https://generativelanguage.googleapis.com/v1beta/models'
/** One request up to this long; longer recordings go in parts of PART_SEC. */
const WHOLE_SEC = 40 * 60
const PART_SEC = 30 * 60
/** Extra sound on each side of a part (the reference is cut by length, not by time). */
const PAD_SEC = 120
/** Inline data a request may carry (the API takes 20 MB). */
const MAX_BYTES = 18_000_000
const MAX_PICTURES = 40

export interface RefLine { start: number; end: number; text: string }
export interface RefChange { from: string; to: string; basis?: string; confidence?: string }
export interface RefState {
  status: 'idle' | 'running' | 'done' | 'stopped' | 'error'
  /** Characters of reference text held. */
  chars: number
  model?: string
  done: number
  total: number
  lines: RefLine[]
  changes: RefChange[]
  /** The result has been put in place of the subtitles (the earlier ones are kept to go back to). */
  applied?: boolean
  error?: string
  startedAt?: number
  finishedAt?: number
}

export interface RefJob {
  readonly id: string
  readonly title: string
  dir(): string
  /** Where the sound is read from (the original file, the finished recording, or the playlist). */
  media(): string
  duration(): number | undefined
  glossaryText(): string
  addUsage(provider: string, model: string, u: { inputTokens?: number; outputTokens?: number }): void
  /** Pictures chosen for proofreading, made small enough to send. */
  pictures(): Promise<{ name: string; mime: string; data: Buffer }[]>
  /** Put these lines in place of the subtitles, or put back the ones saved before. */
  replaceCues(lines: RefLine[]): void
  restoreCues(): boolean
}

/** "MM:SS", "H:MM:SS", "75.5" or a number: seconds. */
export function seconds(t: unknown): number | undefined {
  if (typeof t === 'number') return Number.isFinite(t) ? t : undefined
  if (typeof t !== 'string') return undefined
  const s = t.trim()
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s)
  const m = /^(?:(\d+):)?(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/.exec(s)
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : undefined
}

/**
 * Timed sentences in order: a time missing, out of order or past the end is put between its neighbours
 * (by length of text); each line ends where the next starts.
 */
export function timeLines(raw: { t?: unknown; text?: unknown }[], from: number, to: number): RefLine[] {
  const xs = raw.map(x => ({ at: seconds(x.t), text: String(x.text ?? '').replace(/\s+/g, ' ').trim() })).filter(x => x.text)
  const span = Math.max(1, to - from)
  // Keep only times that go forward and stay inside the part.
  let last = -1
  const ok = xs.map(x => {
    const good = x.at !== undefined && x.at >= 0 && x.at <= span + 1 && x.at >= last
    if (good) last = x.at!
    return good
  })
  const at: number[] = xs.map((x, i) => (ok[i] ? x.at! : NaN))
  // Fill each run of missing times between its known neighbours, in proportion to the text before each line
  // (the line before the run counts too: it takes its own share of the time).
  for (let i = 0; i < xs.length; i++) {
    if (!Number.isNaN(at[i]!)) continue
    let j = i
    while (j < xs.length && Number.isNaN(at[j]!)) j++
    const a = i > 0 ? at[i - 1]! : 0
    const b = j < xs.length ? at[j]! : span
    const lead = i > 0 ? xs[i - 1]!.text.length : 0
    const total = lead + xs.slice(i, j).reduce((n, x) => n + x.text.length, 0)
    let before = lead
    for (let k = i; k < j; k++) {
      at[k] = a + (b - a) * before / Math.max(1, total)
      before += xs[k]!.text.length
    }
    i = j - 1
  }
  return xs.map((x, i) => {
    const start = from + at[i]!
    const next = i + 1 < xs.length ? from + at[i + 1]! : to
    return { start, end: Math.max(start + 0.5, Math.min(next, start + 30)), text: x.text }
  })
}

/** Cut the reference into `n` parts of about equal length, at line or sentence ends. */
export function splitReference(text: string, n: number): string[] {
  if (n <= 1) return [text]
  const pieces = text.match(/[^\n。！？!?]*[\n。！？!?]+|[^\n。！？!?]+$/g) ?? [text]
  const total = text.length
  const out: string[] = []
  let cur = ''
  for (const p of pieces) {
    cur += p
    if (out.length < n - 1 && cur.length >= total / n) { out.push(cur); cur = '' }
  }
  if (cur || out.length < n) out.push(cur)
  return out
}

/** The instruction for one part. */
export function referencePrompt(o: { title: string; reference: string; part?: { i: number; n: number }; pictures: number; glossary?: string }): string {
  return [
    `你在整理「${o.title}」的完整、准确的逐字稿。`,
    `给你：① 现场录音${o.part ? `的一段（全程第 ${o.part.i + 1}/${o.part.n} 段，前后各多留了约两分钟）` : ''}（可能是观众席用手机录的，身边有人说话：只认台上、音响里的讲话）；${o.pictures ? `② 现场照片 ${o.pictures} 张（屏幕上的 PPT、名牌等）；③` : '②'} 参考稿（人工速记或官方文字稿，在最后）。`,
    '参考稿的内容和顺序基本是对的，但它可能是现场手打的：有同音错字、专名写错、漏打的词，偶尔整句漏掉。',
    `任务：以参考稿为底本，对照录音逐句重听${o.pictures ? '、对照照片上的写法' : ''}，输出完整逐字稿：`,
    `- 改正同音错字和专名${o.pictures ? '（照片上有写法的，按照片的写法）' : ''}；补上参考稿漏打、但录音里确实说了的词；录音里有、参考稿整句漏掉的话，补回原来的位置。`,
    '- 参考稿写得对的地方原样保留：不润色，不删口语，不改顺序。',
    '- 录音也听不清、拿不准的地方，保留参考稿原文；参考稿有空缺、录音又听不清的，写[听不清]。绝不根据常识或照片猜内容填进去。',
    '- 数字以录音为准；录音和参考稿不一致时用录音，并在改动里注明。',
    o.part ? '- 这段录音大约对应下面这段参考稿；录音前后可能多出别的段落的话，只整理这段参考稿覆盖的内容，不要从多出的录音里补。' : '',
    o.glossary ? `可能出现的专名（只作写法参考，不要因此添内容）：${o.glossary}` : '',
    '只输出 JSON：{"lines":[{"t":"MM:SS","text":"一句话"}],"changes":[{"from":"参考稿原文","to":"改为","basis":"录音|照片|录音+照片","confidence":"高|中"}]}',
    '- lines：完整逐字稿，一句一行，按顺序；t 是这句话在这段录音里开始的时间（从这段录音开头算，分:秒）。',
    '- changes：逐条列出每一处改动（错字、专名、补的词句、改的数字），from 是参考稿里的原文（整句补回的，from 写空），to 是改后的文字；把握只写“高”或“中”，没把握的不要改。',
    '参考稿：',
    o.reference,
  ].filter(Boolean).join('\n')
}

type Part = { text: string } | { inline_data: { mime_type: string; data: string } }

/** POST JSON over https, waiting as long as `ms` for the answer. */
function post(url: string, key: string, body: string, signal: AbortSignal, ms: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    const timer = setTimeout(() => req.destroy(new Error(`no answer in ${Math.round(ms / 60000)} minutes`)), ms)
    const stop = () => req.destroy(new Error('stopped'))
    signal.addEventListener('abort', stop, { once: true })
    req.on('close', () => { clearTimeout(timer); signal.removeEventListener('abort', stop) })
    req.on('error', reject)
    req.end(body)
  })
}

export class ReferenceProof {
  state: RefState
  private abort?: AbortController
  private readonly file: string
  private readonly textFile: string

  constructor(
    private readonly job: RefJob,
    private readonly deps: { key: () => string | undefined; model: () => Promise<string>; log: (m: string) => void; onState: (s: RefState) => void },
  ) {
    this.file = join(job.dir(), 'reference.json')
    this.textFile = join(job.dir(), 'reference.txt')
    let saved: RefState | undefined
    try { saved = JSON.parse(readFileSync(this.file, 'utf8')) as RefState } catch {}
    this.state = saved ? { ...saved, status: saved.status === 'running' ? 'stopped' : saved.status } : { status: 'idle', chars: 0, done: 0, total: 0, lines: [], changes: [] }
  }

  private save(): void {
    try { writeFileSync(this.file, JSON.stringify(this.state, null, 1)) } catch {}
    try { writeFileSync(join(this.job.dir(), 'reference-changes.md'), this.changesMarkdown()) } catch {}
    this.deps.onState(this.state)
  }

  reference(): string {
    try { return readFileSync(this.textFile, 'utf8') } catch { return '' }
  }

  /** Keep the reference text (pasted or from a .txt / .md file). */
  setReference(text: string): RefState {
    const clean = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '').trim()
    writeFileSync(this.textFile, clean)
    this.state.chars = clean.length
    this.save()
    return this.state
  }

  stop(): void { this.abort?.abort() }

  start(): RefState {
    if (this.state.status === 'running') return this.state
    if (!this.deps.key()) throw new Error('Needs a Google Gemini key (settings → transcription → Google)')
    const ref = this.reference()
    if (!ref.trim()) throw new Error('paste or import the reference text first')
    const dur = this.job.duration()
    if (!dur) throw new Error('the length of the recording is not known yet')
    const n = dur <= WHOLE_SEC ? 1 : Math.ceil(dur / PART_SEC)
    this.abort = new AbortController()
    this.state = { ...this.state, status: 'running', done: 0, total: n, lines: [], changes: [], applied: false, error: undefined, startedAt: Date.now(), finishedAt: undefined }
    this.save()
    void this.run(ref, dur, n, this.abort.signal)
    return this.state
  }

  private async run(ref: string, dur: number, n: number, signal: AbortSignal): Promise<void> {
    try {
      const model = await this.deps.model()
      this.state.model = model
      const refs = splitReference(ref, n)
      let pictures = await this.job.pictures()
      if (pictures.length > MAX_PICTURES) pictures = Array.from({ length: MAX_PICTURES }, (_, i) => pictures[Math.floor(i * pictures.length / MAX_PICTURES)]!)
      for (let i = 0; i < n && !signal.aborted; i++) {
        const from = n === 1 ? 0 : Math.max(0, i * dur / n - PAD_SEC)
        const to = n === 1 ? dur : Math.min(dur, (i + 1) * dur / n + PAD_SEC)
        const sound = await this.sound(from, to)
        // Within the size a request may carry: fewer pictures if need be.
        let pics = pictures
        while (pics.length && sound.length * 1.34 + pics.reduce((a, p) => a + p.data.length * 1.34, 0) > MAX_BYTES) pics = pics.filter((_, k) => k % 2 === 0)
        const parts: Part[] = [{ inline_data: { mime_type: 'audio/mpeg', data: sound.toString('base64') } }]
        for (const p of pics) parts.push({ inline_data: { mime_type: p.mime, data: p.data.toString('base64') } })
        parts.push({ text: referencePrompt({ title: this.job.title, reference: refs[i]!, part: n > 1 ? { i, n } : undefined, pictures: pics.length, glossary: this.job.glossaryText().slice(0, 1500) }) })
        const ans = await this.ask(model, parts, signal) as { lines?: { t?: unknown; text?: unknown }[]; changes?: RefChange[] } | null
        if (signal.aborted) break
        if (!Array.isArray(ans?.lines) || !ans!.lines.length) throw new Error(`part ${i + 1}: no transcript in the answer`)
        this.state.lines.push(...timeLines(ans!.lines, from, to))
        for (const c of ans!.changes ?? []) {
          const to = String(c?.to ?? '').trim()
          if (!to) continue
          this.state.changes.push({ from: String(c.from ?? '').trim(), to, basis: c.basis ? String(c.basis) : undefined, confidence: c.confidence ? String(c.confidence) : undefined })
        }
        this.state.done = i + 1
        this.save()
      }
      this.state.status = signal.aborted ? 'stopped' : 'done'
    } catch (err) {
      this.state.status = signal.aborted ? 'stopped' : 'error'
      if (!signal.aborted) this.state.error = (err as Error).message
      this.deps.log(`[${this.job.id}] reference: ${(err as Error).message}`)
    }
    this.state.finishedAt = Date.now()
    this.save()
  }

  /** The sound of [from, to] as small mono MP3 (24 kbit/s: a 26-minute talk is under 5 MB). */
  private async sound(from: number, to: number): Promise<Buffer> {
    const dir = join(this.job.dir(), 'reference')
    mkdirSync(dir, { recursive: true })
    const out = join(dir, `sound-${Math.round(from)}-${Math.round(to)}.mp3`)
    if (!existsSync(out)) {
      await run('ffmpeg', ['-v', 'error', '-y', ...(from > 0 ? ['-ss', String(from)] : []), '-i', this.job.media(), '-t', String(to - from), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '24k', out], { timeout: 600_000 })
    }
    return readFileSync(out)
  }

  private async ask(model: string, parts: Part[], signal: AbortSignal): Promise<any> {
    const key = this.deps.key()
    if (!key) throw new Error('no Google Gemini key')
    let last: Error | undefined
    for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
      // A whole talk takes the model several minutes before it answers at all: longer than fetch waits for
      // the first byte (5 minutes), so this goes through https with a timeout of its own.
      const r = await post(`${API}/${encodeURIComponent(model)}:generateContent`, key,
        JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 65536 } }),
        signal, 30 * 60_000)
      if (r.status !== 200) {
        last = new Error(`${r.status} ${(() => { try { return JSON.parse(r.body).error?.message } catch { return r.body.slice(0, 200) } })()}`)
        if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, 10_000)); continue }
        throw last
      }
      const j = JSON.parse(r.body) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } }
      if (j.usageMetadata) this.job.addUsage('gemini', model, { inputTokens: j.usageMetadata.promptTokenCount, outputTokens: (j.usageMetadata.candidatesTokenCount ?? 0) + (j.usageMetadata.thoughtsTokenCount ?? 0) })
      const out = (j.candidates?.[0]?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('')
      try { return JSON.parse(out.match(/\{[\s\S]*\}/)?.[0] ?? 'null') } catch {
        last = new Error(j.candidates?.[0]?.finishReason === 'MAX_TOKENS' ? 'the answer was cut off (too long)' : 'answer was not JSON')
      }
    }
    throw last ?? new Error('no answer')
  }

  /** Put the result in place of the subtitles (the earlier ones are kept). */
  apply(): boolean {
    if (!this.state.lines.length || this.state.status === 'running') return false
    this.job.replaceCues(this.state.lines)
    this.state.applied = true
    this.save()
    return true
  }

  undoApply(): boolean {
    if (!this.job.restoreCues()) return false
    this.state.applied = false
    this.save()
    return true
  }

  /** The transcript as a file: SRT/VTT/text/Markdown, text and Markdown with or without times. */
  export(format: ExportFormat, times: boolean): string {
    const cues: Cue[] = this.state.lines.map((l, i) => ({ id: i, start: l.start, end: l.end, src: l.text, final: true }))
    return exportCues(cues, ['src'], format, this.job.title, [], { times })
  }

  changesMarkdown(): string {
    return `# ${this.job.title} · 参考稿校对\n\n${this.state.model ?? ''} · 改了 ${this.state.changes.length} 处\n\n`
      + this.state.changes.map(c => `- ${c.from ? `~~${c.from}~~` : '（补回）'} → ${c.to}${c.basis || c.confidence ? `（依据：${c.basis ?? '—'}；把握：${c.confidence ?? '—'}）` : ''}`).join('\n') + '\n'
  }
}
