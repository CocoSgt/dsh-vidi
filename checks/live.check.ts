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
import { referencePrompt, seconds, splitReference, timeLines } from '../src/reference.ts'
import { LocalProvider } from '../src/providers/local.ts'
import { roomSegments } from '../src/providers/cloud.ts'
import { borrowsFrom, closestSlides, imageFiles, Proofreader, stretches } from '../src/proofread.ts'
import { mkdirSync } from 'node:fs'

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

await check('a transcript without timestamps: paragraphs with the speaker, no clock, no silence lines', () => {
  const c = (id: number, start: number, end: number, src: string, speaker?: string) => ({ id, start, end, src, final: true, speaker })
  const cues = [c(1, 61, 63, '大家好。', '闫俊杰'), c(2, 63, 66, '今天讲三件事。', '闫俊杰'), c(3, 300, 302, '谢谢。', '主持人')]
  const md = exportCues(cues as never, ['src'], 'md', 'T', [{ from: 66, to: 300 }], { times: false })
  assert.equal(md, '# T\n\n**闫俊杰**\n\n大家好。  \n今天讲三件事。\n\n**主持人**\n\n谢谢。\n')
  assert.doesNotMatch(exportCues(cues.map(x => ({ ...x, speaker: undefined })) as never, ['src'], 'txt', '', [], { times: false }), /\d:\d\d/)
  assert.match(exportCues(cues as never, ['src'], 'md', ''), /\*\*闫俊杰 · 1:01\*\*/)
})

await check('proofreading: stretches of about 90 s cut between lines; pictures picked by shared text; folders give their pictures', () => {
  const c = (id: number, start: number) => ({ id, start, end: start + 5, src: `第${id}句`, final: true })
  const segs = stretches(Array.from({ length: 40 }, (_, i) => c(i, i * 6)) as never)
  assert.ok(segs.length >= 2 && segs.every(s => s.at(-1)!.end - s[0]!.start <= 120), String(segs.map(s => s.length)))
  assert.equal(segs.flat().length, 40)
  const slides = [{ file: 'a', name: 'a', text: 'MiniMax M3 强化学习 RL 训练框架', terms: ['MiniMax M3', 'Forge'] }, { file: 'b', name: 'b', text: '算力 集群 万卡', terms: ['万卡集群'] }]
  assert.deepEqual(closestSlides(slides, '我们用两个月的时间做强化学习，在 M3 上').map(s => s.file), ['a'])
  assert.deepEqual(closestSlides(slides, '今天天气不错'), [])
  const dir = mkdtempSync(join(tmpdir(), 'pics-'))
  for (const n of ['10.jpg', '2.JPG', 'x.txt', '.hidden.png']) writeFileSync(join(dir, n), '')
  mkdirSync(join(dir, 'sub'))
  assert.deepEqual(imageFiles([dir]).map(f => f.slice(dir.length + 1)), ['2.JPG', '10.jpg'])
})

await check('proofreading: a fix that repeats the neighbouring line is not taken; a real correction is', () => {
  const prev = '然后，那具体来说呢，就是说，首先，我们先构建我们的infra，'
  assert.equal(borrowsFrom('然后呢，可能80%的这个数据，从我们的集群', '我们先构建我们的infra，可能80%的这个基建，从我们的集群', [prev, '']), true)
  assert.equal(borrowsFrom('我们先构建我们的模型，', '我们先构建我们的infra，', ['就是我们大家基本上', '然后呢，可能80%']), false)
})

await check('proofreading writes the fixes back, lists them, and an undo puts a line back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-'))
  const cues = [{ id: 1, start: 0, end: 4, src: '我们在做 mini max 的 m 三', final: true }, { id: 2, start: 4, end: 8, src: '用了两个月做强化学习', final: true }]
  const job = {
    id: 'j', title: 'T', cues, dir: () => dir, audio: async () => Buffer.alloc(100), glossaryText: () => '', addUsage() {},
    correctCue(id: number, text: string) { const x = cues.find(c => c.id === id)!; x.src = text; (x as any).edited = true; return x as never },
  }
  const pr = new Proofreader(job, { key: () => 'k', model: async () => 'gemini-4-carbon', log() {}, onState() {} })
  ;(pr as any).ask = async () => ({ fixes: [{ id: 1, text: '我们在做 MiniMax 的 M3', why: '按 PPT', source: 'picture' }, { id: 2, text: '两个', why: 'too short: refused' }] })
  pr.start()
  for (let i = 0; i < 50 && pr.state.status === 'running'; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(pr.state.status, 'done')
  assert.deepEqual(pr.state.changes.map(c => [c.id, c.after]), [[1, '我们在做 MiniMax 的 M3']])
  assert.match(readFileSync(join(dir, 'proofread.md'), 'utf8'), /~~我们在做 mini max 的 m 三~~ → 我们在做 MiniMax 的 M3/)
  assert.ok(pr.undo(1))
  assert.equal(cues[0]!.src, '我们在做 mini max 的 m 三')
})

