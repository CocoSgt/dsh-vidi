import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliDecompressSync, inflateSync } from 'node:zlib'

const run = promisify(execFile)

/**
 * Danmaku of a Bilibili live room, recorded while the stream is recorded. The video stream carries
 * none (viewers' players draw them over the picture), so they come from the room's own message feed:
 * each one is saved to danmaku.jsonl with the moment it arrived. pieces.json says which moment of the
 * recording each stretch of the stream began at, so every danmaku finds its place in the recording
 * (also across a reconnect, where the recording skips what was missed). Nothing is drawn into the
 * recording: danmaku.ass / danmaku.xml are made from these, and a copy with them burned in on request.
 */

/** The room number in a live.bilibili.com link. */
export function bilibiliRoom(url: string): number | undefined {
  const m = /^https?:\/\/live\.bilibili\.com\/(?:h5\/|blanc\/)?(\d+)/i.exec(url)
  return m ? Number(m[1]) : undefined
}

export interface Danmaku {
  /** When it arrived (ms since 1970). */
  t: number
  kind: 'dm' | 'sc'
  text: string
  user?: string
  uid?: number
  /** 0xRRGGBB. */
  color?: number
  /** 1 scrolling, 4 bottom, 5 top (Bilibili's numbers). */
  mode?: number
  /** Super Chat price (yuan). */
  price?: number
}

