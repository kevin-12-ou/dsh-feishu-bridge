// 用量显示的规格测试。
// 背景：DSH 的 usage 里 totalTokens = inputTokens + outputTokens + cacheReadTokens，
// 而 cacheReadTokens 是「整段上下文每条消息重读一遍」的量——上下文越长它越大。
// 旧实现直接显示 totalTokens，于是你回一句 20 个字，飞书卡片上写着「330.8k tok」，
// 看起来像每条回复都烧掉 33 万 token。这里把「显示什么」钉死。

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const targetPath = process.env.DSH_USAGE_PATH
const { formatUsage, sumUsage, turnUsageTargets } = await import(targetPath ? pathToFileURL(targetPath).href : '../usage.mjs')

// 本机实测的一条真实 usage
const REAL = { inputTokens: 530, outputTokens: 292, cacheReadTokens: 329984, totalTokens: 330806 }

test('不含缓存重读：只显示新增输入 + 输出', () => {
  const out = formatUsage(REAL)
  assert.match(out, /822/, `新增应该是 530+292=822，实际输出：${out}`)
  assert.ok(!out.includes('330.8k'), `不该把含缓存的总量当主数字：${out}`)
})

test('缓存单独标注，不混进主数字', () => {
  const out = formatUsage(REAL)
  assert.match(out, /缓存/)
  assert.match(out, /330\.0k/)
})

test('没有缓存时只显示新增量', () => {
  assert.equal(formatUsage({ inputTokens: 1200, outputTokens: 800, totalTokens: 2000 }), '2.0k tok')
})

test('全是缓存命中时明确标出来', () => {
  const out = formatUsage({ outputTokens: 0, cacheReadTokens: 50000, totalTokens: 50000 })
  assert.match(out, /全缓存/)
})

test('只有 totalTokens 的降级情况仍然可显示', () => {
  assert.equal(formatUsage({ totalTokens: 3000 }), '3.0k tok')
})

test('空 usage / 全是零 → 空字符串（脚注不硬编）', () => {
  assert.equal(formatUsage(null), '')
  assert.equal(formatUsage(undefined), '')
  assert.equal(formatUsage({}), '')
  assert.equal(formatUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 }), '')
})

test('uncachedInputTokens 可以替代 inputTokens（不重复计）', () => {
  assert.equal(formatUsage({ uncachedInputTokens: 1500, outputTokens: 500 }), '2.0k tok')
})

test('两个输入字段同时存在时以 inputTokens 为准，不叠加', () => {
  assert.equal(formatUsage({ inputTokens: 100, uncachedInputTokens: 999, outputTokens: 0 }), '100 tok')
})

test('百万级用 M 表示，不出现 1050.0k', () => {
  const out = formatUsage({ inputTokens: 1_050_000, outputTokens: 0 })
  assert.match(out, /1\.05M/)
  assert.ok(!out.includes('1050'), `不该出现 1050：${out}`)
})

test('负数/NaN/字符串一律当 0，不产生 NaN', () => {
  const out = formatUsage({ inputTokens: -5, outputTokens: Number.NaN, cacheReadTokens: '100' })
  assert.equal(out, '')
})

test('小于 1000 的新增量显示原始数字', () => {
  assert.equal(formatUsage({ inputTokens: 200, outputTokens: 99 }), '299 tok')
})

test('正好 1000 用 k 表示（边界）', () => {
  assert.equal(formatUsage({ inputTokens: 1000 }), '1.0k tok')
})

// ── sumUsage：一个回合里多次调用的合计 ────────────────────────────────
test('累加多拍的输入/输出/缓存', () => {
  const sum = sumUsage([
    { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, totalTokens: 1150 },
    { inputTokens: 200, outputTokens: 70, cacheReadTokens: 1200, totalTokens: 1470 },
  ])
  assert.deepEqual(
    { i: sum.inputTokens, o: sum.outputTokens, c: sum.cacheReadTokens, t: sum.totalTokens },
    { i: 300, o: 120, c: 2200, t: 2620 },
  )
})

test('合计后再格式化：主数字是整回合新增量', () => {
  const sum = sumUsage([
    { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000 },
    { inputTokens: 200, outputTokens: 70, cacheReadTokens: 1200 },
  ])
  assert.equal(formatUsage(sum), '420 tok（缓存 2.2k）')
})

test('缺失/非法条目被跳过，不产出 NaN', () => {
  const sum = sumUsage([null, undefined, { inputTokens: Number.NaN }, { outputTokens: 'x' }, { inputTokens: 7 }])
  assert.equal(sum.inputTokens, 7)
  assert.equal(sum.outputTokens, 0)
  assert.ok(Number.isFinite(sum.totalTokens))
})

test('空列表 / 非数组 → 全 0，且 formatUsage 返回空串', () => {
  assert.deepEqual(sumUsage([]), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 })
  assert.equal(formatUsage(sumUsage([])), '')
  assert.equal(formatUsage(sumUsage(null)), '')
})

test('求和结果与顺序无关', () => {
  const a = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 100 }
  const b = { inputTokens: 20, outputTokens: 2, cacheReadTokens: 200 }
  assert.deepEqual(sumUsage([a, b]), sumUsage([b, a]))
})

// ── turnUsageTargets：合计只标在回合最后一张卡片上 ────────────────────
const card = (seq, turn) => ({ seq, turn })

test('回合已结束时，只有该回合最后一张卡片带合计', () => {
  const fresh = [card(1, 7), card(2, 7), card(3, 7)]
  assert.deepEqual(turnUsageTargets(fresh, [7], 7), [3])
})

test('回合还没跑完（没有 turn/end、也没有新回合）→ 谁都不带', () => {
  assert.deepEqual(turnUsageTargets([card(1, 7), card(2, 7)], [], 7), [])
})

test('新回合已经开始，视为上一回合结束', () => {
  // turn/end 还没落库，但 turn 8 已经 start 了
  assert.deepEqual(turnUsageTargets([card(1, 7), card(2, 7)], [], 8), [2])
})

test('同一批里跨两个回合：各自只标自己那回合的最后一张', () => {
  const fresh = [card(1, 7), card(2, 8), card(3, 8)]
  assert.deepEqual(turnUsageTargets(fresh, [7, 8], 8), [1, 3])
})

test('没有 turn 字段的卡片（比如用户消息）不参与', () => {
  assert.deepEqual(turnUsageTargets([card(1, undefined), card(2, 7)], [7], 7), [2])
})

test('空输入 / 空回合集 / 非法参数都不抛异常', () => {
  assert.deepEqual(turnUsageTargets([], [], -1), [])
  assert.deepEqual(turnUsageTargets(null, null, -1), [])
  assert.deepEqual(turnUsageTargets([card(1, 7)], new Set(), -1), [])
})
