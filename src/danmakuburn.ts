import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { layout, placed, scrollX, toAss, type Layout, type Placed } from './danmaku.ts'
import { spawnTool } from './proc.ts'

const run = promisify(execFile)

const FONT = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif'

interface Probe { width: number; height: number; fps: number; duration: number; bitrate?: number }

async function probe(file: string): Promise<Probe> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,bit_rate:format=duration,bit_rate', '-of', 'json', file], { timeout: 30_000 })
  const j = JSON.parse(stdout) as { streams?: Record<string, string | number>[]; format?: { duration?: string; bit_rate?: string } }
  const v = j.streams?.[0]
  if (!v) throw new Error('the recording has no picture')
  const rate = (r: unknown) => { const [a, b] = String(r ?? '').split('/').map(Number); return a && b ? a / b : 0 }
  const fps = rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30
  return {
    width: Number(v.width), height: Number(v.height), fps: Math.min(60, Math.max(15, Math.round(fps * 100) / 100)),
    duration: Number(j.format?.duration) || 0, bitrate: Number(v.bit_rate) || Number(j.format?.bit_rate) || undefined,
  }
}

let assFilter: Promise<boolean> | undefined
/** ffmpeg built with libass (Homebrew's current ffmpeg is not). */
const hasAss = () => (assFilter ??= run('ffmpeg', ['-hide_banner', '-filters'], { timeout: 15_000 }).then(r => /^\s*\S+\s+ass\s/m.test(r.stdout), () => false))

/** Encoder settings: the Mac's hardware encoder (several times faster), else x264. */
function encoder(p: Probe): string[] {
  if (process.platform === 'darwin') {
    const kbps = Math.round(Math.max(p.bitrate ? (p.bitrate / 1000) * 1.3 : 0, p.height >= 1000 ? 8000 : p.height >= 700 ? 4500 : 2500))
    return ['-c:v', 'h264_videotoolbox', '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`, '-bufsize', `${kbps * 2}k`]
  }
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21']
}

/** Progress lines of `-progress pipe:1` → 0..1. */
function onProgress(stream: NodeJS.ReadableStream, duration: number, report: (f: number) => void): void {
  let rest = ''
  stream.on('data', (d: Buffer) => {
    const lines = (rest + d.toString()).split('\n')
    rest = lines.pop() ?? ''
    for (const l of lines) {
      const m = /^out_time_us=(\d+)/.exec(l)
      if (m && duration > 0) report(Math.min(1, Number(m[1]) / 1e6 / duration))
    }
  })
}

function finish(p: ReturnType<typeof spawnTool>, log: () => string): Promise<void> {
  return new Promise((resolve, reject) => {
    p.on('exit', code => code === 0 ? resolve() : reject(new Error(log().trim().split('\n').slice(-3).join(' ').slice(-300) || `ffmpeg exited (${code})`)))
  })
}

/**
 * The recording with its danmaku drawn into the picture (a new file; the recording and the danmaku files
 * stay as they are). `pieces`: the recording's pieces.json. Reports 0..1 as it goes.
 */
export async function burnDanmaku(dir: string, pieces: string, source: string, out: string, report: (f: number) => void, signal?: AbortSignal): Promise<number> {
  const p = await probe(source)
  const list = placed(dir, pieces, p.duration || Infinity)
  if (!list.length) throw new Error('no danmaku were recorded for this video')
  const l = layout(list, { width: p.width, height: p.height })
  if (await hasAss()) await withAss(l, p, dir, source, out, report, signal)
  else await withCanvas(l, p, source, out, report, signal)
  return l.items.length
}

async function withAss(l: Layout, p: Probe, dir: string, source: string, out: string, report: (f: number) => void, signal?: AbortSignal): Promise<void> {
  const ass = join(dir, '.burn.ass')
  writeFileSync(ass, toAss(l))
  try {
    let err = ''
    const ff = spawnTool('ffmpeg', ['-v', 'error', '-y', '-nostdin', '-i', source, '-vf', `ass='${ass.replace(/'/g, "'\\''")}'`, ...encoder(p), '-c:a', 'copy', '-movflags', '+faststart', '-progress', 'pipe:1', out],
      { stdio: ['ignore', 'pipe', 'pipe'], signal })
    ff.stderr!.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-4000) })
    onProgress(ff.stdout!, p.duration, report)
    await finish(ff, () => err)
  } finally {
    rmSync(ass, { force: true })
  }
}