await check('a file read fast: chunks go out several at once, lines still come back in order', async () => {
  let inFlight = 0, most = 0
  const engine = { name: 'x', async transcribe(wav: Buffer) {
    inFlight++; most = Math.max(most, inFlight)
    const n = wav.readInt16LE(44 + 2) // which chunk (written into its first sample below)
    await new Promise(r => setTimeout(r, n % 2 ? 5 : 40)) // odd chunks answer first
    inFlight--
    return { text: `第${n}段话说完了。` }
  } }
  const p = new LocalProvider({ engine, lang: 'zh', minSec: 1, maxSec: 1, parallel: 4 })
  const got: string[] = []
  await p.start(c => got.push(c.src), () => {})
  for (let n = 0; n < 8; n++) { const b = Buffer.alloc(32000); for (let i = 0; i < 16000; i++) b.writeInt16LE(i === 1 ? n : (i % 2 ? 8000 : -8000), i * 2); p.push(b) }
  await p.stop()
  assert.ok(most >= 3, `at most ${most} at once`)
  assert.deepEqual(got.slice(0, 7), [0, 1, 2, 3, 4, 5, 6].map(n => `第${n}段话说完了。`))
})

await check('the large model\'s timed sentences: kept in order inside the chunk, or spread by length when the times are off', () => {
  assert.deepEqual(roomSegments([{ start: 0, text: '大家好。' }, { start: 3.5, text: '今天讲三件事。' }], 10), [{ start: 0, end: 3.5, text: '大家好。' }, { start: 3.5, end: 10, text: '今天讲三件事。' }])
  const spread = roomSegments([{ start: 8, text: 'ab' }, { start: 2, text: 'abcdef' }], 8)!
  assert.deepEqual(spread.map(x => [x.start, x.end]), [[0, 2], [2, 8]])
  assert.deepEqual(roomSegments([], 5), [])
  assert.equal(roomSegments(undefined, 5), undefined)
})

await check('reference proofreading: times read and repaired, the reference cut at sentence ends, the rules in the prompt', () => {
  assert.equal(seconds('02:05'), 125); assert.equal(seconds('1:02:05'), 3725); assert.equal(seconds('75.5'), 75.5); assert.equal(seconds('x'), undefined)
  const ls = timeLines([{ t: '00:00', text: '大家好。' }, { t: '00:10', text: '第二句话比较长一些。' }, { t: '00:05', text: '时间倒退了。' }, { t: '00:30', text: '最后。' }], 100, 140)
  assert.deepEqual(ls.map(l => Math.round(l.start)), [100, 110, 123, 130])
  assert.ok(ls.every((l, i) => i === 0 || l.start >= ls[i - 1]!.start) && ls.at(-1)!.end <= 140)
  assert.deepEqual(timeLines([{ text: '没有时间。' }, { text: '也没有。' }], 0, 10).map(l => l.start >= 0 && l.start < 10), [true, true])
  const parts = splitReference('第一句。第二句。\n第三句。第四句。', 2)
  assert.equal(parts.length, 2); assert.equal(parts.join(''), '第一句。第二句。\n第三句。第四句。'); assert.ok(parts[0]!.endsWith('。') || parts[0]!.endsWith('\n'))
  const pr = referencePrompt({ title: 'T', reference: 'REF', pictures: 3 })
  assert.match(pr, /绝不根据常识或照片猜/); assert.match(pr, /\[听不清\]/); assert.match(pr, /"t":"MM:SS"/); assert.ok(pr.endsWith('REF'))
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