export interface DanmakuState {
  state: 'connecting' | 'on' | 'retrying' | 'off' | 'error'
  count: number
  /** Logged in (full user names) or not (Bilibili masks names for guests). */
  login: boolean
  error?: string
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

/**
 * The user's bilibili.com cookies from their browser, through yt-dlp (which already reads browser logins
 * for videos). yt-dlp writes its whole cookie jar to a file: it goes to a private temporary folder, only
 * the bilibili.com lines are kept, and the file is removed at once.
 */
export async function bilibiliCookies(browser: string, url: string): Promise<Record<string, string>> {
  const tmp = mkdtempSync(join(tmpdir(), 'vidi-ck-'))
  const file = join(tmp, 'jar.txt')
  try {
    await run('yt-dlp', ['--no-warnings', '--cookies-from-browser', browser, '--cookies', file, '--skip-download', '--ignore-no-formats-error', '--print', 'id', url], { timeout: 90_000 }).catch(() => {})
    const out: Record<string, string> = {}
    if (!existsSync(file)) return out
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const f = line.replace(/^#HttpOnly_/, '').split('\t')
      if (f.length < 7 || !/(^|\.)bilibili\.com$/i.test(f[0]!)) continue
      out[f[5]!] = f[6]!.trim()
    }
    return out
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const cookieLine = (c: Record<string, string>) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ')

/** Packets of the feed: 16-byte header (length, header length, version, operation, sequence), then the body. */
export function packet(op: number, body: string | Buffer): Buffer {
  const b = typeof body === 'string' ? Buffer.from(body) : body
  const h = Buffer.alloc(16)
  h.writeUInt32BE(16 + b.length, 0)
  h.writeUInt16BE(16, 4)
  h.writeUInt16BE(1, 6)
  h.writeUInt32BE(op, 8)
  h.writeUInt32BE(1, 12)
  return Buffer.concat([h, b])
}

/** Every message in a frame of the feed (compressed bodies hold more packets). */
export function unpack(buf: Buffer, out: { op: number; body: Buffer }[] = []): { op: number; body: Buffer }[] {
  let at = 0
  while (at + 16 <= buf.length) {
    const len = buf.readUInt32BE(at), head = buf.readUInt16BE(at + 4), ver = buf.readUInt16BE(at + 6), op = buf.readUInt32BE(at + 8)
    if (len < head || at + len > buf.length) break
    const body = buf.subarray(at + head, at + len)
    if (op === 5 && ver === 2) unpack(inflateSync(body), out)
    else if (op === 5 && ver === 3) unpack(brotliDecompressSync(body), out)
    else out.push({ op, body })
    at += len
  }
  return out
}

/** One message of the room as a danmaku worth keeping (danmaku and Super Chats), or undefined. */
export function toDanmaku(msg: Record<string, any>, now: number): Danmaku | undefined {
  const cmd = String(msg.cmd ?? '')
  if (cmd.startsWith('DANMU_MSG')) {
    const info = msg.info as any[]
    if (!Array.isArray(info) || typeof info[1] !== 'string') return undefined
    const meta = info[0] ?? [], user = info[2] ?? []
    return {
      t: now, kind: 'dm', text: info[1], user: typeof user[1] === 'string' ? user[1] : undefined,
      uid: typeof user[0] === 'number' && user[0] > 0 ? user[0] : undefined,
      color: typeof meta[3] === 'number' ? meta[3] : undefined, mode: typeof meta[1] === 'number' ? meta[1] : 1,
    }
  }
  if (cmd.startsWith('SUPER_CHAT_MESSAGE') && !cmd.includes('DELETE')) {
    const d = msg.data ?? {}
    if (typeof d.message !== 'string') return undefined
    return { t: now, kind: 'sc', text: d.message, user: d.user_info?.uname, uid: d.uid, price: Number(d.price) || undefined }
  }
  return undefined
}

/** Bilibili's request signature (WBI) on a query. */
export function wbiSign(params: Record<string, string | number>, imgKey: string, subKey: string, now = Date.now()): string {
  const raw = imgKey + subKey
  const mixin = MIXIN.map(i => raw[i] ?? '').join('').slice(0, 32)
  const all: Record<string, string> = { ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), wts: String(Math.round(now / 1000)) }
  const query = Object.keys(all).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(all[k]!.replace(/[!'()*]/g, ''))}`).join('&')
  return `${query}&w_rid=${createHash('md5').update(query + mixin).digest('hex')}`
}

export class BiliDanmaku {
  private ws?: WebSocket
  private beat?: ReturnType<typeof setInterval>
  private retry?: ReturnType<typeof setTimeout>
  private stopped = false
  private fails = 0
  readonly view: DanmakuState
  private readonly file: string

  constructor(
    private readonly room: number,
    dir: string,
    private readonly cookies: Record<string, string>,
    private readonly log: (m: string) => void,
    private readonly changed: () => void,
  ) {
    this.file = join(dir, 'danmaku.jsonl')
    let count = 0
    try { count = readFileSync(this.file, 'utf8').split('\n').filter(Boolean).length } catch {}
    this.view = { state: 'connecting', count, login: !!cookies.SESSDATA }
  }

  start(): void {
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.beat)
    clearTimeout(this.retry)
    try { this.ws?.close() } catch {}
    this.ws = undefined
    this.view.state = 'off'
    this.changed()
  }

  private async get(url: string): Promise<any> {
    const r = await fetch(url, { headers: { 'user-agent': UA, referer: 'https://live.bilibili.com/', ...(Object.keys(this.cookies).length ? { cookie: cookieLine(this.cookies) } : {}) }, signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r.json()
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    try {
      const init = await this.get(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${this.room}`)
      const roomId = Number(init?.data?.room_id) || this.room
      // The signature keys (given to guests too).
      const nav = await this.get('https://api.bilibili.com/x/web-interface/nav')
      const key = (u: unknown) => String(u ?? '').split('/').pop()!.split('.')[0]!
      const imgKey = key(nav?.data?.wbi_img?.img_url), subKey = key(nav?.data?.wbi_img?.sub_url)
      const info = await this.get(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${wbiSign({ id: roomId, type: 0, web_location: '444.8' }, imgKey, subKey)}`)
      if (info?.code !== 0) throw new Error(`getDanmuInfo ${info?.code} ${info?.message ?? ''}`.trim())
      let buvid = this.cookies.buvid3
      if (!buvid) buvid = (await this.get('https://api.bilibili.com/x/frontend/finger/spi'))?.data?.b_3
      const host = info.data.host_list?.[0] ?? { host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }
      const uid = Number(this.cookies.DedeUserID) || 0
      await this.open(`wss://${host.host}:${host.wss_port ?? 443}/sub`, { uid, roomid: roomId, protover: 3, buvid, platform: 'web', type: 2, key: info.data.token })
    } catch (err) {
      this.failed((err as Error).message)
    }
  }

  private open(url: string, auth: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { 'user-agent': UA, origin: 'https://live.bilibili.com' } } as never)
      ws.binaryType = 'arraybuffer'
      this.ws = ws
      let opened = false
      ws.onopen = () => {
        ws.send(packet(7, JSON.stringify(auth)))
        clearInterval(this.beat)
        this.beat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(packet(2, '[object Object]')) }, 30_000)
      }
      ws.onmessage = ev => {
        let msgs: { op: number; body: Buffer }[]
        try { msgs = unpack(Buffer.from(ev.data as ArrayBuffer)) } catch { return }
        for (const m of msgs) {
          if (m.op === 8) {
            opened = true
            this.fails = 0
            this.view.state = 'on'
            this.view.error = undefined
            this.log(`danmaku: room ${auth.roomid} connected${this.view.login ? '' : ' (not logged in: names are masked)'}`)
            this.changed()
            resolve()
          } else if (m.op === 5) {
            let d: Danmaku | undefined
            try { d = toDanmaku(JSON.parse(m.body.toString('utf8')), Date.now()) } catch {}
            if (!d) continue
            appendFileSync(this.file, JSON.stringify(d) + '\n')
            this.view.count++
          }
        }
      }
      ws.onerror = () => {}
      ws.onclose = ev => {
        clearInterval(this.beat)
        if (this.ws !== ws) return
        this.ws = undefined
        if (!opened) reject(new Error(`feed closed (${ev.code})`))
        else this.failed(`feed closed (${ev.code})`)
      }
    })
  }

