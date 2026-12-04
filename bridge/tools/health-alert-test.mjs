// health-alert-test.mjs —— 验证「连续失败会不会真的喊人」
//   node tools/health-alert-test.mjs
// 用假飞书 + 一个不存在的 sessionId，逼桥连错会话，看 30 秒内有没有发「⚠️ 桥不健康」。
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE_DIR = dirname(HERE)
const NODE = process.execPath
const DUMP = join(HERE, 'health-alert-dump.jsonl')
const STATE = join(HERE, 'health-alert-state.json')
const LOG = join(HERE, 'health-alert-bridge.log')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const procs = []

function cleanEnv(extra) {
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (k !== upper && process.env[upper] !== undefined) continue
    out[k] = v
  }
  return { ...out, ...extra }
}

function launch(args, env) {
  const p = spawn(NODE, args, { cwd: BRIDGE_DIR, env: cleanEnv(env || {}), stdio: 'ignore', windowsHide: true })
  procs.push(p)
  return p
}

writeFileSync(DUMP, '')
writeFileSync(LOG, '')
writeFileSync(STATE, JSON.stringify({ sessionId: 'session-deadbeef-not-real', lastSeq: 0 }, null, 2))

launch([join(HERE, 'mock-feishu.mjs'), '57995', DUMP])
await sleep(1500)

launch([join(BRIDGE_DIR, 'bridge.mjs'), '--follow'], {
  FEISHU_APP_SECRET: 'mock-secret',
  DSH_FEISHU_BASE: 'http://127.0.0.1:57995',
  DSH_CHAT_ID: 'oc_mock',
  DSH_STATE: STATE,
  DSH_FEISHU_STATE: join(HERE, 'health-alert-feishu-state.json'),
  DSH_LOG: LOG,
  DSH_SESSION: 'session-deadbeef-not-real',
})

await sleep(45000)
for (const p of procs) { try { p.kill() } catch {} }

const cards = readFileSync(DUMP, 'utf8').split(/\r?\n/).filter(Boolean)
  .map(l => { try { return JSON.parse(l) } catch { return null } })
  .filter(x => x && x.kind === 'message')
console.log(`假飞书收到 ${cards.length} 条`)
for (const c of cards) {
  try {
    const card = JSON.parse(c.content)
    console.log('  →', card.header?.title?.content, '|', (card.body?.elements || []).map(e => e.content).join(' ').slice(0, 80))
  } catch { console.log('  →', String(c.content).slice(0, 80)) }
}

const log = readFileSync(LOG, 'utf8')
const alertLine = /health alert sent/.test(log)
console.log(`日志里 health alert sent: ${alertLine}`)
console.log(cards.length > 0 ? '✅ 喊人了' : '❌ 一直没喊')
process.exit(cards.length > 0 ? 0 : 1)
