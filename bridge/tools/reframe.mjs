// reframe.mjs —— 修 DSH 会话日志的 zstd 帧结构（内容不动，只重排帧）。
//
// 背景（2026-12-01 实测）：DSH 的会话日志是「多个 zstd 帧首尾相接」，
// 而且硬性要求 **第 0 帧恰好是那一行 header**（见 dsh-session-persistence-jsonl：
// assertZstdHeaderFrame）。任何一个把所有内容重新压成「一整帧」的脚本（比如
// 2026-12-01 那次批量打补丁修坏事件）都会把日志变成：
//
//   corrupt Zstandard session log: first frame is not exactly one header line
//
// 结果是：GUI 侧这条会话从会话列表里消失（`session/list` 直接跳过它），
// 飞书镜像也读不到 —— 但**字节内容其实完好**，只是帧边界错了。
//
// 用法：
//   node reframe.mjs --check                 只体检，不改任何文件
//   node reframe.mjs --fix <id前缀> [...]    修指定会话（自动找文件）
//   node reframe.mjs --fix-all               修所有结构不合法的会话
//   加 --apply 才真正写盘；不加只打印将要做什么
//
// 安全：写盘前把原文件另存为 session.v4.jsonl.zstd.bak-reframe-<时间戳>，
// 并且先校验「重排前后解出来的 JSONL 逐字节一致」「首帧恰好一行 header」。

import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const MAGIC_BUF = Buffer.from(MAGIC)
const ROOT = join(process.env.USERPROFILE || '', '.dsh', 'sessions')
const FRAME_TARGET = 256 * 1024 // 每帧目标明文字节数（只是排版，不影响语义）
const COMPRESS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function isMagic(buf, i) {
  return i + 3 < buf.length && buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]
}

/** 逐帧扫出边界；中途结构坏了就返回坏掉的位置。 */
function scanFrames(buf) {
  const frames = []
  let i = 0
  while (i < buf.length) {
    if (!isMagic(buf, i)) return { frames, badAt: i }
    const start = i
    let probe = start + 4
    let end = -1
    // 从一个候选长度开始试解，失败就退到下一个「魔数」位置当帧尾——
    // 压缩数据里偶然出现的魔数字节不会骗过 desompress 的完整性校验。
    while (probe <= buf.length) {
      const next = buf.indexOf(MAGIC_BUF, probe)
      const candidateEnd = next === -1 ? buf.length : next
      try {
        zstdDecompressSync(buf.subarray(start, candidateEnd))
        end = candidateEnd
        break
      } catch {
        if (next === -1) break
        probe = next + 4
      }
    }
    if (end === -1) return { frames, badAt: start }
    frames.push({ start, end })
    i = end
  }
  return { frames, badAt: -1 }
}

function plaintextOf(buf, frames) {
  const parts = []
  for (const f of frames) parts.push(zstdDecompressSync(buf.subarray(f.start, f.end)))
  return Buffer.concat(parts)
}

/** 把明文重新切帧：第 0 帧只有 header 一行，其余按行边界切成若干帧。 */
function reframe(plaintext) {
  const nl = plaintext.indexOf(0x0a)
  if (nl === -1) throw new Error('明文里没有换行，连 header 行都没有')
  const headerLine = plaintext.subarray(0, nl + 1)
  const rest = plaintext.subarray(nl + 1)

  const frames = [zstdCompressSync(headerLine, COMPRESS)]
  if (rest.length > 0) {
    let offset = 0
    while (offset < rest.length) {
      let end = Math.min(offset + FRAME_TARGET, rest.length)
      if (end < rest.length) {
        // 退到最近的换行符，保证每帧明文都以整行结尾（DSH 的扫描器能容忍跨帧行，
        // 但整行结尾更好读、也更好排障）
        const at = rest.lastIndexOf(0x0a, end - 1)
        if (at > offset) end = at + 1
      }
      frames.push(zstdCompressSync(rest.subarray(offset, end), COMPRESS))
      offset = end
    }
  }
  return Buffer.concat(frames)
}

function sessionFiles() {
  const out = []
  let projects = []
  try { projects = readdirSync(ROOT) } catch { return out }
  for (const project of projects) {
    let dirs = []
    try { dirs = readdirSync(join(ROOT, project)) } catch { continue }
    for (const id of dirs) {
      const dir = join(ROOT, project, id)
      let files = []
      try { files = readdirSync(dir).filter(f => /^session\.v\d+\.jsonl\.zstd$/.test(f)) } catch { continue }
      for (const file of files) out.push({ id, dir, path: join(dir, file) })
    }
  }
  return out
}