  /** Lost or refused: try again, waiting longer each time (up to a minute); the recording carries on regardless. */
  private failed(why: string): void {
    if (this.stopped) return
    this.fails++
    const wait = Math.min(60_000, 2000 * 2 ** Math.min(this.fails - 1, 5))
    this.view.state = this.fails > 5 ? 'error' : 'retrying'
    this.view.error = why
    this.log(`danmaku: ${why}; again in ${wait / 1000} s`)
    this.changed()
    clearTimeout(this.retry)
    this.retry = setTimeout(() => void this.connect(), wait)
  }
}

// ── Into the recording ──

/** A stretch of the recording: from recording time `at` (s), the stream as it arrived from wall-clock `wall` (ms). */
export interface Piece { at: number; wall: number }

/** pieces.json lives in the recording's folder (each picture quality is a recording of its own). */
export function readPieces(file: string): Piece[] {
  try { return (JSON.parse(readFileSync(file, 'utf8')) as Piece[]).sort((a, b) => a.at - b.at) } catch { return [] }
}

export function addPiece(file: string, p: Piece): void {
  const all = readPieces(file).filter(x => Math.abs(x.at - p.at) > 0.01)
  writeFileSync(file, JSON.stringify([...all, p].sort((a, b) => a.at - b.at)))
}

/** Is a Bilibili room live now (undefined: could not tell)? */
export async function bilibiliLive(room: number): Promise<boolean | undefined> {
  try {
    const r = await fetch(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${room}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) })
    const j = (await r.json()) as { code?: number; data?: { live_status?: number } }
    return j.code === 0 ? j.data?.live_status === 1 : undefined
  } catch { return undefined }
}

/**
 * Danmaku placed in the recording (seconds), dropping those from a stretch that was not recorded (a
 * reconnect's gap). `pieces`: the recording's pieces.json.
 */
