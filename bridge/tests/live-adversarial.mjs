// 进程级对抗测试：拿真的 bridge.mjs、真的 DSH 实例去撞，而不是只测纯函数。
//
// 三条铁律：
//   1. 绝不碰线上 bridge-state.json —— 每条场景用自己的临时状态文件（DSH_STATE）
//   2. 绝不往飞书群里发消息 —— 所有场景的游标都落在「不推送」的分支上，
//      并把入站水位指向线上副本，避免把历史消息当新消息注入
//   3. 跑完校验线上状态文件逐字节没变
//
// 靶子是真实存在的两类会话：
//   - 冷投影会话（projections.asOfSeq 缺失）：正是 2026-12-04 事故的触发条件
//   - 热会话（有 asOfSeq）：用来攻击「游标漂移 / 游标损坏」

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listSessions } from '../dsh-api.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const LIVE_STATE = join(ROOT, 'bridge-state.json')
const NODE = process.execPath
const AGENT_SECRETS = 'C:\\Users\\kaiji\\AppData\\Local\\AgentSecrets\\bin\\agent-secrets.exe'

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

const sessions = await listSessions()
const liveState = JSON.parse(readFileSync(LIVE_STATE, 'utf8'))
const liveSid = liveState.sessionId

const cold = sessions.find(s => typeof s?.projections?.asOfSeq !== 'number' && s.sessionId !== liveSid)
const hot = sessions.find(s => s.sessionId === liveSid)
  ?? sessions.find(s => typeof s?.projections?.asOfSeq === 'number')

if (!cold) {
  console.error('找不到冷投影会话（所有会话都有 asOfSeq），本次对抗测试无法覆盖主场景，直接失败。')
  process.exit(1)
}
if (!hot) {
  console.error('找不到带投影的会话')
  process.exit(1)
}

const coldHead = cold.projections?.asOfSeq
const hotHead = hot.projections?.asOfSeq

const workdir = mkdtempSync(join(tmpdir(), 'bridge-adversarial-'))
mkdirSync(workdir, { recursive: true })

function runOnce(name, stateObj) {
  const dir = join(workdir, name)
  mkdirSync(dir, { recursive: true })
  const statePath = join(dir, 'bridge-state.json')
  const feishuPath = join(dir, 'feishu-state.json')
  writeFileSync(statePath, typeof stateObj === 'string' ? stateObj : JSON.stringify(stateObj, null, 2), 'utf8')
  // 入站水位故意拨到未来：这样 pumpInbound 认定「没有任何新消息」，
  // 绝不会把群里的话注入到靶子会话里去。config 里 inbound:true，env 关不掉这一层。
  writeFileSync(feishuPath, JSON.stringify({ lastTs: Date.now() + 3_600_000, seen: [] }, null, 2), 'utf8')

  const res = spawnSync(
    AGENT_SECRETS,
    ['run', '--env', 'FEISHU_APP_SECRET=feishu', '--', NODE, 'bridge.mjs', '--once'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DSH_STATE: statePath,
        DSH_FEISHU_STATE: feishuPath,
        // 日志也要隔离：否则场景里那些「游标不可用 / watching xxx」会写进线上
        // bridge.log，把真正的故障证据淹没（这条是 2026-12-04 跑对抗时发现的）。
        DSH_LOG: join(dir, 'bridge.log'),
        DSH_INBOUND: '0',
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  let after = null
  try { after = JSON.parse(readFileSync(statePath, 'utf8')) } catch { after = null }
  return { status: res.status, out, after }
}

const results = []
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond), detail })
  console.log(`${cond ? '✔' : '✖'} ${name}${cond ? '' : `\n     ↳ ${detail}`}`)
}

const liveHashBefore = sha(LIVE_STATE)

