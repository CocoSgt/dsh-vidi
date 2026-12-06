import { useEffect, useRef, useState } from 'react'
import type { LiveKey } from './locales.ts'

interface Change { id: number; start: number; before: string; after: string; why?: string; source?: string; undone?: boolean }
interface State {
  status: 'idle' | 'running' | 'done' | 'stopped' | 'error'
  images: string[]; model?: string; stage?: 'slides' | 'lines'; done: number; total: number
  changes: Change[]; error?: string; failed?: number
}

const CLOCK = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)

async function post(body: unknown): Promise<State> {
  const r = await fetch('/live/api/proofread', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok && !j.status) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j
}

/**
 * Three-way proofreading: the transcript, the sound and photos from the event (slides) go to a model that
 * hears and sees; each fix is listed here, with a way back.
 */
export function ProofreadPanel(props: { jobId: string; hasKey: boolean; seek: (s: number) => void; openSettings: () => void; t: (k: LiveKey) => string }) {
  const { jobId, hasKey, seek, openSettings, t } = props
  const [st, setSt] = useState<State | null>(null)
  const [err, setErr] = useState('')
  const [folder, setFolder] = useState('')
  const [uploading, setUploading] = useState(0)
  // A long list of pictures shows its first few until opened.
  const [allShown, setAllShown] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const load = () => fetch(`/live/api/proofread?jobId=${encodeURIComponent(jobId)}`).then(r => r.json()).then((s: State) => {
    setSt(s)
    clearTimeout(timer.current)
    if (s.status === 'running') timer.current = setTimeout(load, 1500)
  }).catch(() => {})
  useEffect(() => { void load(); return () => clearTimeout(timer.current) }, [jobId]) // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (body: Record<string, unknown>) => {
    setErr('')
    try { const s = await post({ jobId, ...body }); setSt(s); if (s.status === 'running') { clearTimeout(timer.current); timer.current = setTimeout(load, 1500) } } catch (e) { setErr((e as Error).message) }
  }
  const images = st?.images ?? []
  const addPaths = (paths: string[]) => act({ action: 'images', images: [...images, ...paths] })
  // Pictures picked in the browser are uploaded to Vidi first (the host reads them from there).
  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    const paths: string[] = []
    setUploading(files.length)
    for (const f of Array.from(files)) {
      try {
        const r = await fetch(`/live/api/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f })
        const j = await r.json()
        if (j.path) paths.push(j.path)
      } catch {}
      setUploading(n => n - 1)
    }
    await addPaths(paths)
  }
  const running = st?.status === 'running'
  const kept = (st?.changes ?? []).filter(c => !c.undone)
  // Two ways: the transcript made here checked against the sound and pictures, or a reference text
  // (a stenographer's or official transcript) taken as the base and checked against them.
  const [mode, setModeRaw] = useState<'transcript' | 'reference'>(() => { try { return localStorage.getItem('dsh-live.proofMode') === 'reference' ? 'reference' : 'transcript' } catch { return 'transcript' } })
  const setMode = (m: 'transcript' | 'reference') => { setModeRaw(m); try { localStorage.setItem('dsh-live.proofMode', m) } catch {} }

  return (
    <div className="dshl-panel dshl-proof">
      <div className="dshl-seg wide">
        <button className={mode === 'transcript' ? 'on' : ''} onClick={() => setMode('transcript')}>{t('pr.mode.transcript')}</button>
        <button className={mode === 'reference' ? 'on' : ''} onClick={() => setMode('reference')}>{t('pr.mode.reference')}</button>
      </div>
      <p className="note">{t(mode === 'reference' ? 'ref.intro' : 'pr.intro')}</p>
      {mode === 'reference' && <ReferenceText jobId={jobId} t={t} />}
      <div className="grp">
        <span className="cap">{t('pr.images').replace('{n}', String(images.length))}</span>
        {images.length > 0 && (
          <div className="chips">
            {(allShown ? images : images.slice(0, 6)).map(p => (
              <span key={p} className="chip" data-tip={p}>{nameOf(p)}
                {!running && <button aria-label={t('pr.remove')} onClick={() => void act({ action: 'images', images: images.filter(x => x !== p) })}>×</button>}
              </span>
            ))}
            {images.length > 6 && <button className="dshl-link" onClick={() => setAllShown(!allShown)}>{allShown ? t('pr.fewer') : t('pr.more').replace('{n}', String(images.length - 6))}</button>}
          </div>
        )}
        <div className="row">
          <button className="dshl-btn small" disabled={running || uploading > 0} onClick={() => file.current?.click()}>{uploading ? t('pr.uploading').replace('{n}', String(uploading)) : t('pr.pick')}</button>
          <input ref={file} type="file" accept="image/*,.heic,.heif" multiple hidden onChange={e => { void upload(e.target.files); e.target.value = '' }} />
          <input className="path" placeholder={t('pr.folder')} value={folder} disabled={running} spellCheck={false}
            onChange={e => setFolder(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && folder.trim()) { void addPaths([folder.trim()]); setFolder('') } }} />
          <button className="dshl-btn small" disabled={running || !folder.trim()} onClick={() => { void addPaths([folder.trim()]); setFolder('') }}>{t('pr.add')}</button>
        </div>
      </div>
      {!hasKey ? (
        <div className="row"><span className="bad">{t('pr.noKey')}</span><button className="dshl-link" onClick={openSettings}>{t('pr.settings')}</button></div>
      ) : mode === 'reference' ? (
        <ReferenceRun jobId={jobId} images={images.length} t={t} />
      ) : running ? (
        <div className="row">
          <div className="dshl-btn block progress" style={{ ['--p' as string]: `${st!.stage === 'slides' ? Math.round((st!.done / Math.max(1, images.length)) * 100) : Math.round((st!.done / Math.max(1, st!.total)) * 100)}%` }}>
            {st!.stage === 'slides' ? t('pr.readingSlides').replace('{d}', String(st!.done)).replace('{n}', String(images.length)) : t('pr.running').replace('{d}', String(st!.done)).replace('{n}', String(st!.total))}
          </div>
          <button className="dshl-btn small" onClick={() => void act({ action: 'stop' })}>{t('pr.stop')}</button>
        </div>
      ) : (
        <button className="dshl-btn block primary" onClick={() => void act({ action: 'start' })}>{st?.status === 'done' || st?.status === 'stopped' ? t('pr.again') : t('pr.start')}</button>
      )}
      {mode === 'transcript' && (err || st?.error) && <p className="bad">{err || st?.error}</p>}
      {mode === 'transcript' && st && (st.status !== 'idle' || kept.length > 0) && (
        <div className="grp">
          <span className="cap">
            {t('pr.changes').replace('{n}', String(kept.length))}{st.model ? ` · ${st.model}` : ''}{st.failed ? ` · ${t('pr.failed').replace('{n}', String(st.failed))}` : ''}
            {kept.length > 0 && <a className="dshl-link" href={`/live/api/proofread/changes?jobId=${encodeURIComponent(jobId)}`} download>{t('pr.download')}</a>}
          </span>
          <div className="list">
            {st.changes.map((c, i) => (
              <div key={`${c.id}-${i}`} className={`change ${c.undone ? 'undone' : ''}`}>
                <button className="ts" onClick={() => seek(c.start)}>{CLOCK(c.start)}</button>
                <div className="body">
                  <del>{c.before}</del>
                  <ins>{c.after}</ins>
                  {c.why && <span className="why">{c.why}</span>}
                </div>
                {!c.undone && <button className="dshl-link" data-tip={t('pr.undo.tip')} onClick={() => void act({ action: 'undo', id: c.id })}>{t('pr.undo')}</button>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

interface RefState {
  status: 'idle' | 'running' | 'done' | 'stopped' | 'error'
  chars: number; model?: string; done: number; total: number
  lines: { start: number; end: number; text: string }[]
  changes: { from: string; to: string; basis?: string; confidence?: string }[]
  applied?: boolean; error?: string; startedAt?: number; finishedAt?: number
}

async function refPost(body: unknown): Promise<RefState> {
  const r = await fetch('/live/api/reference', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j
}

/** The reference text: pasted, or read from a .txt / .md file; saved with the video when it changes. */
function ReferenceText(props: { jobId: string; t: (k: LiveKey) => string }) {
  const { jobId, t } = props
  const [text, setText] = useState('')
  const [saved, setSaved] = useState('')
  const file = useRef<HTMLInputElement>(null)
  useEffect(() => {
    fetch(`/live/api/reference/text?jobId=${encodeURIComponent(jobId)}`).then(r => r.json()).then(j => { setText(j.text ?? ''); setSaved(j.text ?? '') }).catch(() => {})
  }, [jobId])
  const save = (v: string) => { if (v !== saved) { setSaved(v); void refPost({ jobId, action: 'text', text: v }).then(() => window.dispatchEvent(new Event('dsh-vidi-ref'))).catch(() => {}) } }
  return (
    <div className="grp">
      <span className="cap">{t('ref.text').replace('{n}', text.trim() ? String(text.trim().length) : '0')}
        <button className="dshl-link" onClick={() => file.current?.click()}>{t('ref.import')}</button></span>
      <input ref={file} type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" hidden
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void f.text().then(v => { setText(v); save(v) }) }} />
      <textarea className="ref" placeholder={t('ref.paste')} value={text} spellCheck={false}
        onChange={e => setText(e.target.value)} onBlur={() => save(text)} />
    </div>
  )
}

/** Start, follow, and use the result: in place of the subtitles, or as a file (with or without times). */
function ReferenceRun(props: { jobId: string; images: number; t: (k: LiveKey) => string }) {
  const { jobId, images, t } = props
  const [st, setSt] = useState<RefState | null>(null)
  const [err, setErr] = useState('')
  const [fmt, setFmt] = useState<'md' | 'txt' | 'srt'>('md')
  const [times, setTimes] = useState(false)
  const [, tick] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const load = () => fetch(`/live/api/reference?jobId=${encodeURIComponent(jobId)}`).then(r => r.json()).then((s: RefState) => {
    setSt(s)
    clearTimeout(timer.current)
    if (s.status === 'running') timer.current = setTimeout(() => { tick(n => n + 1); void load() }, 2000)
  }).catch(() => {})
  useEffect(() => {
    void load()
    const again = () => void load()
    window.addEventListener('dsh-vidi-ref', again)
    return () => { clearTimeout(timer.current); window.removeEventListener('dsh-vidi-ref', again) }
  }, [jobId]) // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (action: string) => {
    setErr('')
    // Let the text box save what was typed first.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await new Promise(r => setTimeout(r, 50))
    try { setSt(await refPost({ jobId, action })); if (action === 'start') { clearTimeout(timer.current); timer.current = setTimeout(load, 2000) } } catch (e) { setErr((e as Error).message) }
  }
  const running = st?.status === 'running'
  const elapsed = st?.startedAt ? Math.round(((st.finishedAt && !running ? st.finishedAt : Date.now()) - st.startedAt) / 1000) : 0
  const has = (st?.lines.length ?? 0) > 0
  const q = (path: string, extra = '') => `/live/api/reference/${path}?jobId=${encodeURIComponent(jobId)}${extra}`
  return (
    <>
      {running ? (
        <div className="row">
          <div className="dshl-btn block progress" style={{ ['--p' as string]: `${Math.round((st!.done / Math.max(1, st!.total)) * 100)}%` }}>
            {t('ref.running').replace('{d}', String(st!.done + 1)).replace('{n}', String(st!.total)).replace('{t}', CLOCK(elapsed))}
          </div>
          <button className="dshl-btn small" onClick={() => void act('stop')}>{t('pr.stop')}</button>
        </div>
      ) : (
        <button className="dshl-btn block primary" disabled={!st?.chars} data-tip={images ? undefined : t('ref.noPictures')} onClick={() => void act('start')}>{has ? t('pr.again') : t('ref.start')}</button>
      )}
      {(err || st?.error) && <p className="bad">{err || st?.error}</p>}
      {has && !running && (
        <>
          <div className="grp">
            <span className="cap">{t('ref.result').replace('{n}', String(st!.lines.length)).replace('{c}', String(st!.changes.length))}{st!.model ? ` · ${st!.model}` : ''}{elapsed ? ` · ${CLOCK(elapsed)}` : ''}</span>
            <div className="row">
              {st!.applied
                ? <button className="dshl-btn small" onClick={() => void act('restore')}>{t('ref.restore')}</button>
                : <button className="dshl-btn small primary" data-tip={t('ref.apply.tip')} onClick={() => void act('apply')}>{t('ref.apply')}</button>}
            </div>
            <div className="row">
              <div className="dshl-seg">
                {(['md', 'txt', 'srt'] as const).map(f => <button key={f} className={fmt === f ? 'on' : ''} onClick={() => setFmt(f)}>{t(`dl.fmt.${f}` as LiveKey)}</button>)}
              </div>
              {fmt !== 'srt' && (
                <div className="dshl-seg">
                  <button className={times ? 'on' : ''} onClick={() => setTimes(true)}>{t('dl.times.on')}</button>
                  <button className={!times ? 'on' : ''} onClick={() => setTimes(false)}>{t('dl.times.off')}</button>
                </div>
              )}
            </div>
            <div className="row">
              <a className="dshl-btn small primary" href={q('export', `&format=${fmt}${fmt !== 'srt' && !times ? '&times=0' : ''}`)} download>{t('ref.download')}</a>
              <a className="dshl-link" href={q('changes')} download>{t('pr.download')}</a>
            </div>
          </div>
          <div className="list">
            {st!.changes.map((c, i) => (
              <div key={i} className="change">
                <span className="ts">{c.confidence ?? ''}</span>
                <div className="body">
                  {c.from ? <del>{c.from}</del> : <span className="why">{t('ref.added')}</span>}
                  <ins>{c.to}</ins>
                  {c.basis && <span className="why">{t('ref.basis').replace('{b}', c.basis)}</span>}
                </div>
                <span />
              </div>
            ))}
          </div>
        </>
      )}
    </>
  )
}
