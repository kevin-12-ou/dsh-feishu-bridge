// inbound.mjs —— 飞书入站消息的纯函数（无副作用，可直接单测）。

/**
 * 这条群消息该不该写回 GUI 会话？
 *   - 只认真人发的（sender_type === 'user'），bot/应用消息跳过
 *   - @ 了机器人（或 @所有人）的消息归 cc-connect/ACP 那条通道，不写回 GUI
 *   - 其余普通消息 → GUI 会话
 */
export function shouldInject(msg, botOpenId) {
  if (msg?.sender?.sender_type !== 'user') return false
  if (msg.deleted) return false
  const mentions = msg.mentions || []
  if (mentions.some(m => m.id === botOpenId || m.key === '@_all' || m.id === 'all')) return false
  return true
}

/**
 * 飞书 text 消息正文。mention 占位符（@_user_1 / @_all）留在 text 里，去掉再注入，
 * 否则 GUI 那边会看到一串 `@_user_1`。非文本消息返回 null。
 */
export function extractText(msg) {
  if (msg?.msg_type !== 'text') return null
  let text = ''
  try { text = JSON.parse(msg.body?.content || '{}').text || '' } catch { return null }
  text = text.replace(/@_user_\d+/g, '').replace(/@_all/g, '').trim()
  return text || null
}