// ── 场景 1：冷投影 + 游标 0（新会话），不许刷屏、不许崩 ────────────────
{
  const r = runOnce('cold-zero', { sessionId: cold.sessionId, lastSeq: 0 })
  check('冷投影（游标 0）不推送、不崩', r.status === 0 && !/pushed seq=/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
  check('冷投影（游标 0）游标保持 0', r.after?.lastSeq === 0, `lastSeq=${r.after?.lastSeq}`)
  check('冷投影（游标 0）说明原因', /投影未就绪/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
}

// ── 场景 2：冷投影 + 健康游标（事故复现），游标必须原封不动 ────────────
{
  const r = runOnce('cold-with-cursor', { sessionId: cold.sessionId, lastSeq: 250 })
  check('冷投影（游标 250）游标不被清零', r.after?.lastSeq === 250, `lastSeq=${r.after?.lastSeq}（清零=事故复现）`)
  check('冷投影（游标 250）不推送', !/pushed seq=/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
}

// ── 场景 3：游标飞到 head 前面（状态被旧快照覆盖）────────────────────
{
  const r = runOnce('cursor-ahead', { sessionId: hot.sessionId, lastSeq: hotHead + 1000 })
  check('游标超前时自愈到 head', r.after?.lastSeq === hotHead, `lastSeq=${r.after?.lastSeq} head=${hotHead}`)
  check('游标超前要播报原因', /游标跑到 head 前面/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
  check('游标超前时不补历史', !/pushed seq=/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
}

// ── 场景 4：游标是垃圾值 ──────────────────────────────────────────────
{
  const r = runOnce('cursor-garbage', { sessionId: hot.sessionId, lastSeq: 'not-a-number' })
  check('垃圾游标锚到 head', r.after?.lastSeq === hotHead, `lastSeq=${r.after?.lastSeq} head=${hotHead}`)
  check('垃圾游标要播报原因', /游标不可用/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
  check('垃圾游标不触发历史倒灌', !/pushed seq=/.test(r.out), r.out.split('\n').slice(-6).join('\n'))
}

// ── 场景 5：状态文件整个损坏（非 JSON）──────────────────────────────
{
  const r = runOnce('state-corrupt', '{ this is not json ,,,')
  check('状态文件损坏也能起来', r.status === 0, r.out.split('\n').slice(-8).join('\n'))
  check('损坏后按新会话锚定（不补历史）', /watching .* from seq/.test(r.out), r.out.split('\n').slice(-8).join('\n'))
  check('损坏后不倒灌历史', !/pushed seq=/.test(r.out), r.out.split('\n').slice(-8).join('\n'))
  check('损坏后状态被写回成合法 JSON', r.after !== null && typeof r.after.lastSeq === 'number', `after=${JSON.stringify(r.after)?.slice(0, 80)}`)
}

// ── 隔离校验：线上状态不能被我们的场景覆盖 ────────────────────────────
// 注意不能拿哈希比：常驻桥每 5 秒自己推进一次 lastSeq，那是它该干的事。
// 这里要验的是「我们的子进程没有把线上状态写成场景里的值」：
//   会话没被换掉、游标没倒退、也没被写成 0 / 垃圾值。
{
  let after = null
  try { after = JSON.parse(readFileSync(LIVE_STATE, 'utf8')) } catch { after = null }
  check('线上 bridge-state.json 仍可解析', after !== null && typeof after === 'object', '线上状态不是合法 JSON，必须立刻恢复')
  check('线上会话没有被场景换掉', after?.sessionId === liveState.sessionId,
    `线上会话变成了 ${after?.sessionId}（应为 ${liveState.sessionId}）`)
  check('线上游标没有倒退/被清零', Number.isFinite(after?.lastSeq) && after.lastSeq >= liveState.lastSeq,
    `lastSeq ${liveState.lastSeq} → ${after?.lastSeq}`)
}

const failed = results.filter(r => !r.ok)
console.log(`\n场景结果：${results.length - failed.length}/${results.length} 通过`)
console.log(`靶子：冷投影 ${cold.sessionId.slice(-12)}（asOfSeq=${coldHead}）／热会话 ${hot.sessionId.slice(-12)}（head=${hotHead}）`)
process.exit(failed.length === 0 ? 0 : 1)
