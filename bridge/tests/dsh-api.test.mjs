// dsh-api.mjs 里三个纯函数的规格测试。
// 它们决定「飞书那边会看到什么、不会看到什么」：
//   - renderRecord：哪些会话事件值得推
//   - describeToolCall：工具调用在卡片上显示成什么
//   - collectTools：工具调用归到哪条消息上

import test from 'node:test'
import assert from 'node:assert/strict'
import { renderRecord, describeToolCall, collectTools } from '../dsh-api.mjs'

const rec = (event) => ({ event })
const userMsg = (text, extra = {}) => rec({
  type: 'user/message', seq: 1, time: 1000,
  data: { content: [{ type: 'text', text }], source: { kind: 'user' }, ...extra },
})
const asstMsg = (content, seq = 2) => rec({
  type: 'assistant/message', seq, time: 2000, data: { message: { content } },
})

// ── renderRecord：用户消息 ────────────────────────────────────────────
test('用户消息有文本时渲染出 role/text/seq/time', () => {
  const out = renderRecord(userMsg('帮我看下这个报错'))
  assert.equal(out.role, 'user')
  assert.equal(out.text, '帮我看下这个报错')
  assert.equal(out.seq, 1)
  assert.equal(out.time, 1000)
})

test('多段文本块按换行拼接', () => {
  const r = rec({
    type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '第一行' }, { type: 'text', text: '第二行' }] },
  })
  assert.equal(renderRecord(r).text, '第一行\n第二行')
})

test('非用户来源的消息不推送（kind 不是 user）', () => {
  assert.equal(renderRecord(rec({
    type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: 'x' }], source: { kind: 'system' } },
  })), null)
})

test('桥自己注入的消息不回推（否则飞书里会出现自己的话）', () => {
  for (const prefix of ['feishu:', 'selftest:']) {
    const r = rec({
      type: 'user/message', seq: 5,
      data: { content: [{ type: 'text', text: '我刚才说的话' }], source: { rpcId: `${prefix}abc` } },
    })
    assert.equal(renderRecord(r), null, `${prefix} 开头的 rpcId 不该回推`)
  }
})

test('运行时注入的上下文不推送（system-reminder / runtime context 等）', () => {
  const samples = [
    '<system-reminder>\n你是一个助手',
    'Instructions from: AGENTS.md',
    'Current runtime context. 123',
    'Time sampled while preparing turn 1',
    'Elapsed since the preceding message',
    'Updated instructions from the host',
  ]
  for (const s of samples) {
    assert.equal(renderRecord(userMsg(s)), null, `不该推送：${s.slice(0, 20)}`)
  }
})

test('用户消息只有图片没有文本时不渲染', () => {
  assert.equal(renderRecord(rec({
    type: 'user/message', seq: 6, data: { content: [{ type: 'image', attachment: { attachmentId: 'a' } }] },
  })), null)
})

test('空白文本不渲染', () => {
  assert.equal(renderRecord(userMsg('   \n  ')), null)
})

// ── renderRecord：助手消息 ────────────────────────────────────────────
test('助手消息有文本时渲染，并带上 reasoning 与 seq', () => {
  const out = renderRecord(asstMsg([
    { type: 'text', text: '结论如下' },
    { type: 'reasoning', text: '先看日志' },
  ], 9))
  assert.equal(out.role, 'assistant')
  assert.equal(out.text, '结论如下')
  assert.equal(out.reasoning, '先看日志')
  assert.equal(out.seq, 9)
})

test('只有工具调用、没有文本的助手消息不渲染（关键：否则每步都刷一张空卡片）', () => {
  assert.equal(renderRecord(asstMsg([{ type: 'tool_call', name: 'read' }])), null)
})

test('助手消息里的图片附件被带上', () => {
  const out = renderRecord(asstMsg([
    { type: 'text', text: '看这张图' },
    { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'a.png', bytes: 123 } },
  ]))
  assert.equal(out.images.length, 1)
  assert.equal(out.images[0].attachmentId, 'att-1')
})

test('没有 attachment 的 image 块不算图片', () => {
  assert.equal(renderRecord(asstMsg([{ type: 'image' }])), null)
})

test('有图无字也要渲染（图片本身就是内容）', () => {
  const out = renderRecord(asstMsg([{ type: 'image', attachment: { attachmentId: 'att-2' } }]))
  assert.ok(out)
  assert.equal(out.text, '')
  assert.equal(out.images.length, 1)
})

// ── renderRecord：其他/畸形 ───────────────────────────────────────────
test('未知事件类型不渲染', () => {
  assert.equal(renderRecord(rec({ type: 'tool/call', seq: 7, data: {} })), null)
})

test('畸形记录不抛异常（缺 event / 缺 data / null）', () => {
  assert.equal(renderRecord(null), null)
  assert.equal(renderRecord({}), null)
  assert.equal(renderRecord(rec({ type: 'assistant/message' })), null)
  assert.equal(renderRecord(rec({ type: 'user/message' })), null)
})

// ── describeToolCall ──────────────────────────────────────────────────
test('文件路径只留最后两段（长路径在卡片上没法看）', () => {
  assert.equal(describeToolCall('read', { file_path: 'C:\\a\\b\\c\\d.txt' }), 'c/d.txt')
  assert.equal(describeToolCall('read', { path: '/usr/local/lib/x.sh' }), 'lib/x.sh')
  assert.equal(describeToolCall('read', { target: 'F:\\code harness\\dsh-bridge\\bridge.mjs' }), 'dsh-bridge/bridge.mjs')
})

