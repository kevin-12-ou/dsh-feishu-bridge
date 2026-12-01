// health-selftest.mjs —— 验证 #18（失败上报/恢复）与 #17（重启提示）。
//
//   node tools/health-selftest.mjs            # 对假飞书（默认，不打扰人）
//   node tools/health-selftest.mjs --real     # 对真群（真人可见的验收）
//
// 手法：
//   · 桥指向死端口 57240 且关掉自动发现（DSH_WEB_AUTODISCOVER=0）→ 连续失败 → 应发「桥不健康」；
//     （不关掉发现的话，桥会自己找到真 DSH，"挂掉"这个场景就演不出来了）
//   · 40 秒后起 57240→<真端口> 转发（假装 DSH 回来了）→ 应发「桥恢复正常」；
//   · 再用带 pendingQuestion 的临时 state 启动 → 应发「桥重启了，这题得回 GUI 答」。
//
// 无论哪种模式，state / log 都写在 tools/ 下，**不碰生产状态**。

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE_DIR = dirname(HERE)
const NODE = process.execPath
const DUMP = join(HERE, 'mock-feishu.jsonl')
const TEST_STATE = join(HERE, 'test-state.json')
const TEST_FEISHU_STATE = join(HERE, 'test-feishu-state.json')
const TEST_LOG = join(HERE, 'test-bridge.log')
// 留空 = 让桥自己挑（最近在跑的那条）；要指定就 TEST_SESSION=<会话id>
const SESSION = process.env.TEST_SESSION || ''

const REAL = process.argv.includes('--real')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const procs = []

/** Windows 上 process.env 会同时出现 HTTP_PROXY / http_proxy，原样透传会让
 *  CreateProcess 报"字典中的关键字重复"。这里只保留大写那份。 */
function cleanEnv(extra) {
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (k !== upper && process.env[upper] !== undefined) continue
    out[k] = v
  }
  return { ...out, ...extra }
}

function launch(args, env = {}) {
  const child = spawn(NODE, args, {
    cwd: BRIDGE_DIR,
    env: cleanEnv(env),
    stdio: 'ignore',
    windowsHide: true,
  })
  procs.push(child)
  return child
}

/** 桥的公共环境：隔离 state/log；假飞书模式下再覆盖飞书地址与 chat。 */
function bridgeEnv(extra) {
  const base = {
    DSH_STATE: TEST_STATE,
    DSH_FEISHU_STATE: TEST_FEISHU_STATE,
    DSH_LOG: TEST_LOG,
    ...extra,
  }
  if (REAL) return base
  return {
    FEISHU_APP_SECRET: 'mock-secret',
    DSH_FEISHU_BASE: 'http://127.0.0.1:57999',
    DSH_CHAT_ID: 'oc_mock',
    ...base,
  }
}

function dumpLines() {
  try { return readFileSync(DUMP, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
}

function texts(lines) {
  return lines
    .filter(l => l.kind === 'message' && l.msg_type === 'interactive')
    .map(l => {
      try {
        const card = JSON.parse(l.content)
        const title = card?.header?.title?.content || ''
        const body = (card?.body?.elements || []).map(e => e.content || '').join(' ').replace(/<[^>]+>/g, '')
        return `${title} | ${body.slice(0, 120)}`
      } catch { return String(l.content).slice(0, 120) }
    })
}

function report(label) {
  if (!REAL) return texts(dumpLines())
  // 真群模式：从桥自己的日志里捞“已发出”的证据
  try {
    const log = readFileSync(TEST_LOG, 'utf8')
    return log.split(/\r?\n/).filter(l => /health|recovered|stale pendingQuestion|cannot|error/i.test(l)).slice(-6)
  } catch { return ['(无日志)'] }
}

async function main() {
  // DSH 的端口是现挑的，这个自测要转发到「真端口」，所以先发现一次
  const { discoverAuthority } = await import('../dsh-port.mjs')
  const live = process.env.TEST_DSH_PORT || String((await discoverAuthority({})).port)
  console.log(`（真 DSH 端口：${live}）`)

  if (!REAL) {
    writeFileSync(DUMP, '')
    launch([join(HERE, 'mock-feishu.mjs'), '57999', DUMP])
    await sleep(1500)
  }

  console.log(`--- 场景 A：桥对端挂了（${REAL ? '真群' : '假飞书'}）---`)
  writeFileSync(TEST_STATE, JSON.stringify({ sessionId: SESSION, lastSeq: 0 }, null, 2))
  launch([join(BRIDGE_DIR, 'bridge.mjs'), '--follow'], bridgeEnv({ DSH_WEB_PORT: '57240', DSH_WEB_AUTODISCOVER: '0' }))
  await sleep(40000)
  for (const t of report()) console.log('   ', t)

  console.log('\n--- 场景 B：对端恢复 ---')
  launch([join(HERE, 'fake-proxy.mjs'), '57240', live])
  await sleep(25000)
  for (const t of report()) console.log('   ', t)

  for (const p of procs) { try { p.kill() } catch {} }
  await sleep(500)

  console.log('\n--- 场景 C：重启时带着待答提问 ---')
  if (!REAL) {
    writeFileSync(DUMP, '')
    launch([join(HERE, 'mock-feishu.mjs'), '57999', DUMP])
    await sleep(1500)
  }
  writeFileSync(TEST_STATE, JSON.stringify({
    sessionId: SESSION,
    lastSeq: 0,
    pendingQuestion: { eventId: 'evt-test-1', at: Date.now(), count: 2 },
  }, null, 2))
  launch([join(BRIDGE_DIR, 'bridge.mjs'), '--follow'], bridgeEnv({}))
  await sleep(6000)
  if (REAL) {
    try { console.log(readFileSync(TEST_LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-4).join('\n')) } catch {}
  } else {
    for (const t of texts(dumpLines())) console.log('   ', t)
  }

  for (const p of procs) { try { p.kill() } catch {} }
  process.exit(0)
}

main()
