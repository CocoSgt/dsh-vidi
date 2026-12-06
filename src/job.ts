import { execFile, type ChildProcess } from 'node:child_process'
import { spawnTool, NOT_STARTED } from './proc.ts'
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { defaultExports, exportCues, subtitleText, type ExportFormat } from './export.ts'
import type { Glossary } from './glossary.ts'
import { Polisher } from './polish.ts'
import { fetchComments, ffmpegInput, loginBrowser, LoginRequired, resolveSite, type CookieChoice, type Resolved } from './sites.ts'
import { addPiece, BiliDanmaku, bilibiliCookies, bilibiliLive, bilibiliRoom, writeDanmakuFiles } from './danmaku.ts'
import { translateBatch, type LlmHandle } from './translate.ts'
import { fetchSiteSubs, loadSiteSubs, type SiteCue, type SiteTrack } from './sitesubs.ts'
import type { Translator } from './translate.ts'
import { drawSubtitles, Restream, type BurnStyle, type RestreamStatus, type Target } from './restream.ts'
import type { Cue, Interlude, JobOptions, JobStatus, JobSummary, ProviderCue, SpeechProvider, SubsState } from './types.ts'
import { ask, jsonIn } from './ask.ts'
import type { UsageMeter } from './usage.ts'
import { deviceInput, type DeviceChoice } from './devices.ts'
import { Dubber, dubFilter, wav, type DubSettings, type DubView } from './dub.ts'

const run = promisify(execFile)

/** URLs ffmpeg can open directly (no yt-dlp resolution). */
const DIRECT = /^(rtmps?|srt|rtsp|udp):\/\/|\.(m3u8|mpd|mp4|m4v|mov|mkv|webm|mp3|m4a|aac|wav|flac|ogg)(\?|$)/i
/** Direct URLs that are files (videos) rather than live streams. */
const FILE_LIKE = /\.(mp4|m4v|mov|mkv|webm|mp3|m4a|aac|wav|flac|ogg)(\?|$)/i

/** Pace for subtitles: stop reading ahead once recognition or translation is this far behind (seconds / lines). */
const AHEAD_MAX_SEC = 30
/**
 * A picture that changes once a second (audio-only sources): cheapest encoding, a keyframe at every 2 s segment.
 * zerolatency (no lookahead, no B-frames) puts the first frame at the start: otherwise ffmpeg reading the
 * playlist back (the MP4 made at the end, thumbnails) gave up looking for the picture and left it out.
 */
const STILL_X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage,zerolatency', '-bf', '0', '-r', '1', '-g', '2', '-pix_fmt', 'yuv420p']
/** A local file: audio cut but not yet recognised, at most (s) — enough to keep several requests in flight. */
const FAST_AHEAD_SEC = 300
const AHEAD_MAX_LINES = 10
/**
 * A live stream that drops (the streamer's connection, the network, an expired stream address) is fetched
 * again and recorded on into the same recording. Tries every `wait` ms; gives up after `giveUp` ms, or after
 * `offline` ms once the site says the room is no longer live (Bilibili).
 */
export const RECONNECT = { wait: 10_000, giveUp: 15 * 60_000, offline: 3 * 60_000, stall: 40_000 }

/** No speech for at least this long (s) is a stretch worth naming in the transcript (a film, music, a performance). */
export const INTERLUDE_MIN = 20

/** A wait for recognition to catch up that sees no progress for this long ends (ms). */
const STALL_MS = 6000
/** How long pausing waits for lines still being translated or polished before leaving them to finish behind it (ms). */
export const SETTLE = { wait: 3000 }

export interface JobDeps {
  dir: string
  /** A fresh speech provider for each subtitle run (uses the job's current options). */
  makeProvider: () => SpeechProvider
  translator: Translator
  /** The harness model, metered for this video (polishing). */
  llm: () => LlmHandle | undefined
  usage: UsageMeter
  glossary: Glossary
  log: (msg: string) => void
  /** Listening addresses for push sources. */
  ingest: { host: string; rtmpPort: number; srtPort: number; key?: string }
  /** Whose browser login to use for sites that need one. */
  cookies: () => CookieChoice
  /** Speak a line with a voice (16-bit mono PCM, 24 kHz). */
  speak: (voice: string, text: string, lang: string) => Promise<Buffer>
  /** Which service a voice belongs to (for the usage list). */
  voiceVendor: (voice: string) => string
  /** Voiceover settings for a video that has none yet (the last ones used). */
  defaultDub: (langs: string[]) => DubSettings
}

interface Input {
  /** ffmpeg input arguments (one or two inputs). */
  args: string[]
  /** Map spec for the audio stream. */
  audio: string
  /** Map spec for the video stream, or undefined for audio-only sources. */
  video?: string
  /** Frames per second to record at, when the source cannot tell (a camera). */
  fps?: number
  /** Image shown as the picture of an audio-only source (instead of the waveform alone). */
  cover?: string
  /** Video codec, when known; anything but H.264 is re-encoded for the browser. */
  vcodec?: string
}

/**
 * One video or live stream, in two independent parts:
 *
 * - Opening (free): one ffmpeg turns the source into a browser-playable HLS
 *   recording on disk. Videos are fetched as fast as the network allows.
 * - Subtitles (costs tokens, only when asked): a second ffmpeg reads audio
 *   from that recording from a given point, feeds the speech provider, and
 *   finished lines get translated. Pause kills the reader; resume starts a new
 *   one where the last stopped. Because it reads the recording, a live
 *   stream loses nothing while subtitles are paused.
 *
 * Events: 'state' (JobSummary), 'cue' (Cue — new or revised).
 */
/** Drop the first `skip` seconds after decoding (an output -ss; empty when there is nothing to drop). */
const seekAfter = (skip: number): string[] => (skip > 0.01 ? ['-ss', skip.toFixed(3)] : [])

const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9])

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/
/** Two pieces of one language as one line: no space between CJK text, a space between words otherwise. */
function joinText(a: string, b: string): string {
  const x = a.trim(), y = b.trim()
  if (!x || !y) return x || y
  return CJK_CHAR.test(x.at(-1)!) || CJK_CHAR.test(y[0]!) ? x + y : `${x} ${y}`
}

/** Where to cut a text near `ratio` of its length: after a pause mark if one is close, else between words. */
function cutNear(cs: string[], ratio: number): number {
  const n = cs.length
  if (n < 2) return n
  const target = Math.round(n * ratio)
  let best = -1, bestScore = Infinity
  for (let i = 1; i < n; i++) {
    const prev = cs[i - 1]!, here = cs[i]!
    const pause = /[，。、；：！？,.;:!?]/.test(prev)
    const word = here === ' ' || CJK_CHAR.test(prev) || CJK_CHAR.test(here)
    if (!pause && !word) continue
    const score = Math.abs(i - target) - (pause ? n * 0.12 : 0)
    if (score < bestScore) { bestScore = score; best = i }
  }
  return best > 0 ? best : Math.max(1, Math.min(n - 1, target))
}

/**
 * A line meant to be in `lang` that is written in another script: live interpretation now and then
 * passes the speaker's words through untranslated (Chinese in a Japanese line). Latin words (names,
 * brands) never count; a Japanese line has kana, a Chinese one none, a Korean one hangul.
 */
export function wrongScript(text: string, lang: string): boolean {
  const n = (re: RegExp) => (text.match(re) ?? []).length
  const han = n(/[\u3400-\u9fff]/g), kana = n(/[\u3040-\u30ff]/g), hangul = n(/[\uac00-\ud7af\u1100-\u11ff]/g)
  const letters = n(/\p{L}/gu)
  const base = lang.split('-')[0]
  // Short lines too, when they use words only Chinese has (是吧, 嗯, 什么…).
  if (base === 'ja') return (kana === 0 && (han >= 4 || /[是吧嗯么们这那的呢吗啊呃对没还就说几]/.test(text))) || hangul >= 2
  if (base === 'zh') return kana >= 2 || hangul >= 2
  if (base === 'ko') return hangul === 0 && han + kana >= 3
  const cjk = han + kana + hangul
  return cjk >= 3 && cjk > letters * 0.3
}

/** When a video was first opened: its folder is named after that moment (UTC); older saves could carry a later time. */
export function openedAt(id: string, saved?: unknown): number | undefined {
  const named = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(id)
  const fromName = named ? Date.parse(`${named[1]}T${named[2]}:${named[3]}:${named[4]}Z`) : NaN
  return Number.isFinite(fromName) ? fromName : typeof saved === 'number' ? saved : undefined
}

export class LiveJob extends EventEmitter {
  /** Real-time picture (own sources): the newest JPEG frame, and whether frames are coming. */
  lastFrame?: Buffer
  previewOn = false
  /** Closed by the user: no longer offered anywhere (its files stay). */
  closed = false
  readonly id: string
  status: JobStatus = 'resolving'
  message?: string
  title?: string
  /** When it was first opened (kept across restores, so the history keeps its place). */
  startedAt = Date.now()
  readonly cues: Cue[] = []
  private ffmpeg?: ChildProcess
  private reader?: ChildProcess
  private provider?: SpeechProvider
  /** Subtitles: off until asked; `at` = media time processed so far. */
  subs: { state: SubsState; at: number } = { state: 'off', at: 0 }
  private captureDone = false
  /** Picture height for watching, and the HLS folder that holds it. */
  height = 720
  private hlsName = 'hls'
  /** Heights the site offers. */
  heights: number[] = []
  /** Subtitles the site itself offers: shown on request, used as a reference for recognition and translation. */
  siteTracks: SiteTrack[] = []
  readonly siteCues = new Map<string, SiteCue[]>()
  /** Media time where the current subtitle run started (provider times are relative to it). */
  private runOffset = 0
  /** What the page says about the video (title, channel, tags, chapters, description, top comments). */
  brief = ''
  /** The video's language as the site states it (before any recognition). */
  siteLang?: string
  private readonly polisher: Polisher
  /** Set off when the video is closed: model requests under way are given up. */
  private readonly closing = new AbortController()
  nextId = 1
  private drafts = new Map<string, number>()
  ingest?: { rtmp?: string; srt?: string; key?: string }
  private translating: Promise<void> = Promise.resolve()
  private pendingTranslations = 0
  vod = false
  duration?: number
  private loginBrowser?: string
  private needsLogin?: JobSummary['needsLogin']
  /** Lost live stream being fetched again. */
  private reconnecting?: { since: number; tries: number }
  private danmaku?: BiliDanmaku
  /** Stretches with no speech, in time order (saved in interludes.json). */
  interludes: Interlude[] = []