/**
 * Without libass: every frame of danmaku is drawn here (the same layout) and laid over the picture by ffmpeg.
 * Frames with nothing on screen are one shared empty frame.
 */
async function withCanvas(l: Layout, p: Probe, source: string, out: string, report: (f: number) => void, signal?: AbortSignal): Promise<void> {
  const lib = await import('@napi-rs/canvas').catch(() => undefined) as typeof import('@napi-rs/canvas') | undefined
  if (!lib) throw new Error('danmaku cannot be drawn on this computer (no canvas library, and ffmpeg has no libass)')
  const { width: W, height: H, size, duration: D } = l
  const canvas = lib.createCanvas(W, H)
  const g = canvas.getContext('2d')
  g.font = `bold ${size}px ${FONT}`
  g.textBaseline = 'top'
  g.lineJoin = 'round'
  const empty: Buffer = Buffer.alloc(W * H * 4)
  const frames = Math.ceil(p.duration * p.fps)
  let err = ''
  const ff = spawnTool('ffmpeg', [
    '-v', 'error', '-y', '-i', source,
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-framerate', String(p.fps), '-i', 'pipe:0',
    '-filter_complex', '[0:v][1:v]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[v]',
    '-map', '[v]', '-map', '0:a?', ...encoder(p), '-c:a', 'copy', '-movflags', '+faststart', '-progress', 'pipe:1', out,
  ], { stdio: ['pipe', 'pipe', 'pipe'], signal })
  ff.stderr!.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-4000) })
  onProgress(ff.stdout!, p.duration, report)
  const done = finish(ff, () => err)
  done.catch(() => {})
  const sink = ff.stdin!
  let closed = false
  sink.on('error', () => { closed = true })
  ff.on('exit', () => { closed = true })
  const items = l.items
  let next = 0
  let active: Placed[] = []
  for (let f = 0; f < frames && !closed; f++) {
    const t = f / p.fps
    while (next < items.length && items[next]!.start <= t) active.push(items[next++]!)
    active = active.filter(x => x.end > t)
    let frame: Buffer = empty
    if (active.length) {
      g.clearRect(0, 0, W, H)
      for (const x of active) draw(g, x, x.kind === 'scroll' ? scrollX(x, t, W, D) : (W - g.measureText(x.text).width) / 2, size)
      frame = Buffer.from(g.getImageData(0, 0, W, H).data.buffer)
    }
    if (!sink.write(frame)) await Promise.race([once(sink, 'drain'), once(ff, 'exit')])
  }
  sink.end()
  await done
}

type Ctx = ReturnType<ReturnType<typeof import('@napi-rs/canvas').createCanvas>['getContext']>

function draw(g: Ctx, p: Placed, x: number, size: number): void {
  const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`
  if (p.sc) {
    const w = g.measureText(p.text).width
    g.fillStyle = 'rgba(0,0,0,0.5)'
    g.fillRect(x - size * 0.3, p.y - size * 0.1, w + size * 0.6, size * 1.25)
    g.fillStyle = '#ffd700'
    g.fillText(p.text, x, p.y)
    return
  }
  g.lineWidth = Math.max(2, size / 10)
  g.strokeStyle = 'rgba(0,0,0,0.65)'
  g.strokeText(p.text, x, p.y)
  g.fillStyle = p.color !== undefined ? hex(p.color) : 'rgba(255,255,255,0.92)'
  g.fillText(p.text, x, p.y)
}
