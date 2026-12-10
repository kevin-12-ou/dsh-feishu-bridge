/**
 * Offline harness — runs the browser bundle without DSH, Chrome or Cordis.
 *
 * The bundle is a classic script (it registers itself on `window.__ModuleLoader__`),
 * not an ES module, so this harness evaluates the file source against a fake
 * `window` and then drives the plugin through a fake client context.
 *
 * Delete a guard in ../lib/client.js and the matching assertion below goes red.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

const CODE = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** Evaluate the bundle and return its module exports. */
function loadPlugin() {
  let registration = null
  const window = { __ModuleLoader__: { load: (row) => { registration = row } } }
  new Function('window', CODE)(window)
  assert.ok(registration !== null, 'bundle must register on window.__ModuleLoader__')
  assert.equal(registration.id, 'dsh-slash-enter', 'registration id')
  return registration.factory((specifier) => {
    throw new Error(`unexpected require("${specifier}")`)
  })
}

/** Fake client context: inputTriggers registry + sessions face + effect. */
function fakeCtx() {
  const calls = []
  const source = {}
  const ctx = {
    effect(fn, label) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function', `effect ${label} must return a disposer`)
      return dispose
    },
    inputTriggers: {
      registerSource(src) {
        Object.assign(source, src)
        return () => {}
      },
    },
    sessions: {
      binding(sessionId) {
        return {
          session: {
            async prompt(content, mode) {
              calls.push({ sessionId, content, mode })
              return { ok: true }
            },
          },
        }
      },
    },
  }
  return { ctx, source, calls }
}

const plugin = loadPlugin()
assert.equal(plugin.name, 'dsh-slash-enter', 'plugin name')
assert.deepEqual(plugin.inject, ['inputTriggers', 'sessions'], 'inject list')

const { ctx, source, calls } = fakeCtx()
plugin.apply(ctx)

assert.equal(source.trigger, '/', 'trigger')
assert.equal(source.name, 'steer', 'source name')
assert.equal(typeof source.matchEnter, 'function', 'matchEnter present')

const session = { sessionId: 'session-test' }
const enter = (line) => source.matchEnter(session, line, new AbortController().signal, { attachments: 0 })

// 1) a bare "/" is swallowed, never handed to the plain-prompt sink
assert.equal(await enter('/'), 'handled', 'bare slash -> handled')
assert.equal(await enter('   /   '), 'handled', 'padded bare slash -> handled')

// 2) lines that are not ours pass through untouched
for (const line of ['hello', '/foo', '/steerx hi', '/plan 你好']) {
  assert.equal(await enter(line), undefined, `passthrough: ${line}`)
}

// 3) /steer <text> claims the line and sends with mode "steer"
const claimed = await enter('/steer 这条直接插进去')
assert.ok(claimed?.claim, '/steer <text> -> claim')
assert.equal(claimed.claim.token, '/steer ', 'claim token carries the argument separator')

const ok = await claimed.claim.submit('这条直接插进去', {}, [])
assert.equal(ok.kind, 'success', 'submit success')
assert.equal(calls.length, 1, 'one send')
assert.equal(calls[0].mode, 'steer', 'mode is steer')
assert.equal(calls[0].sessionId, 'session-test', 'session id')
assert.deepEqual(calls[0].content, [{ type: 'text', text: '这条直接插进去' }], 'content')

// 4) bare /steer explains itself instead of sending an empty turn
const bare = await enter('/steer')
assert.ok(bare?.claim, 'bare /steer still claims (so the composer keeps the draft)')
const usage = await bare.claim.submit('', {}, [])
assert.equal(usage.kind, 'error', 'empty text -> error outcome')
assert.match(usage.text, /用法/, 'error carries the usage line')
assert.equal(calls.length, 1, 'no send for an empty /steer')

// 5) attachments are refused, never silently dropped
const withFile = await claimed.claim.submit('x', {}, [{ type: 'file', receiptId: 'r' }])
assert.equal(withFile.kind, 'error', 'attachments refused')

// 6) a rejected send keeps the draft and surfaces the code
ctx.sessions.binding = () => ({ session: { prompt: async () => ({ ok: false, error: { code: 'session/busy', message: 'nope' } }) } })
const rejected = await claimed.claim.submit('x', {}, [])
assert.equal(rejected.kind, 'error', 'rejection -> error outcome')
assert.match(rejected.text, /session\/busy/, 'rejection carries the code')

// 7) a throwing transport is contained, never thrown into the UI
ctx.sessions.binding = () => ({ session: { prompt: async () => { throw new Error('socket gone') } } })
const thrown = await claimed.claim.submit('x', {}, [])
assert.equal(thrown.kind, 'error', 'throw contained')
assert.match(thrown.text, /socket gone/, 'throw text surfaces')

// 8) a missing session face is reported, not crashed on
ctx.sessions.binding = () => undefined
const orphan = await claimed.claim.submit('x', {}, [])
assert.equal(orphan.kind, 'error', 'no session face -> error outcome')

// 9) the menu row appears only for a non-empty query (it must never take the
//    default highlight of a bare "/" and turn Enter into a pick)
assert.equal((await source.candidates(session, { query: '', position: 'leading' })).length, 0, 'no row on an empty query')
assert.equal((await source.candidates(session, { query: 'st', position: 'leading' })).length, 1, 'row on a prefix')
assert.equal((await source.candidates(session, { query: 'pl', position: 'leading' })).length, 0, 'no row for other prefixes')
assert.equal((await source.candidates(session, { query: 'st', position: 'inline' })).length, 0, 'no row mid-line')
assert.deepEqual(source.onPick({ candidate: { name: 'steer' } }), { text: '/steer ' }, 'pick inserts the token')

console.log('OK — 9 behaviour groups passed')
