// text.mjs —— 长回复切块。纯函数，能单测、能变异。
//
// 为什么单独拆出来：这段逻辑以前埋在 bridge.mjs 里（1454 行的单体、零导出），
// 只能靠真发一条超长消息来验证。切错了的表现很隐蔽——卡片顺序对、内容少一截，
// 用户只会觉得"AI 说到一半断了"。
//
// 两条在写测试时补上的防御：
//   1. limit 是非正数时旧实现会死循环（cut=0 → 块为空 → rest 不变 → 永远循环）
//   2. 硬切点正好落在 emoji 这类代理对中间时，会切出半个字符（卡片上显示成方块）

/** 切分上限非正数时的兜底行为：不切，原样返回一条。 */
function isUsableLimit(limit) {
  const n = Number(limit)
  return Number.isFinite(n) && n > 0
}

/**
 * 把长文本切成若干块，每块长度不超过 limit。
 * 优先在空行处断开，其次单个换行，都没有才硬切。
 */
export function splitText(text, limit) {
  const s = String(text ?? '')
  if (!isUsableLimit(limit)) return [s]
  const n = Number(limit)
  if (s.length <= n) return [s]

  const chunks = []
  let rest = s
  while (rest.length > n) {
    let cut = rest.lastIndexOf('\n\n', n)
    if (cut < n * 0.5) cut = rest.lastIndexOf('\n', n)
    if (cut < n * 0.5) cut = n
    cut = safeCut(rest, cut, n)
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

/** 把切点挪到一个不会劈开代理对、也不会产生零长度块的位置。 */
function safeCut(rest, cut, limit) {
  if (cut > 0 && cut < rest.length) {
    const prev = rest.charCodeAt(cut - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1 // 前一个是高代理 → 退一格，整对留给下一块
  }
  // cut 变成 0 只可能出现在「上限太小、整段开头就是代理对」的情况：
  // 这时宁可牺牲字符完整性也不能空转（空块 + rest 不变 = 死循环）。
  if (cut <= 0) cut = limit
  return cut
}