export function placed(dir: string, piecesFile: string, length = Infinity): (Danmaku & { at: number })[] {
  const pieces = readPieces(piecesFile)
  if (!pieces.length || !existsSync(join(dir, 'danmaku.jsonl'))) return []
  const out: (Danmaku & { at: number })[] = []
  for (const line of readFileSync(join(dir, 'danmaku.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue
    let d: Danmaku
    try { d = JSON.parse(line) as Danmaku } catch { continue }
    // The last stretch that had begun when it arrived.
    const i = pieces.findLastIndex(p => p.wall <= d.t)
    if (i < 0) continue
    const at = pieces[i]!.at + (d.t - pieces[i]!.wall) / 1000
    const next = pieces[i + 1]
    if (at < 0 || at > length || (next && at >= next.at)) continue
    out.push({ ...d, at })
  }
  return out.sort((a, b) => a.at - b.at)
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Bilibili's own danmaku file (players and danmaku tools read it). */
export function toXml(list: (Danmaku & { at: number })[]): string {
  const rows = list.map((d, i) => {
    const mode = d.kind === 'sc' ? 4 : d.mode ?? 1
    const hash = d.uid ? d.uid.toString(16) : '0'
    const text = d.kind === 'sc' ? `[SC ¥${d.price ?? ''}] ${d.user ? `${d.user}: ` : ''}${d.text}` : d.text
    return `<d p="${d.at.toFixed(3)},${mode},25,${d.color ?? 0xffffff},${Math.floor(d.t / 1000)},0,${hash},${i + 1}"${d.user ? ` user="${esc(d.user)}"` : ''}>${esc(text)}</d>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<i>\n<chatserver>chat.bilibili.com</chatserver>\n<chatid>0</chatid>\n<source>k-v</source>\n${rows.join('\n')}\n</i>\n`
}

const CJK = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/
/** Rough width of a line in pixels at font size `size` (CJK a full em, others about half). */
export function textWidth(text: string, size: number): number {
  let w = 0
  for (const ch of text) w += CJK.test(ch) ? size : /[\p{Emoji_Presentation}]/u.test(ch) ? size * 1.1 : size * 0.55
  return w
}

const assTime = (s: number) => {
  const cs = Math.max(0, Math.round(s * 100))
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`
}
const assText = (s: string) => s.replace(/\\/g, '\\\\').replace(/[{}]/g, m => (m === '{' ? '｛' : '｝')).replace(/\n/g, ' ')
const bgr = (rgb: number) => {
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255
  return `&H${[b, g, r].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase()}&`
}

export interface LayoutOptions { width?: number; height?: number; /** Seconds a scrolling danmaku takes to cross. */ duration?: number; /** Share of the height used by scrolling lines. */ area?: number }

/** One danmaku on screen: scrolling (x moves from the right edge to past the left), or held still at the top or bottom. */
export interface Placed {
  start: number
  end: number
  kind: 'scroll' | 'top' | 'bottom'
  sc: boolean
  text: string
  /** 0xRRGGBB, or undefined for white. */
  color?: number
  /** Top of the line, and its (estimated) width, in pixels. */
  y: number
  w: number
}

export interface Layout { width: number; height: number; size: number; duration: number; items: Placed[] }

/**
 * Where each danmaku goes, as a player lays them out: scrolling right to left in lanes that never overlap,
 * top/bottom ones held still, Super Chats held at the bottom. Danmaku that find no free lane are left out
 * (as players do when the screen is full).
 */
export function layout(list: (Danmaku & { at: number })[], o: LayoutOptions = {}): Layout {
  const W = o.width ?? 1920, H = o.height ?? 1080, D = o.duration ?? 9
  const size = Math.round(H * 0.048), lane = Math.round(size * 1.25)
  const scrollLanes = Math.max(1, Math.floor((H * (o.area ?? 0.75)) / lane))
  const fixedLanes = Math.max(1, Math.floor((H * 0.3) / lane))
  const scroll: { start: number; w: number }[] = []
  const top: number[] = [], bottom: number[] = []
  const items: Placed[] = []
  for (const d of list) {
    const sc = d.kind === 'sc'
    const text = (sc ? `SC ¥${d.price ?? ''} ${d.user ? `${d.user}：` : ''}${d.text}` : d.text).replace(/\s+/g, ' ').trim()
    if (!text) continue
    const w = textWidth(text, size)
    const color = d.color !== undefined && (d.color & 0xffffff) !== 0xffffff ? d.color & 0xffffff : undefined
    const mode = sc ? 4 : d.mode ?? 1
    if (mode === 4 || mode === 5) {
      const lanes = mode === 5 ? top : bottom
      const hold = sc ? 8 : 4
      let i = 0
      while (i < fixedLanes && (lanes[i] ?? -1) > d.at) i++
      if (i >= fixedLanes) continue
      lanes[i] = d.at + hold
      items.push({ start: d.at, end: d.at + hold, kind: mode === 5 ? 'top' : 'bottom', sc, text, color, w, y: mode === 5 ? lane * i + Math.round(size * 0.2) : H - lane * (i + 1) - Math.round(size * 0.2) })
      continue
    }
    // A lane is free when the last one in it has fully come on screen and will be off it before this one catches up.
    let pick = -1
    for (let i = 0; i < scrollLanes; i++) {
      const p = scroll[i]
      if (!p) { pick = i; break }
      const inAt = p.start + (D * p.w) / (W + p.w)
      const headLeftAt = d.at + (D * W) / (W + w)
      if (inAt <= d.at && headLeftAt >= p.start + D) { pick = i; break }
    }
    if (pick < 0) continue
    scroll[pick] = { start: d.at, w }
    items.push({ start: d.at, end: d.at + D, kind: 'scroll', sc, text, color, w, y: lane * pick + Math.round(size * 0.2) })
  }
  return { width: W, height: H, size, duration: D, items }
}

/** Where a scrolling danmaku's left edge is at time t. */
export function scrollX(p: Placed, t: number, width: number, duration: number): number {
  return width - ((width + p.w) * (t - p.start)) / duration
}

/** An ASS subtitle file that draws the laid-out danmaku (players load it next to the video; ffmpeg can burn it in). */
export function toAss(l: Layout): string {
  const { width: W, height: H, size } = l
  const events = l.items.map(p => {
    const colour = p.color !== undefined ? `\\c${bgr(p.color)}` : ''
    const style = p.sc ? 'SC' : 'DM'
    const pos = p.kind === 'scroll' ? `\\move(${W},${p.y},${Math.round(-p.w)},${p.y})` : `\\pos(${Math.round((W - p.w) / 2)},${p.y})`
    return `Dialogue: ${p.sc ? 2 : p.kind === 'scroll' ? 0 : 1},${assTime(p.start)},${assTime(p.end)},${style},,0,0,0,,{\\an7${pos}${colour}}${assText(p.text)}`
  })
  return [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: DM,PingFang SC,${size},&H20FFFFFF,&H20FFFFFF,&H60000000,&H00000000,1,0,0,0,100,100,0,0,1,${Math.max(1, Math.round(size / 20))},0,7,0,0,0,1`,
    `Style: SC,PingFang SC,${size},&H0000D7FF,&H0000D7FF,&H60000000,&H80000000,1,0,0,0,100,100,0,0,1,${Math.max(1, Math.round(size / 20))},0,7,0,0,0,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events, '',
  ].join('\n')
}

/** danmaku.xml and danmaku.ass next to the recording; how many danmaku went in (0: none, no files). */
export function writeDanmakuFiles(dir: string, piecesFile: string, video: { width?: number; height?: number; length?: number } = {}): number {
  const list = placed(dir, piecesFile, video.length)
  if (!list.length) return 0
  writeFileSync(join(dir, 'danmaku.xml'), toXml(list))
  writeFileSync(join(dir, 'danmaku.ass'), toAss(layout(list, { width: video.width, height: video.height })))
  return list.length
}