/** 体检一个文件：结构合法吗？内容能不能全解出来？ */
function inspect(path) {
  const buf = readFileSync(path)
  const { frames, badAt } = scanFrames(buf)
  const text = frames.length ? plaintextOf(buf, frames) : Buffer.alloc(0)
  const first = frames.length ? zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)) : Buffer.alloc(0)
  const headerOk = first.length > 0 && first.indexOf(0x0a) === first.length - 1
  let lines = 0
  let badLines = 0
  let parsed = []
  for (const line of text.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    lines += 1
    try { parsed.push(JSON.parse(line)) } catch { badLines += 1 }
  }
  return { buf, frames, badAt, text, headerOk, lines, badLines, events: parsed.length }
}

function check() {
  const rows = sessionFiles().map(f => ({ ...f, info: inspect(f.path) }))
  const broken = rows.filter(r => !r.info.headerOk || r.info.badAt !== -1 || r.info.badLines > 0)
  console.log(`会话日志 ${rows.length} 个；结构不合法 ${broken.length} 个`)
  for (const r of broken) {
    const i = r.info
    console.log(`  ✗ ${r.id.slice(0, 26)}  frames=${i.frames.length} 首帧合法=${i.headerOk} 事件行=${i.lines} 坏行=${i.badLines} 结构断点=${i.badAt}`)
  }
  return broken.length
}

function fix(targets, apply) {
  const all = sessionFiles()
  const picked = targets.length
    ? all.filter(f => targets.some(t => f.id.includes(t)))
    : all
  if (targets.length && picked.length !== targets.length) {
    const missing = targets.filter(t => !picked.some(f => f.id.includes(t)))
    console.log(`⚠ 没找到：${missing.join(', ')}`)
  }
  let done = 0
  let skipped = 0
  for (const f of picked) {
    const info = inspect(f.path)
    if (info.headerOk && info.badAt === -1 && info.badLines === 0) { skipped += 1; continue }
    if (info.badLines > 0 || info.badAt !== -1) {
      console.log(`  ! ${f.id.slice(0, 26)} 内容本身有问题（坏行=${info.badLines} 断点=${info.badAt}），先不碰，免得把唯一副本写坏`)
      continue
    }
    const rebuilt = reframe(info.text)
    // 写盘前自检：新文件必须「首帧恰好一行 header」且解出来的明文逐字节相同
    const re = inspect2(rebuilt)
    if (!re.headerOk) throw new Error(`${f.id}: 重排后首帧仍不合法，中止`)
    if (!re.text.equals(info.text)) throw new Error(`${f.id}: 重排后明文不一致，中止`)
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)
    if (!apply) {
      console.log(`  (dry) ${f.id.slice(0, 26)}  ${info.frames.length} 帧 → ${re.frames} 帧，${info.buf.length} → ${rebuilt.length} B`)
      done += 1
      continue
    }
    const bak = `${f.path}.bak-reframe-${ts}`
    writeFileSync(`${f.path}.reframe.tmp`, rebuilt)
    renameSync(f.path, bak)
    try {
      renameSync(`${f.path}.reframe.tmp`, f.path)
    } catch (error) {
      renameSync(bak, f.path) // 发布失败就回滚，绝不留半个文件
      throw error
    }
    console.log(`  ✓ ${f.id.slice(0, 26)}  ${info.frames.length} 帧 → ${re.frames} 帧（备份 ${bak.split('\\').pop()}）`)
    done += 1
  }
  console.log(`\n${apply ? '已修' : '待修（dry，加 --apply 才写）'} ${done} 个，跳过已合法 ${skipped} 个`)
  if (apply && done) {
    // 修完再体检一遍，确认没有漏网
    const bad = check()
    return bad
  }
  return 0

  function inspect2(buf) {
    const { frames, badAt } = scanFrames(buf)
    const text = frames.length ? plaintextOf(buf, frames) : Buffer.alloc(0)
    const first = frames.length ? zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)) : Buffer.alloc(0)
    return { frames: frames.length, badAt, text, headerOk: first.length > 0 && first.indexOf(0x0a) === first.length - 1 }
  }
}

const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
if (argv.includes('--check') || argv.length === 0) {
  process.exit(check() === 0 ? 0 : 1)
} else if (argv.includes('--fix-all')) {
  process.exit(fix([], apply))
} else if (argv.includes('--fix')) {
  const targets = argv.filter(a => !a.startsWith('--'))
  if (!targets.length) { console.log('用法：node reframe.mjs --fix <会话id前缀> [更多…] [--apply]'); process.exit(2) }
  process.exit(fix(targets, apply))
} else {
  console.log('用法：--check | --fix <前缀…> | --fix-all，均可加 --apply')
  process.exit(2)
}
