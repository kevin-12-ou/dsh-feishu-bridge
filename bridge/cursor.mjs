// cursor.mjs —— 「出站游标」的决策逻辑。
//
// 为什么要单独一个模块：这段逻辑以前埋在 pumpOutbound 里，跟 pageSession/sendCard
// 搅在一起，只能靠真跑飞书来验证。抽出来之后是纯函数：同样的输入永远同样的输出，
// 不碰网络、不碰磁盘，可以直接喂给单测和变异测试。
//
// 2026-12-04 事故的根因就在这段判定顺序上：
//   session 的 projections.asOfSeq 在投影没建好时返回 0，旧代码把它当成
//   「状态坏了」→ lastSeq 清 0 → 投影恢复后锚到 head → 中间未推送的记录被静默跳过。
//   所以「冷投影」必须在「游标是否可信」之前判，且一律不动游标。

export const DEFAULT_MAX_BACKLOG = 50
export const DEFAULT_MAX_REPLAY = 5

/** 游标是否可信：必须是正整数，且不超过 head。 */
export function isSaneSeq(lastSeq, head) {
  return Number.isFinite(lastSeq) && lastSeq > 0 && lastSeq <= head
}

/** 积压过多时回退到的位置：只补最后 maxReplay 条。 */
export function clampBacklog(head, maxReplay = DEFAULT_MAX_REPLAY) {
  return head - maxReplay
}

/**
 * 决定这一拍该怎么动游标。纯函数：不读盘、不发消息、不写日志。
 *
 * @returns {(
 *   { action: 'wait',  reason: 'projection-cold', nextSeq: number, sessionId: string } |
 *   { action: 'anchor', reason: 'session-changed'|'cursor-invalid'|'cursor-ahead'|'backlog', nextSeq: number, sessionId: string } |
 *   { action: 'idle',  nextSeq: number, sessionId: string } |
 *   { action: 'push',  from: number, to: number, sessionId: string }
 * )}
 */
export function planCursor({
  sessionId,
  stateSessionId,
  lastSeq,
  head,
  maxBacklog = DEFAULT_MAX_BACKLOG,
  maxReplay = DEFAULT_MAX_REPLAY,
}) {
  const h = Number(head)
  const l = Number(lastSeq)

  // ① 投影还没就绪：asOfSeq 读到 0 / NaN / 负数。这一刻 head 不可信，
  //    游标必须原地不动——动了就是丢消息。会话变了才顺手把游标归零。
  //    注意只「携带」可用的游标：Infinity / NaN 这种留在状态里会让后面每拍都异常。
  if (!Number.isFinite(h) || h <= 0) {
    const carry = stateSessionId === sessionId && Number.isFinite(l) && l > 0 ? l : 0
    return { action: 'wait', reason: 'projection-cold', nextSeq: carry, sessionId }
  }

  // ② 换了会话：锚到新会话的 head，绝不把别的会话的历史当新消息倒灌。
  if (stateSessionId !== sessionId) {
    return { action: 'anchor', reason: 'session-changed', nextSeq: h, sessionId }
  }

  // ③ 游标本身不可用（0 / 负数 / NaN / 非数值）。宽松接受数字字符串。
  if (!Number.isFinite(l) || l <= 0) {
    return { action: 'anchor', reason: 'cursor-invalid', nextSeq: h, sessionId }
  }

  // ④ 游标跑到 head 前面（状态被旧快照盖过 / 会话被重放）：自愈回 head 并留痕。
  if (l > h) {
    return { action: 'anchor', reason: 'cursor-ahead', nextSeq: h, sessionId }
  }

  if (l === h) return { action: 'idle', nextSeq: h, sessionId }

  // ⑤ 落后太多（桥停了很久）：只补最后几条，不刷屏。
  if (h - l > maxBacklog) {
    return { action: 'anchor', reason: 'backlog', nextSeq: h - maxReplay, sessionId }
  }

  return { action: 'push', from: l, to: h, sessionId }
}

/**
 * 这一拍要不要写日志。
 *
 * 目标有两个方向，缺一不可：
 *   - 不许刷屏：冷投影每 5 秒一次，连续几小时能把日志刷成一片；
 *   - 不许哑巴：游标漂移、跳段这种「悄悄丢消息」的事必须留痕——
 *     事故当时就是因为什么都没打，才查了半天。
 */
export function shouldAnnounce(plan, prev) {
  if (!plan) return false
  if (plan.action === 'wait') return !prev || prev.action !== 'wait'
  if (plan.action === 'anchor') {
    return !prev || prev.action !== 'anchor' || prev.reason !== plan.reason
  }
  return false
}
