/**
 * dsh-slash-enter — browser half.
 *
 * Two behaviours on the "/" trigger:
 *
 * 1. A bare "/" + Enter no longer submits a literal slash to the model. The
 *    stock command source resolves an empty command name to `undefined`, so the
 *    line falls through to the plain-prompt sink. This source answers
 *    `"handled"` first: the input machine drops the attempt, the draft and the
 *    open menu stay as they are.
 * 2. `/steer <text>` claims the line and delivers `<text>` through the session
 *    face with `mode: "steer"` — the text goes into the turn that is running
 *    right now instead of queueing behind it. The claim keeps the stock
 *    composer contract: `args` is whatever follows the token, the draft is
 *    committed only on a success outcome, and a failure keeps it for editing.
 *
 * Only public extension points are used: `ctx.inputTriggers.registerSource`
 * (trigger pipeline) and `ctx.sessions.binding(id).session.prompt(...)` (the
 * same session face the stock composer sends through). No patching of core
 * internals, no DOM surgery.
 *
 * This file is a browser bundle, not an ES module: the DSH client loader
 * evaluates plugin bundles as classic scripts and expects the
 * `window.__ModuleLoader__.load({ id, factory })` registration below. A bare
 * `export` statement here is a SyntaxError in the page and fails the whole
 * web boot — that is exactly what broke the first install.
 */
window.__ModuleLoader__.load({
  id: 'dsh-slash-enter',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const name = 'dsh-slash-enter'
    const inject = ['inputTriggers', 'sessions']

    const TRIGGER = '/'
    const SOURCE = 'steer'
    const TOKEN = '/steer '
    const USAGE = '用法：/steer <要说的话>　把这句话直接插进正在跑的这轮，不排队等下一轮'

    /** Whether the trimmed line is a `/steer` invocation (bare or with arguments). */
    function steerLine(trimmed) {
      if (trimmed === '/steer') return { ok: true, text: '' }
      if (!trimmed.startsWith('/steer')) return { ok: false, text: '' }
      const rest = trimmed.slice('/steer'.length)
      if (!/^[ \t\u3000]/.test(rest)) return { ok: false, text: '' }
      return { ok: true, text: rest.trim() }
    }

    /**
     * Install the "/" source on the client root context.
     * @param ctx - client root context (inputTriggers + sessions injected).
     */
    function apply(ctx) {
      try {
        const inputTriggers = ctx.inputTriggers
        if (inputTriggers === undefined || typeof inputTriggers.registerSource !== 'function') {
          console.warn('[dsh-slash-enter] inputTriggers service unavailable; slash guard not installed')
          return
        }

        const source = {
          trigger: TRIGGER,
          name: SOURCE,
          order: 30,

          /**
           * One menu row so `/` advertises the gesture — but only once the user
           * has typed something. A row offered on an empty query takes the menu's
           * default highlight, and then a bare "/" + Enter settles as a pick
           * (inserting `/steer `) instead of the no-op this source exists for.
           * Never offered mid-line.
           */
          async candidates(session, req) {
            if (req.position !== 'leading') return []
            const query = (req.query ?? '').toLowerCase()
            if (query === '' || !SOURCE.startsWith(query)) return []
            return [{
              name: SOURCE,
              description: '插话发送：把后面的文字打进正在跑的这轮，不排队',
            }]
          },

          /** Picking the row leaves `/steer ` in the draft and returns focus to the composer. */
          onPick() {
            return { text: TOKEN }
          },

          async matchEnter(session, line) {
            const trimmed = line.trim()

            // (1) A lone slash is not a command: swallow it instead of sending "/".
            if (trimmed === TRIGGER) return 'handled'

            // (2) /steer <text>
            const steer = steerLine(trimmed)
            if (!steer.ok) return undefined

            return {
              claim: {
                name: SOURCE,
                token: TOKEN,
                hint: '要说的话',
                submit: async (args, actx, attachments) => {
                  const text = String(args ?? steer.text ?? '').trim()
                  if ((attachments?.length ?? 0) > 0) {
                    return { kind: 'error', text: '/steer 只发文字，附件请直接回车发送' }
                  }
                  if (text === '') return { kind: 'error', text: USAGE }

                  const binding = ctx.sessions?.binding?.(session.sessionId)
                  const target = binding?.session
                  if (target === undefined || typeof target.prompt !== 'function') {
                    return { kind: 'error', text: '/steer 不可用：找不到当前会话的发送通道' }
                  }

                  let result
                  try {
                    result = await target.prompt([{ type: 'text', text }], 'steer')
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    return { kind: 'error', text: `/steer 发送失败：${message}` }
                  }

                  if (result?.ok !== true) {
                    const code = result?.error?.code ?? 'unknown'
                    const message = result?.error?.message ?? ''
                    return { kind: 'error', text: `/steer 被拒：${code}${message === '' ? '' : ` ${message}`}` }
                  }

                  // Silent on success: the message shows up in the transcript as a steer row.
                  return { kind: 'success' }
                },
              },
            }
          },
        }

        ctx.effect(() => inputTriggers.registerSource(source), 'dsh-slash-enter: slash source')
      } catch (error) {
        console.warn('[dsh-slash-enter] install failed:', error)
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply

    module.exports = exports
    return module.exports
  },
})