test('命令取第一行有效内容，并去掉变量赋值前缀', () => {
  assert.equal(
    describeToolCall('bash', { command: '$node="C:\\n\\node.exe"; Set-Location F:\\x; npm test' }),
    'Set-Location F:\\x; npm test',
  )
})

test('命令全是赋值时退化成「N 行脚本」', () => {
  assert.equal(describeToolCall('bash', { command: '$a="1";\n$b="2";' }), '（2 行脚本）')
})

test('url 压成 host + 路径', () => {
  assert.equal(describeToolCall('fetch', { url: 'https://example.com/a/b?q=1' }), 'example.com/a/b')
})

test('非法 url 退化成原文截断', () => {
  assert.equal(describeToolCall('fetch', { url: '不是url' }), '不是url')
})

test('query / pattern / content 各自的简写形式', () => {
  assert.equal(describeToolCall('search', { query: '第一行\n第二行' }), '第一行')
  assert.equal(describeToolCall('grep', { pattern: 'TODO' }), '/TODO/')
  assert.equal(describeToolCall('write', { content: '标题\n正文' }), '标题')
})

test('参数不是合法 JSON 字符串时压成一行并截断', () => {
  const out = describeToolCall('x', '{不是 json 而且很长很长很长很长很长很长很长很长很长很长很长很长很长很长')
  assert.ok(out.length <= 60)
  assert.ok(!out.includes('\n'))
})

test('参数是对象、是 null、是空对象都不崩', () => {
  assert.equal(describeToolCall('x', null), '')
  assert.equal(describeToolCall('x', {}), '')
  assert.equal(describeToolCall('x', '{"query":"q"}'), 'q')
})

test('没有任何已知字段时，退回第一个字符串值', () => {
  assert.equal(describeToolCall('x', { foo: 'bar', n: 1 }), 'bar')
})

test('全是非字符串值时返回空串', () => {
  assert.equal(describeToolCall('x', { n: 1, b: true }), '')
})

// ── collectTools ──────────────────────────────────────────────────────
const call = (seq, callId, name = 'read', args = { file_path: 'a/b.txt' }) => rec({
  type: 'tool/call', seq, data: { callId, name, arguments: JSON.stringify(args) },
})
// tool/result 的**真实**形状（2026-12-06 抄自线上会话记录）：
// id 在 message.toolCallId，成败在 message.isError；data.callId / data.error 根本不存在。
// 这里以前写成 data:{callId,error}，等于让测试替桥的猜测背书 —— 线上于是每个工具都判「未知」，
// 卡片永远显示「（0 成功）」。夹具必须抄真实报文，不能抄自己的假设。
const result = (seq, callId, error) => rec({
  type: 'tool/result',
  seq,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: error || 'ok' }],
      isError: Boolean(error),
      id: 'msg-' + seq,
    },
    meta: { cwd: 'C:\\work' },
    sourceEventSeqs: [seq - 1],
  },
})
const withTools = (seq, text) => asstMsg([{ type: 'text', text }, { type: 'tool_call' }], seq)

test('工具调用挂到后面第一条带文字的助手消息上', () => {
  const map = collectTools([call(1, 'c1'), result(2, 'c1'), withTools(3, '做完了')])
  assert.deepEqual(map.get(3)?.map(t => t.name), ['read'])
})

test('工具结果成功 → ok=true；带 error → ok=false', () => {
  const okMap = collectTools([call(1, 'c1'), result(2, 'c1'), withTools(3, 'ok')])
  assert.equal(okMap.get(3)[0].ok, true)
  const failMap = collectTools([call(1, 'c2'), result(2, 'c2', 'boom'), withTools(3, 'fail')])
  assert.equal(failMap.get(3)[0].ok, false)
})

test('老式 data.callId / data.error 形状也认（兼容别的实现）', () => {
  const legacy = rec({ type: 'tool/result', seq: 2, data: { callId: 'c1', error: undefined } })
  const map = collectTools([call(1, 'c1'), legacy, withTools(3, 'ok')])
  assert.equal(map.get(3)[0].ok, true)
})

test('只有调用没有结果时 ok 为 null（还没跑完）', () => {
  const map = collectTools([call(1, 'c3'), withTools(2, '先说一句')])
  assert.equal(map.get(2)[0].ok, null)
})

test('没有文字的助手消息不消费攒下的工具（否则工具就丢了）', () => {
  const map = collectTools([call(1, 'c1'), asstMsg([{ type: 'tool_call' }], 2), withTools(3, '真正的文字')])
  assert.equal(map.get(3).length, 1)
})

test('turn/start 清掉上一轮残留的工具', () => {
  const map = collectTools([
    call(1, 'old'),
    rec({ type: 'turn/start', seq: 2, data: {} }),
    withTools(3, '新一轮'),
  ])
  assert.equal(map.get(3), undefined, '上一轮的工具不该挂到这一轮')
})

test('空输入 / 无 data 的事件都安全', () => {
  assert.equal(collectTools([]).size, 0)
  assert.equal(collectTools([rec({ type: 'tool/call' }), rec({ type: 'assistant/message' })]).size, 0)
})
