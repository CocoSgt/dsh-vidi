import { Pick } from './Pick.tsx'
import { breakBefore, interludeLine, sentencesOf } from '../paragraphs.ts'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { frameStore, onOpenRequest } from './bus.ts'
import { ChatPanel, type SessionFaceLike } from './ChatPanel.tsx'
import { Guard } from './Guard.tsx'
import { Icon } from './icons.tsx'
import { langLabel } from './langs.ts'
import { LineChips } from './LineChips.tsx'
import { SubtitleMenu } from './SubtitleMenu.tsx'
import { SetupNote } from './SetupNote.tsx'
import type { LiveKey } from './locales.ts'
import { LoginDialog } from './LoginDialog.tsx'
import { DubMenu, useVoices, VoiceMaker } from './DubPanel.tsx'
import { useVoiceover, type DubView } from './dub.ts'
import { Player, type CueLike, type PlayerHandle, type PlayerMenu } from './Player.tsx'
import { vidiUi, type VidiView } from './extensions.ts'
import { RestreamPanel, type RestreamStatus } from './RestreamPanel.tsx'
import { ProofreadPanel } from './ProofreadPanel.tsx'
import { engineLabel, Settings, type Browser, type Provider, type UpdateInfo } from './Settings.tsx'
import { loadStyle, reconcile, saveStyle, type SubStyle } from './subStyle.tsx'

type Source = 'url' | 'push' | 'file' | 'device'
/** Live streams: picture first (subtitles follow), in sync (picture a few seconds behind), or polished (a minute or two behind). */
type LiveMode = 'live' | 'realtime' | 'polished'
interface NeedsLogin { site: string; browser?: string; detail: string }
interface Summary {
  id: string; status: 'resolving' | 'running' | 'stopping' | 'stopped' | 'error'; message?: string; title?: string
  source: Source; url: string; mode: string; srcLang: string; tgtLangs: string[]; provider: string; files: string[]
  startedAt: number; ingest?: { rtmp?: string; srt?: string; key?: string }
  vod?: boolean; duration?: number; recorded?: number; preview?: boolean; loginBrowser?: string; needsLogin?: NeedsLogin
  subs?: { state: 'off' | 'running' | 'paused' | 'done'; at: number; ready?: number; latency?: number }
  usage?: Usage
  restream?: RestreamStatus
  site?: { key: string; lang: string; name?: string; auto: boolean }[]
  spoken?: string
  hls?: string; height?: number; heights?: number[]
  reconnecting?: { since: number; tries: number }
  interludes?: { from: number; to: number; text?: string }[]
  danmaku?: { state: 'connecting' | 'on' | 'retrying' | 'off' | 'error'; count: number; login: boolean; error?: string }
}
interface Usage {
  models: { provider: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; calls: number }[]
  audio: Record<string, number>
  total: number
}
interface Task { id: string; url?: string; kind: 'original' | 'subtitled' | 'video' | 'audio'; saveAs?: string; stage?: 'download' | 'burn' | 'mux'; dirId: string; title?: string; status: 'running' | 'done' | 'error'; pct: number; file?: string; error?: string; needsLogin?: NeedsLogin }
interface Term { src: string; tr: Record<string, string>; origin: 'auto' | 'user' }
interface Dep { name: string; ok: boolean; hint?: string }
interface Armed { jobId: string; rtmp?: string; key?: string }
type Tab = string

export interface LiveViewInjected {
  sessionId: string
  t: (key: LiveKey) => string
  /** Page mode (video page): the session's chat lives in the side panel. */
  chatFace?: SessionFaceLike
  /** Page mode: the session's messages, on DS-Harness versions that keep them apart. */
  chatSource?: { getSnapshot(): any; subscribe(fn: () => void): () => void }
  /** Page mode: leave the video page (older DS-Harness, where the page covers the window). */
  onClose?: () => void
  /** Page mode as one of the app's main panels (no back button: the sidebar stays). */
  page?: boolean
  /** Video page: a different video was asked for while one is open — open it in a conversation of its own (resolves false to switch in place). */
  onNewVideo?: (link: string) => Promise<boolean>
  /** Video page: the video's title is known — name the conversation after it. */
  onTitle?: (title: string) => void
  /** Open a past video in its own conversation (false: that conversation is gone, open it here). */
  onOpenVideo?: (conversationId: string, jobId: string, pending?: string) => Promise<boolean>
  /** A link to open right away (sidebar, paste prompt). */
  pending?: string
  onPendingDone?: () => void
}

const CLOCK = (s: number) => {
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = Math.floor(s % 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`
}
const store = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(`dsh-live.${k}`); return v ? JSON.parse(v) as T : d } catch { return d } },
  set(k: string, v: unknown) { try { localStorage.setItem(`dsh-live.${k}`, JSON.stringify(v)) } catch {} },
}

/** One box takes everything: page links, stream addresses, file paths. */
function classify(raw: string): { source: Source; url: string } | null {
  const v = raw.trim()
  if (!v) return null
  if (/^(\/|~\/|file:\/\/)/.test(v)) return { source: 'file', url: decodeURI(v.replace(/^file:\/\//, '')) }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return { source: 'url', url: v }
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(v)) return { source: 'url', url: `https://${v}` }
  return null
}

async function post(path: string, body: unknown): Promise<any> {
  const res = await fetch(`/live/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

/** Upload with progress (XHR gives upload progress events; fetch does not). */
function upload(file: File, onProgress: (p: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/live/api/upload?name=${encodeURIComponent(file.name)}`)
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)) }
    xhr.onload = () => (xhr.status < 300 ? resolve(JSON.parse(xhr.responseText).path) : reject(new Error(xhr.responseText)))
    xhr.onerror = () => reject(new Error('upload failed'))
    xhr.send(file)
  })
}

/** A value to copy: plain text (not an input look-alike) and a text button. */
interface Device { id: string; name: string; kind: 'camera' | 'screen' | 'mic'; preferred?: boolean }

/** Cameras, screens and microphones on the computer Vidi runs on (null while loading). */
function useDevices(enabled: boolean): Device[] | null {
  const [devices, setDevices] = useState<Device[] | null>(null)
  useEffect(() => {
    if (!enabled || devices) return
    fetch('/live/api/devices').then(r => r.json()).then((d: { devices?: Device[] }) => setDevices(d.devices ?? [])).catch(() => setDevices([]))
  }, [enabled, devices])
  return devices
}

type SourceTab = 'link' | 'file' | 'camera' | 'push'
type AccessKind = 'camera' | 'microphone' | 'screen'

/** What a past video is still doing (subs: percent done, -1 for a live stream). */
interface Work { recording?: boolean; loading?: boolean; subs?: number; pushing?: boolean }
interface PastVideo { work?: Work; id: string; title: string; source: Source; url?: string; startedAt?: number; duration?: number; live?: boolean; running?: boolean; conversationId: string }

/** "3 分钟前", "5 小时前", "2 天前", then the date. */
function ago(ts: number | undefined, ui: 'en' | 'zh'): string {
  if (!ts) return ''
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return ui === 'zh' ? '刚刚' : 'just now'
  const [n, unit] = s < 3600 ? [Math.round(s / 60), ui === 'zh' ? ' 分钟前' : ' min ago'] : s < 86400 ? [Math.round(s / 3600), ui === 'zh' ? ' 小时前' : ' h ago'] : s < 7 * 86400 ? [Math.round(s / 86400), ui === 'zh' ? ' 天前' : ' d ago'] : [0, '']
  if (unit) return `${n}${unit}`
  return new Date(ts).toLocaleDateString(ui === 'zh' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' })
}

/** Past videos under the start box: the newest few, more on request. */
function History({ t, ui, onOpen }: { t: (k: LiveKey) => string; ui: 'en' | 'zh'; onOpen: (v: PastVideo, replay?: boolean) => void }) {
  const [items, setItems] = useState<PastVideo[]>([])
  const [total, setTotal] = useState(0)
  const load = (offset: number, limit: number) => fetch(`/live/api/history?offset=${offset}&limit=${limit}`).then(r => r.json())
    .then((j: { items?: PastVideo[]; total?: number }) => { setItems(v => (offset ? [...v, ...(j.items ?? [])] : j.items ?? [])); setTotal(j.total ?? 0) }).catch(() => {})
  useEffect(() => { void load(0, 5) }, [])
  // While something is still working, keep its progress fresh.
  const busy = items.some(v => v.work)
  const shown = useRef(5)
  shown.current = Math.max(5, items.length)
  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => void load(0, shown.current), 3000)
    return () => window.clearInterval(timer)
  }, [busy])
  const [halting, setHalting] = useState<string | null>(null)
  const halt = async (v: PastVideo) => {
    setHalting(v.id)
    await fetch('/live/api/halt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: v.id }) }).catch(() => {})
    await load(0, shown.current)
    setHalting(null)
  }
  const doing = (w: Work) => [
    w.recording ? t('hist.recording') : '', w.loading ? t('hist.loading') : '',
    w.subs !== undefined ? (w.subs >= 0 ? t('hist.subsPct').replace('{p}', String(w.subs)) : t('hist.subs')) : '', w.pushing ? t('hist.pushing') : '',
  ].filter(Boolean)
  if (!items.length) return null
  const from = (v: PastVideo) => v.source === 'file' ? t('src.file') : v.source === 'device' ? t('src.camera') : v.source === 'push' ? t('src.push') : (siteName(v.url ?? '') || (() => { try { return new URL(v.url ?? '').hostname.replace(/^www\./, '') } catch { return t('src.link') } })())
  return (
    <section className="dshl-history">
      <div className="hh">{t('hist.title')}</div>
      <div className="hl">
        {items.map(v => (
          <div key={v.id} role="button" tabIndex={0} className="hi" onClick={() => onOpen(v)} onKeyDown={e => { if (e.key === 'Enter') onOpen(v) }}>
            <span className="th">
              <img src={`/live/api/thumb?jobId=${encodeURIComponent(v.id)}`} alt="" onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }} />
              {v.duration ? <span className="dur">{CLOCK(v.duration)}</span> : null}
            </span>
            <span className="tx">
              <span className="tt">{v.title || (v.source === 'push' ? from(v) : t('hist.untitled'))}</span>
              <span className="mm">{[v.title || v.source !== 'push' ? from(v) : '', v.live ? t('hist.live') : '', ago(v.startedAt, ui)].filter(Boolean).join(' · ')}</span>
            </span>
            {v.work ? <>
              <span className="chip">{doing(v.work).join(' · ')}</span>
              <button className="dshl-link stop" disabled={halting === v.id} data-tip={t('hist.stop.tip').replace('{w}', doing(v.work).join('、'))}
                onClick={e => { e.stopPropagation(); void halt(v) }}>{t(halting === v.id ? 'hist.stopping' : 'hist.stop')}</button>
            </> : v.running ? <span className="chip">{t('hist.running')}</span> : null}
            {v.live && v.source === 'url' && !v.running && !v.work && <button className="dshl-link replay" title={t('hist.goLive')} onClick={e => { e.stopPropagation(); onOpen(v, true) }}>{t('hist.liveAgain')}</button>}
          </div>
        ))}
      </div>
      {items.length < total && <button className="dshl-link more" onClick={() => void load(items.length, 10)}>{t('hist.more').replace('{n}', String(total - items.length))}</button>}
    </section>
  )
}

