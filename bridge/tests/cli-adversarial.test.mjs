// CLI 的进程级对抗测试：把每个命令行工具当黑盒撞一遍。
// 关注三件事（都是「看起来正常、实际出事」的典型形态）：
//   1. 崩栈：未捕获异常把栈打到用户脸上
//   2. 静默改状态：一个「查看」命令把 bridge-state.json 写了
//   3. 该拒绝的时候不拒绝：缺参数 / 文件不存在还能继续往下走，去联网

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

const sha = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'missing')

/**
 * 常驻桥每 5 秒就会写一次 bridge-state.json，所以「命令有没有改状态」这件事
 * 不能在线上目录里量——量出来的是桥自己写的。复制一份干净项目来量。
 */
function isolatedCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'cli-adv-'))
  for (const name of readdirSync(ROOT)) {
    if (!name.endsWith('.mjs') && !name.endsWith('.json')) continue
    cpSync(join(ROOT, name), join(dir, name))
  }
  return dir
}

function run(script, args = [], env = {}, cwd = ROOT) {
  const res = spawnSync(process.execPath, [join(cwd, script), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, FEISHU_APP_SECRET: '', ...env },
  })
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` }
}

// 未捕获异常的典型痕迹（正常的 process.exit 不会有这些）
const CRASH = /^\s+at\s+.+:\d+:\d+\)?$/m

test('status.mjs 无参数能正常跑完，且不改动任何状态文件', () => {
  const dir = isolatedCopy()
  try {
    const before = { state: sha(join(dir, 'bridge-state.json')), feishu: sha(join(dir, 'feishu-state.json')) }
    const r = run('status.mjs', [], {}, dir)
    assert.equal(r.status, 0, `退出码 ${r.status}：\n${r.out.slice(0, 800)}`)
    assert.ok(!CRASH.test(r.out), '不该有异常栈')
    assert.equal(sha(join(dir, 'bridge-state.json')), before.state, 'status 是只读命令，不能写 bridge-state.json')
    assert.equal(sha(join(dir, 'feishu-state.json')), before.feishu, 'status 不能写入站水位')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status.mjs 收到垃圾参数也不崩（只读命令不该被参数搞死）', () => {
  const dir = isolatedCopy()
  try {
    const before = sha(join(dir, 'bridge-state.json'))
    const r = run('status.mjs', ['--不是参数', '垃圾', '12345'], {}, dir)
    assert.ok(r.status === 0 || r.status === 1, `异常退出码 ${r.status}`)
    assert.ok(!CRASH.test(r.out), '不该有异常栈')
    assert.equal(sha(join(dir, 'bridge-state.json')), before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('状态文件损坏时 status.mjs 只报错不崩（诊断工具自己不能先炸）', () => {
  const dir = isolatedCopy()
  try {
    writeFileSync(join(dir, 'bridge-state.json'), '{ 坏掉的 json', 'utf8')
    const r = run('status.mjs', [], {}, dir)
    assert.equal(r.status, 0, `退出码 ${r.status}：\n${r.out.slice(0, 800)}`)
    assert.ok(!CRASH.test(r.out), '不该有异常栈')
    assert.match(r.out, /读不出来|损坏|error/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('send-file.mjs 缺参数时打印用法并以非零码退出（不联网）', () => {
  const r = run('tools/send-file.mjs')
  assert.equal(r.status, 2, `期望退出码 2，实际 ${r.status}`)
  assert.match(r.out, /用法/)
  assert.ok(!CRASH.test(r.out), '不该甩异常栈')
})

test('send-file.mjs 文件不存在时立刻失败，且错误里点明路径', () => {
  const r = run('tools/send-file.mjs', [join(ROOT, '这个文件不存在.docx')])
  assert.equal(r.status, 2, `期望退出码 2，实际 ${r.status}`)
  assert.match(r.out, /不存在/)
  assert.ok(!/tenant_access_token|upload file/.test(r.out), '缺文件时不该已经去联网了')
  assert.ok(!CRASH.test(r.out), '不该甩异常栈')
})

test('feishu-admin.mjs 没有子命令时打印用法并以 2 退出（不联网、不炸栈）', () => {
  const r = run('feishu-admin.mjs', [])
  assert.equal(r.status, 2, `期望退出码 2，实际 ${r.status}：\n${r.out.slice(0, 400)}`)
  assert.match(r.out, /usage/)
  assert.ok(!CRASH.test(r.out), '不该甩异常栈')
})

test('feishu-admin.mjs 未知子命令同样只打印用法', () => {
  const r = run('feishu-admin.mjs', ['del-all'])
  assert.equal(r.status, 2, `未知命令必须拒绝，实际 ${r.status}`)
  assert.match(r.out, /usage/)
})

test('bridge.mjs --selfcheck 仍然全绿（回归门）', () => {
  const r = run('bridge.mjs', ['--selfcheck'])
  assert.equal(r.status, 0, r.out.slice(-800))
  assert.match(r.out, /\d+\/\d+ passed/)
})
