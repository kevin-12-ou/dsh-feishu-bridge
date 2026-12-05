// dsh-events.mjs 的契约测试：连本机真实的 DSH mux，确认开流握手能拿到 ready 帧。
// 这里不打桩——`openEventStream` 的 URL 直接读模块级 authority，无法注入；
// 与其改生产代码加钩子，不如对着真实实例验一次握手协议。
// 本机没有活着的 DSH 时自动 skip（不伪造通过）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureAuthority } from '../dsh-api.mjs'
import { openEventStream } from '../dsh-events.mjs'

test('能连上本机 DSH 的 /api/remote.mux，并收到 ready 帧', { timeout: 30_000 }, async (t) => {
  try {
    await ensureAuthority({ log: () => {} })
  } catch (err) {
    t.skip(`本机没有活着的 DSH：${err.message}`)
    return
  }

  let stream = null
  try {
    const frame = await new Promise((resolve, reject) => {
      let settled = false
      const done = (fn, v) => { if (!settled) { settled = true; fn(v) } }
      const timer = setTimeout(() => done(reject, new Error('10 秒内没收到 ready 帧')), 10_000)
      stream = openEventStream(
        (f) => { if (f?.type === 'ready') { clearTimeout(timer); done(resolve, f) } },
        () => {},
        () => done(reject, new Error('连接在 ready 之前就关闭了')),
      )
    })

    assert.equal(frame.type, 'ready')
    assert.ok(frame.clientId, 'ready 帧必须带 clientId（回答瀑布流要用它）')
    assert.equal(typeof frame.clientId, 'string')
    assert.equal(stream.ready, true, '收到 ready 之后，ready 标志必须翻转（调用方靠它判断能不能答）')
  } finally {
    try { stream?.close() } catch {}
  }
})

test('连接关闭后 close() 可以重复调用而不抛异常', { timeout: 30_000 }, async (t) => {
  try {
    await ensureAuthority({ log: () => {} })
  } catch (err) {
    t.skip(`本机没有活着的 DSH：${err.message}`)
    return
  }
  const stream = openEventStream(() => {}, () => {}, () => {})
  stream.close()
  stream.close()
  assert.equal(typeof stream.ready, 'boolean')
})
