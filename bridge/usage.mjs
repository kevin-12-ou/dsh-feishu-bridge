// usage.mjs —— 卡片脚注里的 token 用量。纯函数，可单测、可变异。
//
// 为什么单独拆出来：DSH 的 usage 长这样（本机 186 条记录全符合这个等式）：
//   totalTokens = inputTokens + outputTokens + cacheReadTokens
// 其中 cacheReadTokens 是「整段上下文被重读一遍」的量，上下文越长它越大
// （实测同一条会话里 105k → 330k 一路涨）。
//
// 旧实现直接把 totalTokens 印在卡片上，于是你回一句 20 个字，卡片写着
// 「330.8k tok」——看起来像每条回复都烧掉 33 万 token，实际新增只有几百。
// 现在：主数字只算「新增输入 + 输出（+ 缓存写入）」，缓存重读单独标注。

/** 只认正的有限数字；字符串、负数、NaN 一律当 0（免得算出 NaN tok）。 */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

function human(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

/**
 * 把多次模型调用的 usage 累加成一个「回合合计」。
 * 缺失/非法字段一律当 0，绝不产出 NaN；顺序无关。
 */
export function sumUsage(list) {
  const out = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
  for (const u of Array.isArray(list) ? list : []) {
    if (!u) continue
    out.inputTokens += num(u.inputTokens)
    out.outputTokens += num(u.outputTokens)
    out.cacheReadTokens += num(u.cacheReadTokens)
    out.cacheWriteTokens += num(u.cacheWriteTokens)
    out.totalTokens += num(u.totalTokens)
  }
  return out
}

/**
 * 决定「哪些卡片该带本回合合计用量」。
 * 条件两条：该回合已经跑完，且它是该回合最后一张卡片。
 * 回合是否跑完 = 看得到它的 turn/end，或者已经开始了一个更新的回合
 * （turn/end 常常比最后一张卡片晚一拍落库）。
 *
 * @param {{seq:number, turn?:number}[]} fresh 本次要推送的卡片（已按 seq 排好）
 * @param {Iterable<number>} endedTurns 看得到 turn/end 的回合号
 * @param {number} latestTurn 看到的最大回合号；-1 表示窗口里没有 turn/start
 * @returns {number[]} 需要挂合计用量的 seq
 */
export function turnUsageTargets(fresh, endedTurns, latestTurn = -1) {
  const ended = new Set(endedTurns ?? [])
  const items = Array.isArray(fresh) ? fresh : []
  const lastSeqOfTurn = new Map()
  for (const it of items) if (it?.turn !== undefined) lastSeqOfTurn.set(it.turn, it.seq)
  const isOver = (t) => ended.has(t) || (latestTurn >= 0 && t < latestTurn)
  const out = []
  for (const it of items) {
    if (it?.turn === undefined) continue
    if (!isOver(it.turn)) continue
    if (lastSeqOfTurn.get(it.turn) !== it.seq) continue
    out.push(it.seq)
  }
  return out
}

/**
 * 把 usage 压成一行脚注文字；没有可用数据时返回空串（脚注就不显示这一段）。
 *
 * 例：{inputTokens:530, outputTokens:292, cacheReadTokens:329984, totalTokens:330806}
 *   → "822 tok（缓存 330.0k）"
 */
export function formatUsage(usage) {
  if (!usage) return ''
  // inputTokens 与 uncachedInputTokens 是同义字段，二选一，绝不能相加
  const freshInput = num(usage.inputTokens) || num(usage.uncachedInputTokens)
  const fresh = freshInput + num(usage.outputTokens) + num(usage.cacheWriteTokens)
  const cache = num(usage.cacheReadTokens)

  if (!fresh && !cache) {
    // 只给了总量的老数据：照旧显示，总比什么都没有强
    const total = num(usage.totalTokens)
    return total ? `${human(total)} tok` : ''
  }
  if (!cache) return `${human(fresh)} tok`
  if (!fresh) return `${human(cache)} tok（全缓存）`
  return `${human(fresh)} tok（缓存 ${human(cache)}）`
}