/** The push stream key: copy it, or change it (typed, or a new random one). */
function KeyRow({ value, t, onChanged }: { value: string; t: (k: LiveKey) => string; onChanged: () => void }) {
  const [edit, setEdit] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [done, setDone] = useState(false)
  const save = async (body: Record<string, unknown>) => {
    if (typeof body.key === 'string' && !/^[A-Za-z0-9_-]{3,40}$/.test(body.key.trim())) { setErr(t('push.badKey')); return }
    try { await post('pushkey', body); setEdit(null); setErr(''); onChanged() } catch (e) { setErr((e as Error).message) }
  }
  return (
    <>
      <dt>{t('push.key')}</dt>
      <dd>
        {edit === null ? <>
          <span className="val">{value}</span>
          <button className="dshl-link" onClick={() => { void navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500) }}>{done ? t('push.copied') : t('push.copy')}</button>
          <button className="dshl-link" onClick={() => setEdit(value)}>{t('push.change')}</button>
        </> : <>
          <input className="dshl-keyedit" value={edit} spellCheck={false} autoFocus onFocus={e => e.target.select()} onChange={e => setEdit(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save({ key: edit }); if (e.key === 'Escape') setEdit(null) }} />
          <button className="dshl-link" onClick={() => void save({ key: edit })}>{t('push.save')}</button>
          <button className="dshl-link" onClick={() => void save({ random: true })}>{t('push.random')}</button>
          <button className="dshl-link" onClick={() => { setEdit(null); setErr('') }}>{t('player.cancel')}</button>
        </>}
        {err && <span className="err">{err}</span>}
      </dd>
    </>
  )
}

function CopyRow({ label, value, copy, copied }: { label: string; value: string; copy: string; copied: string }) {
  const [done, setDone] = useState(false)
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <span className="val">{value}</span>
        <button className="dshl-link" onClick={() => { void navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500) }}>{done ? copied : copy}</button>
      </dd>
    </>
  )
}

/** The viewer's language (browser), as a subtitle language code. */
export function browserLang(): string {
  const l = (typeof navigator !== 'undefined' ? navigator.language : 'en') || 'en'
  if (/^zh-(hant|tw|hk|mo)/i.test(l)) return 'zh-Hant'
  return l.split('-')[0]!.toLowerCase()
}

/** Translation lines (not the original, not the site's own tracks). */
const translationsOf = (lines: string[]) => lines.filter(l => l !== 'src' && !l.startsWith('site:'))
const siteName = (url: string) => /youtu\.?be/.test(url) ? 'YouTube' : /bilibili|b23\.tv/.test(url) ? 'B站' : /twitch/.test(url) ? 'Twitch' : /xiaoyuzhoufm/.test(url) ? '小宇宙' : ''

const media = (dirId: string, file: string) => `/live/media/${encodeURIComponent(dirId)}/${encodeURIComponent(file)}`

