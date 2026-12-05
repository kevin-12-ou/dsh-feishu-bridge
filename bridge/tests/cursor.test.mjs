// 游标决策的规格测试。
// 背景（2026-12-04 事故）：飞书侧 22:33 的消息进了 DSH，回复也生成了，
// 但桥一条都没推。原因是 session 的 projections.asOfSeq 在投影未就绪时
// 返回 0，旧代码把它当"状态坏了"→ lastSeq 清 0 → 投影恢复后锚到 head，
// 中间未推送的记录被静默跳过。这里把这些行为钉死。

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

// 变异测试时用 DSH_CURSOR_PATH 指向被改坏的副本；平时走真实模块。
const targetPath = process.env.DSH_CURSOR_PATH
const mod = await import(targetPath ? pathToFileURL(targetPath).href : '../cursor.mjs')
const { planCursor, shouldAnnounce } = mod

const S = 'session-aaa'
const at = (lastSeq, head, extra = {}) =>
  planCursor({ sessionId: S, stateSessionId: S, lastSeq, head, ...extra })

// ── 冷投影：不许动游标 ────────────────────────────────────────────────
test('冷投影 head=0 时等待，游标原地不动', () => {
  const p = at(250, 0)
  assert.equal(p.action, 'wait')
  assert.equal(p.nextSeq, 250)
  assert.equal(p.reason, 'projection-cold')
})

test('事故回归：冷投影抖动后仍从旧游标继续，不跳过那段回复', () => {
  let cursor = 250
  let firstPushFrom = null
  // 三拍冷投影，然后投影恢复到 270（含那条没推出去的回复）
  for (const head of [0, 0, 0, 270]) {
    const p = at(cursor, head)
    if (p.action === 'push') {
      firstPushFrom ??= p.from
      cursor = p.to
    } else if (typeof p.nextSeq === 'number') {
      cursor = p.nextSeq
    }
  }
  assert.equal(firstPushFrom, 250, '必须从 250 接着推；跳到 270 就意味着回复被吞')
  assert.equal(cursor, 270)
})

test('冷投影期间即使会话没变也不许把游标清零', () => {
  const p = at(276, 0)
  assert.notEqual(p.nextSeq, 0)
})

// ── 游标漂移：自愈但必须说明原因 ──────────────────────────────────────
test('游标跑到 head 前面时锚到 head 并给出原因', () => {
  const p = at(300, 276)
  assert.deepEqual({ action: p.action, nextSeq: p.nextSeq, reason: p.reason },
    { action: 'anchor', nextSeq: 276, reason: 'cursor-ahead' })
})

// ── 积压裁剪 ──────────────────────────────────────────────────────────
test('积压超过上限时跳到最后 maxReplay 条', () => {
  const p = at(100, 400, { maxBacklog: 50, maxReplay: 5 })
  assert.deepEqual({ action: p.action, nextSeq: p.nextSeq, reason: p.reason },
    { action: 'anchor', nextSeq: 395, reason: 'backlog' })
})

test('积压正好等于上限时不算超限', () => {
  const p = at(100, 150, { maxBacklog: 50, maxReplay: 5 })
  assert.equal(p.action, 'push')
})

// ── 正常路径 ──────────────────────────────────────────────────────────
test('正常情况从游标推进到 head', () => {
  const p = at(250, 270)
  assert.deepEqual({ action: p.action, from: p.from, to: p.to },
    { action: 'push', from: 250, to: 270 })
})

test('游标等于 head 时安静等待（idle）', () => {
  assert.equal(at(270, 270).action, 'idle')
})

// ── 切会话 ────────────────────────────────────────────────────────────
test('切到另一条会话时锚到它的 head，不倒灌历史', () => {
  const p = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 5000, head: 12 })
  assert.deepEqual({ action: p.action, nextSeq: p.nextSeq, reason: p.reason },
    { action: 'anchor', nextSeq: 12, reason: 'session-changed' })
})

test('切会话且新会话投影还没好时，游标归零而不是留着旧会话的位置', () => {
  const p = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 5000, head: 0 })
  assert.equal(p.action, 'wait')
  assert.equal(p.nextSeq, 0)
})

// ── 非法输入 ──────────────────────────────────────────────────────────
for (const bad of [0, -3, Number.NaN, undefined, null, {}]) {
  test(`游标非法（${String(bad)}）时锚到 head`, () => {
    const p = at(bad, 100)
    assert.equal(p.action, 'anchor')
    assert.equal(p.nextSeq, 100)
  })
}

for (const badHead of [0, -1, Number.NaN, undefined, null]) {
  test(`头部非法（${String(badHead)}）时等待，保留游标`, () => {
    const p = at(250, badHead)
    assert.equal(p.action, 'wait')
    assert.equal(p.nextSeq, 250)
  })
}

// ── 播报策略：不刷屏，但也不许哑巴 ────────────────────────────────────
test('冷投影连续 10 拍只播报一次', () => {
  let prev = null
  let announced = 0
  for (let i = 0; i < 10; i++) {
    const p = at(250, 0)
    if (shouldAnnounce(p, prev)) announced += 1
    prev = p
  }
  assert.equal(announced, 1)
})

test('恢复之后再次变冷，会重新播报（不能永久静音）', () => {
  const cold1 = at(250, 0)
  assert.equal(shouldAnnounce(cold1, null), true)
  const warm = at(250, 270)
  const cold2 = at(270, 0)
  assert.equal(shouldAnnounce(cold2, warm), true)
})

test('正常推进不播报（否则每 5 秒刷一行）', () => {
  assert.equal(shouldAnnounce(at(1, 2), null), false)
  assert.equal(shouldAnnounce(at(270, 270), null), false)
})

test('游标漂移的自愈一定要播报，不许静默', () => {
  assert.equal(shouldAnnounce(at(300, 276), { action: 'idle' }), true)
})

test('切会话播报一次，之后同一会话不重复播报', () => {
  const p = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 10, head: 12 })
  assert.equal(shouldAnnounce(p, { action: 'idle' }), true)
  const same = planCursor({ sessionId: 'session-bbb', stateSessionId: 'session-bbb', lastSeq: 12, head: 13 })
  assert.equal(shouldAnnounce(same, p), false)
})

test('同一个锚定原因连续出现只播报一次（锚定也要去重）', () => {
  const a1 = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 10, head: 12 })
  const a2 = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 12, head: 12 })
  assert.equal(shouldAnnounce(a1, null), true)
  assert.equal(shouldAnnounce(a2, a1), false, '同样的锚定原因不该每 5 秒重播一次')
})

test('锚定原因变了就重新播报（不能因为都是 anchor 就吞掉）', () => {
  const changed = planCursor({ sessionId: 'session-bbb', stateSessionId: S, lastSeq: 10, head: 12 })
  const ahead = at(300, 276)
  assert.equal(shouldAnnounce(ahead, changed), true, '会话切换之后的游标漂移必须也能说出来')
})
