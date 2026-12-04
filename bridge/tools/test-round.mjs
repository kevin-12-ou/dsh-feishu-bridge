// test-round.mjs —— 一轮自测：覆盖"可能出现的情况"
//   node tools/test-round.mjs
//
// A. 工具面板的文字是否可读（不能把原始 JSON 甩给用户）
// B. 桥连不上 DSH 期间，飞书来的消息会不会丢（DSH 回来后应该补上）
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listSessions, pageSession, collectTools, createSession, archiveSession, authorityInfo } from '../dsh-api.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE_DIR = dirname(HERE)
const NODE = process.execPath
const SESSION = process.env.TEST_SESSION || 'session-00000000-0000-0000-0000-000000000000'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function cleanEnv(extra) {
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (k !== upper && process.env[upper] !== undefined) continue
    out[k] = v
  }
  return { ...out, ...extra }
}

// ---------- A. 工具文字可读性 ----------
async function testToolText() {
  console.log('\n=== A. 工具调用面板的文字 ===')
  const items = await listSessions()
  const head = items.find(x => x.sessionId === SESSION)?.projections?.asOfSeq ?? 0
  const recs = await pageSession(SESSION, head, 80)
  const map = collectTools(recs)
  const all = [...map.values()].flat()
  check('取到工具样本', all.length > 0, `${map.size} 条消息 / ${all.length} 个调用`)

  const rawJson = all.filter(t => t.args.includes('{"') || t.args.includes('":'))
  check('没有原始 JSON 参数', rawJson.length === 0, rawJson.length ? `例：${rawJson[0].name} ${rawJson[0].args.slice(0, 40)}` : '')
  const tooLong = all.filter(t => t.args.length > 80)
  check('每条 ≤ 80 字', tooLong.length === 0, tooLong.length ? `最长 ${Math.max(...all.map(t => t.args.length))} 字` : '')
  console.log('  样本：')
  for (const t of all.slice(-5)) console.log(`    ${t.name} · ${t.args}`)
}

// ---------- B. DSH 掉线期间的消息不丢（用临时会话，绝不碰生产会话） ----------
async function testNoMessageLoss() {
  console.log('\n=== B. DSH 掉线期间，飞书消息会不会丢 ===')
  // 关键：建一条一次性会话当靶子。上一版直接用生产 sessionId，把测试消息灌进了真人对话
  const created = await createSession(process.env.DSH_TEST_CWD || 'F:\\code harness\\_tmp')
  const tempSid = created?.sessionId || created?.value?.sessionId
  console.log('  临时会话:', tempSid)

  const dump = join(HERE, 'round-dump.jsonl')
  const state = join(HERE, 'round-state.json')
  const fstate = join(HERE, 'round-feishu-state.json')
  const log = join(HERE, 'round-bridge.log')
  writeFileSync(dump, '')
  writeFileSync(log, '')
  writeFileSync(state, JSON.stringify({ sessionId: tempSid, lastSeq: 0 }, null, 2))
  writeFileSync(fstate, JSON.stringify({ lastTs: Date.now() - 10 * 60 * 1000, seen: [] }, null, 2))

  const msg = [{
    message_id: 'om_round_test_1',
    msg_type: 'text',
    create_time: String(Date.now() - 60 * 1000),
    sender: { id: process.env.DSH_ROUND_SENDER || 'ou_00000000000000000000000000000000', sender_type: 'user' },
    body: { content: JSON.stringify({ text: '掉线期间发的测试消息' }) },
  }]

  const procs = []
  const launch = (args, env) => {
    const p = spawn(NODE, args, { cwd: BRIDGE_DIR, env: cleanEnv(env || {}), stdio: 'ignore', windowsHide: true })
    procs.push(p)
    return p
  }

  launch([join(HERE, 'mock-feishu.mjs'), '57994', dump], { MOCK_MESSAGES: JSON.stringify(msg) })
  await sleep(1500)

  launch([join(BRIDGE_DIR, 'bridge.mjs'), '--follow'], {
    FEISHU_APP_SECRET: 'mock-secret',
    DSH_FEISHU_BASE: 'http://127.0.0.1:57994',
    DSH_CHAT_ID: 'oc_mock',
    DSH_STATE: state,
    DSH_FEISHU_STATE: fstate,
    DSH_LOG: log,
    DSH_SESSION: tempSid,
    DSH_WEB_HOST: '127.0.0.1',
    DSH_WEB_PORT: '57241',       // 死端口 = DSH 不可用
    DSH_WEB_AUTODISCOVER: '0',   // 关掉自动发现，否则它会绕过死端口找到真 DSH
  })

  await sleep(8000)
  const before = readFileSync(log, 'utf8')
  check('掉线期间确实在失败', /不可达|连不上|fetch failed|ECONNREFUSED/.test(before),
    (before.split(/\r?\n/).filter(Boolean).pop() || '').slice(0, 90))

  // 起个转发，假装 DSH 回来了
  const realPort = (await listSessions()) ? (authorityInfo()?.port || 3000) : 3000
  launch([join(HERE, 'fake-proxy.mjs'), '57241', String(realPort)])
  await sleep(20000)
  const after = readFileSync(log, 'utf8')
  const injected = /inbound seq=accepted/.test(after)
  check('DSH 回来后补投了那条消息', injected, injected ? '' : '没看到 inbound seq=accepted')

  for (const p of procs) { try { p.kill() } catch {} }
  for (const f of [dump, state, fstate, log]) { try { writeFileSync(f, '') } catch {} }
  // 收尾：把临时会话归档，别在列表里留垃圾
  try { await archiveSession(tempSid) } catch {}
}

await testToolText()
await testNoMessageLoss()

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