export function LiveView(props: LiveViewInjected) {
  const { sessionId, t, chatFace, chatSource, onClose, pending, onPendingDone } = props
  const pageMode = !!onClose || !!props.page
  // What to watch and how
  const [input, setInput] = useState('')
  // Default: the viewer's language + the original.
  const [lines, setLinesRaw] = useState<string[]>(() => store.get('lines', [browserLang(), 'src']))
  const setLines = (l: string[]) => { setLinesRaw(l); store.set('lines', l) }
  // Live subtitles: the site's own (no delay), real-time (seconds behind) or polished (a minute or two behind, the default).
  // ('site' was the old name of 'live'.)
  const [mode, setModeRaw] = useState<LiveMode>(() => { const m = store.get('mode', 'polished') as string; return m === 'site' ? 'live' : (m as LiveMode) })
  // The subtitle choices made here are also the host's "last used" (tools, and the next page, start with them).
  const remember = (last: Record<string, unknown>) => { void post('settings', { last }).catch(() => {}) }
  const setMode = (m: LiveMode) => { setModeRaw(m); store.set('mode', m); remember({ mode: m }) }
  // (An engine saved before recognition went online only — 'local' — is replaced once the engine list arrives.)
  const [engine, setEngineRaw] = useState<string>(() => { const e = store.get<string>('engine', ''); return e === 'local' ? '' : e })
  const setEngine = (e: string) => { setEngineRaw(e); store.set('engine', e); remember({ provider: e }) }
  const [spoken, setSpokenRaw] = useState('auto')
  const setSpoken = (l: string) => { setSpokenRaw(l); remember({ srcLang: l }) }
  const [login, setLoginRaw] = useState('auto')
  const [browsers, setBrowsers] = useState<Browser[]>([])
  const [providers, setProviders] = useState<Provider[]>([])
  /** The host's pick when nothing was chosen: OpenAI with a key, else Gemini, else the first service with a key. */
  const [defaultEngine, setDefaultEngine] = useState('openai')
  const [keysShared, setKeysShared] = useState(false)
  const engineName = (id: string) => engineLabel(t, id)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Environment
  const [langs, setLangs] = useState<Record<string, string>>({})
  const [deps, setDeps] = useState<Dep[]>([])
  const [hasTranslator, setHasTranslator] = useState(true)
  const [jobsDir, setJobsDir] = useState<string>()
  // Job
  const [job, setJob] = useState<Summary | null>(null)
  const [cues, setCues] = useState<CueLike[]>([])
  const [terms, setTerms] = useState<Term[]>([])
  /** Voiceover of this video (settings and the voices made so far), and the voices on offer. */
  const [dub, setDub] = useState<DubView | null>(null)
  const [makingVoice, setMakingVoice] = useState(false)
  const [tasks, setTasks] = useState<Task[]>([])
  const [armed, setArmed] = useState<Armed | null>(null)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [loginFor, setLoginFor] = useState<{ need: NeedsLogin; retry: () => void } | null>(null)
  // View
  const [subStyle, setSubStyle] = useState<SubStyle>(() => loadStyle(lines))
  const [delay, setDelay] = useState(8)
  const [theater, setTheater] = useState(false)
  // Video page: the chat panel can be hidden, and its width dragged (both remembered).
  const [sideOpen, setSideOpenRaw] = useState<boolean>(() => store.get('sideOpen', true))
  const setSideOpen = (v: boolean) => { setSideOpenRaw(v); store.set('sideOpen', v) }
  const [sideW, setSideWRaw] = useState<number>(() => store.get('sideW', 380))
  const mainRef = useRef<HTMLElement>(null)
  const dragSide = (e: React.PointerEvent) => {
    e.preventDefault()
    const box = mainRef.current?.getBoundingClientRect()
    if (!box) return
    const move = (ev: PointerEvent) => setSideWRaw(Math.round(Math.min(box.width * 0.6, Math.max(280, box.right - ev.clientX - 8))))
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); setSideWRaw(w => { store.set('sideW', w); return w }) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const [tab, setTab] = useState<Tab>('transcript')
  const [query, setQuery] = useState('')
  const [trMode, setTrMode] = useState<'lines' | 'read'>('lines')
  /** Video page: the workbench shown in place of the chat (companion plugins), if any. */
  const [bench, setBench] = useState<string | null>(null)
  /** Reading view: which languages to show ('src' = original); empty = follow the subtitle lines. */
  const [readPick, setReadPick] = useState<string[]>([])
  const [now, setNow] = useState(0)
  const [tick, setTick] = useState(Date.now())
  const player = useRef<PlayerHandle>(null)
  const linesBox = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const active = !!job && (job.status === 'resolving' || job.status === 'running' || job.status === 'stopping')
  // Newer Vidi? The host checks at start and once a day; the settings can ask again.
  const [update, setUpdate] = useState<UpdateInfo | undefined>()
  useEffect(() => { fetch('/live/api/version').then(r => (r.ok ? r.json() : undefined)).then(setUpdate).catch(() => {}) }, [])
  const checkUpdate = async () => { try { setUpdate(await post('version', {})) } catch {} }
  // One source at a time: a link, a file, a camera on this computer, or a stream pushed from OBS.
  // Always a link to begin with (the usual case); the switch is right next to it.
  const [srcTab, setSrcTabRaw] = useState<SourceTab>('link')
  const setSrcTab = (v: SourceTab) => { setSrcTabRaw(v); setError('') }
  const devices = useDevices(srcTab === 'camera' || job?.source === 'device')
  const [accessIssue, setAccessIssue] = useState<AccessKind[] | null>(null)
  const [asking, setAsking] = useState(false)
  const [camVideo, setCamVideoRaw] = useState<string>(() => store.get('device.video', ''))
  const [camAudio, setCamAudioRaw] = useState<string>(() => store.get('device.audio', ''))
  const setCamVideo = (v: string) => { setCamVideoRaw(v); store.set('device.video', v) }
  const setCamAudio = (v: string) => { setCamAudioRaw(v); store.set('device.audio', v) }
  const ui: 'en' | 'zh' = t('view.live') === 'Video' ? 'en' : 'zh'
  const { list: voices, reload: reloadVoices } = useVoices(ui)
  const langOptions = useMemo(() => Object.entries(langs).filter(([k]) => k !== 'auto').map(([k, v]) => [k, langLabel(k, ui, v)] as [string, string]), [langs, ui])
  const langName = useCallback((k: string) => (k === 'src' ? t('sub.source') : langLabel(k, ui, langs[k])), [langs, t, ui])
  // Lines on screen: the job's own lines while one is shown, else the picker.
  // No-delay mode shows the site's own subtitles: the ones picked, else the best track the site has.
  const siteBest = useMemo(() => {
    const list = job?.site ?? []
    const base = (l: string) => l.replace(/-orig$/, '').split('-')[0]
    return (list.find(x => !x.auto && base(x.lang) === ui) ?? list.find(x => !x.auto) ?? list.find(x => base(x.lang) === ui) ?? list[0])?.key
  }, [job?.site, ui])
  const siteOnly = false
  // Only the picture changes: the subtitle list keeps the lines made here. (A video without subtitles of its own keeps them on screen too.)
  const screenLines = siteOnly && siteBest ? (lines.some(l => l.startsWith('site:')) ? lines.filter(l => l.startsWith('site:')) : [siteBest]) : lines
  const shownLines = lines
  /** The chosen recognition (an online service), or — when it can't run here (no key) — the first one that can. */
  const chosenEngine = () => engine && (!providers.length || providers.some(x => x.id === engine)) ? engine : defaultEngine
  const usableEngine = () => {
    const want = chosenEngine()
    const p = providers.find(x => x.id === want)
    return !p || p.ready ? want : (providers.find(x => x.ready)?.id ?? want)
  }
  const options = () => ({ mode, srcLang: spoken, tgtLangs: translationsOf(lines), provider: usableEngine(), conversationId: sessionId })

  // ── Load environment and any job of this conversation ──
  const loadDeps = useCallback(() => {
    fetch('/live/api/deps').then(r => r.json()).then(d => {
      setDeps(d.deps ?? []); setLangs(d.langs ?? {}); setHasTranslator(!!d.translator)
      if (d.dataDir) setJobsDir(`${d.dataDir}/jobs`)
      setProviders(d.providers ?? []); setKeysShared(!!d.keysShared)
      // An online service with a key, unless the user already chose one that still exists.
      const ids = (d.providers ?? []).map((p: Provider) => p.id)
      if (d.defaultEngine) setDefaultEngine(d.defaultEngine)
      // The host's last-used choices come first (they also change when a tool or another window starts subtitles);
      // this page's own memory only when the host has none.
      const last = d.last as { provider?: string; srcLang?: string; mode?: string } | undefined
      setEngineRaw(prev => {
        const next = last?.provider && ids.includes(last.provider) ? last.provider : prev && ids.includes(prev) ? prev : (d.defaultEngine || 'openai')
        if (next !== prev) store.set('engine', next)
        return next
      })
      if (last?.srcLang) setSpokenRaw(last.srcLang)
      if (last?.mode === 'live' || last?.mode === 'realtime' || last?.mode === 'polished') { setModeRaw(last.mode); store.set('mode', last.mode) }
    }).catch(() => {})
  }, [])
  useEffect(() => {
    loadDeps()
    fetch('/live/api/settings').then(r => r.json()).then(s => { setLoginRaw(s.cookies ?? 'auto'); setBrowsers(s.browsers ?? []) }).catch(() => {})
    fetch(`/live/api/job?conversationId=${encodeURIComponent(sessionId)}`).then(r => r.json()).then(j => {
      if (!j) return
      setJob(j); setCues(j.cues ?? []); setTerms(j.terms ?? [])
    }).catch(() => {})
  }, [sessionId])

  useEffect(() => { setSubStyle(s => reconcile(s, screenLines)) }, [screenLines.join(',')])
  useEffect(() => { saveStyle(subStyle) }, [subStyle])
  useEffect(() => { const id = setInterval(() => setTick(Date.now()), 1000); return () => clearInterval(id) }, [])

  // ── Videos opened for this conversation elsewhere (DeepSeek's live_open, /video) ──
  useEffect(() => onOpenRequest(r => {
    if (r.sessionId !== sessionId || !r.jobId) return
    fetch(`/live/api/job?jobId=${encodeURIComponent(r.jobId)}`).then(x => x.json()).then(j => {
      if (j) { setJob(j); setCues(j.cues ?? []); setTerms(j.terms ?? []); setArmed(null) }
    }).catch(() => {})
  }), [sessionId])

  // ── Voiceover: played with the picture; voices are made ahead of where it plays ──
  useVoiceover(() => player.current?.media() ?? null, job?.id, dub)
  const dubAt = Math.floor(now / 5)
  useEffect(() => {
    if (!job?.id || !dub?.on) return
    void fetch('/live/api/dub/focus', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job.id, at: now }) }).catch(() => {})
  }, [job?.id, dub?.on, dubAt])
  const dubLangs = (job?.tgtLangs ?? []).map(l => ({ value: l, label: langName(l) }))
  const makeVoice = () => { player.current?.closeMenu(); void reloadVoices(); setMakingVoice(true) }

  // ── Live updates for the shown job ──
  useEffect(() => {
    if (!job?.id) return
    setDub(null)
    const es = new EventSource(`/live/api/events?jobId=${encodeURIComponent(job.id)}`)
    es.addEventListener('state', e => setJob(JSON.parse((e as MessageEvent).data)))
    es.addEventListener('cues', e => setCues(JSON.parse((e as MessageEvent).data)))
    es.addEventListener('glossary', e => setTerms(JSON.parse((e as MessageEvent).data)))
    es.addEventListener('dub', e => setDub(JSON.parse((e as MessageEvent).data)))
    es.addEventListener('cue', e => {
      const cue: CueLike = JSON.parse((e as MessageEvent).data)
      setCues(prev => {
        const i = prev.findIndex(c => c.id === cue.id)
        if (i < 0) return [...prev, cue]
        const next = prev.slice(); next[i] = cue; return next
      })
    })
    return () => es.close()
  }, [job?.id])

  // ── Always ready for a push: while nothing runs, listen for OBS; the stream starts the moment it arrives ──
  useEffect(() => {
    if (active) return
    const timer = setTimeout(() => {
      post('arm', options()).then((a: Armed & { busy?: boolean }) => setArmed(a.busy ? null : a)).catch(() => setArmed(null))
    }, 500)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, lines.join(','), mode, engine, spoken, sessionId])
  useEffect(() => {
    if (!armed || active) return
    const es = new EventSource(`/live/api/events?jobId=${encodeURIComponent(armed.jobId)}`)
    es.addEventListener('state', e => {
      const s: Summary = JSON.parse((e as MessageEvent).data)
      if (s.status === 'running' && !s.message) { setCues([]); setTerms([]); setJob(s); setArmed(null) }
    })
    return () => es.close()
  }, [armed?.jobId, active])

  // ── Downloads: poll while any is running ──
  // Tasks already finished when the view opened (their failures don't prompt again).
  const seenTasks = useRef<Set<string> | null>(null)
  const refreshTasks = useCallback(() => {
    fetch(`/live/api/downloads?conversationId=${encodeURIComponent(sessionId)}`).then(r => r.json()).then((list: Task[]) => {
      if (seenTasks.current === null) seenTasks.current = new Set(list.filter(x => x.status !== 'running').map(x => x.id))
      setTasks(list)
    }).catch(() => {})
  }, [sessionId])
  useEffect(() => { refreshTasks() }, [refreshTasks])
  useEffect(() => {
    if (!tasks.some(x => x.status === 'running')) return
    const id = setInterval(refreshTasks, 1000)
    return () => clearInterval(id)
  }, [tasks, refreshTasks])

  // ── Login prompts ──
  useEffect(() => {
    if (job?.status === 'error' && job.needsLogin) setLoginFor({ need: job.needsLogin, retry: () => void start(job.url, job.source) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status, job?.needsLogin?.site])
  const loginBrowser = login !== 'auto' && login !== 'none' ? login : browsers[0]?.id ?? 'chrome'
  const chooseLogin = (id: string) => { setLoginRaw(id); void post('settings', { cookies: id }).catch(() => {}) }

  // ── Actions ──
  /** Open a source: play and record only. Subtitles (which cost tokens) start from the player. */
  const start = async (target = input, forced?: Source) => {
    setError('')
    const c = forced ? { source: forced, url: target } : classify(target)
    if (!c) return
    // Another video while one is open: it gets its own conversation (this one keeps its video and chat).
    if (props.onNewVideo && job && job.source !== 'push' && job.url !== c.url && c.source !== 'push' && c.source !== 'device' && await props.onNewVideo(target)) return
    try {
      const j = await post('start', { ...options(), source: c.source, url: c.url })
      setCues([]); setTerms([]); setJob(j); setArmed(null)
    } catch (e) { setError((e as Error).message) }
  }
  useEffect(() => {
    if (!pending) return
    setInput(pending)
    void start(pending)
    onPendingDone?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending])
  const subs = job?.subs ?? { state: 'off' as const, at: 0 }
  // Live: the picture waits for its subtitles. Real-time waits for the first pass, polished for the
  // polished lines (or the first pass if polishing has stalled for 2.5 min); no delay never waits.
  const [noWait, setNoWait] = useState(false)
  // Subtitles on the picture or not. Hidden, the picture never waits for them; they are still recognised,
  // polished and kept for the transcript, notes and downloads. By default a Bilibili live room (Chinese, with
  // danmaku) opens with them hidden; YouTube and other live streams, and videos, with them shown. Switching
  // them is remembered for that video.
  const biliLive = !!job && job.source === 'url' && !job.vod && /^https?:\/\/live\.bilibili\.com\//i.test(job.url)
  const ccKey = job ? `dsh-live.cc.${job.id}` : ''
  const ccFor = () => { try { const v = ccKey && localStorage.getItem(ccKey); if (v) return v === '1' } catch {} return !biliLive }
  const [ccOn, setCcOn] = useState(ccFor)
  useEffect(() => { setCcOn(ccFor()) }, [job?.id, biliLive])
  const setCc = (on: boolean) => { setCcOn(on); try { if (ccKey) localStorage.setItem(ccKey, on ? '1' : '0') } catch {} }
  useEffect(() => { setNoWait(false) }, [mode, job?.id])
  const lastPolished = useMemo(() => cues.reduce((m, c) => (c.polished && c.end > m ? c.end : m), 0), [cues])
  useEffect(() => {
    const p = player.current
    if (!p) return
    const waiting = !!job && job.status === 'running' && !job.vod && mode !== 'live' && subs.state === 'running' && !noWait && ccOn
    // Real-time: where the lines are finished (recognition and translation included), not just where audio was read.
    const firstPass = subs.ready ?? subs.at
    const ready = mode === 'polished' ? Math.max(lastPolished, firstPass - 150) : firstPass
    const behind = Math.max(0, subs.at - firstPass)
    const text = t(mode === 'polished' ? 'hold.polished' : 'hold.realtime') + (mode !== 'polished' && behind >= 1 ? ` ${t('hold.behind').replace('{s}', behind.toFixed(1))}` : '')
    if (waiting && now > ready + 0.5) p.hold(text, () => setNoWait(true))
    // Go on once there is some room ahead, so playback does not stop and start every few seconds.
    else if (!waiting || ready > now + (mode === 'polished' ? 20 : 4)) p.hold(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, subs.at, subs.ready, subs.state, lastPolished, mode, noWait, job?.status, ccOn])
  // Name the conversation after its video once the title is known (once per video).
  useEffect(() => {
    if (!job?.title || !props.onTitle) return
    const key = `dsh-live.named.${sessionId}`
    try { if (localStorage.getItem(key) === job.id) return; localStorage.setItem(key, job.id) } catch {}
    props.onTitle(job.title)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, job?.title])
  // Live: is transcription keeping up with the recording? Only a gap that keeps growing counts (the stream itself
  // arrives in bursts, so the pace against the clock wobbles even when nothing is behind). `behindRec` is that gap.
  const rateLog = useRef<{ wall: number; gap: number }[]>([])
  const [behindRec, setBehindRec] = useState<number | null>(null)
  useEffect(() => {
    if (!job || job.vod || job.status !== 'running' || subs.state !== 'running' || job.recorded === undefined) { rateLog.current = []; setBehindRec(null); return }
    const log = rateLog.current
    const gap = Math.max(0, job.recorded - subs.at)
    log.push({ wall: Date.now(), gap })
    while (log.length > 2 && log[0]!.wall < Date.now() - 120_000) log.shift()
    const first = log[0]!
    setBehindRec(Date.now() - first.wall > 45_000 && gap > 20 && gap - first.gap > 8 ? gap : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subs.at, subs.state, job?.recorded, job?.status, job?.id])
  // Listening but nobody has spoken yet (music, an ad break, a countdown): say so instead of looking stuck.
  const emptyLines = subs.state === 'running' && cues.length === 0 && subs.at > 15 ? t('tr.listening').replace('{t}', CLOCK(subs.at)) : t('tr.empty')
  const startSubs = async (from?: number, withMode?: LiveMode) => {
    if (!job) return
    setError('')
    const p = providers.find(x => x.id === usableEngine())
    if (p && !p.ready) { setSettingsOpen(true); setError(t('set.key.needed').replace('{s}', engineName(p.id))); return }
    try { setJob(await post('subs', { ...options(), ...(withMode ? { mode: withMode } : {}), jobId: job.id, action: 'start', from })) } catch (e) { setError((e as Error).message) }
  }
  const pauseSubs = async () => { if (job) setJob(await post('subs', { jobId: job.id, action: 'pause' }).catch(() => job)) }
  /** Switching modes while a video is open takes effect right away: no delay stops transcribing, the others (re)start it. */
  // Another speech engine for this video: subtitles go on from where they are with it.
  const switchEngine = async (id: string) => {
    setEngine(id)
    if (!job || subs.state === 'off' || job.status === 'error') return
    try { setJob(await post('subs', { ...options(), provider: id, jobId: job.id, action: 'start' })) } catch (e) { setError((e as Error).message) }
  }
  const changeMode = (m: LiveMode) => {
    if (m === mode) return
    setMode(m)
    if (!job || job.status === 'error') return
    void startSubs(subs.state === 'off' ? now : undefined, m)
  }
  // New subtitle languages: from now on, and filled in for lines already there (no pause needed).
  const changeLines = async (next: string[]) => {
    const before = translationsOf(lines).join(','), after = translationsOf(next).join(',')
    setLines(next)
    if (job && subs.state !== 'off' && before !== after) {
      try { setJob(await post('targets', { jobId: job.id, tgtLangs: translationsOf(next) })) } catch {}
    }
  }
  const stop = async () => { if (job) await post('stop', { jobId: job.id }).catch(() => {}) }
  /** Leave this video: everything for it stops, the page is empty again (its files stay in the video folder). */
  const closeVideo = async () => {
    if (!job) return
    await post('close', { jobId: job.id }).catch(() => {})
    setJob(null); setCues([]); setTerms([]); setInput(''); setBench(null)
  }
  const onFile = async (file: File) => {
    setError(''); setUploading(0)
    try {
      const path = await upload(file, setUploading)
      setInput(path)
      await start(path, 'file')
    } catch (e) { setError((e as Error).message) } finally { setUploading(null) }
  }
  // Only failures that happen while this view is open ask for a login (not old ones on reopen).
  const failedTask = tasks.find(x => x.status === 'error' && x.needsLogin && !seenTasks.current?.has(x.id))
  useEffect(() => {
    if (!failedTask?.needsLogin) return
    const url = failedTask.url
    if (url) setLoginFor({ need: failedTask.needsLogin, retry: () => void post('download', { conversationId: sessionId, url, jobId: failedTask.dirId }).then(refreshTasks) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failedTask?.id])

  /** The video's own language (base code): no translation into it, and its line shows the original. */
  const spokenBase = job?.spoken ? (/^zh-(hant|tw|hk)/i.test(job.spoken) ? 'zh-Hant' : job.spoken.split('-')[0]) : undefined
  const translatable = langOptions.filter(([k]) => k !== spokenBase)
  const nameWithSpoken = (k: string) => (k === 'src' && spokenBase ? `${t('sub.source')} · ${langName(spokenBase)}` : langName(k))

  // ── The site's own subtitle tracks that are switched on ──
  const [siteCues, setSiteCues] = useState<Record<string, { start: number; end: number; text: string }[]>>({})
  const siteKeys = screenLines.filter(l => l.startsWith('site:') && job?.site?.some(s => s.key === l))
  useEffect(() => {
    if (!job) return
    for (const k of siteKeys) {
      if (siteCues[k]) continue
      fetch(`/live/api/site?jobId=${encodeURIComponent(job.id)}&key=${encodeURIComponent(k)}`).then(r => r.json())
        .then(list => setSiteCues(prev => ({ ...prev, [k]: Array.isArray(list) ? list : [] }))).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, siteKeys.join(',')])
  const shownSite = Object.fromEntries(siteKeys.map(k => [k, siteCues[k] ?? []]))
  const siteChips = (job?.site ?? []).map(s => {
    const name = siteName(job?.url ?? '') || t('dl.siteSubs')
    return { key: s.key, label: `${t(s.auto ? 'sub.siteAuto' : 'sub.site').replace('{site}', name)} · ${langLabel(s.lang.replace(/-orig$/, '').split('-')[0]!, ui, s.name ?? s.lang)}` }
  })

  const saveSnapshot = async (png: Blob, at: number) => {
    const r = await fetch(`/live/api/snapshot?jobId=${encodeURIComponent(job!.id)}&at=${at}`, { method: 'POST', body: png })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error ?? 'snapshot failed')
    return j
  }
  const rememberFrame = useCallback((dataUrl: string) => {
    if (job) frameStore.set({ dataUrl, jobId: job.id, conversationId: sessionId, title: job.title })
  }, [job?.id, job?.title, sessionId])
  const makeClip = (from: number, to: number) => post('clip', { jobId: job!.id, from, to, langs: ['src', ...translationsOf(lines)].filter(l => lines.includes(l)) })

  // ── Transcript ──
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    // A line can have only its translation (live interpretation sends the source with the next line): list it too.
    const rows = cues.filter(c => c.final && (c.src.trim() || Object.values(c.tr ?? {}).some(v => v?.trim())))
    return q ? rows.filter(c => c.src.toLowerCase().includes(q) || Object.values(c.tr ?? {}).some(v => v.toLowerCase().includes(q))) : rows
  }, [cues, query])
  // The playing line among those listed, so the list always has a row to follow.
  const activeId = useMemo(() => shown.filter(c => c.start <= now + 0.2).at(-1)?.id, [shown, now])
  // Follow the playing line inside the list only (scrollIntoView would also scroll the whole page),
  // and leave the list alone for a few seconds after the user scrolls it.
  const userScrolled = useRef(0)
  useEffect(() => {
    const box = linesBox.current
    if (!box || query || tab !== 'transcript' || Date.now() - userScrolled.current < 5000) return
    const el = box.querySelector<HTMLElement>('.active')
    if (!el) return
    const top = el.offsetTop - box.offsetTop, bottom = top + el.offsetHeight
    if (top < box.scrollTop || bottom > box.scrollTop + box.clientHeight) box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: 'smooth' })
  }, [activeId, query, tab])
  const lineText = (c: CueLike, k: string) => (k === 'src' || k === spokenBase ? (k === 'src' || !lines.includes('src') ? c.src : undefined) : k.startsWith('site:') ? undefined : c.tr?.[k] && c.tr[k]!.trim() !== c.src.trim() ? c.tr[k] : undefined)
  const copyAll = () => void navigator.clipboard.writeText(shown.map(c => `[${CLOCK(c.start)}] ${shownLines.map(k => lineText(c, k)).filter(Boolean).join('\n')}`).join('\n\n'))

  // Reading view: languages to show — the original plus translations (the video's own language counts as the original).
  const readable = ['src', ...translationsOf(lines).filter(l => l !== spokenBase)]
  const readLangs = (readPick.length ? readPick : readable).filter(l => readable.includes(l))
  const toggleRead = (k: string) => {
    const cur = readLangs
    const next = cur.includes(k) ? cur.filter(x => x !== k) : readable.filter(x => cur.includes(x) || x === k)
    if (next.length) setReadPick(next)
  }
  const speakerName = (sp?: string) => sp?.replace(/^Speaker\s*(\d+)$/i, (_, n) => t('tr.speaker').replace('{n}', n))
  // Lines join into running text. Lines saved without end punctuation (older versions stripped it) get a pause mark:
  // "，" between Chinese/Japanese/Korean lines and "。" at the end; Latin lines get ". " before a capital and "." at the end.
  const joinText = (parts: string[]) => {
    const wide = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/
    const ended = /[.!?;:,…。！？；：，、」』）)"'”’]$/
    const items = parts.map(p => p.trim().replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1，')).filter(Boolean)
    return items.reduce((acc, p, i) => {
      const last = i === items.length - 1
      const cjk = wide.test(p.slice(-1))
      const piece = ended.test(p) ? p : cjk ? p + (last ? '。' : '，') : last && /[A-Za-z0-9]$/.test(p) ? `${p}.` : p
      if (!acc) return piece
      if (wide.test(acc.slice(-1)) && wide.test(piece[0]!)) return acc + piece
      const sep = !ended.test(acc) && /^[A-Z]/.test(piece) ? '. ' : ' '
      return acc + sep + piece
    }, '')
  }
  // A speaker's turn is one block, its sentences one per line (without speakers: blocks end where a sentence ends, after a pause or when long).
  const paragraphs = useMemo(() => {
    const out: { speaker?: string; start: number; cues: CueLike[]; texts: Record<string, string> }[] = []
    let cur: CueLike[] = []
    const flush = () => {
      if (!cur.length) return
      const texts: Record<string, string> = { src: joinText(cur.map(c => c.src)) }
      for (const l of readable) if (l !== 'src') { const x = joinText(cur.map(c => c.tr?.[l]).filter((v): v is string => !!v)); if (x && x !== texts.src) texts[l] = x }
      out.push({ speaker: cur[0]!.speaker, start: cur[0]!.start, cues: cur, texts })
      cur = []
    }
    for (const c of cues.filter(x => x.final && x.src)) {
      if (breakBefore(cur, c)) flush()
      cur.push(c)
    }
    flush()
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cues, readable.join(',')])
  // Stretches with no speech (a film, music) sit between the paragraphs, in their place.
  const interludes = job?.interludes ?? []
  const readItems = useMemo(() => [...paragraphs.map(p => ({ at: p.start, p })), ...interludes.map(g => ({ at: g.from, g }))].sort((a, b) => a.at - b.at),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [paragraphs, JSON.stringify(interludes)])
  /** Reading view as plain text (speaker and time, then each chosen language), for pasting anywhere. */
  const copyRead = () => void navigator.clipboard.writeText(readItems.map(x => 'g' in x && x.g ? interludeLine(x.g) : 'p' in x && x.p ? [
    `${x.p.speaker ? `${speakerName(x.p.speaker)} · ` : ''}${CLOCK(x.p.start)}`,
    ...readLangs.filter(l => x.p!.texts[l]).map(l => sentencesOf(x.p!.cues.map(c => ({ start: c.start, text: (l === 'src' ? c.src : c.tr?.[l] ?? '').trim() })).filter(y => y.text)).map(y => y.text).join('\n')),
  ].join('\n') : '').join('\n\n'))
  const [copied, setCopied] = useState(false)
  const copyNow = (fn: () => void) => { fn(); setCopied(true); setTimeout(() => setCopied(false), 1500) }
  const downloadMd = () => {
    const md = [`# ${job?.title ?? 'Transcript'}`, '', ...readItems.flatMap(x => 'g' in x && x.g ? [`*${interludeLine(x.g)}*`, ''] : 'p' in x && x.p ? [
      `**${x.p.speaker ? `${speakerName(x.p.speaker)} · ` : ''}${CLOCK(x.p.start)}**`, '',
      ...readLangs.filter(l => x.p!.texts[l]).flatMap((l, i) => [sentencesOf(x.p!.cues.map(c => ({ start: c.start, text: (l === 'src' ? c.src : c.tr?.[l] ?? '').trim() })).filter(y => y.text))
        .map(y => (i === 0 ? y.text : `> ${y.text}`)).join('  \n'), '']),
    ] : [])].join('\n')
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }))
    a.download = `${(job?.title ?? 'transcript').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)}.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  }

  // ── Status line ──
  const subsAt = cues.filter(c => c.final).at(-1)?.end ?? 0
  const statusText = !job ? '' :
    job.status === 'resolving' ? (job.loginBrowser ? t('st.login').replace('{b}', browsers.find(b => b.id === job.loginBrowser)?.label ?? job.loginBrowser) : t('st.resolving')) :
    job.status === 'running' ? (job.reconnecting ? t('st.reconnecting') : job.message ? t('st.waitPush') : job.vod ? t('st.loading') : t('st.live')) :
    job.status === 'stopped' && job.vod ? t('st.ready') :
    t(`st.${job.status}` as LiveKey)
  const statusDetail = job?.status === 'running' && !job.message && !job.vod ? CLOCK(Math.max(0, (tick - job.startedAt) / 1000)) : ''

  const missing = deps.filter(d => !d.ok && (d.name === 'ffmpeg' || d.name === 'yt-dlp'))
  const needsModel = !hasTranslator && shownLines.some(l => l !== 'src')

  // A failure that recorded nothing (a blocked camera, a dead link) stays on the start page with its message.
  const hasMain = !!job && !(job.status === 'error' && !job.files.some(f => /\.(mp4|m4a|srt|vtt)$/.test(f)))
  // Live: the push-out follows a subtitle mode. No delay = near the live edge; in step = where finished lines
  // reach; polished = where polished lines reach (or the first pass, when polishing has fallen far behind).
  const liveEdge = job?.recorded ?? now
  const pushFrom = (m: LiveMode) => {
    const firstPass = subs.ready ?? subs.at
    const at = m === 'live' ? liveEdge - 2 : m === 'realtime' ? firstPass : Math.max(lastPolished, firstPass - 150)
    return Math.max(0, Math.min(at, liveEdge))
  }
  const pushTiming = job && !job.vod && job.status === 'running'
    ? { mode, onMode: changeMode, fromFor: pushFrom, behindFor: (m: LiveMode) => liveEdge - pushFrom(m) }
    : undefined
  // Back on the start page after a failure: show the source it was opened with, ready to retry.
  useEffect(() => {
    if (job && !hasMain) setSrcTabRaw(job.source === 'device' ? 'camera' : job.source === 'push' ? 'push' : job.source === 'file' ? 'file' : 'link')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, hasMain])
  // Camera: remembered choices that are gone (unplugged) fall back to the first one.
  const cams = (devices ?? []).filter(d => d.kind !== 'mic'), mics = (devices ?? []).filter(d => d.kind === 'mic')
  const camV = camVideo === 'none' || cams.some(d => d.id === camVideo) ? camVideo : (cams.find(d => d.preferred)?.id ?? cams.find(d => d.kind === 'camera')?.id ?? 'none')
  const camA = mics.some(d => d.id === camAudio) ? camAudio : (mics.find(d => d.preferred)?.id ?? mics[0]?.id ?? '')
  const videoOptions = [
    ...cams.map(d => ({ value: d.id, label: d.kind === 'screen' ? t('dev.screen').replace('{n}', String(Number(/\d+/.exec(d.name)?.[0] ?? 0) + 1)) : d.name, group: t(d.kind === 'screen' ? 'dev.screens' : 'dev.cameras') })),
    { value: 'none', label: t('dev.noVideo'), group: t('dev.other') },
  ]
  const startDevice = async () => {
    if (!camA) return
    const title = camV === 'none' ? (mics.find(d => d.id === camA)?.name ?? '') : (videoOptions.find(o => o.value === camV)?.label ?? '')
    // The app needs the system's permission first: ask (the system dialog), or say where to switch it on.
    const kinds: AccessKind[] = ['microphone', ...(cams.find(d => d.id === camV)?.kind === 'camera' ? ['camera' as const] : [])]
    setAccessIssue(null)
    try {
      let st = await (await fetch('/live/api/access')).json() as Record<string, string>
      for (const k of kinds) {
        if (st[k] !== 'not-determined') continue
        setAsking(true)
        st = { ...st, [k]: (await post('access', { kind: k, action: 'ask' })).state }
      }
      setAsking(false)
      const blocked = kinds.filter(k => st[k] === 'denied' || st[k] === 'restricted')
      if (blocked.length) { setAccessIssue(blocked); return }
    } catch { setAsking(false) }
    void start(JSON.stringify({ video: camV === 'none' ? undefined : camV, audio: camA, title }), 'device')
  }
  const openPrivacy = (kind: AccessKind) => void post('access', { kind, action: 'settings' }).catch(() => {})
  // A device job that got nothing: the screen (Screen Recording) or the camera / microphone.
  const blockedKind = (): AccessKind => { try { const c = JSON.parse(job?.url ?? '{}'); return cams.find(d => d.id === c.video)?.kind === 'screen' ? 'screen' : 'camera' } catch { return 'camera' } }
  // A past video from the list: in its own conversation when that still exists, else here.
  // Opening one shows its recording, with its subtitles and notes; a live stream is only joined again (a new recording)
  // when asked for with the row's button.
  const openPast = async (v: PastVideo, goLive = false) => {
    setError('')
    if (goLive && v.live && v.source === 'url' && v.url && !v.running && !v.work) {
      if (v.conversationId !== sessionId && props.onOpenVideo && await props.onOpenVideo(v.conversationId, v.id, v.url)) return
      void start(v.url, 'url')
      return
    }
    try {
      if (v.conversationId !== sessionId && props.onOpenVideo && await props.onOpenVideo(v.conversationId, v.id)) return
      const j = await post('reopen', { jobId: v.id, conversationId: sessionId })
      setCues(j.cues ?? []); setTerms(j.terms ?? []); setJob(j); setArmed(null)
    } catch (e) { setError((e as Error).message) }
  }
  const emptyBox = () => (
    <div className="dshl-drop">
      <h2>{t('empty.title')}</h2>
      <div className="dshl-bar center">{sourceBar}</div>
      <p>{srcTab === 'camera' && devices && !mics.length ? t('src.cam.none') : t(srcTab === 'file' ? 'src.file.body' : srcTab === 'camera' ? 'src.cam.body' : srcTab === 'push' ? 'src.push.body' : 'empty.body')}</p>
      {pageMode && <History t={t} ui={ui} onOpen={(v, replay) => void openPast(v, replay)} />}
      {srcTab === 'push' && armed?.rtmp && (
        <div className="dshl-pushinfo">
          <dl>
            <CopyRow label={t('push.server')} value={armed.rtmp} copy={t('push.copy')} copied={t('push.copied')} />
            {armed.key && <KeyRow value={armed.key} t={t} onChanged={() => void post('arm', options()).then((a: Armed & { busy?: boolean }) => setArmed(a.busy ? null : a)).catch(() => {})} />}
          </dl>
        </div>
      )}
    </div>
  )

  const trSeg = (
    <div className="dshl-seg">
      <button className={trMode === 'lines' ? 'on' : ''} onClick={() => setTrMode('lines')}>{t('tr.mode.lines')}</button>
      <button className={trMode === 'read' ? 'on' : ''} onClick={() => setTrMode('read')}>{t('tr.mode.read')}</button>
    </div>
  )
  const trSearch = <label className="dshl-field small block"><Icon.search /><input type="text" value={query} placeholder={t('tr.search')} onChange={e => setQuery(e.target.value)} /></label>
  const copyButton = (
    <button className="dshl-btn small quiet" title={t('tr.copy')} onClick={() => copyNow(trMode === 'lines' ? copyAll : copyRead)}>
      <Icon.copy /> {copied ? t('tr.copied') : t('tr.copyShort')}
    </button>
  )
  const trAction = trMode === 'lines' ? copyButton : (
    <>
      {copyButton}
      <button className="dshl-btn small quiet" onClick={() => downloadMd()}><Icon.download /> {t('tr.md')}</button>
    </>
  )
  /** On the video page the tools share the tab row, leaving the height to the lines. */
  const inline = pageMode && tab === 'transcript' && !!job
  // Companion plugins' tabs and player menus, and what they see of this video.
  const extPanels = useSyncExternalStore(vidiUi.panels.subscribe, vidiUi.panels.get)
  const extMenus = useSyncExternalStore(vidiUi.playerMenus.subscribe, vidiUi.playerMenus.get)
  const extBenches = useSyncExternalStore(vidiUi.benches.subscribe, vidiUi.benches.get)
  const activeBench = pageMode && job ? extBenches.find(b => b.id === bench) : undefined
  const view: VidiView | undefined = job ? { job, cues, sessionId, now, seek: s => player.current?.seek(s), style: subStyle, lines: shownLines, ui, bench: activeBench?.id ?? null, openBench: setBench } : undefined
  /** Subtitle lines and glossary: under the player on the video page, beside it in a conversation. */
  // The user's own line breaks: join a line with the next, or cut one where they point.
  const [splitting, setSplitting] = useState<{ id: number; key: string } | null>(null)
  const lineKey = (k: string) => (k === 'src' || k === spokenBase ? 'src' : k)
  const mergeLine = async (id: number) => { try { await post('lines', { jobId: job!.id, action: 'merge', id }) } catch (e) { setError((e as Error).message) } }
  const splitLine = async (id: number, key: string, at: number) => {
    setSplitting(null)
    if (at <= 0) return
    try { await post('lines', { jobId: job!.id, action: 'split', id, key, at }) } catch (e) { setError((e as Error).message) }
  }
  const transcriptBox = (
    <>
      <div className="dshl-sidetabs" role="tablist">
        {(['transcript', 'glossary', 'proof'] as Tab[]).map(k => (
          <button key={k} role="tab" className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{t(`tab.${k}` as LiveKey)}</button>
        ))}
        {job && extPanels.map(p => (
          <button key={p.id} role="tab" className={tab === p.id ? 'on' : ''} onClick={() => setTab(p.id)}>{p.label(ui)}</button>
        ))}
        {inline && <div className="dshl-tools inline">{trMode === 'lines' && trSearch}{trSeg}{trAction}</div>}
      </div>
      {!job && <div className="dshl-panel dshl-muted">{t('tr.empty')}</div>}

      {tab === 'transcript' && job && (
        <div className="dshl-panel">
          {!pageMode && <div className="dshl-tools">{trSeg}<span className="grow" />{trAction}</div>}
          {trMode === 'lines' ? (
            !pageMode && trSearch
          ) : readable.length > 1 && (
            <div className="dshl-checks2" role="group">
              {readable.map(k => (
                <button key={k} className={readLangs.includes(k) ? 'on' : ''} aria-pressed={readLangs.includes(k)} onClick={() => toggleRead(k)}>
                  <i aria-hidden="true" />{k === 'src' ? nameWithSpoken('src') : langName(k)}
                </button>
              ))}
            </div>
          )}
          {trMode === 'lines' ? (
            <div className="dshl-lines" ref={linesBox} onWheel={() => { userScrolled.current = Date.now() }} onTouchMove={() => { userScrolled.current = Date.now() }}>
              {shown.length === 0 && <div className="dshl-muted pad">{emptyLines}</div>}
              {shown.map((c, idx) => splitting?.id === c.id ? (
                // Pick where the line breaks: every gap between characters is a place to cut.
                <div className="dshl-line splitting" key={c.id}>
                  <span className="ts">{CLOCK(c.start)}</span>
                  <span className="txt">
                    <span className="main cutline">{Array.from((splitting.key === 'src' ? c.src : c.tr?.[splitting.key]) ?? '').map((ch, i) => (
                      <span key={i} className="ch" onClick={() => void splitLine(c.id, splitting.key, i)}>{ch}</span>
                    ))}</span>
                    <span className="hint">{t('lines.splitHint')} <button className="dshl-link" onClick={() => setSplitting(null)}>{t('player.cancel')}</button></span>
                  </span>
                  <span />
                </div>
              ) : (
                <div role="button" tabIndex={0} className={`dshl-line ${c.id === activeId ? 'active' : ''} ${c.polished ? 'ok' : 'raw'}`} key={c.id} onClick={() => player.current?.seek(c.start)}
                  onKeyDown={e => { if (e.key === 'Enter') player.current?.seek(c.start) }}
                  title={c.polished ? t('tr.polished') : t('tr.raw')}>
                  <span className="ts">{CLOCK(c.start)}</span>
                  <span className="txt">
                    {/* The first text there is reads as the main one (a line with only its translation yet shows that). */}
                    {shownLines.map(k => [k, lineText(c, k)] as const).filter(([, v]) => v).map(([k, v], i) => <span className={i === 0 ? 'main' : 'sub'} key={k}>{v}</span>)}
                  </span>
                  <span className="mark" aria-hidden="true">{c.polished && <Icon.check />}</span>
                  {c.final && (
                    <span className="tools" onClick={e => e.stopPropagation()}>
                      {idx < shown.length - 1 && shown[idx + 1]?.final && <button className="ghost" data-tip={t('lines.merge')} aria-label={t('lines.merge')} onClick={() => void mergeLine(c.id)}><Icon.merge /><span>{t('lines.mergeShort')}</span></button>}
                      {(() => {
                        // Cut in the first line shown with text (the original when no translation is there).
                        const k = shownLines.find(x => (lineText(c, x) ?? '').length > 1) ?? 'src'
                        return Array.from(lineText(c, k) ?? c.src).length > 1 && <button className="ghost" data-tip={t('lines.split')} aria-label={t('lines.split')} onClick={() => setSplitting({ id: c.id, key: lineKey(k) })}><Icon.scissors /><span>{t('lines.splitShort')}</span></button>
                      })()}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="dshl-read">
              {paragraphs.length === 0 && <div className="dshl-muted pad">{emptyLines}</div>}
              {paragraphs.some(p => p.speaker) && <p className="dshl-muted small">{t('tr.speakers.tip')}</p>}
              {readItems.map((x, i) => 'g' in x && x.g ? (
                <section key={`g${i}`} className="dshl-interlude">
                  <button className="ts" onClick={() => player.current?.seek(x.g!.from)}>{interludeLine(x.g)}</button>
                </section>
              ) : 'p' in x && x.p ? ((p) => (
                <section key={i} className={p.cues.some(c => c.id === activeId) ? 'active' : ''}>
                  <header>
                    {p.speaker && <b>{speakerName(p.speaker)}</b>}
                    <button className="ts" onClick={() => player.current?.seek(p.start)}>{CLOCK(p.start)}</button>
                  </header>
                  {readLangs.filter(l => p.texts[l]).map((l, k) => (
                    <div key={l} className={`dshl-sents ${k === 0 ? 'dshl-src' : 'dshl-tr'}`}>
                      {sentencesOf(p.cues.map(c => ({ start: c.start, text: (l === 'src' ? c.src : c.tr?.[l] ?? '').trim() })).filter(x => x.text))
                        .map((x, i) => <p key={i} className={k === 0 ? 'dshl-src' : 'dshl-tr'}>{x.text}</p>)}
                    </div>
                  ))}
                </section>
              ))(x.p) : null)}
            </div>
          )}
        </div>
      )}

      {job && view && extPanels.filter(p => p.id === tab).map(p => <div key={p.id} className="dshl-panel dshl-ext"><Guard name={`tab ${p.id}`} message={t('ext.failed')}>{p.render(view)}</Guard></div>)}
      {tab === 'proof' && job && <Guard name="proofread" message={t('ext.failed')}><ProofreadPanel jobId={job.id} hasKey={!!providers.find(p => p.vendor === 'gemini')?.ready} seek={s => player.current?.seek(s)} openSettings={() => setSettingsOpen(true)} t={t} /></Guard>}
      {tab === 'glossary' && job && <Guard name="glossary" message={t('ext.failed')}><GlossaryPanel jobId={job.id} terms={terms} targets={job.tgtLangs} langName={langName} t={t} onTerms={setTerms} /></Guard>}
    </>
  )

  // Live notes under the player: no site subtitles in no-delay mode; subtitles behind the picture; transcription slower than the stream.
  const live = !!job && job.status === 'running' && !job.vod
  const slow = live && behindRec !== null
  const liveNote = siteOnly && job && job.status !== 'resolving' && !(job.site?.length) ? (
    <div className="dshl-lag"><span>{t('site.none')}</span><button className="dshl-link" onClick={() => changeMode('polished')}>{t('site.switch')}</button></div>
  ) : slow ? (
    <div className="dshl-lag warn"><span>{t('lag.slow').replace('{s}', String(Math.round(behindRec!)))}</span></div>
  ) : null

  // Where the video comes from and how: in the middle of the empty page, in the top bar once a video is open.
  const sourceBar = (
    <>
      <Pick className="srcpick" value={srcTab} onChange={v => setSrcTab(v as SourceTab)} title={t('src.tip')}
        options={(['link', 'file', 'camera', 'push'] as const).map(k => ({ value: k, label: t(`src.${k}` as LiveKey) }))} />
      <input ref={fileInput} type="file" accept="video/*,audio/*,.mkv,.ts,.flv" hidden
        onChange={e => { const f = e.target.files?.[0]; if (f) void onFile(f); e.target.value = '' }} />
      {(srcTab === 'link' || srcTab === 'file') && <>
        <label className="dshl-field">
          <input type="text" value={input} placeholder={t(srcTab === 'file' ? 'src.file.placeholder' : 'in.placeholder')} onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void start() }} />
          {srcTab === 'file' && <button className="ghost" title={t('in.file.tip')} onClick={() => fileInput.current?.click()}>
            {uploading !== null ? <span className="pct">{t('in.uploading').replace('{p}', String(uploading))}</span> : <Icon.folder />}
          </button>}
        </label>
        <button className="dshl-btn primary" onClick={() => start()} disabled={!classify(input)}>{t('in.open')}</button>
      </>}
      {srcTab === 'camera' && <>
        <div className="dshl-devbar">
          {devices === null ? <span className="dshl-muted">{t('src.cam.loading')}</span> : mics.length ? <>
            <Pick value={camV} options={videoOptions} onChange={setCamVideo} title={t('dev.video')} />
            <Pick value={camA} options={mics.map(d => ({ value: d.id, label: d.name }))} onChange={setCamAudio} title={t('dev.audio')} />
          </> : <span className="dshl-muted">{t('src.cam.none')}</span>}
        </div>
        <button className="dshl-btn primary" onClick={() => void startDevice()} disabled={!camA || asking}>{asking ? t('dev.asking') : t('dev.start')}</button>
      </>}
      {srcTab === 'push' && (
        <div className="dshl-field static" title={t('src.push.body')}>
          <span>{t(armed?.rtmp ? 'src.push.bar' : active ? 'src.push.busy' : 'src.push.wait')}</span>
        </div>
      )}
      <Settings engine={chosenEngine()} onEngine={setEngine}
        login={login} onLogin={chooseLogin} browsers={browsers} providers={providers} shared={keysShared} name={engineName}
        onKey={(id, k) => { setProviders(ps => ps.map(p => p.id === id ? { ...p, key: k, ready: k.set } : p)); if (k.set) setError('') }}
        open={settingsOpen} onOpen={setSettingsOpen} update={update} onCheckUpdate={checkUpdate} t={t} />
    </>
  )

  return (
    <div className={`dshl ${theater && !activeBench ? 'theater' : ''} ${pageMode ? 'page' : ''} ${activeBench ? 'bench' : ''} ${pageMode && !sideOpen && !activeBench ? 'noside' : ''}`}
      style={pageMode ? { ['--side-w' as string]: `${sideW}px` } : undefined} data-dsh-own-drop="dsh-vidi"
      // Files dropped here belong to this view: keep them away from the chat composer's page-wide drop handler.
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) e.stopPropagation() }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.stopPropagation(); e.preventDefault(); if (!active) setDragging(true) } }}
      onDragLeave={e => { e.stopPropagation(); if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={e => { if (!e.dataTransfer.types.includes('Files')) return; e.preventDefault(); e.stopPropagation(); setDragging(false); const f = e.dataTransfer.files[0]; if (f && !active) void onFile(f) }}>

      {(hasMain || onClose) && (
        <header className="dshl-top">
          <div className="dshl-bar">
            {onClose && <button className="dshl-btn icon back" onClick={onClose} title={t('page.back')}><Icon.arrow /></button>}
            {hasMain && sourceBar}
            {pageMode && hasMain && <button className={`dshl-ctl icon ${sideOpen ? 'on' : ''}`} title={t(sideOpen ? 'side.hide' : 'side.show')} aria-pressed={sideOpen} onClick={() => setSideOpen(!sideOpen)}><Icon.sidePanel /></button>}
          </div>
        </header>
      )}

      {missing.length > 0 && <SetupNote missing={missing} t={t} onDone={loadDeps} />}
      {needsModel && <div className="dshl-note">{t('note.noModel')}</div>}
      {accessIssue && (
        <div className="dshl-note warn"><span>{t('dev.denied').replace('{d}', accessIssue.map(k => t(`dev.k.${k}` as LiveKey)).join(t('dev.and')))}</span>
          <button className="dshl-link" onClick={() => openPrivacy(accessIssue[0]!)}>{t('dev.openSettings')}</button>
          <button className="dshl-link" onClick={() => void startDevice()}>{t('st.retry')}</button></div>
      )}
      {!accessIssue && (error || job?.status === 'error') && (
        <div className="dshl-note warn"><span>{error || (job?.message === 'device-blocked' ? t('dev.blocked') : job?.message === 'device-stalled' ? t('dev.stalled') : job?.message === 'restored' ? t('st.failedEarlier') : /^tool not found: /.test(job?.message ?? '') ? t('st.noTool').replace('{t}', job!.message!.slice(16)) : job?.message)}</span>
          {job?.message === 'device-blocked' && <button className="dshl-link" onClick={() => openPrivacy(blockedKind())}>{t('dev.openSettings')}</button>}
          {job && !active && <button className="dshl-link" onClick={() => start(job.url, job.source)}>{t('st.retry')}</button>}</div>
      )}

      {!hasMain ? (
        <section className="dshl-empty">{emptyBox()}</section>
      ) : (
        <main className="dshl-main" ref={mainRef}>
          <div className="dshl-col">
            {!hasMain || !job ? emptyBox() : <>
            <Player ref={player}
              src={job.status === 'resolving' || job.status === 'error' ? null : `/live/media/${encodeURIComponent(job.id)}/${job.hls ?? 'hls'}/index.m3u8`}
              quality={job.source === 'url' && job.heights?.length ? { heights: job.heights.filter(h => h <= 2160), current: job.height ?? 720, onChange: h => void post('quality', { jobId: job.id, height: h }).then(setJob).catch(() => {}) } : undefined}
              // A file on this computer is opened to be transcribed: it does not start playing (or sound) by itself.
              autoPlay={job.source !== 'file'}
              live={job.status === 'running'} vod={job.vod} duration={job.duration} subsAt={subs.state === 'off' ? undefined : subs.at}
              waitingText={job.status === 'resolving' ? statusText : t('player.waiting')}
              preview={job.preview && job.status === 'running' ? `/live/api/preview?jobId=${encodeURIComponent(job.id)}` : undefined}
              cues={cues} trail={mode === 'live' && !job.vod} siteCues={shownSite} spoken={spokenBase} style={subStyle} cc={ccOn} onCc={setCc}
              delay={job.vod ? delay : mode === 'live' || !ccOn ? 3 : mode === 'polished' ? Math.max(delay, 75) : delay} onDelay={setDelay} showDelay={job.status === 'running' && !job.vod}
              onSnapshot={saveSnapshot} onClip={makeClip} onThumb={rememberFrame}
              theater={theater} onTheater={() => setTheater(v => !v)} onTime={setNow} t={t}
              action={subs.state === 'off'
                ? <SubsStarter lines={lines} onLines={l => void changeLines(l)} spoken={spokenBase} langName={nameWithSpoken} options={translatable} siteChips={siteChips}
                    onStart={() => startSubs(now)} t={t} />
                : <SubsButton state={subs.state} at={subs.at} duration={job.vod ? job.duration : undefined} onStart={() => startSubs(now)} onPause={pauseSubs} onResume={() => startSubs()} t={t} />}
              menus={[
                {
                  id: 'cc', icon: <Icon.cc />, title: t('menu.cc'),
                  label: `${t('player.cc')} · ${lines.filter(l => !l.startsWith('site:') || siteChips.some(c => c.key === l)).map(k => siteChips.find(c => c.key === k)?.label ?? langName(k)).join(' · ')}`,
                  content: (
                    <>
                      <SubtitleMenu lines={lines} onLines={l => void changeLines(l)} options={translatable} site={siteChips} name={nameWithSpoken}
                        style={subStyle} onStyle={setSubStyle} spoken={{ value: spoken, options: langOptions, onChange: setSpoken }} t={t} />
                    </>
                  ),
                },
                {
                  id: 'dub', icon: <Icon.voice />, title: t('menu.dub'),
                  label: dub?.on ? `${t('dub.title')} · ${langName(dub.lang)}` : undefined, on: !!dub?.on,
                  content: <DubMenu jobId={job.id} view={dub} langs={dubLangs} voices={voices} onMake={makeVoice} at={now} t={t} />,
                },
                {
                  // How subtitles are made for this video: the mode (live streams) and the speech engine.
                  id: 'how', icon: <Icon.timer />, title: t('how.title'),
                  label: [!job.vod ? t(`mode.${mode}` as LiveKey) : '', engineName(usableEngine())].filter(Boolean).join(' · '),
                  content: (
                    <div className="dshl-modemenu">
                      {!job.vod && <>
                        <div className="mh">{t('set.mode')}</div>
                        {(['live', 'realtime', 'polished'] as const).map(m => (
                          <button key={m} className={`mm ${mode === m ? 'on' : ''}`} onClick={() => changeMode(m)}>
                            <span className="n">{t(`mode.${m}` as LiveKey)}{mode === m && <Icon.check />}</span>
                            <span className="d">{t(`mode.${m}.tip` as LiveKey)}</span>
                          </button>
                        ))}
                      </>}
                      <div className="mh">{t('set.engine')}</div>
                      <Pick value={usableEngine()} onChange={id => void switchEngine(id)}
                        options={providers.filter(p => p.ready).map(p => ({ value: p.id, label: engineName(p.id), hint: p.model }))} />
                      <p className="mt">{t('how.more')}</p>
                    </div>
                  ),
                },
                {
                  id: 'restream', icon: <Icon.push />, title: t('menu.restream'),
                  label: job.restream?.running ? t('rs.live') : undefined, on: !!job.restream?.running,
                  content: <RestreamPanel jobId={job.id} status={job.restream} now={now} style={subStyle} timing={pushTiming} t={t} />,
                },
                ...extMenus.map(m => ({ id: `ext:${m.id}`, icon: m.icon, title: m.title(ui), content: view ? <Guard name={`menu ${m.id}`} message={t('ext.failed')}>{m.render(view, () => player.current?.closeMenu())}</Guard> : null })),
                {
                  id: 'download', icon: <Icon.download />, title: t('menu.download'), content: (
                    <DownloadPanel job={job} lines={shownLines} tasks={tasks.filter(x => x.dirId === job.id)} sessionId={sessionId}
                      onTask={refreshTasks} langName={langName} siteChips={siteChips} t={t} />
                  ),
                },
              ]} />
            <div className="dshl-done">
              <span className={`dshl-pill ${job.status === 'running' && !job.message && !job.vod ? 'live' : ''}`}>
                {job.status === 'running' && !job.message && !job.vod && <i className="dshl-dot" />}{statusText}
              </span>
              {statusDetail && <span className="dshl-time">{statusDetail}</span>}
              {job.danmaku && (
                <span className={`dshl-pill ${job.danmaku.state === 'error' || job.danmaku.state === 'retrying' ? 'warn' : ''}`}
                  title={job.danmaku.error ?? (job.danmaku.login ? t('dm.login') : t('dm.guest'))}>
                  {t('dm.count').replace('{n}', job.danmaku.count.toLocaleString())}
                  {(job.danmaku.state === 'retrying' || job.danmaku.state === 'connecting') && ` · ${t('dm.connecting')}`}
                </span>
              )}
              <span className="dshl-title" title={job.title || job.url}>{job.title || (job.source === 'push' ? '' : job.url)}</span>
              <UsagePill usage={job.usage} t={t} ui={ui} />
              {job.status === 'running' && !job.vod && <button className="dshl-btn small" onClick={stop}>{t('in.stop')}</button>}
              <button className="dshl-btn small icon quiet" title={t('in.close')} aria-label={t('in.close')} onClick={() => void closeVideo()}><Icon.close /></button>
            </div>
            {liveNote}
            {pageMode && <section className="dshl-under">{transcriptBox}</section>}
            </>}
          </div>

          <aside className="dshl-side">
            {pageMode && !activeBench && <div className="dshl-resize" onPointerDown={dragSide} title={t('side.resize')} />}
            {activeBench && view ? <div className="dshl-benchbox"><Guard key={activeBench.id} name={`workbench ${activeBench.id}`} message={t('ext.failed')} onClose={() => setBench(null)} closeLabel={t('ext.close')}>{activeBench.render(view)}</Guard></div> : pageMode ? <ChatPanel face={chatFace} source={chatSource} now={now} lines={shownLines.map(langName)} hasVideo={!!job} jobsDir={jobsDir} t={t} /> : transcriptBox}
          </aside>
        </main>
      )}

      {dragging && <div className="dshl-dropzone"><div>{t('in.drop')}</div></div>}
      {makingVoice && voices && (
        <VoiceMaker jobId={job?.id} at={now} voices={voices} t={t} onClose={() => setMakingVoice(false)}
          onDone={id => {
            setMakingVoice(false)
            void reloadVoices()
            if (job) void post('dub', { jobId: job.id, voice: id, on: true, at: now }).catch(e => setError((e as Error).message))
          }} />
      )}
      {loginFor && (
        <LoginDialog site={loginFor.need.site} browser={loginBrowser} browsers={browsers} onBrowser={chooseLogin} t={t}
          onClose={() => setLoginFor(null)} onRetry={() => { const r = loginFor.retry; setLoginFor(null); r() }} />
      )}
    </div>
  )
}

function SubsButton(props: { state: 'off' | 'running' | 'paused' | 'done'; at: number; duration?: number; onStart: () => void; onPause: () => void; onResume: () => void; t: (k: LiveKey) => string }) {
  const { state, at, duration, onStart, onPause, onResume, t } = props
  const pct = duration ? Math.min(100, Math.round((at / duration) * 100)) : undefined
  // Done: nothing to show here; the subtitle button next to it names the languages.
  if (state === 'done') return null
  // Running: progress fills the pill; on hover it says what a click does.
  if (state === 'running') return (
    <button className="dshl-subsbtn running" onClick={onPause} title={t('subs.pause.tip').replace('{t}', CLOCK(at))}
      style={{ ['--p' as string]: `${pct ?? 0}%` }}>
      <i className="dshl-dot" /><span className="pz"><Icon.pause /></span>
      <span className="now">{pct !== undefined ? t('subs.progress').replace('{p}', String(pct)) : t('subs.progressLive').replace('{t}', CLOCK(at))}</span>
      <span className="short">{pct !== undefined ? `${pct}%` : CLOCK(at)}</span>
      <span className="act">{t('subs.pause')}</span>
    </button>
  )
  if (state === 'paused') return (
    <button className="dshl-subsbtn" onClick={onResume} title={t('subs.resume.tip').replace('{t}', CLOCK(at))}>
      <span className="pz on"><Icon.play /></span>{t('subs.resume')}{pct !== undefined ? ` · ${pct}%` : ''}
    </button>
  )
  return <button className="dshl-subsbtn" onClick={onStart} title={t('subs.start.tip')}>{t('subs.start')}</button>
}

/** "Generate subtitles": first choose which (single, bilingual, original only, more), then start. */
function SubsStarter(props: {
  lines: string[]; onLines: (l: string[]) => void; spoken?: string; langName: (k: string) => string
  options: [string, string][]; siteChips: { key: string; label: string }[]; onStart: () => void; t: (k: LiveKey) => string
}) {
  const { lines, onLines, spoken, langName, options, siteChips, onStart, t } = props
  const [open, setOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const toggle = () => {
    // On a small player the chooser opens as a sheet from the bottom of the screen, like the player's menus.
    setSheet(window.innerWidth < 700 && !document.fullscreenElement)
    setOpen(v => !v)
  }
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !pop.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.dshl-options')) setOpen(false) }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const me = browserLang()
  const same = !!spoken && spoken === me
  const own = lines.filter(l => !l.startsWith('site:'))
  const presets: string[][] = same ? [['src']] : [[me, 'src'], [me], ['src']]
  const eq = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
  const isPreset = presets.some(p => eq(own, p))
  const wrap = (el: React.ReactElement) => sheet ? createPortal(<div className="dshl-sheetwrap">{el}</div>, document.body) : el
  return (
    <span className="dshl-starter" ref={box}>
      <button className="dshl-subsbtn" onClick={toggle} title={t('subs.start.tip')}>{t('subs.start')}</button>
      {open && wrap(
        <div ref={pop} className={`dshl-startpop ${sheet ? 'sheet' : ''}`} onClick={e => e.stopPropagation()}>
          <div className="head">{t('subs.pick')}</div>
          {same && <p className="note">{t('subs.same').replace('{l}', langName(me))}</p>}
          <div className="opts">
            {presets.map(p => (
              <button key={p.join('+')} className={`opt ${eq(own, p) ? 'on' : ''}`} onClick={() => onLines(p)}>
                <b>{p.map(langName).join(' + ')}</b><span>{p.length > 1 ? t('subs.bilingual') : t('subs.single')}</span>
              </button>
            ))}
          </div>
          <details className="dshl-more" open={!isPreset}>
            <summary>{t('subs.other')}</summary>
            <LineChips lines={lines} onChange={onLines} options={options} site={siteChips} name={langName} t={t} />
          </details>
          <button className="dshl-btn primary go" onClick={() => { setOpen(false); onStart() }}>{t('subs.go')}</button>
        </div>,
      )}
    </span>
  )
}

const fmtTokens = (n: number, ui: 'en' | 'zh') =>
  ui === 'zh' && n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)}万` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n)

