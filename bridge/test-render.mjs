// renderRecord 的过滤规则测试。运行：node --test test-render.mjs
// 重点用例是「M2 写回的消息不能再被推回飞书」——删掉 dsh-api.mjs 里的
// isSelfInjected 过滤，这条会红（下面 SELF_RPC 用例）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderRecord } from './dsh-api.mjs'
import { extractText, shouldInject } from './inbound.mjs'

const user = (text, source) => ({
  type: 'event',
  event: { type: 'user/message', seq: 1, time: 0, data: { content: [{ type: 'text', text }], source } },
})

test('M2 写回的 user/message 不推回飞书（否则重复）', () => {
  const rec = user('你好', { kind: 'user', rpcId: 'feishu:om_x100b7fe1a752d0a0b4f22f6d4dad4e3' })
  assert.equal(renderRecord(rec), null)
})

test('selftest 写回的消息同样被过滤', () => {
  assert.equal(renderRecord(user('x', { kind: 'user', rpcId: 'selftest:M2OK3694' })), null)
})

test('真人从 GUI 打的字照常镜像', () => {
  const out = renderRecord(user('常驻到另一个群', { kind: 'user', rpcId: 'a883a1f8-ca39-464c-a1c2-7eea7c2e5a4a' }))
  assert.equal(out?.role, 'user')
  assert.equal(out?.text, '常驻到另一个群')
})

test('没有 source 的老消息照常镜像', () => {
  assert.equal(renderRecord(user('hi'))?.text, 'hi')
})

test('运行时注入（system-reminder / time-context）不推', () => {
  assert.equal(renderRecord(user('<system-reminder>x</system-reminder>')), null)
  assert.equal(renderRecord(user('Time sampled while preparing', { kind: 'time-context' })), null)
})

test('assistant 消息照常镜像', () => {
  const rec = { type: 'event', event: { type: 'assistant/message', seq: 2, time: 0, data: { message: { content: [{ type: 'text', text: '收到' }] } } } }
  assert.deepEqual([renderRecord(rec)?.role, renderRecord(rec)?.text], ['assistant', '收到'])
})

// ---- 入站分流：@机器人 走 ACP，普通消息走 GUI ----
const BOT = 'ou_2f86bd4b7bd05c030aa50d6f65ab3aed'
const msg = (text, mentions = undefined) => ({
  sender: { sender_type: 'user', id: 'ou_d328ff2d34bb1679ff3b67d21e308603' },
  msg_type: 'text',
  body: { content: JSON.stringify({ text }) },
  mentions,
})

test('普通消息 → 写回 GUI', () => {
  assert.equal(shouldInject(msg('看下日志'), BOT), true)
})

// 2026-12-04 变更：这条以前断言「@机器人 → 留给 ACP」。
// 依据是当时 cc-connect 的 ACP 通道还在跑，@ 机器人由它回答。
// 现状（同一天实测）：cc-connect 起来了但引擎始终 `ready=0 pending=1`，
// 它的 DSH 子进程从没就绪；桥若再跳过 @ 消息，你在群里 @ 它就彻底没人应答。
// inbound.mjs 的注释也已写明「cc-connect 已停用，@ 了机器人也算本桥的」。
// 如果哪天 cc-connect 的 ACP 恢复，这条要连同 inbound.mjs 一起改回去，
// 否则两个通道会同时回答同一条消息。
test('@机器人 的消息 → 也写回本桥（cc-connect 的 ACP 已不可用）', () => {
  const m = msg('@_user_1 看下日志', [{ id: BOT, id_type: 'open_id', key: '@_user_1', name: 'DSH助手' }])
  assert.equal(shouldInject(m, BOT), true)
})

test('@所有人 → 不写回 GUI', () => {
  assert.equal(shouldInject(msg('@_all 开会', [{ id: 'all', key: '@_all', name: '所有人' }]), BOT), false)
})

test('机器人自己发的消息 → 不写回', () => {
  const m = msg('我说的话'); m.sender.sender_type = 'app'
  assert.equal(shouldInject(m, BOT), false)
})

test('mention 占位符要从正文里去掉', () => {
  assert.equal(extractText(msg('开始做 m2 吧@_user_1')), '开始做 m2 吧')
  assert.equal(extractText(msg('@_user_2 @_all 收工')), '收工')
})

test('非文本消息不注入', () => {
  const m = msg('x'); m.msg_type = 'image'
  assert.equal(extractText(m), null)
})
