// inbound.mjs 的规格测试。
// 这段逻辑决定「群里哪条消息会被写进 GUI 会话」，判错的后果是：
// 别人的消息/机器人自己的消息被灌进会话，或者你的话被静默丢弃。

import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldInject, extractText } from '../inbound.mjs'

const BOT = 'ou_bot_123'

const user = (extra = {}) => ({
  sender: { sender_type: 'user' },
  msg_type: 'text',
  body: { content: JSON.stringify({ text: '你好' }) },
  ...extra,
})

// ── shouldInject ──────────────────────────────────────────────────────
test('真人发的普通消息要注入', () => {
  assert.equal(shouldInject(user(), BOT), true)
})

test('机器人/应用自己发的消息不注入（否则会自我循环）', () => {
  assert.equal(shouldInject(user({ sender: { sender_type: 'app' } }), BOT), false)
  assert.equal(shouldInject(user({ sender: { sender_type: 'bot' } }), BOT), false)
})

test('没有 sender 的畸形消息不注入', () => {
  assert.equal(shouldInject({}, BOT), false)
  assert.equal(shouldInject(null, BOT), false)
  assert.equal(shouldInject(undefined, BOT), false)
})

test('已撤回/删除的消息不注入', () => {
  assert.equal(shouldInject(user({ deleted: true }), BOT), false)
})

test('@所有人 不注入（避免一条通知惊动整个会话）', () => {
  assert.equal(shouldInject(user({ mentions: [{ key: '@_all' }] }), BOT), false)
  assert.equal(shouldInject(user({ mentions: [{ id: 'all' }] }), BOT), false)
})

test('@机器人 的消息要注入（cc-connect 停用后这是唯一通道）', () => {
  const msg = user({ mentions: [{ key: '@_user_1', id: BOT }] })
  assert.equal(shouldInject(msg, BOT), true)
})

test('mentions 为 null / 缺失都不影响判断、也不崩', () => {
  assert.equal(shouldInject(user({ mentions: null }), BOT), true)
  assert.equal(shouldInject(user({ mentions: undefined }), BOT), true)
})

test('混合 mention（@机器人 + @所有人）仍然不注入', () => {
  const msg = user({ mentions: [{ key: '@_user_1', id: BOT }, { key: '@_all' }] })
  assert.equal(shouldInject(msg, BOT), false)
})

// ── extractText ───────────────────────────────────────────────────────
const textMsg = (text) => ({ msg_type: 'text', body: { content: JSON.stringify({ text }) } })

test('普通文本原样取出', () => {
  assert.equal(extractText(textMsg('帮我看看这个报错')), '帮我看看这个报错')
})

test('去掉 @_user_N 占位符和 @_all', () => {
  assert.equal(extractText(textMsg('@_user_1 帮我看看')), '帮我看看')
  assert.equal(extractText(textMsg('@_user_10 在吗')), '在吗')
  assert.equal(extractText(textMsg('@_all 通知一下')), '通知一下')
})

test('多个 @ 占位符要全部去掉，不能只去第一个', () => {
  assert.equal(extractText(textMsg('@_user_1 @_user_2 @_user_3 三个人都看一下')), '三个人都看一下')
})

test('去占位符后前后空白要 trim', () => {
  assert.equal(extractText(textMsg('   @_user_1   你好   ')), '你好')
})

test('图片/文件等非文本消息返回 null', () => {
  assert.equal(extractText({ msg_type: 'image', body: { content: '{"image_key":"x"}' } }), null)
  assert.equal(extractText({ msg_type: 'file', body: { content: '{}' } }), null)
})

test('非文本消息即使正文里带 text 字段也不注入（不信任消息自洽性）', () => {
  assert.equal(extractText({ msg_type: 'image', body: { content: '{"text":"不该被注入"}' } }), null)
  assert.equal(extractText({ msg_type: 'post', body: { content: '{"text":"也不该"}' } }), null)
})

test('content 不是合法 JSON 时返回 null，不抛异常', () => {
  assert.equal(extractText({ msg_type: 'text', body: { content: '{不是 json' } }), null)
})

test('content 合法但没有 text 字段时返回 null', () => {
  assert.equal(extractText({ msg_type: 'text', body: { content: '{"foo":1}' } }), null)
})

test('只有 mention 占位符/空白时返回 null（不注入空消息）', () => {
  assert.equal(extractText(textMsg('@_user_1')), null)
  assert.equal(extractText(textMsg('   ')), null)
  assert.equal(extractText(textMsg('')), null)
})

test('畸形消息（null / 缺 body）返回 null', () => {
  assert.equal(extractText(null), null)
  assert.equal(extractText({ msg_type: 'text' }), null)
  assert.equal(extractText({}), null)
})

test('正文里出现的普通 @ 字符不被误删', () => {
  assert.equal(extractText(textMsg('邮件发到 a@b.com')), '邮件发到 a@b.com')
})