/** Engines billed by the minute of audio (no token counts come back): US$ per minute, from the provider's price list. */
/** Rough prices per minute of audio: OpenAI interpretation, and spoken voiceover (OpenAI, Gemini speech). */
const PER_MINUTE: Record<string, number> = { 'openai-translate': 0.034, 'voice-openai': 0.015, 'voice-gemini': 0.015 }
const audioCost = (audio: [string, number][]) => audio.reduce((sum, [k, v]) => sum + (PER_MINUTE[k] ?? 0) * v / 60, 0)
const usd = (v: number) => `$${v.toFixed(2)}`

/** Total tokens for this video; hover or click for per-model input / output / cache. */
function UsagePill({ usage, t, ui }: { usage?: Usage; t: (k: LiveKey) => string; ui: 'en' | 'zh' }) {
  const [open, setOpen] = useState(false)
  const total = usage?.total ?? 0
  const audio = Object.entries(usage?.audio ?? {}).filter(([, v]) => v > 1)
  if (!total && !audio.length) return null
  const n = (v: number) => fmtTokens(v, ui)
  return (
    <span className="dshl-usage" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button className="dshl-pill" onClick={() => setOpen(v => !v)}>
        {[total ? t('usage.tokens').replace('{n}', n(total)) : '', audioCost(audio) >= 0.01 ? usd(audioCost(audio)) : ''].filter(Boolean).join(' · ')}
      </button>
      {open && (
        <div className="dshl-pop right up usage">
          <h3>{t('usage.title')}</h3>
          {usage?.models.length ? (
            <table>
              <thead><tr><th>{t('usage.model')}</th><th>{t('usage.input')}</th><th>{t('usage.output')}</th><th>{t('usage.cache')}</th><th>{t('usage.calls')}</th></tr></thead>
              <tbody>
                {usage.models.map(m => (
                  <tr key={`${m.provider}/${m.model}`}>
                    <td title={m.provider}>{m.model}</td>
                    <td>{n(m.input)}</td>
                    <td title={m.reasoning ? t('usage.reasoning').replace('{n}', n(m.reasoning)) : undefined}>{n(m.output)}</td>
                    <td>{n(m.cacheRead + m.cacheWrite)}</td>
                    <td>{m.calls}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="dshl-muted">{t('usage.none')}</p>}
          {audio.length > 0 && (
            <table className="audio">
              <thead><tr><th>{t('usage.byAudio')}</th><th>{t('usage.duration')}</th><th>{t('usage.cost')}</th></tr></thead>
              <tbody>
                {audio.map(([k, v]) => (
                  <tr key={k}>
                    <td>{engineLabel(t, k)}</td>
                    <td>{CLOCK(v)}</td>
                    <td title={PER_MINUTE[k] ? t('usage.rate').replace('{p}', String(PER_MINUTE[k])) : undefined}>{PER_MINUTE[k] ? '≈ ' + usd(PER_MINUTE[k]! * v / 60) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </span>
  )
}

/** Download: choose what (video or subtitles), then one button that says exactly what you get. */
function DownloadPanel(props: {
  job: Summary; lines: string[]; tasks: Task[]; sessionId: string; onTask: () => void
  langName: (k: string) => string; siteChips: { key: string; label: string }[]; t: (k: LiveKey) => string
}) {
  const { job, lines, tasks, sessionId, onTask, langName, siteChips, t } = props
  const [tab, setTab] = useState<'video' | 'audio' | 'subs'>('video')
  const fileSource = job.source === 'file'
  const hasOriginal = job.files.some(f => /^original\./.test(f))
  const hasRecording = job.files.includes('recording.mp4')
  // A live stream has no original to fetch afterwards: what was recorded here is the video.
  const liveSource = job.source === 'url' && !job.vod
  const [quality, setQuality] = useState<'original' | 'recording'>(liveSource ? 'recording' : 'original')
  const hasDanmaku = job.files.includes('danmaku.jsonl')
  const [withDanmaku, setWithDanmaku] = useState(false)
  const burn = withDanmaku && hasDanmaku && quality === 'recording' && !fileSource
  const ownLines = lines.filter(l => !l.startsWith('site:'))
  const [withSubs, setWithSubs] = useState(job.subs?.state !== 'off' && ownLines.length > 0)
  const [subLines, setSubLines] = useState<string[]>(lines)
  const [fmt, setFmt] = useState<'srt' | 'vtt' | 'txt' | 'md'>('srt')
  // Transcripts (text, Markdown) with or without timestamps.
  const [times, setTimes] = useState(true)
  const timeless = !times && (fmt === 'md' || fmt === 'txt')
  const title = (job.title ?? 'video').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)
  const subsLabel = ownLines.map(langName).join(' + ')
  const qLabel = fileSource ? t('dl.q.file') : t(quality === 'original' ? 'dl.q.original' : 'dl.q.recording')
  const what = [qLabel, burn ? t('dm.burned') : '', withSubs ? `${subsLabel}` : '', 'MP4'].filter(Boolean).join(' · ')
  const saveAs = `${title}（${[qLabel, burn ? t('dm.burned') : '', withSubs ? subsLabel : ''].filter(Boolean).join('，')}）.mp4`
  // The task for exactly this choice (latest first).
  const task = tasks.find(x => x.kind === 'video' && x.saveAs === saveAs)
  const audioAs = `${title}（${t('dl.tab.audio')}）`
  const audioTask = tasks.find(x => x.kind === 'audio' && x.saveAs === audioAs)
  const goAudio = () => post('audio', { conversationId: sessionId, jobId: job.id, saveAs: audioAs }).then(onTask).catch(() => onTask())
  const go = () => post('video', { conversationId: sessionId, jobId: job.id, quality: fileSource ? 'original' : quality, langs: withSubs ? ownLines : [], saveAs, danmaku: burn }).then(onTask).catch(() => onTask())

  const card = (on: boolean, title: string, desc: string, pick: () => void, disabled = false) => (
    <button className={`dshl-card-opt ${on ? 'on' : ''}`} disabled={disabled} onClick={pick}>
      <b>{title}</b><span>{desc}</span>
    </button>
  )
  const ownSubLines = subLines.filter(l => !l.startsWith('site:'))
  const siteSubLines = subLines.filter(l => l.startsWith('site:'))
  return (
    <div className="dshl-dl">
      <div className="dshl-seg wide">
        <button className={tab === 'video' ? 'on' : ''} onClick={() => setTab('video')}>{t('dl.tab.video')}</button>
        <button className={tab === 'audio' ? 'on' : ''} onClick={() => setTab('audio')}>{t('dl.tab.audio')}</button>
        <button className={tab === 'subs' ? 'on' : ''} onClick={() => setTab('subs')}>{t('dl.tab.subs')}</button>
      </div>
      {tab === 'video' ? (
        <>
          <div className="grp">
            <span className="cap">{t('dl.quality')}</span>
            <div className="cards">
              {fileSource
                ? card(true, t('dl.q.file'), t('dl.q.file.d'), () => {})
                : <>
                    {card(quality === 'original', t('dl.q.original'), hasOriginal ? t('dl.q.original.have') : liveSource ? t('dl.q.original.live') : t('dl.q.original.d'), () => setQuality('original'), liveSource && !hasOriginal)}
                    {card(quality === 'recording', t('dl.q.recording'), hasRecording ? t('dl.q.recording.d') : t('dl.q.recording.wait'), () => setQuality('recording'), !hasRecording)}
                  </>}
            </div>
          </div>
          <div className="grp">
            <span className="cap">{t('dl.withSubs')}</span>
            <div className="cards">
              {card(!withSubs, t('dl.subs.none'), t('dl.subs.none.d'), () => setWithSubs(false))}
              {card(withSubs, t('dl.subs.tracks'), t('dl.subs.tracks.d').replace('{l}', subsLabel || '—'), () => setWithSubs(true), !ownLines.length || job.subs?.state === 'off')}
            </div>
          </div>
          {hasDanmaku && !fileSource && (
            <div className="grp">
              <span className="cap">{t('dm.cap')}</span>
              <div className="cards">
                {card(!burn, t('dm.none'), t('dm.none.d'), () => setWithDanmaku(false))}
                {card(burn, t('dm.burn'), quality === 'recording' ? t('dm.burn.d') : t('dm.burn.rec'), () => setWithDanmaku(true), quality !== 'recording' || !hasRecording)}
              </div>
              {(job.files.includes('danmaku.ass') || job.files.includes('danmaku.xml')) && (
                <p className="dshl-dl-note">{t('dm.files')}{' '}
                  {job.files.includes('danmaku.ass') && <a href={media(job.id, 'danmaku.ass')} download={`${title}（${t('dm.cap')}）.ass`}>ASS</a>}
                  {job.files.includes('danmaku.ass') && job.files.includes('danmaku.xml') && ' · '}
                  {job.files.includes('danmaku.xml') && <a href={media(job.id, 'danmaku.xml')} download={`${title}（${t('dm.cap')}）.xml`}>XML</a>}
                </p>
              )}
            </div>
          )}
          {task?.status === 'running' ? (
            <div className="dshl-btn block progress" style={{ ['--p' as string]: `${task.pct}%` }}>
              {task.stage === 'mux' ? t('dl.stage.mux') : task.stage === 'burn' ? t('dm.stage').replace('{p}', String(task.pct)) : t('dl.stage.download').replace('{p}', String(task.pct))}
            </div>
          ) : task?.status === 'done' && task.file ? (
            <a className="dshl-btn block primary" href={media(task.dirId, task.file)} download={saveAs}><Icon.download /> {t('dl.save')}</a>
          ) : (
            <button className="dshl-btn block primary" onClick={() => void go()}><Icon.download /> {t('dl.go').replace('{what}', what)}</button>
          )}
          {task?.status === 'error' && <p className="err">{task.error}</p>}
        </>
      ) : tab === 'audio' ? (
        <>
          <p className="dshl-dl-note">{t('dl.audio.d')}</p>
          {audioTask?.status === 'running' ? (
            <div className="dshl-btn block progress" style={{ ['--p' as string]: `${audioTask.pct}%` }}>
              {audioTask.stage === 'mux' ? t('dl.stage.audio') : t('dl.stage.audioDl').replace('{p}', String(audioTask.pct))}
            </div>
          ) : audioTask?.status === 'done' && audioTask.file ? (
            <a className="dshl-btn block primary" href={media(audioTask.dirId, audioTask.file)} download={`${audioAs}${audioTask.file.slice(audioTask.file.lastIndexOf('.'))}`}><Icon.download /> {t('dl.save')}</a>
          ) : (
            <button className="dshl-btn block primary" onClick={() => void goAudio()}><Icon.download /> {t('dl.go').replace('{what}', t('dl.audio.what'))}</button>
          )}
          {audioTask?.status === 'error' && <p className="err">{audioTask.error}</p>}
        </>
      ) : (
        <>
          <div className="grp">
            <span className="cap">{t('dl.content')}</span>
            <LineChips lines={subLines} onChange={setSubLines} options={[]} site={siteChips} name={langName} t={t} />
          </div>
          <div className="grp">
            <span className="cap">{t('dl.format')}</span>
            <div className="dshl-seg wide">
              {(['srt', 'vtt', 'txt', 'md'] as const).map(f => <button key={f} className={fmt === f ? 'on' : ''} onClick={() => setFmt(f)}>{t(`dl.fmt.${f}` as LiveKey)}</button>)}
            </div>
          </div>
          {(fmt === 'md' || fmt === 'txt') && (
            <div className="grp">
              <span className="cap">{t('dl.times')}</span>
              <div className="dshl-seg wide">
                <button className={times ? 'on' : ''} onClick={() => setTimes(true)}>{t('dl.times.on')}</button>
                <button className={!times ? 'on' : ''} onClick={() => setTimes(false)}>{t('dl.times.off')}</button>
              </div>
            </div>
          )}
          {ownSubLines.length > 0 && (
            <a className="dshl-btn block primary" download={`${title}（${ownSubLines.map(langName).join('+')}${timeless ? `，${t('dl.times.off')}` : ''}）.${fmt}`}
              href={`/live/api/export?jobId=${encodeURIComponent(job.id)}&langs=${ownSubLines.join(',')}&format=${fmt}${timeless ? '&times=0' : ''}`}>
              <Icon.download /> {t('dl.go').replace('{what}', `${ownSubLines.map(langName).join(' + ')} · ${t(`dl.fmt.${fmt}` as LiveKey)}`)}
            </a>
          )}
          {siteSubLines.map(k => (
            <a key={k} className="dshl-btn block" download={`${title}（${siteChips.find(x => x.key === k)?.label ?? k}）.${fmt}`}
              href={`/live/api/site?jobId=${encodeURIComponent(job.id)}&key=${encodeURIComponent(k)}&format=${fmt}`}>
              <Icon.download /> {t('dl.go').replace('{what}', `${siteChips.find(x => x.key === k)?.label ?? k} · ${t(`dl.fmt.${fmt}` as LiveKey)}`)}
            </a>
          ))}
        </>
      )}
    </div>
  )
}

interface TermFull extends Term { aliases?: string[]; note?: string }

/** Glossary: maintained by the model while polishing; read-only list, hover to correct or remove. */
function GlossaryPanel(props: { jobId: string; terms: Term[]; targets: string[]; langName: (k: string) => string; t: (k: LiveKey) => string; onTerms: (t: Term[]) => void }) {
  const { jobId, terms, targets, langName, t, onTerms } = props
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ src: string; tr: Record<string, string>; aliases: string }>({ src: '', tr: {}, aliases: '' })
  const save = async (was: string) => {
    onTerms(await post('glossary', { jobId, op: 'upsert', was, src: draft.src, tr: draft.tr, aliases: draft.aliases.split(/[,，、]/).map(x => x.trim()).filter(Boolean) }))
    setEditing(null)
  }
  const remove = async (s: string) => onTerms(await post('glossary', { jobId, op: 'remove', src: s }))
  const list = terms.slice().reverse() as TermFull[]
  return (
    <div className="dshl-panel dshl-gl2">
      {list.length === 0 && <div className="dshl-muted pad">{t('gl.empty2')}</div>}
      {list.map(term => editing === term.src ? (
        <div className="term edit" key={term.src}>
          <input value={draft.src} onChange={e => setDraft({ ...draft, src: e.target.value })} />
          {targets.map(l => <input key={l} placeholder={langName(l)} value={draft.tr[l] ?? ''} onChange={e => setDraft({ ...draft, tr: { ...draft.tr, [l]: e.target.value } })} />)}
          <input placeholder={t('gl.alias')} value={draft.aliases} onChange={e => setDraft({ ...draft, aliases: e.target.value })} />
          <div className="acts">
            <button className="dshl-link" onClick={() => setEditing(null)}>{t('player.cancel')}</button>
            <button className="dshl-btn small primary" onClick={() => void save(term.src)}>{t('gl.save')}</button>
          </div>
        </div>
      ) : (
        <div className="term" key={term.src}>
          <div className="line">
            <b>{term.src}</b>
            {targets.map(l => term.tr?.[l] && term.tr[l] !== term.src ? <span key={l} className="dshl-tr">{term.tr[l]}</span> : null)}
            {term.origin === 'user' && <span className="tag">{t('gl.pinned')}</span>}
            <span className="grow" />
            <button className="ghost" title={t('gl.edit')} onClick={() => { setEditing(term.src); setDraft({ src: term.src, tr: { ...(term.tr ?? {}) }, aliases: (term.aliases ?? []).join(', ') }) }}>✎</button>
            <button className="ghost" title={t('in.remove')} onClick={() => void remove(term.src)}><Icon.close /></button>
          </div>
          {(term.aliases?.length || term.note) && (
            <div className="meta">
              {term.aliases?.length ? <span>{t('gl.alias')} {term.aliases.join('、')}</span> : null}
              {term.note ? <span>{term.note}</span> : null}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