  constructor(id: string, readonly opts: JobOptions, private readonly deps: JobDeps) {
    super()
    this.id = id
    // New or changed lines may need their voice (made or made again).
    this.on('cue', () => this.dubber?.onCue())
    this.on('cues', () => this.dubber?.onCue())
    mkdirSync(join(deps.dir, 'hls'), { recursive: true })
    this.polisher = new Polisher({
      llm: deps.llm, glossary: deps.glossary, log: m => deps.log(`[${id}] ${m}`),
      brief: () => this.brief, siteText: (a, b) => this.siteText(a, b), targets: () => this.targets(),
      still: at => this.still(at), signal: this.closing.signal,
      onLine: (cue, src, tr, speaker) => {
        if (!this.cues.includes(cue) || cue.edited) return // replaced by a later run, or shaped by the user
        this.deps.glossary.notice(src)
        cue.src = src
        if (speaker) cue.speaker = speaker
        if (Object.keys(tr).length) cue.tr = { ...cue.tr, ...tr }
        cue.polished = true
        this.emit('cue', cue)
        this.record(cue)
      },
    })
  }

  summary(): JobSummary {
    return {
      ...this.opts, id: this.id, status: this.status, message: this.message, title: this.title,
      startedAt: this.startedAt, dir: this.deps.dir, cueCount: this.cues.length,
      files: existsSync(this.deps.dir) ? readdirSync(this.deps.dir).filter(f => /\.(mp4|m4a|srt|vtt|txt|md|json|jsonl|xml|ass)$/.test(f)) : [],
      ingest: this.ingest, vod: this.vod, duration: this.duration, recorded: this.vod ? undefined : this.recordedSec(), preview: this.previewOn, loginBrowser: this.loginBrowser, needsLogin: this.needsLogin,
      hls: this.hlsName, height: this.height, heights: this.heights, restream: this.restream,
      subs: { ...this.subs, ready: this.readyAt(), latency: this.provider?.latency?.() }, usage: this.deps.usage.summary(), site: this.siteTracks, spoken: this.spokenLang(),
      reconnecting: this.reconnecting, danmaku: this.danmaku ? { ...this.danmaku.view } : undefined, interludes: this.interludes,
    }
  }

  /** Start subtitles by themselves once media flows (new jobs; not ones brought back after a restart). */
  autoSubs = false

  private setStatus(status: JobStatus, message?: string): void {
    this.status = status
    this.message = message
    // Media is flowing (a push source stops "waiting"): subtitles start without being asked, once.
    if (this.autoSubs && status === 'running' && !message && this.subs.state === 'off') {
      this.autoSubs = false
      setTimeout(() => void this.startSubs(0).catch(err => this.deps.log(`[${this.id}] auto subtitles: ${(err as Error).message}`)), 0)
    }
    this.deps.log(`[${this.id}] ${status}${message ? `: ${message}` : ''}`)
    this.persist()
    this.emit('state', this.summary())
  }

  /** Show this video in another conversation (opened again from the history): saved, so it stays there. */
  rebind(conversationId: string): void {
    this.opts.conversationId = conversationId
    this.closed = false
    this.persist()
  }

  /** job.json: enough to bring the job back after a restart (finished, not recording). */
  private persist(): void {
    if (this.opts.source === 'push' && this.message) return // an idle push listener is not worth keeping
    try {
      writeFileSync(join(this.deps.dir, 'job.json'), JSON.stringify({
        id: this.id, opts: this.opts, title: this.title, vod: this.vod, duration: this.duration, siteLang: this.siteLang,
        height: this.height, hlsName: this.hlsName, heights: this.heights,
        startedAt: this.startedAt, subs: this.subs, status: this.status, ...(this.status === 'error' ? { message: this.message } : {}),
      }, null, 2))
    } catch {}
  }

  /** Bring back a job from its folder: recording finished, subtitles paused where they were. */
  static restore(dir: string, deps: JobDeps): LiveJob | undefined {
    try {
      const j = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as { id: string; opts: JobOptions; title?: string; vod?: boolean; duration?: number; subs?: { state: SubsState; at: number }; status?: JobStatus }
      const job = new LiveJob(j.id, j.opts, deps)
      job.title = j.title
      job.startedAt = openedAt(j.id, (j as { startedAt?: unknown }).startedAt) ?? job.startedAt
      job.vod = !!j.vod
      job.duration = j.duration
      job.captureDone = true
      job.status = j.status === 'error' ? 'error' : 'stopped'
      // A failure keeps saying why (e.g. the camera was blocked); a finished video just came back.
      job.message = j.status === 'error' && (j as { message?: string }).message ? (j as { message?: string }).message : 'restored'
      const seen = new Map<number, Cue>()
      if (existsSync(join(dir, 'cues.jsonl'))) {
        for (const line of readFileSync(join(dir, 'cues.jsonl'), 'utf8').split('\n')) {
          if (!line.trim()) continue
          try { const c = JSON.parse(line) as Cue & { dropped?: boolean }; if (c.dropped) seen.delete(c.id); else seen.set(c.id, c) } catch {}
        }
      }
      job.cues.push(...[...seen.values()].sort((a, b) => a.start - b.start))
      job.nextId = Math.max(0, ...job.cues.map(c => c.id)) + 1
      if (existsSync(join(dir, 'brief.txt'))) job.brief = readFileSync(join(dir, 'brief.txt'), 'utf8')
      deps.glossary.notice([job.title ?? '', job.brief, ...job.cues.map(c => c.src)].join('\n'))
      job.siteLang = (j as { siteLang?: string }).siteLang
      const q = j as { height?: number; hlsName?: string; heights?: number[] }
      if (q.height) job.height = q.height
      if (q.hlsName) job.hlsName = q.hlsName
      if (q.heights) job.heights = q.heights
      const site = loadSiteSubs(dir)
      // Older jobs kept every "-orig" auto track (YouTube's auto-dubs): keep only the spoken language's.
      const spoken = (job.siteLang ?? job.cues.find(c => c.lang)?.lang ?? '').split('-')[0]
      const autos = site.tracks.filter(t => t.auto)
      site.tracks = site.tracks.filter(t => !t.auto || (spoken ? t.lang.split('-')[0] === spoken : autos.length === 1))
      job.siteTracks = site.tracks
      for (const [k, v] of site.cues) job.siteCues.set(k, v)
      const at = j.subs?.at ?? job.cues.at(-1)?.end ?? 0
      job.subs = { state: j.subs?.state === 'done' ? 'done' : at > 0 ? 'paused' : 'off', at }
      // Lines saved in the wrong language get their translation again (once: the fix is saved).
      setTimeout(() => job.repairEchoes(), 3000)
      try { job.interludes = JSON.parse(readFileSync(join(dir, 'interludes.json'), 'utf8')) as Interlude[] } catch {}
      setTimeout(() => job.findInterludes(), 4000)
      // A recording cut short by a restart still needs its MP4.
      if (!existsSync(join(dir, 'recording.mp4'))) void job.remux()
      return job
    } catch {
      return undefined
    }
  }

  /** Video codec and duration of a file or URL (no video → vcodec undefined). */
  private async probe(input: string): Promise<{ vcodec?: string; duration?: number; ok: boolean }> {
    try {
      const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=duration', '-of', 'json', input], { timeout: 30_000 })
      const j = JSON.parse(stdout) as { streams?: { codec_type: string; codec_name: string }[]; format?: { duration?: string } }
      const v = j.streams?.find(s => s.codec_type === 'video' && !/^(mjpeg|png)$/.test(s.codec_name))
      const d = Number(j.format?.duration)
      return { vcodec: v?.codec_name, duration: isFinite(d) && d > 0 ? d : undefined, ok: true }
    } catch {
      return { ok: false }
    }
  }

  /**
   * Turn the job's source into ffmpeg inputs. `again`: a live stream that dropped, fetched anew (nothing
   * else about the video is read again); throws when the site no longer has it live.
   */
  private async resolve(again = false): Promise<Input> {
    const { url, source } = this.opts
    const net = ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5']
    const q = ['-thread_queue_size', '4096']
    if (source === 'file') {
      if (!existsSync(url)) throw new Error(`file not found: ${url}`)
      // Uploads are stored as "<timestamp>-<name>"; show the original name.
      this.title = basename(url).replace(/^\d{10,}-/, '')
      // A file is a video: read it as fast as recognition keeps up (paced in spawnFfmpeg), play from the start.
      const p = await this.probe(url)
      this.vod = true
      this.duration = p.duration
      return { args: [...q, '-i', url], audio: '0:a:0', video: p.vcodec ? '0:v:0' : undefined, vcodec: p.vcodec }
    }
    if (source === 'device') {
      // A camera / screen and a microphone on this computer, captured directly ({ video, audio, title } as JSON).
      const c = JSON.parse(url) as DeviceChoice & { title?: string }
      this.title = c.title || 'Camera'
      // A camera does not report its frame rate up front; without one the recording takes its microsecond clock
      // for the rate and every frame lands on the same instant. Record at a steady 30 fps.
      return { ...deviceInput(c, q), vcodec: 'rawvideo', fps: 30 }
    }
    if (source === 'push') {
      const key = this.deps.ingest.key ?? this.id.slice(-4)
      const { host, rtmpPort, srtPort } = this.deps.ingest
      if (url === 'srt') {
        this.ingest = { srt: `srt://${host}:${srtPort}?streamid=${key}`, key }
        return { args: [...q, '-i', `srt://0.0.0.0:${srtPort}?mode=listener&latency=200000`], audio: '0:a:0', video: '0:v:0?' }
      }
      this.ingest = { rtmp: `rtmp://${host}:${rtmpPort}/live`, key }
      return { args: [...q, '-listen', '1', '-i', `rtmp://0.0.0.0:${rtmpPort}/live/${key}`], audio: '0:a:0', video: '0:v:0?' }
    }
    if (DIRECT.test(url)) {
      const p = await this.probe(url)
      this.vod = FILE_LIKE.test(url)
      if (this.vod) this.duration = p.duration
      return { args: [...(/^https?:/.test(url) ? net : []), ...q, '-i', url], audio: '0:a:0', video: p.ok && !p.vcodec ? undefined : '0:v:0?', vcodec: p.vcodec }
    }
    // Any yt-dlp site (YouTube, Bilibili, …): one call gives title, live/video, length, stream URLs and the headers they need.
    const r = await resolveSite(url, again && this.loginBrowser ? this.loginBrowser : this.deps.cookies(), this.deps.log, browser => {
      this.loginBrowser = browser
      if (!again) this.emit('state', this.summary())
    }, this.height)
    if (again) {
      if (!r.isLive) throw new Error('the stream is no longer live')
      return this.siteInput(r)
    }
    this.heights = r.heights
    this.title = r.title
    this.vod = !r.isLive
    this.siteLang = r.language
    this.setBrief(r.brief)
    void fetchComments(url, r.cookiesFrom).then(c => { if (c.length) this.setBrief(`${r.brief}\nTop comments:\n${c.map(x => `- ${x}`).join('\n')}`) })
    // The site's own subtitles, in the background (no tokens).
    if (r.siteTracks.length) {
      void fetchSiteSubs(url, this.deps.dir, r.siteTracks, r.cookiesFrom).then(got => {
        const loaded = loadSiteSubs(this.deps.dir)
        this.siteTracks = got
        for (const [k, v] of loaded.cues) this.siteCues.set(k, v)
        if (got.length) this.deps.log(`[${this.id}] site subtitles: ${got.map(g => g.lang + (g.auto ? ' (auto)' : '')).join(', ')}`)
        this.emit('state', this.summary())
      }).catch(err => this.deps.log(`[${this.id}] site subtitles: ${(err as Error).message}`))
    }
    this.duration = r.duration
    this.loginBrowser = r.cookiesFrom
    if (r.isLive && bilibiliRoom(url)) void this.startDanmaku(bilibiliRoom(url)!)
    return this.siteInput(r)
  }

