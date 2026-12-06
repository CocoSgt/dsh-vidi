import Hls from 'hls.js'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './icons.tsx'
import type { LiveKey } from './locales.ts'
import { drawSubtitles, SubtitleOverlay, type LineTexts, type SubStyle } from './subStyle.tsx'

export interface CueLike { id: number; start: number; end: number; src: string; tr?: Record<string, string>; final: boolean; polished?: boolean; speaker?: string }

export interface PlayerHandle {
  seek(t: number): void
  /** Close the open control-bar menu. */
  closeMenu(): void
  /** Live: hold the picture while the subtitles catch up (text shown over it), or let it go on (null). */
  hold(text: string | null, onSkip?: () => void): void
  /** The video element (the voiceover plays along with it). */
  media(): HTMLVideoElement | null
}

/** A control-bar menu: an icon button that opens a panel above the bar. */
/** Seconds between two lines that still count as one stretch of speech (the line stays up across it). */
const GAP_FILL = 4

export interface PlayerMenu { id: string; icon: ReactNode; title: string; content: ReactNode; on?: boolean; /** Shown next to the icon (e.g. the subtitle languages). */ label?: string }

interface Props {
  src: string | null
  /** A live stream still being recorded (live badge, delay, follow the edge). */
  live: boolean
  /** A video: plays from the start, length known. */
  vod?: boolean
  /** Start playing as soon as it can (default). Off for a file opened to be transcribed: it waits for ▶. */
  autoPlay?: boolean
  duration?: number
  /** Media time up to which subtitles exist (marked on the progress bar). */
  subsAt?: number
  waitingText: string
  cues: CueLike[]
  /** Live, picture first: keep showing the newest line that came in late. */
  trail?: boolean
  /**
   * Own camera / pushed stream: the real-time picture (multipart JPEG URL). It fills the player with the
   * newest words as they are recognised; the recording, which waits for subtitles like anything pushed on,
   * plays in a small window. Clicking a window swaps the two.
   */
  preview?: string
  /** Language spoken in the video: a line in that language shows the original. */
  spoken?: string
  /** The site's own subtitle tracks that are switched on (key 'site:<lang>'). */
  siteCues?: Record<string, { start: number; end: number; text: string }[]>
  style: SubStyle
  /** Subtitles shown on the picture (the page keeps the choice; recording and polishing go on either way). */
  cc?: boolean
  onCc?: (on: boolean) => void
  delay: number
  onDelay: (v: number) => void
  showDelay: boolean
  theater: boolean
  onTheater: () => void
  onTime: (t: number) => void
  /** Inline action in the control bar (the subtitle start/pause button). */
  action?: ReactNode
  menus?: PlayerMenu[]
  /** Save a screenshot (PNG of picture + subtitles as shown). */
  onSnapshot?: (png: Blob, at: number) => Promise<{ url?: string; path?: string }>
  /** Picture quality: heights on offer, the current one, and how to switch. */
  quality?: { heights: number[]; current: number; onChange: (h: number) => void }
  /** A small JPEG of the picture now (every few seconds while playing, and on pause). */
  onThumb?: (dataUrl: string) => void
  /** Cut [from, to] into a clip. */
  onClip?: (from: number, to: number) => Promise<{ url?: string; path?: string }>
  t: (k: LiveKey) => string
}

interface Toast { text: string; href?: string; busy?: boolean }

/** Subtitles carry no full stop at the end of a line (older lines may still have one). */
const noStop = (x: string) => (/(\.\.\.|…)$/.test(x) ? x : x.replace(/[，,、；;：:]+$/, '').replace(/[。．｡]$|(?<=[^.\s])\.$/, ''))

const qLabel = (h: number) => (h >= 2160 ? '4K' : h >= 1440 ? '2K' : `${h}p`)

