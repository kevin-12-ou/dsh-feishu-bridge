// 对抗测试：不验证"某个具体结果"，而验证"无论输入多脏，某些底线不能破"。
// 底线清单：
//   1. 任何输入都不抛异常（泵每 5 秒跑一次，抛一次就整轮停摆）
//   2. 动作只能是 idle / wait / anchor / push 四种
//   3. push 的前置条件必须成立：from < to 且差距不超过积压上限
//   4. 锚定（跳过一段）必须带原因——静默丢消息正是事故根因
//   5. 游标永远不可能是负数、NaN
//   6. 反复冷热抖动不会累积吞消息，最终一定推到最新 head

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const targetPath = process.env.DSH_CURSOR_PATH
const { planCursor, shouldAnnounce } = await import(targetPath ? pathToFileURL(targetPath).href : '../cursor.mjs')

const ACTIONS = new Set(['idle', 'wait', 'anchor', 'push'])
const S = 'session-aaa'

function randInt(n) { return Math.floor(Math.random() * n) }
function pick(arr) { return arr[randInt(arr.length)] }

// 确定性 PRNG，失败可复现
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const NASTY_NUMBERS = [
  0, -1, -999, 1, 2, 5, 50, 51, 1e6, 1e12, Number.MAX_SAFE_INTEGER,
  Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
  0.5, -0.5, 1.0000001,
]

test('模糊：5000 组脏输入都不抛异常且动作合法', () => {
  const rnd = mulberry32(20261204)
  for (let i = 0; i < 5000; i++) {
    const head = rnd() < 0.5 ? Math.floor(rnd() * 500) : pick(NASTY_NUMBERS)
    const lastSeq = rnd() < 0.5 ? Math.floor(rnd() * 500) : pick(NASTY_NUMBERS)
    const sessionId = rnd() < 0.2 ? 'session-bbb' : S
    const stateSessionId = rnd() < 0.2 ? 'session-bbb' : S
    const p = planCursor({ sessionId, stateSessionId, lastSeq, head })
    assert.ok(ACTIONS.has(p.action), `动作非法: ${p.action} (head=${head}, lastSeq=${lastSeq})`)
    if (typeof p.nextSeq === 'number') {
      assert.ok(p.nextSeq >= 0, `游标变负: ${p.nextSeq}`)
      assert.ok(Number.isFinite(p.nextSeq), `游标非有限: ${p.nextSeq}`)
    }
  }
})

test('不变量：push 只在 from < to 且差距不超上限时出现', () => {
  const rnd = mulberry32(7)
  for (let i = 0; i < 3000; i++) {
    const head = randInt(400)
    const lastSeq = randInt(400)
    const maxBacklog = 1 + randInt(80)
    const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq, head, maxBacklog, maxReplay: 5 })
    if (p.action === 'push') {
      assert.ok(p.from < p.to, `push 的区间反了: ${p.from}..${p.to}`)
      assert.ok(p.to - p.from <= maxBacklog, `push 超过积压上限: ${p.to - p.from} > ${maxBacklog}`)
      assert.equal(p.from, lastSeq)
      assert.equal(p.to, head)
    }
  }
})

test('不变量：锚定跳到更靠后的位置时必须带原因', () => {
  const rnd = mulberry32(99)
  for (let i = 0; i < 3000; i++) {
    const head = randInt(400)
    const lastSeq = randInt(400)
    const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq, head })
    if (p.action === 'anchor' && typeof p.nextSeq === 'number' && p.nextSeq > lastSeq) {
      assert.ok(typeof p.reason === 'string' && p.reason.length > 0,
        `静默前跳: ${lastSeq} → ${p.nextSeq} 没有 reason`)
    }
  }
})

test('对抗：head 达到 1e12 也不崩、不溢出', () => {
  const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq: 1, head: 1e12, maxBacklog: 50, maxReplay: 5 })
  assert.equal(p.action, 'anchor')
  assert.equal(p.nextSeq, 1e12 - 5)
  assert.ok(Number.isSafeInteger(p.nextSeq) === false || p.nextSeq > 0)
})

test('对抗：反复冷热抖动 200 拍，游标不倒退也不吞消息', () => {
  let cursor = 100
  let pushes = 0
  for (let i = 0; i < 200; i++) {
    const head = i % 3 === 0 ? 0 : 100 + i   // 每三拍冷一次
    const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq: cursor, head })
    assert.notEqual(p.action, 'anchor', `抖动不该触发锚定（会丢消息）: i=${i} head=${head} lastSeq=${cursor}`)
    if (p.action === 'push') {
      pushes += 1
      assert.ok(p.from >= cursor - 1, `游标倒退了: ${p.from} < ${cursor}`)
      cursor = p.to
    } else if (typeof p.nextSeq === 'number' && p.action === 'wait') {
      assert.equal(p.nextSeq, cursor, '冷投影不许改游标')
    }
  }
  const last = planCursor({ sessionId: S, stateSessionId: S, lastSeq: cursor, head: 400, maxBacklog: 1000 })
  assert.equal(last.action, 'push', '抖动结束后必须能追上最新 head')
  assert.equal(last.from, cursor)
  assert.ok(pushes > 0, '至少推进过一次')
})

test('对抗：数字字符串游标按数值接受（宽松，少丢消息）', () => {
  const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq: '100', head: 400, maxBacklog: 1000 })
  assert.equal(p.action, 'push')
  assert.equal(p.from, 100)
})

test('对抗：状态文件被写坏时按最保守方式重锚（不补历史、不刷屏）', () => {
  const broken = [
    { lastSeq: null }, { lastSeq: {} }, { lastSeq: [] },
    { lastSeq: Number.NaN }, { lastSeq: -1 }, { lastSeq: 0 },
  ]
  for (const st of broken) {
    const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq: st.lastSeq, head: 276 })
    assert.ok(ACTIONS.has(p.action))
    if (p.action === 'anchor') {
      assert.equal(p.nextSeq, 276, `坏状态应锚到 head 而不是 ${p.nextSeq}`)
      assert.equal(p.reason, 'cursor-invalid')
    } else {
      assert.fail(`坏状态 ${JSON.stringify(st)} 得到了 ${p.action}`)
    }
  }
})

test('对抗：shouldAnnounce 在 1000 拍冷投影里恒定只播报一次（幂等）', () => {
  let prev = null
  let n = 0
  for (let i = 0; i < 1000; i++) {
    const p = planCursor({ sessionId: S, stateSessionId: S, lastSeq: 276, head: 0 })
    if (shouldAnnounce(p, prev)) n += 1
    prev = p
  }
  assert.equal(n, 1)
})
