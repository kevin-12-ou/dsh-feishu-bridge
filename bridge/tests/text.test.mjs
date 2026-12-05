// 长回复切块的规格测试。
// `splitText` 决定一条长消息被切成几张卡片：切错了就是卡片乱码、
// 或者同一段内容重复/丢失——用户看不出是桥的锅，只会觉得"AI 说话不完整"。

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const targetPath = process.env.DSH_TEXT_PATH
const { splitText } = await import(targetPath ? pathToFileURL(targetPath).href : '../text.mjs')

const squash = (s) => s.replace(/\s+/g, '')

test('短文本不切块', () => {
  assert.deepEqual(splitText('你好', 100), ['你好'])
})

test('正好等于上限不切块', () => {
  const s = 'x'.repeat(100)
  assert.deepEqual(splitText(s, 100), [s])
})

test('超长文本按空行优先切分', () => {
  const para = 'x'.repeat(60)
  const text = [para, para, para].join('\n\n')
  const chunks = splitText(text, 100)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every(c => c.length <= 100))
  assert.equal(squash(chunks.join('\n')), squash(text), '拼回去必须等于原文')
})

test('没有空行时退到按单换行切分', () => {
  const line = 'y'.repeat(60)
  const text = [line, line, line].join('\n')
  const chunks = splitText(text, 100)
  assert.ok(chunks.every(c => c.length <= 100))
  assert.equal(squash(chunks.join('\n')), squash(text))
})

test('有换行时切点落在行边界上，不把一行切开', () => {
  const line = 'L'.repeat(60)
  const text = [line, line, line].join('\n')
  for (const c of splitText(text, 100)) {
    for (const l of c.split('\n')) assert.equal(l, line, `出现了被切开的半行：${JSON.stringify(l)}`)
  }
})

test('上限小到 1 也要能终止（否则泵会空转卡死）', () => {
  const out = splitText('😀😀😀', 1)
  assert.equal(out.join(''), '😀😀😀')
})

test('一行都没有时硬切，且每块不超限', () => {
  const chunks = splitText('z'.repeat(250), 100)
  assert.ok(chunks.every(c => c.length <= 100))
  assert.equal(squash(chunks.join('')), squash('z'.repeat(250)))
})

test('硬切不产生空块', () => {
  const chunks = splitText('a'.repeat(1000), 7)
  assert.ok(chunks.every(c => c.length > 0), `出现了空块：${JSON.stringify(chunks.slice(0, 5))}`)
})

test('切块总字符数不因切分而膨胀（除了空白）', () => {
  const text = Array.from({ length: 50 }, (_, i) => `第 ${i} 行内容`).join('\n')
  const chunks = splitText(text, 40)
  assert.equal(squash(chunks.join('')), squash(text))
})

test('emoji 不会被切成半个代理对（卡片上会变成方块）', () => {
  const text = '😀'.repeat(20)
  const chunks = splitText(text, 7)
  for (const c of chunks) {
    assert.ok(c.isWellFormed(), `块里出现了孤立代理项：${JSON.stringify(c)}`)
  }
  assert.equal(chunks.join(''), text)
})

test('中英混排 + emoji 的硬切也保持字符完整', () => {
  const text = '中文😀ab😀cd𠮷ef'.repeat(30)
  const chunks = splitText(text, 13)
  for (const c of chunks) assert.ok(c.isWellFormed(), `孤立代理项：${JSON.stringify(c)}`)
  assert.equal(squash(chunks.join('')), squash(text))
})

test('上限非正数时不死循环，原样返回一条', () => {
  const chunks = splitText('随便一段话', 0)
  assert.deepEqual(chunks, ['随便一段话'])
  assert.deepEqual(splitText('随便一段话', -5), ['随便一段话'])
})

test('空字符串返回空块列表或单空块，不抛异常', () => {
  const out = splitText('', 10)
  assert.ok(Array.isArray(out))
  assert.ok(out.length <= 1)
})

test('只有空白的文本不会被切成很多空块', () => {
  const out = splitText('   \n\n   ', 3)
  assert.ok(out.length <= 2, `空块太多：${JSON.stringify(out)}`)
})