  /** ffmpeg inputs for what a site returned. */
  private async siteInput(r: Resolved): Promise<Input> {
    const args = r.inputs.flatMap(ffmpegInput)
    if (r.inputs.length >= 2) {
      const vi = r.inputs.findIndex(i => i.vcodec && i.vcodec !== 'none')
      const v = vi < 0 ? 0 : vi
      return { args, video: `${v}:v:0`, audio: `${v === 0 ? 1 : 0}:a:0`, vcodec: r.inputs[v]!.vcodec }
    }
    const only = r.inputs[0]!
    const audioOnly = only.vcodec === 'none'
    const cover = audioOnly && r.cover ? await this.saveCover(r.cover) : undefined
    return { args, audio: '0:a:0', video: audioOnly ? undefined : '0:v:0?', vcodec: audioOnly ? undefined : only.vcodec, cover }
  }

  /** Keep a podcast's cover next to the recording (the picture while it plays). */
  private async saveCover(url: string): Promise<string | undefined> {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!r.ok) return undefined
      const file = join(this.deps.dir, `cover${/\.png(\?|$)/i.test(url) ? '.png' : '.jpg'}`)
      writeFileSync(file, Buffer.from(await r.arrayBuffer()))
      return file
    } catch { return undefined }
  }

  /** Open the source: resolve it and start recording/playback. No subtitles yet. */
  async start(): Promise<void> {
    try {
      this.emit('state', this.summary())
      const input = await this.resolve()
      this.spawnFfmpeg(input)
      this.setStatus('running', this.opts.source === 'push' ? 'waiting for the incoming stream' : undefined)
    } catch (err) {
      if (err instanceof LoginRequired) this.needsLogin = { site: err.site, browser: err.triedBrowser, detail: err.message.replace(/^login required:\s*/, '') }
      this.setStatus('error', (err as Error).message)
    }
  }

  /** Last meaningful ffmpeg error line, so the user sees why the source failed. */
  private ffmpegError(code: number | null): string {
    try {
      const lines = readFileSync(join(this.deps.dir, 'ffmpeg.log'), 'utf8').split('\n').map(l => l.replace(/^\[[^\]]*\]\s*/, '').trim()).filter(Boolean)
      const last = lines.reverse().find(l => /error|invalid|refused|not found|denied|timed out/i.test(l))
      if (last) return last.replace(/^Error opening input files?:\s*/i, '')
    } catch {}
    return `ffmpeg exited (${code})`
  }

  /**
   * Record the source into the HLS folder. `resume`: seconds already recorded there (a live stream fetched
   * again after it dropped): the new part is added to the same playlist, its clock carrying on from there.
   */
  private spawnFfmpeg(input: Input, resume?: number): void {
    const hls = join(this.deps.dir, this.hlsName)
    // A live stream from a link may drop and be fetched again: the playlist stays open until the recording is finished.
    const live = this.opts.source === 'url' && !this.vod
    mkdirSync(hls, { recursive: true })
    // Audio-only sources get a generated picture (waveform) so they play and export as video. It is drawn
    // once a second (not 25 times): a 26-minute recording used to keep five cores busy for a minute and a half.
    // H.264 copies straight into HLS; other codecs (AV1, VP9, HEVC) are re-encoded so every browser can play them.
    const h264 = !input.vcodec || /^(h264|avc)/i.test(input.vcodec)
    // A podcast cover: centred on the dark background with a slim waveform under it.
    const coverIn = input.args.filter(a => a === '-i').length
    const picture = input.video
      ? ['-map', input.video, ...(h264 ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-vf', 'scale=-2:min(720\\,ih)', '-pix_fmt', 'yuv420p', '-g', '50', ...(input.fps ? ['-r', String(input.fps), '-tune', 'zerolatency'] : [])])]
      : input.cover ? ['-loop', '1', '-framerate', '1', '-i', input.cover, '-filter_complex', [
          'color=c=0x0f1420:s=1280x720:r=1[bg]',
          `[${coverIn}:v]scale=-2:460,format=rgba[c]`,
          `[${input.audio}]aformat=channel_layouts=mono,showwaves=s=1280x120:mode=cline:rate=1:colors=white:scale=cbrt:draw=full,format=rgba,colorchannelmixer=rr=0.56:gg=0.71:bb=1:aa=0.7[w]`,
          '[bg][c]overlay=(W-w)/2:70[b1]',
          '[b1][w]overlay=0:570:shortest=1,format=yuv420p[wv]',
        ].join(';'),
         '-map', '[wv]', ...STILL_X264]
      : ['-filter_complex', [
          'color=c=0x0f1420:s=1280x720:r=1[bg]',
          // showwaves ignores hex colours in some builds, so draw white and tint it.
          `[${input.audio}]aformat=channel_layouts=mono,showwaves=s=1280x420:mode=cline:rate=1:colors=white:scale=cbrt:draw=full,format=rgba,colorchannelmixer=rr=0.56:gg=0.71:bb=1:aa=0.85[w]`,
          '[bg][w]overlay=0:150:shortest=1,format=yuv420p[wv]',
        ].join(';'),
         '-map', '[wv]', ...STILL_X264]
    const args = [
      '-hide_banner', '-loglevel', 'warning', '-nostdin', ...input.args,
      // Playback + recording.
      ...picture, '-map', input.audio, ...(input.fps ? ['-af', 'aresample=async=1:min_hard_comp=0.1:first_pts=0'] : []), '-c:a', 'aac', '-b:a', '128k',
      ...(resume !== undefined ? ['-output_ts_offset', resume.toFixed(3)] : []),
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_flags', ['independent_segments', ...(live ? ['omit_endlist'] : []), ...(resume !== undefined ? ['append_list'] : [])].join('+'),
      '-hls_segment_filename', join(hls, 'seg_%05d.ts'), join(hls, 'index.m3u8'),
    ]
    // Own sources (a camera here, a stream pushed from OBS): also a real-time picture for the page, as JPEG
    // frames, so the speaker sees themselves at once while the recording (and anything pushed on) waits for subtitles.
    const preview = (this.opts.source === 'device' || this.opts.source === 'push') && !!input.video
    if (preview) args.push('-map', input.video!, '-an', '-vf', 'scale=-2:540,fps=15', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', 'pipe:3')
    const ff = spawnTool('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe', preview ? 'pipe' : 'ignore'] })
    this.previewOn = false
    if (preview) {
      let tail = Buffer.alloc(0)
      ;(ff.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
        if (this.ffmpeg !== ff) return
        let buf = tail.length ? Buffer.concat([tail, chunk]) : chunk
        // Back-to-back JPEGs: each ends at FF D9 (scan data never holds that pair).
        for (;;) {
          const start = buf.indexOf(SOI)
          if (start < 0) { buf = Buffer.alloc(0); break }
          const end = buf.indexOf(EOI, start + 2)
          if (end < 0) { buf = buf.subarray(start); break }
          const frame = Buffer.from(buf.subarray(start, end + 2))
          buf = buf.subarray(end + 2)
          this.lastFrame = frame
          if (!this.previewOn) { this.previewOn = true; this.emit('state', this.summary()) }
          this.emit('frame', frame)
        }
        // Never hold more than a few frames' worth when something goes wrong.
        tail = buf.length > 4_000_000 ? Buffer.alloc(0) : Buffer.from(buf)
      })
    }
    this.ffmpeg = ff
    // A camera / microphone that sends nothing is almost always blocked by the system's privacy settings:
    // say so after a while instead of loading forever.
    if (this.opts.source === 'device') {
      setTimeout(() => {
        if (this.ffmpeg !== ff || this.segments().length) return
        this.ffmpeg = undefined
        ff.kill('SIGKILL')
        this.setStatus('error', flowing ? 'device-stalled' : 'device-blocked')
      }, 12_000)
    }
    // Live: when this part's first segment lands, note which moment of the recording that was (danmaku are placed by it).
    if (live) {
      const before = this.segments().length
      const mark = setInterval(() => {
        if (this.ffmpeg !== ff) { clearInterval(mark); return }
        const first = this.segments()[before]
        if (!first) return
        clearInterval(mark)
        // The segment just closed: its last moment is now.
        addPiece(join(hls, 'pieces.json'), { at: first.start, wall: Date.now() - first.dur * 1000 })
      }, 300)
    }
    // Live: an ffmpeg that stops writing (stuck reading a stream that went quiet or whose address expired) never
    // exits by itself, so the reconnect below would never start. Nothing new for a while: end it, and it is fetched again.
    if (live) {
      let count = this.segments().length, since = Date.now()
      const watch = setInterval(() => {
        if (this.ffmpeg !== ff) { clearInterval(watch); return }
        const n = this.segments().length
        if (n !== count) { count = n; since = Date.now(); return }
        if (n > 0 && Date.now() - since > RECONNECT.stall) {
          clearInterval(watch)
          this.deps.log(`[${this.id}] recording stalled for ${Math.round((Date.now() - since) / 1000)} s: fetching the stream again`)
          appendFileSync(join(this.deps.dir, 'ffmpeg.log'), `vidi: no new segment for ${Math.round((Date.now() - since) / 1000)} s, restarting the recording\n`)
          ff.kill('SIGKILL')
        }
      }, 2000)
    }
    // A push source is "waiting" until its first segment lands (the status is set right after this call).
    if (this.opts.source === 'push') {
      const wait = setInterval(() => {
        if (this.ffmpeg !== ff) { clearInterval(wait); return }
        if (this.segments().length) { clearInterval(wait); this.setStatus('running') }
      }, 400)
    }
    // ffmpeg's RTMP listener only warns about a stream with another key and records it anyway: cut such a sender off.
    let rejected = false
    // A device that sends frames writes encoder lines; one that is blocked stays silent after opening.
    let flowing = false
    ff.stderr!.on('data', (d: Buffer) => {
      appendFileSync(join(this.deps.dir, 'ffmpeg.log'), d)
      if (!flowing && /pts|dts|frame|Past duration/i.test(d.toString())) flowing = true
      if (this.opts.source === 'push' && !rejected && /Unexpected stream/.test(d.toString())) { rejected = true; ff.kill('SIGKILL') }
    })
    ff.on('exit', code => {
      if (this.previewOn && this.ffmpeg === ff) { this.previewOn = false; this.lastFrame = undefined }
      // Replaced (quality switch) or stopped on purpose: the caller handles what comes next.
      if (this.ffmpeg !== ff) return
      this.ffmpeg = undefined
      if (code === NOT_STARTED) { void this.finishCapture(this.ffmpegError(code), false); return }
      if (this.status !== 'running') return
      // A push listener that has received nothing yet (a sender with the wrong key, a dropped attempt): listen again.
      if (this.opts.source === 'push' && this.message && (rejected || !this.segments().length)) {
        if (rejected) rmSync(hls, { recursive: true, force: true })
        setTimeout(() => { if (this.status === 'running' && !this.ffmpeg) this.spawnFfmpeg(input) }, 500)
        return
      }
      // A live stream that ended or dropped: it may come back (a streamer's connection, an expired address).
      if (live && this.segments().length) { void this.reconnect(code === 0 ? 'ended' : this.ffmpegError(code)); return }
      void this.finishCapture(code === 0 ? 'ended' : this.ffmpegError(code), code === 0 || this.segments().length > 0)
    })
  }

  private get m3u8(): string {
    return join(this.deps.dir, this.hlsName, 'index.m3u8')
  }

  /** Seconds recorded so far (live), from the playlist; re-read at most once a second. */
  private recCache = { at: 0, sec: 0 }
  private recordedSec(): number {
    if (Date.now() - this.recCache.at > 1000) { const last = this.segments().at(-1); this.recCache = { at: Date.now(), sec: last ? last.start + last.dur : 0 } }
    return this.recCache.sec
  }

  /** Recorded segments so far: start time on the playback timeline and duration. */
  private segments(): { start: number; dur: number }[] {
    if (!existsSync(this.m3u8)) return []
    const out: { start: number; dur: number }[] = []
    let t = 0
    for (const m of readFileSync(this.m3u8, 'utf8').matchAll(/#EXTINF:([\d.]+)/g)) { const d = Number(m[1]); out.push({ start: t, dur: d }); t += d }
    return out
  }

  /** Seconds in the recording now (not cached). */
  private recordedNow(): number {
    const last = this.segments().at(-1)
    return last ? last.start + last.dur : 0
  }

  /**
   * The live stream stopped coming: fetch it again and record on where the recording left off, until the
   * site has it live again, the user stops, or it has been gone too long (then the recording is finished).
   */
  private async reconnect(why: string): Promise<void> {
    const since = Date.now()
    const room = bilibiliRoom(this.opts.url)
    let offlineSince: number | undefined
    this.reconnecting = { since, tries: 0 }
    this.deps.log(`[${this.id}] stream lost (${why}) at ${this.recordedNow().toFixed(0)} s: fetching it again`)
    this.emit('state', this.summary())
    const gone = () => this.status !== 'running' || this.captureDone || !!this.ffmpeg || !this.reconnecting
    for (;;) {
      if (gone()) return
      this.reconnecting!.tries++
      this.emit('state', this.summary())
      try {
        const input = await this.resolve(true)
        if (gone()) return
        const at = this.recordedNow()
        this.reconnecting = undefined
        this.spawnFfmpeg(input, at)
        this.deps.log(`[${this.id}] stream back after ${Math.round((Date.now() - since) / 1000)} s, recording on from ${at.toFixed(0)} s`)
        this.emit('state', this.summary())
        return
      } catch (err) {
        this.deps.log(`[${this.id}] stream not back yet: ${(err as Error).message}`)
      }
      if (room) {
        const on = await bilibiliLive(room)
        if (on === false) offlineSince ??= Date.now()
        else if (on) offlineSince = undefined
      }
      const now = Date.now()
      if (now - since > RECONNECT.giveUp || (offlineSince !== undefined && now - offlineSince > RECONNECT.offline)) break
      await new Promise(r => setTimeout(r, RECONNECT.wait))
    }
    if (gone()) return
    this.reconnecting = undefined
    this.deps.log(`[${this.id}] stream did not come back: the recording is finished`)
    await this.finishCapture('ended', true)
  }

  /** Record the room's danmaku next to the stream, with the browser login when there is one (full user names). */
  private async startDanmaku(room: number): Promise<void> {
    if (this.danmaku) return
    const browser = this.loginBrowser ?? loginBrowser(this.deps.cookies())
    let cookies: Record<string, string> = {}
    if (browser) cookies = await bilibiliCookies(browser, this.opts.url).catch(() => ({}))
    if (this.danmaku || this.captureDone) return
    this.danmaku = new BiliDanmaku(room, this.deps.dir, cookies, m => this.deps.log(`[${this.id}] ${m}`), () => this.emit('state', this.summary()))
    this.danmaku.start()
  }

  /** danmaku.ass / danmaku.xml for the finished recording (sized to its picture). */
  async writeDanmaku(): Promise<number> {
    if (!existsSync(join(this.deps.dir, 'danmaku.jsonl'))) return 0
    let width: number | undefined, height: number | undefined
    try {
      const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', join(this.deps.dir, 'recording.mp4')], { timeout: 30_000 })
      const v = (JSON.parse(stdout) as { streams?: { width?: number; height?: number }[] }).streams?.[0]
      width = v?.width; height = v?.height
    } catch {}
    const n = writeDanmakuFiles(this.deps.dir, join(this.deps.dir, this.hlsName, 'pieces.json'), { width, height, length: this.duration })
    this.deps.log(`[${this.id}] danmaku: ${n} placed in the recording`)
    return n
  }

  /** The recording is complete (video fetched, or live stream ended/stopped): close it and make the MP4. */
  private async finishCapture(reason: string, ok: boolean): Promise<void> {
    this.captureDone = true
    this.reconnecting = undefined
    this.danmaku?.stop()
    await this.remux()
    if (!this.vod || !this.duration) { const segs = this.segments(); const last = segs.at(-1); if (last) this.duration = last.start + last.dur }
    await this.writeDanmaku().catch(err => this.deps.log(`[${this.id}] danmaku files: ${(err as Error).message}`))
    this.setStatus(ok ? 'stopped' : 'error', reason)
  }

  // ── Subtitles ──

  /**
   * Start (or resume) subtitles from media time `from` (default: where the
   * last run stopped). Options (lines, engine…) may have changed since opening.
   */
  async startSubs(from?: number, opts?: Partial<Pick<JobOptions, 'srcLang' | 'tgtLangs' | 'provider' | 'mode'>>): Promise<void> {
    if (this.subs.state === 'running' || this.status === 'error') return
    if (opts) Object.assign(this.opts, opts)
    this.deps.glossary.setTargets(this.opts.tgtLangs)
    let at = Math.max(0, from ?? this.subs.at)
    // A file on this computer is read as it is, as fast as recognition goes: it neither waits for the
    // copy made for the player nor follows playback.
    const direct = this.fromFile()
    let input: string[]
    if (direct) input = at > 0.05 ? ['-ss', String(at), '-i', direct] : ['-i', direct]
    else {
    // Wait for the first recorded segment.
    for (let i = 0; i < 240 && !this.segments().length && (this.status as JobStatus) !== 'error'; i++) await new Promise(r => setTimeout(r, 500))
    const segs = this.segments()
    if (!segs.length) return
    const finished = readFileSync(this.m3u8, 'utf8').includes('#EXT-X-ENDLIST')
    // A growing playlist can't be seeked; start at the segment that contains `at` instead.
    if (finished) input = this.seekable(at)
    else {
      const i = Math.max(0, segs.findLastIndex(sg => sg.start <= at))
      at = segs[i]!.start
      input = ['-live_start_index', String(i), '-max_reload', '100000', '-i', this.m3u8]
    }
    }
    let provider: SpeechProvider
    try { provider = this.deps.makeProvider() } catch (err) {
      // No key / nothing installed: leave subtitles off and say why.
      this.setStatus(this.status, (err as Error).message)
      return
    }
    this.provider = provider
    // Starting again over lines already there (say, from the beginning): this run writes them anew.
    this.dropFrom(at)
    this.runOffset = at
    this.subs = { state: 'running', at }
    this.emit('state', this.summary())
    try {
      await provider.start(c => this.onProviderCue(c, at), err => this.deps.log(`[${this.id}] provider: ${err.message}`))
    } catch (err) {
      this.subs = { state: 'paused', at }
      this.setStatus(this.status, (err as Error).message)
      return
    }
    const rd = spawnTool('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.reader = rd
    const offset = at
    let bytes = 0
    const tick = setInterval(() => this.emit('state', this.summary()), 1000)
    rd.stdout!.on('data', (pcm: Buffer) => {
      provider.push(pcm)
      bytes += pcm.length
      const sec = pcm.length / 32000
      this.deps.usage.addAudio(provider.name, sec)
      this.subs.at = offset + bytes / 32000
      // Recognition or translation behind: wait (the recording keeps everything).
      if (!rd.stdout!.isPaused() && this.behind()) {
        rd.stdout!.pause()
        // Resume once caught up — or when nothing moves for a while: an engine that finishes a line only
        // after hearing what follows (live interpretation) would otherwise wait for audio that never comes.
        let mark = this.progress(), since = Date.now()
        const resume = setInterval(() => {
          if (this.reader !== rd) { clearInterval(resume); return }
          const now = this.progress()
          if (now !== mark) { mark = now; since = Date.now() }
          const stuck = Date.now() - since > STALL_MS
          if (stuck) this.deps.log(`[${this.id}] subtitles: no progress for ${STALL_MS / 1000} s while waiting, reading on`)
          if (stuck || !this.behind(0.5)) { clearInterval(resume); rd.stdout!.resume() }
        }, 300)
      }
    })
    rd.stderr!.on('data', (d: Buffer) => appendFileSync(join(this.deps.dir, 'ffmpeg.log'), d))
    rd.on('exit', code => {
      clearInterval(tick)
      if (this.reader !== rd) return
      this.reader = undefined
      // Read to the end of a finished recording (or of the file itself): subtitles are done.
      void this.endRun(this.captureDone || (direct && code === 0) ? 'done' : 'paused')
    })
  }

  /**
   * Change which languages subtitles have. Lines from now on use them; lines
   * already there get the new languages filled in, in batches (tokens only for what is missing).
   */
  async setTargets(tgtLangs: string[]): Promise<void> {
    this.opts.tgtLangs = tgtLangs
    this.deps.glossary.setTargets(tgtLangs)
    this.persist()
    this.emit('state', this.summary())
    await this.fill()
  }
  private filling = false

  /**
   * Give every finished line the translations it lacks (a language just added, or lines a failed
   * request left behind), in batches. A line that cannot be translated is passed over, so the
   * lines after it still get theirs; it stops only when the model gives nothing twice in a row.
   */
  private async fill(): Promise<void> {
    if (this.filling) return
    this.filling = true
    const log = (m: string) => this.deps.log(`[${this.id}] ${m}`)
    const failed = new Set<number>()
    let empty = 0, filled = 0
    try {
      while (!this.closing.signal.aborted) {
        const targets = this.targets()
        const handle = this.deps.llm()
        if (!handle || !targets.length) break
        const todo = this.cues.filter(c => c.final && c.src.trim() && !failed.has(c.id) && targets.some(t => !c.tr?.[t])).slice(0, 15)
        if (!todo.length) break
        const missing = targets.filter(t => todo.some(c => !c.tr?.[t]))
        const got = await translateBatch(handle, missing, todo.map(c => ({ id: c.id, src: c.src })), this.deps.glossary.forPrompt(), { signal: this.closing.signal, log })
        for (const c of todo) {
          const tr = got.get(c.id)
          // Only what was missing: a translation already there (polished, or the user's) stays.
          const add = Object.fromEntries(Object.entries(tr ?? {}).filter(([t]) => !c.tr?.[t]))
          if (Object.keys(add).length) {
            c.tr = { ...c.tr, ...add }
            filled++
            this.emit('cue', c)
            this.record(c)
          }
          if (targets.some(t => !c.tr?.[t])) failed.add(c.id)
        }
        empty = got.size ? 0 : empty + 1
        if (empty >= 2) { log(`fill translations: the model gives nothing, stopping (${this.cues.filter(c => c.final && c.src.trim() && targets.some(t => !c.tr?.[t])).length} lines left)`); break }
      }
      if (failed.size) log(`fill translations: ${failed.size} lines still without a translation (ids ${[...failed].slice(0, 20).join(', ')}${failed.size > 20 ? '…' : ''})`)
    } catch (err) {
      if (!this.closing.signal.aborted) log(`fill translations: ${(err as Error).message}`)
    } finally {
      this.filling = false
      if (filled) this.save()
    }
  }

  /** Pause subtitles; the next start resumes from here. */
  async pauseSubs(): Promise<void> {
    const rd = this.reader
    if (!rd) return
    this.reader = undefined
    rd.kill('SIGKILL')
    await this.endRun('paused')
  }

  private async endRun(state: SubsState): Promise<void> {
    const p = this.provider
    this.provider = undefined
    await p?.stop().catch(() => {})
    // Say it right away: the lines still being translated or polished finish in the background.
    this.subs = { state, at: this.subs.at }
    this.persist()
    this.emit('state', this.summary())
    const settled = (async () => {
      await this.translating
      await this.polisher.flush()
      // Lines a failed request left without a translation get one now.
      if (!this.reader) await this.fill()
      this.save()
      this.persist()
      this.emit('state', this.summary())
    })().catch(err => this.deps.log(`[${this.id}] finishing subtitles: ${(err as Error).message}`))
    // Pausing does not wait for a slow or stuck model: what is left finishes behind it.
    await Promise.race([settled, new Promise(r => setTimeout(r, SETTLE.wait))])
  }

  /**
   * How far the subtitles are complete (media s): audio read minus what the
   * recogniser still holds, and before the first line still waiting for its
   * real-time translation. The page lets the picture wait for this.
   */
  readyAt(): number {
    let ready = this.subs.at - (this.provider?.backlog?.() ?? 0)
    if (this.opts.mode === 'realtime' && this.pendingTranslations > 0) {
      const targets = this.targets()
      const waiting = this.cues.find(c => c.final && targets.some(t => !c.tr?.[t]) && c.start > ready - 60)
      if (waiting) ready = Math.min(ready, waiting.start)
    }
    // With the voiceover on, a line is ready once its voice is too.
    const voice = this.dubber?.waitingFrom(ready - 60)
    if (voice !== undefined) ready = Math.min(ready, voice)
    return Math.max(0, ready)
  }

  /** Something that changes whenever recognition, translation or polishing moves on (to notice a wait that never ends). */
  private progress(): string {
    return `${this.cues.length}:${this.cues.filter(c => c.final).length}:${this.provider?.backlog?.()?.toFixed(1)}:${this.pendingTranslations}:${this.polisher.backlog}`
  }

  /** The local file this video was opened from, while it is there (read directly for subtitles). */
  fromFile(): string | undefined {
    return this.opts.source === 'file' && existsSync(this.opts.url) ? this.opts.url : undefined
  }

  /** Is recognition or translation too far behind the media read so far? (`slack` < 1 waits until it is well caught up.) */
  private behind(slack = 1): boolean {
    // A file read as fast as it goes: only keep recognition supplied (several chunks in flight); translation
    // and polishing follow behind and are finished when the run ends.
    if (this.fromFile() && !this.provider?.queuedAudio) return (this.provider?.backlog?.() ?? 0) > FAST_AHEAD_SEC * slack
    // A real-time engine (live interpretation) is waited on only for audio it has not been sent yet: it
    // needs a steady stream to finish its lines, and polishing them can fall behind (it catches up later).
    if (this.provider?.queuedAudio) return this.provider.queuedAudio() > AHEAD_MAX_SEC * slack
    const asr = this.provider?.backlog?.() ?? 0
    return asr > AHEAD_MAX_SEC * slack || this.pendingTranslations > AHEAD_MAX_LINES * slack || this.polisher.backlog > 3 * AHEAD_MAX_LINES * slack
  }

  /** Provider cues: drafts are revised in place by key; finals get translated. */
  private onProviderCue(pc: ProviderCue, offset = 0): void {
    const { key, ...raw } = pc
    const rest = { ...raw, start: raw.start + offset, end: raw.end + offset }
    let cue: Cue
    const existing = key !== undefined ? this.drafts.get(key) : undefined
    if (existing !== undefined) {
      cue = this.cues[existing]!
      Object.assign(cue, rest)
    } else {
      cue = { id: this.nextId++, ...rest }
      this.cues.push(cue)
      if (key !== undefined) this.drafts.set(key, this.cues.length - 1)
    }
    if (cue.final && key !== undefined) this.drafts.delete(key)
    this.emit('cue', cue)
    if (cue.final) {
      this.deps.glossary.notice(cue.src)
      this.findInterludes()
      // Real-time: a quick per-line translation now, polished a few lines later.
      // Polished mode: no quick pass; the polishing batch fixes and translates.
      // A translation that came back in the speaker's language (live interpretation sometimes echoes it): translate it properly.
      const echoed = this.echoOf(cue)
      if (echoed) this.translate(cue, echoed)
      else if (this.opts.mode !== 'polished' && !this.provider?.translates && cue.tr === undefined && this.targets().length) this.translate(cue)
      else { this.record(cue); this.polisher.add(cue) }
    }
  }

  /**
   * Translations of a line that are in the wrong language: taken out (the line shows without them
   * until the proper one comes), and the text to translate from returned (the line's source, or the
   * echoed text itself when the line has none of its own: its source sits with the next line).
   */
  private echoOf(cue: Cue): string | undefined {
    let from: string | undefined
    for (const t of this.targets()) {
      const x = cue.tr?.[t]
      if (!x || !wrongScript(x, t)) continue
      from ??= cue.src.trim() || x
      delete cue.tr![t]
    }
    if (from && cue.tr && !Object.keys(cue.tr).length) cue.tr = undefined
    return from
  }

  /** Lines saved with a translation in the wrong language (before this check existed): translate them again. */
  private repairEchoes(): void {
    for (const cue of this.cues) {
      if (!cue.final || cue.edited) continue
      const from = this.echoOf(cue)
      if (from) { this.emit('cue', cue); this.translate(cue, from) }
    }
  }

  private translate(cue: Cue, text = cue.src): void {
    const context = this.cues.filter(c => c.final && c.id < cue.id).slice(-6)
    // Keep order but let a slow model fall behind gracefully: chain, never block capture.
    this.pendingTranslations++
    this.translating = this.translating.then(async () => {
      try {
        const ref = this.siteText(cue.start, cue.end).map(x => `[${x.lang}${x.auto ? ', auto' : ''}] ${x.text}`).join('\n')
        const tr = await this.deps.translator.translate(this.targets(), text, context, this.deps.glossary.forPrompt(), this.closing.signal, ref, m => this.deps.log(`[${this.id}] ${m}`))
        if (tr) {
          cue.tr = { ...cue.tr, ...tr }
          this.emit('cue', cue)
        }
      } catch (err) {
        if (!this.closing.signal.aborted) this.deps.log(`[${this.id}] translate: ${(err as Error).message}`)
      }
      this.pendingTranslations--
      this.record(cue)
      this.polisher.add(cue)
    })
  }

  /** Forget the lines from media time `at` on (a new run covers them again). */
  private dropFrom(at: number): void {
    const gone = this.cues.filter(c => c.start >= at - 0.05)
    if (!gone.length) return
    const ids = new Set(gone.map(c => c.id))
    this.cues.splice(0, this.cues.length, ...this.cues.filter(c => !ids.has(c.id)))
    this.drafts.clear()
    appendFileSync(join(this.deps.dir, 'cues.jsonl'), gone.map(c => JSON.stringify({ id: c.id, dropped: true })).join('\n') + '\n')
    this.emit('cues', this.cues)
  }

  /** Join a finished line with the next one (the user's own line breaks). */
  mergeCue(id: number): boolean {
    const i = this.cues.findIndex(c => c.id === id)
    const a = this.cues[i], b = this.cues[i + 1]
    if (!a || !b || !a.final || !b.final) return false
    a.src = joinText(a.src, b.src)
    const keys = new Set([...Object.keys(a.tr ?? {}), ...Object.keys(b.tr ?? {})])
    if (keys.size) a.tr = Object.fromEntries([...keys].map(k => [k, joinText(a.tr?.[k] ?? '', b.tr?.[k] ?? '')]))
    a.end = Math.max(a.end, b.end)
    a.polished = !!a.polished && !!b.polished
    a.edited = true
    this.cues.splice(i + 1, 1)
    appendFileSync(join(this.deps.dir, 'cues.jsonl'), JSON.stringify({ id: b.id, dropped: true }) + '\n')
    this.record(a)
    this.emit('cues', this.cues)
    return true
  }

  /**
   * Split a finished line in two where the user pointed: `key` is the text they pointed in ('src' or a
   * language) and `at` the character position. The other texts are cut at the matching place (at a
   * pause or a word nearby), and the time in proportion.
   */
  splitCue(id: number, key: string, at: number): boolean {
    const i = this.cues.findIndex(c => c.id === id)
    const a = this.cues[i]
    if (!a || !a.final) return false
    const text = key === 'src' ? a.src : a.tr?.[key]
    if (!text) return false
    const chars = Array.from(text)
    const cut = Math.max(1, Math.min(chars.length - 1, Math.round(at)))
    const ratio = cut / chars.length
    const pieces = (t: string, own: boolean): [string, string] => {
      const cs = Array.from(t)
      const k = own ? cut : cutNear(cs, ratio)
      return [cs.slice(0, k).join('').trim(), cs.slice(k).join('').trim()]
    }
    const [srcA, srcB] = pieces(a.src, key === 'src')
    if (!srcA || !srcB) return false
    const trA: Record<string, string> = {}, trB: Record<string, string> = {}
    for (const [k, v] of Object.entries(a.tr ?? {})) { const [x, y] = pieces(v, k === key); trA[k] = x; trB[k] = y }
    const mid = a.start + (a.end - a.start) * ratio
    const b: Cue = { id: this.nextId++, start: mid, end: a.end, src: srcB, tr: Object.keys(trB).length ? trB : undefined, lang: a.lang, final: true, polished: a.polished, speaker: a.speaker, edited: true }
    a.src = srcA
    if (Object.keys(trA).length) a.tr = trA
    a.end = mid
    a.edited = true
    this.cues.splice(i + 1, 0, b)
    this.record(a)
    this.record(b)
    this.emit('cues', this.cues)
    return true
  }

  /**
   * Replace a finished line's original text (proofreading, or undoing it): the line is marked edited so
   * later polishing leaves it alone, and its translations are made again from the new text.
   */
  correctCue(id: number, text: string): Cue | undefined {
    const cue = this.cues.find(c => c.id === id)
    const next = text.trim()
    if (!cue || !cue.final || !next || next === cue.src) return undefined
    cue.src = next
    cue.edited = true
    this.record(cue)
    this.emit('cue', cue)
    if (this.targets().length && !this.closing.signal.aborted) this.translate(cue)
    return cue
  }

  /**
   * Put these lines in place of the subtitles (a transcript proofread from a reference text). The lines
   * there before are kept in cues-before-reference.json (the first time only) so they can be put back.
   */
  replaceCues(lines: { start: number; end: number; text: string }[]): void {
    if (this.subs.state === 'running') throw new Error('pause the subtitles first')
    const backup = join(this.deps.dir, 'cues-before-reference.json')
    if (!existsSync(backup)) writeFileSync(backup, JSON.stringify(this.cues.filter(c => c.final)))
    this.swapCues(lines.map(l => ({ id: 0, start: l.start, end: l.end, src: l.text, final: true, polished: true, edited: true })))
  }

  /** Put back the subtitles saved by replaceCues. */
  restoreCues(): boolean {
    const backup = join(this.deps.dir, 'cues-before-reference.json')
    if (!existsSync(backup) || this.subs.state === 'running') return false
    const old = JSON.parse(readFileSync(backup, 'utf8')) as Cue[]
    this.swapCues(old)
    rmSync(backup, { force: true })
    return true
  }

  /** Drop every line and take these instead (new ids), translating what is missing. */
  private swapCues(next: Cue[]): void {
    const gone = this.cues.map(c => c.id)
    if (gone.length) appendFileSync(join(this.deps.dir, 'cues.jsonl'), gone.map(id => JSON.stringify({ id, dropped: true })).join('\n') + '\n')
    this.drafts.clear()
    this.cues.splice(0, this.cues.length, ...next.map(c => ({ ...c, id: this.nextId++ })))
    for (const c of this.cues) this.record(c)
    this.emit('cues', this.cues)
    this.save()
    if (this.targets().length) void this.fill()
  }

  /** Where the sound is read from: the original file, the finished recording, or the playlist. */
  mediaPath(): string {
    return this.fromFile() ?? (existsSync(join(this.deps.dir, 'recording.mp4')) ? join(this.deps.dir, 'recording.mp4') : this.m3u8)
  }

  /** Count a model call made for this video (proofreading) in its usage. */
  addUsage(provider: string, model: string, u: { inputTokens?: number; outputTokens?: number }): void {
    this.deps.usage.add(provider, model, u)
  }

  /** The video's glossary as prompt text (terms and their translations). */
  glossaryText(): string {
    return this.deps.glossary.forPrompt()
  }

  /** Append a finished cue (with its translation, if any) to cues.jsonl. */
  private record(cue: Cue): void {
    appendFileSync(join(this.deps.dir, 'cues.jsonl'), JSON.stringify(cue) + '\n')
  }

  /**
   * Watch at another picture height: fetch the source again into its own HLS
   * folder (kept, so switching back is instant). Timeline and subtitles stay.
   */
  async setQuality(height: number): Promise<void> {
    if (this.opts.source !== 'url' || height === this.height) return
    this.height = height
    this.hlsName = height === 720 ? 'hls' : `hls-${height}`
    const done = existsSync(this.m3u8) && readFileSync(this.m3u8, 'utf8').includes('#EXT-X-ENDLIST')
    if (done) { this.persist(); this.emit('state', this.summary()); return }
    rmSync(join(this.deps.dir, this.hlsName), { recursive: true, force: true })
    const old = this.ffmpeg
    this.ffmpeg = undefined
    old?.kill('SIGKILL')
    this.captureDone = false
    this.reconnecting = undefined
    this.setStatus('resolving')
    try {
      const input = await this.resolve()
      this.spawnFfmpeg(input)
      this.setStatus('running')
    } catch (err) {
      this.setStatus('error', (err as Error).message)
    }
  }

  /** Stop recording (live) or fetching (video). Subtitles already running finish what was recorded. */
  async stop(reason = 'stopped by user'): Promise<void> {
    if (this.status !== 'running' && this.status !== 'resolving') return
    this.setStatus('stopping', reason)
    const ff = this.ffmpeg
    if (ff) {
      this.ffmpeg = undefined
      // Let ffmpeg finish the current segment and the playlist; force only if it hangs.
      const exited = new Promise(r => ff.once('exit', r))
      ff.kill('SIGINT')
      await Promise.race([exited, new Promise(r => setTimeout(r, 5000))])
      ff.kill('SIGKILL')
    }
    this.status = 'running' // finishCapture sets the final state
    await this.finishCapture(reason, true)
  }

  /** Stop everything (closing the job): recording and subtitles. */
  async close(reason = 'closed'): Promise<void> {
    await this.restreamer?.stop()
    await this.stop(reason)
    await this.pauseSubs()
    this.closing.abort()
  }

  // ── Voiceover ──

  private dubber?: Dubber

  /** The voiceover (made on first use; its clips stay in the video's folder). */
  get dub(): Dubber {
    if (!this.dubber) {
      const d = new Dubber(this.deps.dir, this.opts.dub ?? this.deps.defaultDub(this.targets()), () => this.cues, () => this.spokenLang(),
        () => this.opts.mode === 'polished', (v, t, l) => this.deps.speak(v, t, l),
        (v, sec) => this.deps.usage.addAudio(`voice-${this.deps.voiceVendor(v)}`, sec), m => this.deps.log(`[${this.id}] ${m}`))
      d.on('change', (v: DubView) => this.emit('dub', v))
      this.dubber = d
    }
    return this.dubber
  }

  /** Change the voiceover; a push that is running picks it up (restarted where it is when the sound changes shape). */
  async setDub(patch: Partial<DubSettings>): Promise<DubView> {
    const before = { ...this.dub.settings }
    this.dub.configure(patch)
    this.opts.dub = { ...this.dub.settings }
    this.persist()
    const r = this.restreamer
    if (r?.summary.running && this.restreamOpts && (before.on !== this.dub.settings.on || (this.dub.settings.on && before.original !== this.dub.settings.original))) {
      const targets = r.targets, at = r.summary.at
      await r.stop()
      await this.startRestream(targets, { ...this.restreamOpts, from: at })
    }
    return this.dub.view()
  }

  /** ffmpeg input and filter that put the voiceover on a cut that decodes from media time `start` (undefined: voiceover off). */
  private async dubForCut(start: number, to: number, file: string, input: number): Promise<{ args: string[]; filter: string } | undefined> {
    if (!this.opts.dub?.on) return undefined
    const d = this.dub
    await d.ensure(start, to)
    writeFileSync(file, wav(d.mix(start, to)))
    return { args: ['-i', file], filter: dubFilter('0:a:0', `${input}:a`, d.settings.original, 'aout') }
  }

  // ── Restreaming ──

  private restreamer?: Restream
  private restreamOpts?: { from: number; burn: boolean; style: BurnStyle; height: 720 | 1080 }

  get restream(): RestreamStatus | undefined { return this.restreamer?.summary }

  /** Push this video (from media time `from`, subtitles drawn in) to the chosen destinations. */
  async startRestream(targets: Target[], opts: { from: number; burn: boolean; style: BurnStyle; height: 720 | 1080 }): Promise<void> {
    if (this.restreamer?.summary.running) {
      const r = this.restreamer
      const misfits = targets.filter(t => !r.add(t))
      if (!misfits.length) return
      // A new kind of output (say, subtitles alone): restart once with everything, from where it is now.
      const all = [...r.targets, ...misfits]
      const at = r.summary.at
      await r.stop()
      return this.startRestream(all, { ...opts, from: at })
    }
    if (!this.segments().length) throw new Error('nothing recorded yet')
    // Watched to the end of a video: stream it from the beginning rather than end at once.
    if (this.vod && this.duration && opts.from >= this.duration - 1.5) opts = { ...opts, from: 0 }
    this.restreamOpts = opts
    const dub = this.opts.dub?.on ? this.dub : undefined
    const r = new Restream({
      input: from => this.restreamInput(from),
      rowsAt: t => this.rowsAt(t, opts.style),
      // The voiceover goes out with the picture; voices are made ahead of where the push reads.
      dub: dub && {
        mix: (a, b, late) => { dub.setFocus('push', b); return dub.mix(a, b, late) },
        original: dub.settings.original,
        done: () => dub.setFocus('push', undefined),
      },
    }, { ...opts, bitrateK: opts.height === 1080 ? 4500 : 2500 }, targets, m => this.deps.log(`[${this.id}] ${m}`))
    this.restreamer = r
    r.on('status', () => this.emit('state', this.summary()))
    await r.start()
  }

  async stopRestream(targetId?: string): Promise<void> {
    if (!this.restreamer) return
    if (targetId && !this.restreamer.drop(targetId)) return
    await this.restreamer.stop()
  }

  /**
   * Input arguments for a finished recording from media time `from`. Seeking
   * an HLS playlist to 0 skips its whole first segment when the stream's
   * timestamps don't start at 0, so: no seek from the start, and the single
   * recording file (exact seeking) once it exists.
   */
  private seekable(from: number): string[] {
    const file = this.captureDone && existsSync(join(this.deps.dir, 'recording.mp4')) ? join(this.deps.dir, 'recording.mp4') : this.m3u8
    return from > 0.05 ? ['-ss', String(from), '-i', file] : ['-i', file]
  }

  /** The recording from `from` on, for an ffmpeg that reads it in real time. */
  private restreamInput(from: number): { args: string[]; at: number } {
    const segs = this.segments()
    const finished = readFileSync(this.m3u8, 'utf8').includes('#EXT-X-ENDLIST')
    if (finished) return { args: this.seekable(from), at: Math.max(0, from) }
    const i = Math.max(0, segs.findLastIndex(sg => sg.start <= from))
    return { args: ['-live_start_index', String(i), '-max_reload', '100000', '-i', this.m3u8], at: segs[i]?.start ?? 0 }
  }

  /** What the player would show at media time t, line by line (the same rules: no repeats, line-end marks dropped). */
  rowsAt(t: number, style: BurnStyle): { text: string; size: number; main: boolean }[] {
    // As in the player: a line stays up until the next one starts unless there is a real pause.
    const finals = this.cues.filter(c => c.final)
    let i = -1
    for (let k = 0; k < finals.length; k++) if (finals[k]!.start <= t) i = k
    const cand = finals[i], next = finals[i + 1]
    const until = cand ? (next && next.start - cand.end <= 4 ? next.start : Math.max(cand.end, cand.start + 1.2)) : 0
    const cue = cand && t < until ? cand : undefined
    const text = (key: string): string | undefined => {
      if (key.startsWith('site:')) return this.siteCues.get(key)?.find(c => c.start <= t && t < c.end)?.text
      if (!cue) return undefined
      if (key === 'src') return cue.src
      const tr = cue.tr?.[key]
      return tr && tr.trim() !== cue.src.trim() ? tr : (cue.lang?.split('-')[0] === key.split('-')[0] ? cue.src : undefined)
    }
    const seen = new Set<string>()
    const rows: { text: string; size: number; main: boolean }[] = []
    for (const l of style.lines) {
      const x = l.show ? text(l.key)?.trim() : undefined
      if (!x || seen.has(x)) continue
      seen.add(x)
      rows.push({ text: subtitleText(x), size: l.size, main: rows.length === 0 })
    }
    return rows
  }

  /**
   * Stretches of INTERLUDE_MIN seconds or more between two spoken lines: kept, and each gets a short line
   * saying what was shown (from three frames and the lines around it, when the model sees pictures).
   */
  findInterludes(): void {
    const lines = this.cues.filter(c => c.final && c.src.trim()).sort((a, b) => a.start - b.start)
    let reach = -Infinity
    let added = false
    for (const c of lines) {
      if (reach > 0 && c.start - reach >= INTERLUDE_MIN && !this.interludes.some(g => g.from < c.start && g.to > reach)) {
        this.interludes.push({ from: reach, to: c.start })
        added = true
      }
      reach = Math.max(reach, c.end)
    }
    if (!added) return
    this.interludes.sort((a, b) => a.from - b.from)
    this.saveInterludes()
    this.emit('state', this.summary())
    void this.describeInterludes()
  }

  private describing = false
  private async describeInterludes(): Promise<void> {
    if (this.describing) return
    this.describing = true
    try {
      for (const g of this.interludes) {
        if (g.text || this.closing.signal.aborted) continue
        const handle = this.deps.llm()
        if (!handle) return
        const before = this.cues.filter(c => c.final && c.src && c.end <= g.from + 0.5).slice(-3).map(c => c.src).join(' ')
        const after = this.cues.filter(c => c.final && c.src && c.start >= g.to - 0.5).slice(0, 2).map(c => c.src).join(' ')
        const images: unknown[] = []
        if (handle.image) {
          for (const f of [0.2, 0.5, 0.8]) {
            const jpeg = await this.still(g.from + (g.to - g.from) * f)
            const img = jpeg ? await handle.image(jpeg).catch(() => undefined) : undefined
            if (img) images.push(img)
          }
        }
        const lang = this.spokenLang()?.split('-')[0] || this.targets()[0] || 'zh'
        const len = Math.round(g.to - g.from)
        try {
          const out = await ask(handle, {
            system: [
              `In a transcript of "${this.title ?? 'a video'}", nobody speaks for ${len} seconds. Say what that stretch is, in one short line in ${lang === 'zh' ? 'Chinese (简体中文)' : lang} (at most 30 characters), starting with what it is: e.g. "短片：……", "产品宣传片：……", "音乐表演：……", "现场演示：……", "暖场音乐".`,
              images.length ? 'The pictures are frames from that stretch, in order; describe what they show.' : 'There are no pictures: go by the lines around it, and keep it general if they do not say.',
              'Only what is shown or announced; no opinions. Reply with JSON only: {"text":"…"}',
            ].join('\n'),
            text: `Before: ${before || '—'}\nAfter: ${after || '—'}`,
            image: images.length ? images : undefined, maxTokens: 200, purpose: 'interlude', signal: this.closing.signal, tries: 2,
            log: (m: string) => this.deps.log(`[${this.id}] ${m}`),
          })
          const text = jsonIn<{ text?: string }>(out, '{')?.text?.trim()
          if (text) { g.text = text.slice(0, 60); this.saveInterludes(); this.emit('state', this.summary()) }
        } catch (err) {
          this.deps.log(`[${this.id}] interlude ${Math.round(g.from)}s: ${(err as Error).message}`)
        }
      }
    } finally {
      this.describing = false
    }
  }

  private saveInterludes(): void {
    try { writeFileSync(join(this.deps.dir, 'interludes.json'), JSON.stringify(this.interludes)) } catch {}
  }

  /** Write the default subtitle and transcript set (source, each target, multilingual). */
  private save(): void {
    for (const { name, langs, formats } of defaultExports(this.opts.tgtLangs)) {
      for (const f of formats) {
        const text = exportCues(this.cues, langs, f, this.title, this.interludes)
        if (text.trim() && text.trim() !== 'WEBVTT') writeFileSync(join(this.deps.dir, `${f === 'txt' || f === 'md' ? 'transcript' : 'subtitles'}.${name}.${f}`), text)
      }
    }
  }

  get terms() {
    return this.deps.glossary.terms
  }

  /** On-demand export for the UI (any line selection and format). */
  exportText(langs: string[], format: ExportFormat, opts: { times?: boolean } = {}): string {
    return exportCues(this.cues, langs, format, this.title, this.interludes, opts)
  }

  // ── Media helpers for tools and extensions ──

  /**
   * Best available picture source for time range [from, to]: original
   * download, finished recording, or recorded segments. `args` are the input
   * arguments; `skip` is how much to drop after decoding (output -ss). Files
   * seek exactly on input; live segments do not (a seek lands between
   * keyframes — YouTube live has one every 5 s — and decodes nothing), so they
   * are read from the start of the first segment and trimmed after decoding.
   */
  private mediaFor(from: number, to: number): { args: string[]; skip: number } {
    const original = readdirSync(this.deps.dir).find(n => /^original\.(mp4|mkv|webm)$/.test(n))
    if (original) return { args: ['-ss', String(from), '-i', join(this.deps.dir, original)], skip: 0 }
    if (this.captureDone && existsSync(join(this.deps.dir, 'recording.mp4'))) return { args: ['-ss', String(from), '-i', join(this.deps.dir, 'recording.mp4')], skip: 0 }
    // Still recording: splice the segments that cover the range.
    const segs = this.segments()
    const files = readFileSync(this.m3u8, 'utf8').split('\n').filter(l => l && !l.startsWith('#'))
    const first = Math.max(0, segs.findLastIndex(sg => sg.start <= from))
    let last = segs.findIndex(sg => sg.start + sg.dur >= to)
    if (last < 0) last = segs.length - 1
    if (!segs.length || first > last) throw new Error('that part has not been recorded yet')
    const list = files.slice(first, last + 1).map(f => join(this.deps.dir, this.hlsName, f)).join('|')
    return { args: ['-i', `concat:${list}`], skip: Math.max(0, from - segs[first]!.start) }
  }

  /** One small JPEG of the picture at media time `at`, for the model to look at (undefined for audio-only or on failure). */
  async still(at: number): Promise<Buffer | undefined> {
    try {
      const { args, skip } = this.mediaFor(at, at + 1)
      // JPEG wants full-range colour (ffmpeg 8 refuses the TV range most video uses).
      const { stdout } = await run('ffmpeg', ['-v', 'error', ...args, ...seekAfter(skip), '-frames:v', '1', '-vf', 'scale=768:-2', '-pix_fmt', 'yuvj420p', '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
        { timeout: 30_000, encoding: 'buffer', maxBuffer: 8 << 20 })
      return stdout.length > 1000 ? stdout : undefined
    } catch { return undefined }
  }

  /** The original sound of [from, to] as a WAV (24 kHz mono). */
  async audio(from: number, to: number): Promise<Buffer> {
    const { args, skip } = this.mediaFor(from, to)
    const { stdout } = await run('ffmpeg', ['-v', 'error', ...args, ...seekAfter(skip), '-t', String(to - from), '-vn', '-ac', '1', '-ar', '24000', '-f', 'wav', 'pipe:1'],
      { timeout: 120_000, encoding: 'buffer', maxBuffer: 64 << 20 })
    return stdout
  }

  /** Save one frame at media time `at` (seconds) as JPEG; returns the file path. */
  async frame(at: number): Promise<string> {
    const dir = join(this.deps.dir, 'frames')
    mkdirSync(dir, { recursive: true })
    const out = join(dir, `frame_${at.toFixed(1).replace('.', '_')}.jpg`)
    const { args, skip } = this.mediaFor(at, at + 1)
    await run('ffmpeg', ['-v', 'error', '-y', ...args, ...seekAfter(skip), '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', '2', out], { timeout: 60_000 })
    if (!existsSync(out)) throw new Error('no picture at that moment')
    return out
  }

  /**
   * Cut [from, to] into an MP4 (re-encoded for an exact cut). With `langs`,
   * subtitle tracks for those lines are added (combined track first when more than one).
   */
  async clip(from: number, to: number, langs?: string[]): Promise<string> {
    if (!(to > from)) throw new Error('end must be after start')
    const dir = join(this.deps.dir, 'clips')
    mkdirSync(dir, { recursive: true })
    const name = `clip_${from.toFixed(1)}-${to.toFixed(1)}`.replace(/\./g, '_')
    const out = join(dir, `${name}.mp4`)
    const { args, skip } = this.mediaFor(from, to)
    const subArgs: string[] = []
    const maps: string[] = []
    if (langs?.length) {
      // Subtitle times count from where decoding starts (skip seconds before `from`).
      const inRange = this.cues.filter(c => c.final && c.end > from && c.start < to).map(c => ({ ...c, start: Math.max(0, c.start - from) + skip, end: Math.min(to, c.end) - from + skip }))
      const tracks = langs.length > 1 ? [langs, ...langs.map(l => [l])] : [langs]
      tracks.forEach((ls, i) => {
        const f = join(dir, `.${name}.${i}.srt`)
        writeFileSync(f, exportCues(inRange, ls, 'srt'))
        subArgs.push('-i', f)
        maps.push('-map', `${i + 1}:0`)
      })
    }
    const voice = await this.dubForCut(from - skip, to, join(dir, `.${name}.dub.wav`), 1 + maps.length / 2)
    await run('ffmpeg', ['-v', 'error', '-y', ...args, ...subArgs, ...(voice?.args ?? []), ...(voice ? ['-filter_complex', voice.filter] : []), ...seekAfter(skip), '-t', String(to - from), '-map', '0:v?', '-map', voice ? '[aout]' : '0:a?', ...maps,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', ...(maps.length ? ['-c:s', 'mov_text'] : []),
      '-movflags', '+faststart', out], { timeout: 600_000 })
    for (const f of readdirSync(dir)) if (f.startsWith(`.${name}.`)) rmSync(join(dir, f), { force: true })
    return out
  }

  /**
   * Cut [from, to] into an MP4 with the subtitles drawn into the picture,
   * looking exactly like the player (and the restream): each change of the
   * lines on screen becomes one transparent picture, shown for its stretch.
   */
  async burnClip(from: number, to: number, style: BurnStyle, opts: { height?: 720 | 1080; out?: string } = {}): Promise<string> {
    if (!(to > from)) throw new Error('end must be after start')
    const h = opts.height ?? 1080, w = Math.round(h * 16 / 9)
    const dir = join(this.deps.dir, 'clips')
    mkdirSync(dir, { recursive: true })
    const name = `clip_${from.toFixed(1)}-${to.toFixed(1)}_subs`.replace(/\./g, '_')
    const out = opts.out ?? join(dir, `${name}.mp4`)
    const tmp = join(dir, `.${name}`)
    mkdirSync(tmp, { recursive: true })
    // Stretches with the same lines on screen, sampled every 0.1 s.
    const spans: { start: number; end: number; key: string; rows: ReturnType<LiveJob['rowsAt']> }[] = []
    for (let t = from; t < to; t += 0.1) {
      const rows = this.rowsAt(t, style)
      const key = JSON.stringify(rows)
      const last = spans.at(-1)
      if (last && last.key === key) last.end = Math.min(to, t + 0.1)
      else spans.push({ start: t, end: Math.min(to, t + 0.1), key, rows })
    }
    const { args, skip } = this.mediaFor(from, to)
    const pictures = new Map<string, string>()
    const lines = ['ffconcat version 1.0']
    // Decoding may start before `from` (live segments): nothing on screen for that stretch, trimmed afterwards.
    if (skip > 0) {
      const blank = await drawSubtitles([], style, w, h)
      if (!blank) throw new Error('subtitles could not be drawn on this computer')
      const file = join(tmp, 'blank.png')
      writeFileSync(file, blank)
      lines.push(`file '${file.replace(/'/g, "'\\''")}'`, `duration ${skip.toFixed(3)}`)
    }
    for (const s of spans) {
      let file = pictures.get(s.key)
      if (!file) {
        file = join(tmp, `${pictures.size}.png`)
        const png = await drawSubtitles(s.rows, style, w, h)
        if (!png) throw new Error('subtitles could not be drawn on this computer')
        writeFileSync(file, png)
        pictures.set(s.key, file)
      }
      lines.push(`file '${file.replace(/'/g, "'\\''")}'`, `duration ${(s.end - s.start).toFixed(3)}`)
    }
    lines.push(`file '${pictures.get(spans.at(-1)!.key)!.replace(/'/g, "'\\''")}'`)
    const list = join(tmp, 'subs.ffconcat')
    writeFileSync(list, lines.join('\n') + '\n')
    try {
      const voice = await this.dubForCut(from - skip, to, join(tmp, 'dub.wav'), 2)
      await run('ffmpeg', ['-v', 'error', '-y', ...args, '-f', 'concat', '-safe', '0', '-i', list, ...(voice?.args ?? []), ...seekAfter(skip), '-t', String(to - from),
        '-filter_complex', `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,setpts=PTS-STARTPTS[v];[1:v]format=rgba,setpts=PTS-STARTPTS[s];[v][s]overlay=0:0:eof_action=repeat,format=yuv420p[o]${voice ? `;${voice.filter}` : ''}`,
        '-map', '[o]', '-map', voice ? '[aout]' : '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out], { timeout: 900_000 })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    return out
  }

  /** Language actually spoken (setting, or what recognition detected). */
  private spokenLang(): string | undefined {
    if (this.opts.srcLang !== 'auto') return this.opts.srcLang
    return this.cues.findLast(c => c.lang)?.lang ?? this.siteLang
  }

  /** Translation targets, minus the language already spoken (a Chinese video needs no Chinese translation). */
  targets(): string[] {
    const spoken = this.spokenLang()
    return this.opts.tgtLangs.filter(t => t !== spoken)
  }

  private setBrief(text: string): void {
    this.brief = text.slice(0, 4000)
    try { writeFileSync(join(this.deps.dir, 'brief.txt'), this.brief) } catch {}
    this.deps.glossary.notice(`${this.title ?? ''}\n${this.brief}`)
  }

  /** The site's subtitle text around [from, to] (media seconds), per track — a reference, not ground truth. */
  siteText(from: number, to: number): { lang: string; auto: boolean; text: string }[] {
    return this.siteTracks.map(tr => ({
      lang: tr.lang, auto: tr.auto,
      text: (this.siteCues.get(tr.key) ?? []).filter(c => c.end > from - 1 && c.start < to + 1).map(c => c.text).join(' '),
    })).filter(x => x.text)
  }

  /** Recognition hint for a chunk of the current run (times relative to the run): glossary + site subtitles there. */
  asrHint(start: number, end: number, terms: string): string {
    const site = this.siteText(this.runOffset + start, this.runOffset + end).find(x => !x.auto) ?? this.siteText(this.runOffset + start, this.runOffset + end)[0]
    return [terms && `Glossary: ${terms}.`, site?.text].filter(Boolean).join(' ')
  }

  /** Finished lines in [from, to], optionally filtered by text. */
  lines(from = 0, to = Infinity, query?: string): Cue[] {
    const q = query?.toLowerCase()
    return this.cues.filter(c => c.final && c.end >= from && c.start <= to
      && (!q || c.src.toLowerCase().includes(q) || Object.values(c.tr ?? {}).some(v => v.toLowerCase().includes(q))))
  }

  /** Turn the HLS recording into one MP4. */
  private async remux(): Promise<void> {
    const m3u8 = this.m3u8
    if (!existsSync(m3u8)) return
    // An event playlist without ENDLIST makes ffmpeg wait for more segments forever.
    const text = readFileSync(m3u8, 'utf8')
    if (!text.includes('#EXT-X-ENDLIST')) writeFileSync(m3u8, text.trimEnd() + '\n#EXT-X-ENDLIST\n')
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', m3u8, '-c', 'copy', '-movflags', '+faststart', join(this.deps.dir, 'recording.mp4')], { timeout: 600_000 })
    } catch (err) {
      this.deps.log(`[${this.id}] remux: ${(err as Error).message}`)
    }
  }
}