const fmt = (s: number) => {
  if (!isFinite(s)) return '0:00'
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = Math.floor(s % 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`
}

/**
 * Video stage with its own controls; subtitle and download actions live in the
 * control bar so the page around stays quiet. Fullscreen targets the whole
 * stage, so subtitles (sized in container units) and menus come along.
 */
export const Player = forwardRef<PlayerHandle, Props>(function Player(props, ref) {
  const { autoPlay = true, preview, trail, src, live, vod, duration, subsAt, waitingText, cues, siteCues, spoken, style, delay, onDelay, showDelay, theater, onTheater, onTime, action, menus = [], onSnapshot, onClip, onThumb, quality, t } = props
  const stage = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const hls = useRef<Hls | null>(null)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [bigLive, setBigLive] = useState(true)
  const liveBig = !!preview && bigLive
  // While the camera is the big view the recording stays silent: hearing yourself seconds late is confusing.
  useEffect(() => { const el = video.current; if (el && liveBig) { el.muted = true; setMuted(true) } }, [liveBig])
  const [volume, setVolume] = useState(1)
  const [now, setNow] = useState(0)
  const [edge, setEdge] = useState(0)
  const [ownCc, setOwnCc] = useState(true)
  const ccOn = props.cc ?? ownCc
  const setCcOn = (f: (v: boolean) => boolean) => { const v = f(ccOn); setOwnCc(v); props.onCc?.(v) }
  const [full, setFull] = useState(false)
  /** Window-filling fallback when the Fullscreen API is refused (embedded views, automation). */
  const [pageFull, setPageFull] = useState(false)
  const [idle, setIdle] = useState(false)
  const [menu, setMenu] = useState<string | null>(null)
  /** Small player (phones, narrow windows): menus open as a sheet from the bottom of the screen. */
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = stage.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => setNarrow((e?.contentRect.width ?? 999) < 560))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const [speed, setSpeed] = useState(1)
  const [toast, setToastRaw] = useState<Toast | null>(null)
  const toastTimer = useRef<number>()
  const setToast = (x: Toast | null, ms = 4500) => {
    setToastRaw(x)
    window.clearTimeout(toastTimer.current)
    if (x && !x.busy) toastTimer.current = window.setTimeout(() => setToastRaw(null), ms)
  }
  /** Clip start while the user picks the end. */
  const [clipIn, setClipIn] = useState<number | null>(null)
  const idleTimer = useRef<number>()
  /** Where playback was, so a new source (quality switch) continues from there. */
  const lastTime = useRef(0)

  const [held, setHeld] = useState<{ text: string; skip?: () => void } | null>(null)
  const heldRef = useRef(false)
  useImperativeHandle(ref, () => ({
    seek: (time: number) => { if (video.current) video.current.currentTime = Math.max(0, time) },
    closeMenu: () => setMenu(null),
    media: () => video.current,
    hold: (text, onSkip) => {
      const el = video.current
      if (!el) return
      if (text) {
        if (!heldRef.current) { heldRef.current = true; el.pause() }
        setHeld(h => (h?.text === text ? h : { text, skip: onSkip }))
      } else if (heldRef.current) {
        heldRef.current = false
        setHeld(null)
        void el.play().catch(() => {})
      }
    },
  }), [])

  // Attach HLS once the first segments exist.
  useEffect(() => {
    const el = video.current
    if (!src || !el) return
    let cancelled = false
    const attach = async () => {
      for (let i = 0; i < 90 && !cancelled; i++) {
        const r = await fetch(src, { cache: 'no-store' }).catch(() => null)
        if (r?.ok && (await r.text()).includes('.ts')) break
        await new Promise(res => setTimeout(res, 1000))
      }
      if (cancelled) return
      if (Hls.isSupported()) {
        // Videos start at 0 and never jump ahead; live streams sit `delay` seconds behind the edge.
        // Live: start `delay` behind the edge, and stay wherever the viewer drags to (no max latency, so
        // hls.js never pulls them back to the edge); the live badge / L key goes back on purpose.
        const h = new Hls(vod ? { startPosition: lastTime.current, backBufferLength: Infinity } : { liveSyncDuration: delay, backBufferLength: Infinity })
        hls.current = h
        h.loadSource(src)
        h.attachMedia(el)
        h.on(Hls.Events.MANIFEST_PARSED, () => { setReady(true); setToastRaw(x => (x?.busy && !clipIn ? null : x)); if (autoPlay) el.play().catch(() => { el.muted = true; setMuted(true); el.play().catch(() => {}) }) })
      } else {
        el.src = src
        el.addEventListener('loadedmetadata', () => { setReady(true); if (autoPlay) el.play().catch(() => {}) }, { once: true })
      }
    }
    void attach()
    return () => { cancelled = true; hls.current?.destroy(); hls.current = null; setReady(false) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])

  // Clock: current time, recorded edge, play state.
  useEffect(() => {
    const id = window.setInterval(() => {
      const el = video.current
      if (!el) return
      setNow(el.currentTime)
      if (el.currentTime > 0) lastTime.current = el.currentTime
      setPlaying(!el.paused)
      const end = el.seekable.length ? el.seekable.end(el.seekable.length - 1) : el.duration
      setEdge(isFinite(end) ? end : 0)
      onTime(el.currentTime)
    }, 150)
    return () => window.clearInterval(id)
  }, [onTime])

  // Keep a small picture of where the user is, for the sidebar entry.
  useEffect(() => {
    if (!onThumb) return
    const grab = () => {
      const v = video.current
      if (!v || !v.videoWidth || v.readyState < 2) return
      // A wide strip from the middle of the picture (the sidebar row is wide and short; side bars stay out).
      const sw = v.videoWidth * 0.62, sh = Math.min(v.videoHeight * 0.6, sw / 3.2)
      const sx = (v.videoWidth - sw) / 2, sy = (v.videoHeight - sh) / 2
      const c = document.createElement('canvas')
      c.width = 384; c.height = Math.round((384 * sh) / sw)
      try { c.getContext('2d')!.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height); onThumb(c.toDataURL('image/jpeg', 0.72)) } catch {}
    }
    const id = window.setInterval(() => { if (video.current && !video.current.paused) grab() }, 5000)
    const v = video.current
    v?.addEventListener('pause', grab)
    v?.addEventListener('loadeddata', grab)
    return () => { window.clearInterval(id); v?.removeEventListener('pause', grab); v?.removeEventListener('loadeddata', grab) }
  }, [onThumb, ready])

  useEffect(() => {
    const onFs = () => setFull(document.fullscreenElement === stage.current)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  // Close a menu when clicking elsewhere.
  useEffect(() => {
    if (!menu) return
    const close = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.('.dshl-menu, .dshl-menubtn, .dshl-options')) setMenu(null) }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [menu])

  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) { void document.exitFullscreen(); return }
    if (pageFull) { setPageFull(false); return }
    const req = stage.current?.requestFullscreen?.()
    if (!req) { setPageFull(true); return }
    req.catch(() => setPageFull(true))
  }, [pageFull])
  const togglePlay = useCallback(() => {
    const el = video.current
    if (!el) return
    if (el.paused) void el.play(); else el.pause()
  }, [])
  const toggleMute = useCallback(() => {
    const el = video.current
    if (!el) return
    el.muted = !el.muted
    setMuted(el.muted)
  }, [])
  const goLive = useCallback(() => {
    const el = video.current, h = hls.current
    if (!el) return
    const pos = h?.liveSyncPosition ?? (edge - delay)
    if (pos != null && isFinite(pos)) el.currentTime = pos
    void el.play()
    setBigLive(true)
  }, [edge, delay])
  const applyDelay = useCallback((v: number) => {
    onDelay(v)
    const h = hls.current, el = video.current
    if (h && el) {
      h.config.liveSyncDuration = v
      const pos = h.liveSyncPosition
      if (pos != null) el.currentTime = pos
    }
  }, [onDelay])

  // Keyboard shortcuts while the page has no editable focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement)?.isContentEditable) return
      if (!stage.current?.isConnected || e.metaKey || e.ctrlKey || e.altKey) return
      const el = video.current
      switch (e.key) {
        case ' ': case 'k': e.preventDefault(); togglePlay(); break
        case 'f': case 'F': toggleFull(); break
        case 'Escape': if (clipIn !== null) { setClipIn(null); setToast(null) } else if (menu) setMenu(null); else if (pageFull) setPageFull(false); else return; break
        case 'm': case 'M': toggleMute(); break
        case 'c': case 'C': setCcOn(v => !v); break
        case 't': case 'T': onTheater(); break
        case 'l': case 'L': if (live && !vod) goLive(); break
        case 'ArrowLeft': if (el) el.currentTime = Math.max(0, el.currentTime - 5); break
        case 'ArrowRight': if (el) el.currentTime = Math.min(edge, el.currentTime + 5); break
        default: return
      }
      poke()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const poke = () => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), 2600)
  }

  const total = vod ? Math.max(duration ?? 0, edge) : edge
  const behind = Math.max(0, edge - now)
  const atLive = behind < delay + 10
  // Picture first (live): subtitles arrive after their moment, so the newest line stays up until the next one.
  // A line stays up until the next one starts while the speaker keeps talking (gaps of a few seconds are
  // timing, not silence); after a real pause it goes 1.2 s after its last word.
  const current = (() => {
    let i = -1
    for (let k = 0; k < cues.length; k++) if (cues[k]!.start - 0.2 <= now) i = k
    const c = cues[i], next = cues[i + 1]
    if (!c) return undefined
    const until = next && next.start - c.end <= GAP_FILL ? next.start - 0.2 : c.end + 1.2
    return now <= Math.max(until, c.end + 0.3) ? c : undefined
  })()
    ?? (trail ? cues.filter(c => c.start <= now && c.end > now - 8).at(-1) : undefined)
  // What each line shows now; a translation identical to the original is not repeated.
  const textsOf = (cue: CueLike | undefined): LineTexts => {
    const out: LineTexts = {}
    if (!cue) return out
    out.src = noStop(cue.src)
    for (const [k, v] of Object.entries(cue.tr ?? {})) if (v && v.trim() !== cue.src.trim()) out[k] = noStop(v)
    if (spoken) out[spoken] = out.src
    return out
  }
  // Real-time view: the newest line, still being heard included, while it is fresh.
  const newest = cues.at(-1)
  const liveCue = newest && (!newest.final || (subsAt ?? 0) - newest.end < 6) ? newest : undefined
  const liveTexts: LineTexts = ccOn ? textsOf(liveCue) : {}
  const texts: LineTexts = {}
  if (ccOn) {
    if (current) Object.assign(texts, textsOf(current))
    for (const [k, list] of Object.entries(siteCues ?? {})) texts[k] = list.find(c => c.start - 0.2 <= now && now <= c.end + 0.3)?.text
  }

  const snapshot = async () => {
    const v = video.current
    if (!v || !v.videoWidth || !onSnapshot) return
    const W = v.videoWidth, H = v.videoHeight
    const canvas = document.createElement('canvas')
    canvas.width = W; canvas.height = H
    const g = canvas.getContext('2d')!
    g.drawImage(v, 0, 0, W, H)
    drawSubtitles(g, W, H, texts, style)
    const blob = new Promise<Blob>((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('snapshot failed'))), 'image/png'))
    // Copy to the clipboard right away (inside the click), then save into the video folder.
    let copied = false
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); copied = true } catch {}
    try {
      const r = await onSnapshot(await blob, now)
      setToast({ text: copied ? t('player.shot.copied') : t('player.shot.saved'), href: r.url })
    } catch (err) { setToast({ text: (err as Error).message }) }
  }
  const clip = async () => {
    if (!onClip) return
    if (clipIn === null) { setClipIn(now); setToast({ text: t('player.clip.in').replace('{t}', fmt(now)), busy: true }); return }
    const from = Math.min(clipIn, now), to = Math.max(clipIn, now)
    setClipIn(null)
    if (to - from < 0.5) { setToast(null); return }
    setToast({ text: t('player.clip.making').replace('{a}', fmt(from)).replace('{b}', fmt(to)), busy: true })
    try {
      const r = await onClip(from, to)
      setToast({ text: t('player.clip.done').replace('{a}', fmt(from)).replace('{b}', fmt(to)), href: r.url }, 8000)
    } catch (err) { setToast({ text: (err as Error).message }) }
  }
  const applySpeed = (v: number) => { setSpeed(v); if (video.current) video.current.playbackRate = v }
  const playMenu: PlayerMenu = {
    id: 'play', icon: <Icon.speed />, title: t('player.settings'), on: speed !== 1, content: (
      <>
        {quality && quality.heights.length > 1 && (
          <div className="opt"><span>{t('player.quality')}</span>
            <span className="dshl-seg">{quality.heights.map(h => (
              <button key={h} className={quality.current === h ? 'on' : ''} onClick={() => { if (h !== quality.current) { quality.onChange(h); setToast({ text: t('player.quality.switching').replace('{q}', qLabel(h)), busy: true }) } }}>{qLabel(h)}</button>
            ))}</span>
          </div>
        )}
        <div className="opt"><span>{t('player.speed')}</span>
          <span className="dshl-seg">{[0.5, 0.75, 1, 1.25, 1.5, 2].map(v => <button key={v} className={speed === v ? 'on' : ''} onClick={() => applySpeed(v)}>{v}×</button>)}</span>
        </div>
        {showDelay && !vod && (
          <label className="opt" title={t('player.delay.tip')}>
            <span>{t('player.delay')} {delay}s</span>
            <input type="range" min={2} max={120} step={1} value={delay} onChange={e => applyDelay(Number(e.target.value))} />
          </label>
        )}
      </>
    ),
  }
  const allMenus = [...menus.filter(m => m.id === 'cc'), playMenu, ...menus.filter(m => m.id !== 'cc')]
  // Controls stay up while a menu is open.
  const controlsHidden = idle && playing && !menu
  const pct = (v: number) => `${total ? (Math.min(v, total) / total) * 100 : 0}%`
  const openMenu = allMenus.find(m => m.id === menu)

  return (
    <div ref={stage} className={`dshl-stage ${full ? 'full' : ''} ${pageFull ? 'pagefull' : ''} ${controlsHidden ? 'idle' : ''}`} tabIndex={0}
      onMouseMove={poke} onMouseLeave={() => setIdle(true)} onDoubleClick={e => { if (!(e.target as HTMLElement).closest('.dshl-controls, .dshl-menu')) toggleFull() }}>
      <div className={`dshl-vbox ${liveBig ? 'pip' : ''}`} onClick={liveBig ? () => setBigLive(false) : undefined} title={liveBig ? t('own.toDelayed') : undefined}>
        <video ref={video} playsInline onClick={liveBig ? undefined : togglePlay} />
        {liveBig && <SubtitleOverlay texts={texts} style={style} draft={current ? !current.final : false} />}
        {liveBig && <span className="dshl-piplabel">{t('own.delayed')}</span>}
      </div>
      {preview && (
        <div className={`dshl-livecam ${liveBig ? '' : 'pip'}`} onClick={liveBig ? undefined : () => setBigLive(true)} title={liveBig ? undefined : t('own.toLive')}>
          <img src={preview} alt="" />
          {!liveBig && <SubtitleOverlay texts={liveTexts} style={style} draft={liveCue ? !liveCue.final : false} />}
          {!liveBig && <span className="dshl-piplabel">{t('own.live')}</span>}
        </div>
      )}
      {!ready && !liveBig && <div className="dshl-overlay"><div className="dshl-spinner" />{waitingText}</div>}
      {ready && held && !liveBig && (
        <div className="dshl-holdnote"><i className="dshl-spinner sm" /><span>{held.text}</span>
          {held.skip && <button className="dshl-link" onClick={() => held.skip?.()}>{t('hold.skip')}</button>}</div>
      )}
      {liveBig
        ? <SubtitleOverlay texts={liveTexts} style={style} draft={liveCue ? !liveCue.final : false} />
        : <SubtitleOverlay texts={texts} style={style} draft={current ? !current.final : false} />}
      {toast && (
        <div className="dshl-toast">
          {toast.busy && <i className="dshl-spinner sm" />}<span>{toast.text}</span>
          {toast.href && <a href={toast.href} target="_blank" rel="noreferrer">{t('player.open')}</a>}
          {clipIn !== null && <button className="dshl-link" onClick={() => { setClipIn(null); setToast(null) }}>{t('player.cancel')}</button>}
        </div>
      )}
      {ready && live && !vod && (
        <button className={`dshl-livebadge ${atLive || liveBig ? 'on' : ''}`} onClick={goLive} title={t('player.goLive')}>
          <Icon.live /> {atLive || liveBig ? t('player.live') : t('player.behind').replace('{s}', fmt(behind))}
        </button>
      )}
      {openMenu && (() => {
        // Phones get a sheet from the bottom; a small player in a wide window gets its menu floating
        // above it at the normal size (not squeezed inside the picture, not across the whole window).
        const phone = narrow && window.innerWidth < 700 && !full && !pageFull
        const floating = narrow && !phone && !full && !pageFull
        const r = floating ? stage.current?.getBoundingClientRect() : undefined
        const place = r ? {
          position: 'fixed' as const, right: Math.max(8, window.innerWidth - r.right + 8), bottom: Math.max(8, window.innerHeight - r.bottom + 56),
          width: Math.min(360, window.innerWidth - 16), maxHeight: Math.max(240, r.bottom - 56 - 12),
        } : undefined
        const panel = (
          <div className={`dshl-menu ${phone ? 'sheet' : ''}`} role="dialog" aria-label={openMenu.title} style={place}>
            <div className="head">
              <span>{openMenu.title}</span>
              <span className="grow" />
              {openMenu.id === 'cc' && (
                <button className={`dshl-switch ${ccOn ? 'on' : ''}`} role="switch" aria-checked={ccOn} title={`${t('player.cc')} (C)`} onClick={() => setCcOn(v => !v)}><i /></button>
              )}
              <button className="ghost" onClick={() => setMenu(null)}><Icon.close /></button>
            </div>
            <div className="body">{openMenu.content}</div>
          </div>
        )
        // In full screen the sheet must stay inside the stage; otherwise it goes to the page so it can use the whole width.
        return phone
          ? createPortal(<div className="dshl-sheetwrap" onMouseDown={e => { if (e.target === e.currentTarget) setMenu(null) }}>{panel}</div>, document.body)
          : floating ? createPortal(panel, document.body) : panel
      })()}
      <div className="dshl-controls" onClick={e => e.stopPropagation()}>
        <div className="dshl-progress" style={{ ['--pos' as string]: pct(now), ['--done' as string]: vod ? pct(edge) : '100%', ['--subs' as string]: subsAt !== undefined ? pct(subsAt) : '0%' }}>
          {subsAt !== undefined && subsAt > 0 && <i className="subs" title={t('player.subsAt').replace('{t}', fmt(subsAt))} />}
          {clipIn !== null && <i className="clip" style={{ left: pct(Math.min(clipIn, now)), width: `calc(${pct(Math.max(clipIn, now))} - ${pct(Math.min(clipIn, now))})` }} />}
          <input type="range" min={0} max={Math.max(total, 1)} step={0.1} value={Math.min(now, total)}
            onChange={e => { if (video.current) video.current.currentTime = Math.min(Number(e.target.value), edge); setBigLive(false) }} aria-label="seek" />
        </div>
        <div className="dshl-ctrlrow">
          <button className="ic" onClick={togglePlay} title={`${playing ? t('player.pause') : t('player.play')} (Space)`}>{playing ? <Icon.pause /> : <Icon.play />}</button>
          <button className="ic mute" onClick={toggleMute} title={`${t('player.mute')} (M)`}>{muted || volume === 0 ? <Icon.mute /> : <Icon.volume />}</button>
          <input className="vol" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume}
            onChange={e => { const v = Number(e.target.value); setVolume(v); if (video.current) { video.current.volume = v; video.current.muted = v === 0; setMuted(v === 0) } }} aria-label="volume" />
          <span className="time">{fmt(now)}{live && !vod ? '' : ` / ${fmt(total)}`}</span>
          <span className="grow" />
          {action}
          {onSnapshot && <button className="ic" onClick={() => void snapshot()} title={t('player.shot')}><Icon.camera /></button>}
          {onClip && <button className={`ic ${clipIn !== null ? 'on rec' : ''}`} onClick={() => void clip()} title={clipIn === null ? t('player.clip') : t('player.clip.end')}><Icon.scissors /></button>}
          {allMenus.map(m => (
            <button key={m.id} className={`${m.label ? 'pill' : 'ic'} dshl-menubtn ${menu === m.id || m.on ? 'on' : ''}`} title={m.title} onClick={() => setMenu(v => (v === m.id ? null : m.id))}>
              {m.icon}{m.label && <span className="txt">{m.label}</span>}
              {m.id === 'cc' && ccOn && current?.polished && <span className="dshl-okmark" title={t('player.polished')}><Icon.check /></span>}
              {m.label && <span className="caret" />}
            </button>
          ))}
          {!full && !pageFull && <button className={`ic theater ${theater ? 'on' : ''}`} onClick={onTheater} title={`${t('player.theater')} (T)`}><Icon.theater /></button>}
          <button className="ic" onClick={toggleFull} title={`${t('player.fullscreen')} (F)`}>{full || pageFull ? <Icon.exitFull /> : <Icon.full />}</button>
        </div>
      </div>
    </div>
  )
})
