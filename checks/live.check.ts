/**
 * Live recording from a link: a stream that drops is fetched again and recorded on into the same recording,
 * and danmaku find their place in it (also across the gap a reconnect leaves).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, deflateSync } from 'node:zlib'
import { bilibiliRoom, layout, packet, placed, scrollX, toAss, toDanmaku, toXml, unpack, wbiSign, type Danmaku } from '../src/danmaku.ts'
import { LiveJob, RECONNECT } from '../src/job.ts'
import { breakBefore, endsSentence, interludeLine } from '../src/paragraphs.ts'
import { exportCues } from '../src/export.ts'

let failed = 0
const check = async (name: string, fn: () => void | Promise<void>) => {
  try { await fn(); console.log(`  ok   ${name}`) } catch (err) { failed++; console.log(`  FAIL ${name}\n       ${(err as Error).message.split('\n')[0]}`) }
}

await check('a pause in the middle of a sentence does not start a new paragraph; one after a sentence does', () => {
  const l = (start: number, end: number, src: string, speaker = '俊杰') => ({ start, end, src, speaker })
  const cur = [l(4534.4, 4538, '很有感触，九十岁的老奶奶能去的地方很少。'), l(4538, 4543, '但是通过 Space Pro，她不仅能去到远方，还能回到过去，看到年轻时的自己')]
  assert.equal(breakBefore(cur, l(4546.2, 4547.2, '和家人。')), false)
  // Same speaker: one turn, whatever the pause; without speakers, a sentence end after a pause breaks.
  assert.equal(breakBefore([l(4514.6, 4518, '让他少一点遗憾。'), l(4518, 4519.6, '而这也是我的心愿。')], l(4527.6, 4529.6, '相信大家看完刚才的短片都会')), false)
  assert.equal(breakBefore([l(4514.6, 4518, '让他少一点遗憾。', ''), l(4518, 4519.6, '而这也是我的心愿。', '')], l(4527.6, 4529.6, '相信大家看完刚才的短片都会', '')), true)
  assert.equal(breakBefore([l(4514.6, 4518, '让他少一点遗憾。')], l(4560, 4562, '下一段')), true, 'a long silence ends the turn')
  assert.equal(breakBefore([l(1, 2, '那时候的 VR，'), l(2, 3, '画面是模糊的，', '')], l(3, 4, '字也看不清。')), false, 'an unlabelled line stays in its turn')
  assert.equal(breakBefore(cur, l(4546.2, 4547.2, '和家人。', '主持人')), true)
  assert.ok(endsSentence('Space Pro。') && endsSentence('Really?') && endsSentence('“好。”') && !endsSentence('U.S') && !endsSentence('version 2.'))
})

await check('a stretch with no speech (a film) is found and shown in its place in the transcript', () => {
  const c = (id: number, start: number, end: number, src: string) => ({ id, start, end, src, final: true, speaker: '俊杰' })
  const cues = [c(1, 4570, 4586, '接下来就让我们一起来感受一下。'), c(2, 4729, 4735, '最后我简单总结一下。'), c(3, 4736, 4740, '谢谢。')]
  const job: any = Object.assign(Object.create(LiveJob.prototype), new EventEmitter(), { cues, interludes: [], deps: { dir: mkdtempSync(join(tmpdir(), 'g-')), llm: () => undefined, log() {} }, summary: () => ({}), closing: new AbortController() })
  job.findInterludes()
  job.findInterludes()
  assert.deepEqual(job.interludes, [{ from: 4586, to: 4729 }])
  assert.equal(interludeLine({ from: 4586, to: 4729, text: '短片：舞者在月亮前起舞' }), '〔1:16:26–1:18:49 · 2 分 23 秒没有讲话：短片：舞者在月亮前起舞〕')
  const md = exportCues(cues as never, ['src'], 'md', '', job.interludes)
  assert.ok(md.indexOf('感受一下') < md.indexOf('〔1:16:26') && md.indexOf('〔1:16:26') < md.indexOf('总结一下'), md)
})

await check('a live room link gives its room number (and nothing else does)', () => {
  assert.equal(bilibiliRoom('https://live.bilibili.com/22057116'), 22057116)
  assert.equal(bilibiliRoom('https://live.bilibili.com/h5/22057116?x=1'), 22057116)
  assert.equal(bilibiliRoom('https://www.bilibili.com/video/BV1xx'), undefined)
})

await check('the feed: packets, zlib and brotli bodies holding several messages', () => {
  const msg = (text: string) => packet(5, JSON.stringify({ cmd: 'DANMU_MSG', info: [[0, 1, 25, 0xff0000], text, [42, 'amy']] }))
  const inner = Buffer.concat([msg('一'), msg('二')])
  const wrap = (ver: number, body: Buffer) => { const p = packet(5, body); p.writeUInt16BE(ver, 6); return p }
  const frame = Buffer.concat([packet(8, '{"code":0}'), wrap(2, deflateSync(inner)), wrap(3, brotliCompressSync(inner))])
  const got = unpack(frame)
  assert.deepEqual(got.map(m => m.op), [8, 5, 5, 5, 5])
  const d = toDanmaku(JSON.parse(got[1]!.body.toString()), 1000)
  assert.deepEqual(d, { t: 1000, kind: 'dm', text: '一', user: 'amy', uid: 42, color: 0xff0000, mode: 1 })
})

await check('Super Chats are kept, other messages are not', () => {
  assert.equal(toDanmaku({ cmd: 'SUPER_CHAT_MESSAGE', data: { message: 'hi', price: 30, uid: 1, user_info: { uname: 'bo' } } }, 5)?.price, 30)
  assert.equal(toDanmaku({ cmd: 'SEND_GIFT', data: {} }, 5), undefined)
  assert.equal(toDanmaku({ cmd: 'DANMU_MSG:4:0:2:2:2:0', info: [[0, 1], 'x', [1, 'u']] }, 5)?.text, 'x')
})

await check('the request signature matches Bilibili’s published example', () => {
  const q = wbiSign({ foo: '114', bar: '514', zab: 1919810 }, '7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45', 1702204169_000)
  assert.equal(q, 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4')
})

await check('danmaku are placed by the stretch they arrived in; those from a reconnect’s gap are left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-'))
  const pieces = join(dir, 'pieces.json')
  // Recording 0–100 s from wall 1 000 000; the stream dropped, and came back 30 s later as recording 100 s on.
  writeFileSync(pieces, JSON.stringify([{ at: 0, wall: 1_000_000 }, { at: 100, wall: 1_130_000 }]))
  const dm = (t: number, text: string): Danmaku => ({ t, kind: 'dm', text, mode: 1 })
  writeFileSync(join(dir, 'danmaku.jsonl'), [dm(999_000, 'before'), dm(1_010_000, 'a'), dm(1_115_000, 'gap'), dm(1_140_000, 'b'), dm(1_400_000, 'after end')].map(x => JSON.stringify(x)).join('\n'))
  const got = placed(dir, pieces, 200)
  assert.deepEqual(got.map(x => [x.text, x.at]), [['a', 10], ['b', 110]])
})

await check('scrolling danmaku never overlap in a lane, and a full screen drops the extra ones', () => {
  const list = Array.from({ length: 400 }, (_, i) => ({ t: 0, at: i * 0.05, kind: 'dm' as const, text: i % 3 ? '哈哈哈哈哈哈' : 'a much longer line of danmaku text here', mode: 1 }))
  const l = layout(list, { width: 1280, height: 720 })
  assert.ok(l.items.length > 20 && l.items.length < list.length, `${l.items.length} shown`)
  const byLane = new Map<number, typeof l.items>()
  for (const p of l.items) byLane.set(p.y, [...(byLane.get(p.y) ?? []), p])
  for (const lane of byLane.values()) {
    for (let i = 1; i < lane.length; i++) {
      const a = lane[i - 1]!, b = lane[i]!
      // Sampled across their time together: b's left edge stays right of a's right edge.
      for (let t = b.start; t < a.end; t += 0.1) assert.ok(scrollX(b, t, l.width, l.duration) >= scrollX(a, t, l.width, l.duration) + a.w - 0.5, `overlap at ${t}`)
    }
  }
  const ass = toAss(l)
  assert.match(ass, /PlayResX: 1280/)
  assert.equal(ass.split('\nDialogue:').length - 1, l.items.length)
  assert.match(toXml(list.slice(0, 2)), /<d p="0\.050,1,25,16777215,0,0,0,2">/)
})

// Needs a real ffmpeg (not on the publish runner): skipped there, run on a Mac.
let ffmpeg = true
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { ffmpeg = false }
if (!ffmpeg) console.log('  skip a live stream that drops is fetched again (no ffmpeg here)')
else await check('a live stream that drops is fetched again and recorded on: one recording, no jump in time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rec-'))
  Object.assign(RECONNECT, { wait: 200, giveUp: 1500, offline: 1500 })
  let fetches = 0, end: { status: string; message?: string } | undefined
  const part = (hz: number) => ({ args: ['-re', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=3', '-f', 'lavfi', '-i', `sine=f=${hz}:d=3`], video: '0:v', audio: '1:a', vcodec: 'rawvideo' })
  const job: any = Object.assign(Object.create(LiveJob.prototype), new EventEmitter(), {
    id: 't', opts: { source: 'url', url: 'https://example.com/live', tgtLangs: [] }, deps: { dir, log() {} }, status: 'running', vod: false,
    hlsName: 'hls', cues: [], recCache: { at: 0, sec: 0 }, subs: { state: 'off', at: 0 },
  })
  job.summary = () => ({})
  job.setStatus = (status: string, message?: string) => { job.status = status; end = { status, message } }
  // First fetch again: the stream is back; after that the site no longer has it live.
  job.resolve = async () => { if (++fetches > 1) throw new Error('offline'); return part(880) }
  job.spawnFfmpeg(part(440))
  for (let i = 0; i < 150 && !end; i++) await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(end, { status: 'stopped', message: 'ended' })
  const m3u8 = readFileSync(join(dir, 'hls', 'index.m3u8'), 'utf8')
  assert.match(m3u8, /#EXT-X-DISCONTINUITY/)
  assert.match(m3u8, /#EXT-X-ENDLIST/)
  assert.ok(existsSync(join(dir, 'recording.mp4')))
  const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, 'recording.mp4')]).toString())
  assert.ok(Math.abs(dur - 6) < 0.3, `recording is ${dur} s`)
  const pieces = JSON.parse(readFileSync(join(dir, 'hls', 'pieces.json'), 'utf8')) as { at: number }[]
  assert.equal(pieces.length, 2)
  assert.ok(pieces[0]!.at === 0 && Math.abs(pieces[1]!.at - 3) < 0.2, JSON.stringify(pieces))
})

if (ffmpeg) await check('a recording that hangs (writes nothing new) is restarted and recorded on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rec-'))
  Object.assign(RECONNECT, { wait: 200, giveUp: 1500, offline: 1500, stall: 2500 })
  let fetches = 0, end: { status: string; message?: string } | undefined
  const part = (d: number) => ({ args: ['-re', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=25:d=${d}`, '-f', 'lavfi', '-i', `sine=f=440:d=${d}`], video: '0:v', audio: '1:a', vcodec: 'rawvideo' })
  const job: any = Object.assign(Object.create(LiveJob.prototype), new EventEmitter(), {
    id: 't', opts: { source: 'url', url: 'https://example.com/live', tgtLangs: [] }, deps: { dir, log() {} }, status: 'running', vod: false,
    hlsName: 'hls', cues: [], recCache: { at: 0, sec: 0 }, subs: { state: 'off', at: 0 },
  })
  job.summary = () => ({})
  job.setStatus = (status: string, message?: string) => { job.status = status; end = { status, message } }
  job.resolve = async () => { if (++fetches > 1) throw new Error('offline'); return part(3) }
  job.spawnFfmpeg(part(60))
  // Let it write a few segments, then freeze it (like an ffmpeg stuck on a read that never returns).
  for (let i = 0; i < 50 && job.segments().length < 2; i++) await new Promise(r => setTimeout(r, 100))
  const stuck = job.ffmpeg
  stuck.kill('SIGSTOP')
  for (let i = 0; i < 200 && !end; i++) await new Promise(r => setTimeout(r, 100))
  try { stuck.kill('SIGKILL') } catch {}
  assert.deepEqual(end, { status: 'stopped', message: 'ended' })
  assert.equal(fetches >= 1, true, 'fetched again')
  assert.match(readFileSync(join(dir, 'hls', 'index.m3u8'), 'utf8'), /#EXT-X-DISCONTINUITY/)
  assert.match(readFileSync(join(dir, 'ffmpeg.log'), 'utf8'), /no new segment/)
})

console.log(failed ? `${failed} failed` : 'live: ok')
process.exit(failed ? 1 : 0)
