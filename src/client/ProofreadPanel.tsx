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

  return (
    <div className="dshl-panel dshl-proof">
      <p className="note">{t('pr.intro')}</p>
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
      {(err || st?.error) && <p className="bad">{err || st?.error}</p>}
      {st && (st.status !== 'idle' || kept.length > 0) && (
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
