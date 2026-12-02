/** One subtitle cue. Times are seconds on the job's media timeline (0 = first audio sample). */
export interface Cue {
  id: number
  start: number
  end: number
  /** Source-language text. */
  src: string
  /** Translations keyed by target language code (filled in as they arrive). */
  tr?: Record<string, string>
  /** Detected source language code, when the provider reports it. */
  lang?: string
  /** false = still being revised by the provider (draft). */
  final: boolean
  /** Re-read with context (fixed words, better translation). */
  polished?: boolean
  /** Who says it (inferred during polishing; may be wrong). */
  speaker?: string
  /** The user merged or split this line: later polishing leaves it as it is. */
  edited?: boolean
}

/** What a speech provider hands back: cue text without an id yet. */
export type ProviderCue = Omit<Cue, 'id'> & { key?: string }

/** A speech provider consumes 16 kHz mono s16le PCM and emits cues. */
export interface SpeechProvider {
  readonly name: string
  /** Seconds of audio received but not yet turned into finished lines (used to pace videos). */
  backlog?(): number
  /**
   * For engines that work in real time and pace themselves (live interpretation): audio not yet sent (s).
   * Reading waits only on this: such an engine finishes a line once it hears what follows, so waiting
   * for its lines would only starve it.
   */
  queuedAudio?(): number
  /** True when the provider already returns translations (no LLM pass needed). */
  readonly translates: boolean
  /** Seconds between audio and its text arriving, when the provider measures it. */
  latency?(): number
  start(emit: (cue: ProviderCue) => void, onError: (err: Error) => void): Promise<void>
  push(pcm: Buffer): void
  stop(): Promise<void>
}

/**
 * How a live stream is watched: 'live' = the picture does not wait, subtitles
 * follow a few seconds later; 'realtime' = the picture is a few seconds behind
 * and in step with its subtitles (live translation models when available);
 * 'polished' = a minute or two behind, fixed with context.
 */
export type Mode = 'live' | 'realtime' | 'polished'

export type JobStatus = 'resolving' | 'running' | 'stopping' | 'stopped' | 'error'

/** Subtitles are separate from playback: off until asked, can pause and resume. */
export type SubsState = 'off' | 'running' | 'paused' | 'done'

/** Where the media comes from. */
export type SourceKind = 'url' | 'push' | 'file' | 'device'

export interface JobOptions {
  source: SourceKind
  /** url: page or stream URL. file: absolute path on this machine. push: 'rtmp' | 'srt'. */
  url: string
  mode: Mode
  /** Source language code or 'auto'. */
  srcLang: string
  /** Target language codes (one or more). */
  tgtLangs: string[]
  /** Speech provider id. */
  provider: string
  /** Conversation (session) the job belongs to. */
  conversationId: string
  /** Voiceover: subtitle lines spoken with a chosen voice over the picture. */
  dub?: { on: boolean; lang: string; voice: string; original: 'duck' | 'off' }
}

export interface JobSummary extends JobOptions {
  id: string
  status: JobStatus
  message?: string
  title?: string
  startedAt: number
  dir: string
  cueCount: number
  files: string[]
  /** For push sources: where to send the stream. */
  ingest?: { rtmp?: string; srt?: string; key?: string }
  /** A video (known length, plays from the start) rather than a live stream. */
  vod?: boolean
  /** Length in seconds, when known. */
  duration?: number
  /** Live: seconds recorded so far. */
  recorded?: number
  /** Own camera / pushed stream: a real-time picture is served at /live/api/preview (JPEG frames). */
  preview?: boolean
  /** Browser whose saved login is being used (the OS may ask permission to read it). */
  loginBrowser?: string
  /** Set when the site needs a login no browser session provided. */
  needsLogin?: { site: string; browser?: string; detail: string }
  subs?: { state: SubsState; at: number; ready?: number; latency?: number }
  usage?: import('./usage.ts').UsageSummary
  /** Restreaming to other platforms, while it runs (and its last state after). */
  restream?: import('./restream.ts').RestreamStatus
  site?: import('./sitesubs.ts').SiteTrack[]
  /** HLS folder being watched, its picture height, and the heights the site offers. */
  hls?: string
  height?: number
  heights?: number[]
  /** Language spoken in the video (setting, recognition, or what the site says). */
  spoken?: string
  /** Live stream lost: getting it back, and since when (ms); the recording carries on where it left off. */
  reconnecting?: { since: number; tries: number }
  /** Stretches with no speech (a film, music, a performance), with a line saying what was shown. */
  interludes?: Interlude[]
  /** Bilibili live: danmaku being recorded next to the stream. */
  danmaku?: import('./danmaku.ts').DanmakuState
}

/** A stretch of the video with no speech (≥ 20 s): a film, music, a performance. */
export interface Interlude {
  from: number
  to: number
  /** What was shown, one short line (written by the subtitle model; absent until then, or without a model). */
  text?: string
}
