// bridge.mjs —— 飞书 ↔ 本机 DSH Web GUI 会话的双向桥。
//
//   M1（只读，默认开）：把 GUI 会话的新消息推到飞书群。
//   M2（写回，需 config.inbound=true）：把飞书群里你发的消息用 `session/prompt`
//       写进**同一条** GUI 会话，GUI 那边的回复再由 M1 推回飞书。
//
// 用法（必须经 agent-secrets 注入飞书密钥）：
//   agent-secrets run --env FEISHU_APP_SECRET=feishu -- node bridge.mjs --once
//   agent-secrets run --env FEISHU_APP_SECRET=feishu -- node bridge.mjs --follow
//
// 环境变量：
//   DSH_SESSION   指定会话 id（默认用 bridge-config.json 的 sessionId）
//   DSH_CHAT_ID   飞书群 chat_id（默认用 bridge-config.json 的 chatId）
//
// 边界：写回只往 config.sessionId 这一条会话写，绝不按“最近在跑”猜。

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listSessions, pageSession, promptSession, createSession, cancelSession, modelCatalog, selectModel, renderRecord, collectTools, renameSession, archiveSession, unarchiveSession, ensureAuthority, expectSession, authority, authorityInfo } from './dsh-api.mjs'
import { openEventStream, resolveWaterfall, rejectWaterfall } from './dsh-events.mjs'
import { parseNetstat, rankCandidates, selectAuthority } from './dsh-port.mjs'
import { extractText, shouldInject } from './inbound.mjs'
// 出站游标的判定逻辑单独一个纯模块：能单测、能做变异测试，也避免再出
// 「投影冷了就静默吞掉一段回复」这种事（2026-12-04 事故，见 cursor.mjs 头注释）。
import { planCursor, shouldAnnounce, isSaneSeq, clampBacklog } from './cursor.mjs'
// 长回复切块（纯函数，见 text.mjs 头注释：切错会表现为「内容少一截」）
import { splitText } from './text.mjs'
// 卡片脚注的 token 用量（纯函数，见 usage.mjs 头注释：不能把缓存重读算成消耗）
import { formatUsage as fmtUsage, sumUsage, turnUsageTargets } from './usage.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// 这几个 env 覆盖只是为了让测试能打到本地 mock（不碰真飞书、不碰生产 state）
const STATE_PATH = process.env.DSH_STATE || join(HERE, 'bridge-state.json')
// 入站水位单独存一份：bridge-state.json 坏掉/被覆盖时，不至于把「已处理到哪条消息」
// 也一起丢（丢了就会出现"重启后一串旧消息被当新消息再注入"或"基线重置漏消息"）。
const FEISHU_STATE_PATH = process.env.DSH_FEISHU_STATE || join(HERE, 'feishu-state.json')
const LOG_PATH = process.env.DSH_LOG || join(HERE, 'bridge.log')

const FEISHU_BASE = process.env.DSH_FEISHU_BASE || 'https://open.feishu.cn/open-apis'
const CONFIG_PATH = join(HERE, 'bridge-config.json')

function readConfig() {
  try {
    // 注意 BOM：PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会带 BOM，
    // JSON.parse 直接抛 → 配置静默变成 {}（表现是「飞书报 10003 invalid param」）
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    console.error(`bridge-config.json 读不出来（按空配置继续）：${err.message}`)
    return {}
  }
}

const CONFIG = readConfig()
// 飞书应用 id / 群 id 一律走配置（或环境变量），代码里不留真实值：
// 这个仓库是要给别人看的，写死的 cli_/oc_ 等于把自己的应用和群一起公开了。
const APP_ID = process.env.FEISHU_APP_ID || process.env.DSH_APP_ID || CONFIG.feishuAppId || ''
const DEFAULT_CHAT = process.env.DSH_CHAT_ID || CONFIG.chatId || ''
if (!APP_ID) console.error('缺 feishuAppId：bridge-config.json 里填 feishuAppId，或设环境变量 FEISHU_APP_ID')
if (!DEFAULT_CHAT) console.error('缺 chatId：bridge-config.json 里填 chatId，或设环境变量 DSH_CHAT_ID')
const INBOUND = CONFIG.inbound === true || process.env.DSH_INBOUND === '1'
const SEEN_MAX = 200

// 让端口发现知道「要跟的是哪条会话」：同一个 home 下可能还开着别的 dsh web 实例
// （比如命令行 `dsh --profile web` 默认 3080），会话列表里同样有这条会话。
expectSession(process.env.DSH_SESSION || CONFIG.sessionId || '')

const LOG_MAX_BYTES = 5 * 1024 * 1024

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  process.stdout.write(line)
  try {
    // 5 MB 轮转一份，只留一个 .1；不然这文件跑几个月会胖到没法看
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > LOG_MAX_BYTES) {
      renameSync(LOG_PATH, `${LOG_PATH}.1`)
    }
    writeFileSync(LOG_PATH, line, { flag: 'a' })
  } catch {}
}

// 单写者：整个进程只有这一份 STATE 对象，谁改谁写，写盘时序列化的都是它。
// 之前 pump() 和 onWaterfall() 各拿各的快照，后写的会把先写的字段盖掉
// （典型症状：lastSeq 回退 → 同一批卡片重复推）。
let STATE = null

function readState() {
  if (STATE) return STATE
  try { STATE = JSON.parse(readFileSync(STATE_PATH, 'utf8')) } catch { STATE = { lastSeq: 0 } }
  return STATE
}

function writeAtomic(path, text) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path) // 同盘 rename 是原子的：要么旧文件、要么新文件，不会有半个
}

function writeState(state) {
  const target = readState()
  if (state && state !== target) Object.assign(target, state)
  writeAtomic(STATE_PATH, JSON.stringify(target, null, 2))
}

/** 入站水位（lastTs + 已处理消息 id）单独落一份，抗 bridge-state.json 损坏。 */
function readFeishuState() {
  try {
    const fb = JSON.parse(readFileSync(FEISHU_STATE_PATH, 'utf8'))
    return fb && typeof fb.lastTs === 'number' ? fb : null
  } catch { return null }
}

function writeFeishuState(fb) {
  try { writeAtomic(FEISHU_STATE_PATH, JSON.stringify(fb, null, 2)) } catch {}
}

// 飞书 tenant token 有效期 2 小时，桥要跑好几天——必须缓存+过期刷新，
// 否则过了 2 小时所有发送都会 99991663，看起来就像"桥悄悄不回话了"。
let cachedToken = { value: '', at: 0 }
const TOKEN_TTL_MS = 90 * 60 * 1000

async function feishuToken(force = false) {
  if (!force && cachedToken.value && Date.now() - cachedToken.at < TOKEN_TTL_MS) return cachedToken.value
  const secret = process.env.FEISHU_APP_SECRET
  if (!secret) throw new Error('FEISHU_APP_SECRET 未注入（用 agent-secrets run --env FEISHU_APP_SECRET=feishu -- ...）')
  const res = await fetch(`${FEISHU_BASE}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: secret }),
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`tenant_access_token ${json.code} ${json.msg}`)
  cachedToken = { value: json.tenant_access_token, at: Date.now() }
  return cachedToken.value
}

/** 发送失败时清缓存，下一轮强制换新 token。 */
function invalidateToken() {
  cachedToken = { value: '', at: 0 }
}

async function sendText(token, chatId, text) {
  const res = await fetch(`${FEISHU_BASE}/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }),
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`send ${json.code} ${json.msg}`)
  return json.data
}

const CARD_MAX_CHARS = 2800

/* ---------- 附件 / 图片 / 文件上传到飞书 ---------- */

const ATTACH_ROOT = join(homedir(), '.dsh', 'attachments', 'v1', 'objects')

/** `sha256:abc…` → ~\.dsh\attachments\v1\objects\ab\abc… */
function attachmentPath(attachmentId) {
  const sha = String(attachmentId).replace(/^sha256:/, '')
  return join(ATTACH_ROOT, sha.slice(0, 2), sha)
}

async function uploadImage(token, filePath) {
  const buf = readFileSync(filePath)
  const form = new FormData()
  form.append('image_type', 'message')
  form.append('image', new Blob([buf]), basename(filePath))
  const res = await fetch(`${FEISHU_BASE}/im/v1/images`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`upload image ${json.code} ${json.msg}`)
  return json.data.image_key
}

async function sendImage(token, chatId, filePath) {
  const imageKey = await uploadImage(token, filePath)
  return sendRaw(token, chatId, 'image', { image_key: imageKey })
}

async function uploadFile(token, filePath) {
  const buf = readFileSync(filePath)
  const form = new FormData()
  form.append('file_type', 'stream')
  form.append('file_name', basename(filePath))
  form.append('file', new Blob([buf]), basename(filePath))
  const res = await fetch(`${FEISHU_BASE}/im/v1/files`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`upload file ${json.code} ${json.msg}`)
  return json.data.file_key
}

async function sendFile(token, chatId, filePath) {
  const fileKey = await uploadFile(token, filePath)
  return sendRaw(token, chatId, 'file', { file_key: fileKey })
}

/** 给某条消息加个表情当"收到"回执，比再发一条消息安静得多。
 *  需要权限 im:message.reactions:write_only —— 没开就记一次日志、以后不再试。 */
let receiptDisabled = false
async function reactReceipt(token, messageId) {
  if (receiptDisabled) return
  const res = await fetch(`${FEISHU_BASE}/im/v1/messages/${messageId}/reactions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ reaction_type: { emoji_type: 'OnIt' } }),
  })
  const json = await res.json()
  if (json.code === 0) return
  if (json.code === 99991672) {
    receiptDisabled = true
    log('receipt disabled: 缺权限 im:message.reactions:write_only（去开放平台开通后可恢复）')
    return
  }
  throw new Error(`reaction ${json.code} ${json.msg}`)
}

async function sendRaw(token, chatId, msgType, content) {
  const res = await fetch(`${FEISHU_BASE}/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) }),
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`send ${msgType} ${json.code} ${json.msg}`)
  return json.data
}

/** 长回复按段落切块，不硬截断（#28）。实现搬到 text.mjs：可单测、可变异。 */

function hhmm(ms) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function cardText(item) {
  return item.text.length > CARD_MAX_CHARS
    ? `${item.text.slice(0, CARD_MAX_CHARS)}\n\n…（已截断，完整内容在 GUI 里看）`
    : item.text
}

/** Card 2.0：正文用 markdown 元素，代码块（```）能真正渲染。 */
/** 用时 / 用量：脚注用，缺数据就不显示那一段。 */
function fmtElapsed(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${String(s % 60).padStart(2, '0')}s`
}

// 用量格式化搬到 usage.mjs（纯函数）：旧实现显示含缓存重读的 totalTokens，
// 一条 20 字的回复会标成「330.8k tok」，见 usage.mjs 头注释。

function buildCard2(item, sessionId, title = '', part = '') {
  const who = item.role === 'user' ? '你' : '我'
  const usageText = fmtUsage(item.usage)
  const timing = [
    fmtElapsed(item.elapsedMs),
    usageText && item.usageLabel ? `${item.usageLabel} ${usageText}` : usageText,
  ].filter(Boolean).join(' · ')
  const foot = `DSH 镜像 · ${title || sessionId.slice(-12)}${part ? ` · ${part}` : ''}${timing ? ` · ⏱ ${timing}` : ''}`
  const elements = [{ tag: 'markdown', content: cardText(item) }]

  // 思考过程 / 工具调用都塞进折叠面板，默认收起，不刷屏
  if (item.reasoning) {
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { tag: 'markdown', content: `💭 思考过程（${item.reasoning.length} 字，点开看）` } },
      elements: [{ tag: 'markdown', content: item.reasoning.slice(0, 3000) }],
    })
  }
  if (item.tools?.length) {
    const okCount = item.tools.filter(t => t.ok === true).length
    const failCount = item.tools.filter(t => t.ok === false).length
    const known = okCount + failCount
    // 成败还未知（结果事件没配到）就别写「（0 成功）」——那是在撒谎，不是没失败
    const summary = `🛠 ${item.tools.length} 次工具调用`
      + (failCount ? ` · ${failCount} 失败` : '')
      + (known ? `（${okCount} 成功）` : '')
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { tag: 'markdown', content: summary } },
      elements: item.tools.map(t => ({
        tag: 'markdown',
        content: `${t.ok === false ? '❌' : t.ok === true ? '✅' : '•'} \`${t.name}\`${t.args ? ` · ${t.args}` : ''}`,
      })),
    })
  }

  elements.push({ tag: 'markdown', content: `<font color='grey'>${foot}</font>` })
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: item.role === 'user' ? 'green' : 'blue',
      title: { tag: 'plain_text', content: `${who} · ${hhmm(item.time)}${part ? ` (${part})` : ''}` },
    },
    body: { elements },
  }
}

/** Card v1 兜底：老 schema，lark_md 不渲染 ``` 代码块，但一定能发出去。 */
function buildCard1(item, sessionId, title = '', part = '') {
  const who = item.role === 'user' ? '你' : '我'
  const usageText = fmtUsage(item.usage)
  const timing = [
    fmtElapsed(item.elapsedMs),
    usageText && item.usageLabel ? `${item.usageLabel} ${usageText}` : usageText,
  ].filter(Boolean).join(' · ')
  const foot = `DSH 镜像 · ${title || sessionId.slice(-12)}${part ? ` · ${part}` : ''}${timing ? ` · ⏱ ${timing}` : ''}`
  return {
    config: { wide_screen_mode: true },
    header: {
      template: item.role === 'user' ? 'green' : 'blue',
      title: { tag: 'plain_text', content: `${who} · ${hhmm(item.time)}${part ? ` (${part})` : ''}` },
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: cardText(item) } },
      { tag: 'note', elements: [{ tag: 'plain_text', content: foot }] },
    ],
  }
}

/** 飞书的"token 无效/过期"错误码，遇到就丢掉缓存，下一轮换新的。 */
const TOKEN_ERROR_CODES = new Set([99991663, 99991668])
function noteFeishuCode(code) {
  if (TOKEN_ERROR_CODES.has(code)) invalidateToken()
}

async function postCard(token, chatId, card) {
  const res = await fetch(`${FEISHU_BASE}/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
  })
  const json = await res.json()
  noteFeishuCode(json.code)
  return { status: res.status, json }
}

/** 先试 Card 2.0（要代码块），失败退回 v1。返回实际用的是哪版。 */
async function sendCard(token, chatId, item, sessionId, title = '', part = '') {
  const first = await postCard(token, chatId, buildCard2(item, sessionId, title, part))
  if (first.json.code === 0) return 'card2'
  log(`card2 failed (${first.status} ${first.json.code} ${first.json.msg}), falling back to card1`)
  const second = await postCard(token, chatId, buildCard1(item, sessionId, title, part))
  if (second.json.code !== 0) throw new Error(`card ${second.json.code} ${second.json.msg}`)
  return 'card1'
}

/** 群消息历史（倒序）。只用来做 M2 入站轮询，不做回溯。 */
async function listMessages(token, chatId, pageSize = 20) {
  const url = `${FEISHU_BASE}/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}` +
    `&sort_type=ByCreateTimeDesc&page_size=${pageSize}`
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`list messages ${json.code} ${json.msg}`)
  return json.data?.items ?? []
}

/* ------------------------------------------------------------------ *
 * 飞书侧的「选聊天框」：/给我目前的dsh聊天框 → 编号列表 → 回数字切换
 *                       /new chat → 新建一条并切过去
 * 切换后推一张卡片，带上那条会话最近 5 轮（你说的话 + 我的回复）。
 * ------------------------------------------------------------------ */

// 「切换聊天记录」「换会话」这种说法也得认——用户不会照着正则说话
const LIST_RE = /^(列出|给我|显示|看看|有哪些|切换|更换|换|列一下).{0,12}(对话框|聊天框|会话|对话|窗口|聊天记录|历史记录)|^(切换|换)(聊天记录|会话)$/
const NEW_RE = /^(new\s*chat|新会话|新开一个|新建会话)$/i
const CANCEL_RE = /^(取消|cancel|停下|停止|别做了|stop)$/i
const MODEL_LIST_RE = /^(模型|看模型|模型列表|列模型|有哪些模型)$/
const MODEL_PICK_RE = /^(选模型|换模型|模型)\s*(\d{1,3})$/
const FILE_RE = /^发文件\s+(.+)$/

/** GUI 侧栏的口径：已归档的不显示，"置顶"的排前面——照抄 workspace.json。 */
const WORKSPACE_STATE = join(homedir(), '.dsh', 'storages', 'workspace.json')
function workspaceFilters() {
  try {
    const g = JSON.parse(readFileSync(WORKSPACE_STATE, 'utf8')).global || {}
    return { archived: new Set(g.archivedSessionIds || []), pinned: g.pinnedSessionIds || [] }
  } catch {
    return { archived: new Set(), pinned: [] }
  }
}

/** 工作区路径清单（GUI 侧栏那些分组名就是路径最后一段）。 */
function workspacePaths() {
  try {
    const j = JSON.parse(readFileSync(WORKSPACE_STATE, 'utf8'))
    return Object.values(j.tables?.workspaces || {}).map(w => w.path).filter(Boolean)
  } catch {
    return []
  }
}

/** 会话落在哪个工作区：**只认精确路径**。工作区里的子目录（如 `_tmp`）算「未分组」，
 *  这样列表里不会混进测试/临时会话。 */
function workspaceName(cwd, paths) {
  if (!cwd) return '未分组'
  const hit = paths.find(p => cwd === p)
  if (!hit) return '未分组'
  return hit.split(/[\\/]/).filter(Boolean).pop() || '未分组'
}

function sessionTitle(s) {
  return s?.projections?.values?.title || (s?.sessionId || '').slice(-12) || '(无标题)'
}

async function sendNotice(token, chatId, title, markdown) {
  const card = {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'turquoise', title: { tag: 'plain_text', content: title } },
    body: { elements: [{ tag: 'markdown', content: markdown }] },
  }
  const r = await postCard(token, chatId, card)
  if (r.json.code !== 0) throw new Error(`notice card ${r.json.code} ${r.json.msg}`)
}

async function recentTurns(items, sessionId, turns = 5) {
  const s = items.find(x => x.sessionId === sessionId)
  if (!s) return []
  const recs = await pageSession(sessionId, headSeq(s), 40)
  const texts = recs.map(renderRecord).filter(Boolean)
  return texts.slice(-turns * 2)
}

async function handleCommand(text, token, chatId, state) {
  const trimmed = text.trim()
  // ---- 改名 ----
  const renameHit = /^改名\s+(.+)$/.exec(trimmed)
  if (renameHit) {
    const sid = process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId
    const title = renameHit[1].trim()
    try {
      await renameSession(sid, title)
      await sendNotice(token, chatId, '改好了', `这条会话现在叫「${title}」。`)
      log(`command: rename -> ${title}`)
    } catch (err) {
      await sendNotice(token, chatId, '改名失败', `\`${err.message}\``)
    }
    return true
  }

  // ---- 归档 ----
  if (/^(归档|archive)$/i.test(trimmed)) {
    const sid = process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId
    try {
      await archiveSession(sid)
      await sendNotice(token, chatId, '已归档', `会话 \`${String(sid).slice(-12)}\` 已归档——列表里不再显示，用「归档列表」→「恢复 N」能捞回来。`)
      log(`command: archive -> ${sid}`)
    } catch (err) {
      await sendNotice(token, chatId, '归档失败', `\`${err.message}\``)
    }
    return true
  }

  // ---- 归档列表 ----
  if (/^(归档列表|已归档|看归档)$/.test(trimmed)) {
    const { archived } = workspaceFilters()
    const items = await listSessions()
    const list = items.filter(s => archived.has(s.sessionId))
    state.archivedChoices = list.map(s => ({ id: s.sessionId, title: sessionTitle(s) }))
    writeState(state)
    if (!list.length) {
      await sendNotice(token, chatId, '没有归档的会话', '现在一条都没归档。')
      return true
    }
    const lines = list.slice(0, 10).map((s, i) => `${i + 1}. **${sessionTitle(s)}** · \`${s.sessionId.slice(-12)}\``)
    await sendNotice(token, chatId, `已归档（${list.length} 条）`, `${lines.join('\n')}\n\n回 \`恢复 1\` 之类把它捞回来。`)
    log(`command: archived list -> ${list.length}`)
    return true
  }

  // ---- 恢复 ----
  const restoreHit = /^恢复\s*(\d{1,3})$/.exec(trimmed)
  if (restoreHit) {
    const idx = Number(restoreHit[1]) - 1
    const choice = (state.archivedChoices || [])[idx]
    if (!choice) {
      await sendNotice(token, chatId, '没有这个编号', '先发「归档列表」拿一份清单。')
      return true
    }
    try {
      await unarchiveSession(choice.id)
      await sendNotice(token, chatId, '已恢复', `「${choice.title}」回到列表里了。`)
      log(`command: unarchive -> ${choice.id}`)
    } catch (err) {
      await sendNotice(token, chatId, '恢复失败', `\`${err.message}\``)
    }
    return true
  }

  // ---- 发文件 ----
  const fileHit = FILE_RE.exec(trimmed)
  if (fileHit) {
    const raw = fileHit[1].trim().replace(/^["']|["']$/g, '')
    if (!existsSync(raw)) {
      await sendNotice(token, chatId, '文件不存在', `找不到 \`${raw}\``)
      return true
    }
    const st = statSync(raw)
    if (st.isDirectory()) {
      await sendNotice(token, chatId, '这是个目录', `\`${raw}\`\n只能发单个文件。`)
      return true
    }
    try {
      if (/\.(png|jpe?g|webp|gif)$/i.test(raw)) {
        await sendImage(token, chatId, raw)
        log(`command: send image ${raw} (${st.size} bytes)`)
      } else {
        await sendFile(token, chatId, raw)
        log(`command: send file ${raw} (${st.size} bytes)`)
      }
    } catch (err) {
      await sendNotice(token, chatId, '发送失败', `\`${err.message}\``)
    }
    return true
  }

  // ---- 模型：列表 ----
  if (MODEL_LIST_RE.test(trimmed)) {
    const cat = await modelCatalog()
    const flat = []
    const lines = []
    for (const g of cat.groups || []) {
      lines.push(`**【${g.name || g.id}】**`)
      for (const m of g.models || []) {
        flat.push({ provider: g.id, model: m.id, name: m.name })
        lines.push(`　${flat.length}. ${m.name || m.id}`)
      }
    }
    if (!flat.length) {
      await sendNotice(token, chatId, '没有可用模型', JSON.stringify(cat.failures || [], null, 1).slice(0, 800))
      return true
    }
    state.modelChoices = flat
    writeState(state)
    await sendNotice(token, chatId, '选模型', `${lines.join('\n')}\n\n回 \`选模型 3\` 切换。`)
    log(`command: model list -> ${flat.length}`)
    return true
  }

  // ---- 模型：切换 ----
  const pickModel = MODEL_PICK_RE.exec(trimmed)
  if (pickModel) {
    const idx = Number(pickModel[2]) - 1
    const choice = (state.modelChoices || [])[idx]
    if (!choice) {
      await sendNotice(token, chatId, '没有这个编号', '先发「模型」列一次表。')
      return true
    }
    const sid = process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId
    try {
      const r = await selectModel(sid, choice.provider, choice.model)
      await sendNotice(token, chatId, `已切到 ${choice.name}`, `\`${choice.provider} / ${choice.model}\`\n下一轮起生效。\n\n\`\`\`json\n${JSON.stringify(r).slice(0, 300)}\n\`\`\``)
      log(`command: select model -> ${choice.provider}/${choice.model}`)
    } catch (err) {
      await sendNotice(token, chatId, '切换失败', `\`${err.message}\``)
    }
    return true
  }

  if (CANCEL_RE.test(trimmed)) {
    const sid = process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId
    pendingQuestion = null
    let ok = true
    try { await cancelSession(sid) } catch (err) { ok = false; log(`cancel failed: ${err.message}`) }
    await sendNotice(
      token, chatId, ok ? '已请求中止' : '中止没成功',
      `会话 \`${String(sid).slice(-12)}\` ${ok ? '这一轮已经取消，下句话开始新的一轮。' : '没有正在跑的轮次，或者接口拒绝了。'}`,
    )
    log(`command: cancel -> ${sid} ok=${ok}`)
    return true
  }

  if (NEW_RE.test(trimmed)) {
    const created = await createSession(CONFIG.defaultCwd || 'F:\\code harness')
    const sid = created?.sessionId || created?.value?.sessionId || created
    state.sessionId = sid
    state.lastSeq = 0
    state.awaitingPick = false
    writeState(state)
    await sendNotice(token, chatId, '已新开一条会话', `sessionId \`${String(sid).slice(-12)}\`\n\n后面的话都进这条，工作目录 ${CONFIG.defaultCwd || 'F:\\code harness'}。`)
    log(`command: new chat -> ${sid}`)
    return true
  }

  if (LIST_RE.test(trimmed)) {
    const items = await listSessions()
    // 和 GUI 侧栏一致：排除已归档、置顶优先、再按最后活跃；一条会话 = 一个聊天窗口
    const { archived, pinned } = workspaceFilters()
    const pinIndex = new Map(pinned.map((id, i) => [String(id), i]))
    const list = items
      .filter(s => !s.parentSessionId && !s.blank && !archived.has(s.sessionId))
      .sort((a, b) => {
        const pa = pinIndex.has(a.sessionId) ? pinIndex.get(a.sessionId) : 1e9
        const pb = pinIndex.has(b.sessionId) ? pinIndex.get(b.sessionId) : 1e9
        return pa !== pb ? pa - pb : (b.updatedAt || 0) - (a.updatedAt || 0)
      })
      .slice(0, 8)
    state.choices = list.map(s => ({ id: s.sessionId, title: sessionTitle(s), cwd: s.cwd }))
    state.awaitingPick = true
    writeState(state)
    const cur = state.sessionId || CONFIG.sessionId
    const paths = workspacePaths()
    const groups = new Map()
    for (const s of list) {
      const g = workspaceName(s.cwd, paths)
      if (!groups.has(g)) groups.set(g, [])
      groups.get(g).push(s)
    }
    const lines = []
    let n = 0
    for (const [group, arr] of groups) {
      lines.push(`**【${group}】**`)
      for (const s of arr) {
        n++
        const mark = s.sessionId === cur ? ' ← 当前' : ''
        const when = new Date(s.updatedAt || 0).toLocaleString('zh-CN', { hour12: false })
        lines.push(`　**${n}. ${sessionTitle(s)}**${mark}\n　　\`${s.sessionId.slice(-12)}\` · ${when}`)
      }
    }
    await sendNotice(token, chatId, '选一个 DSH 聊天窗口', `${lines.join('\n')}\n\n回**数字**切换，发 **new chat** 新开一条。`)
    log(`command: list -> ${list.length} sessions in ${groups.size} workspaces`)
    return true
  }

  // 「3」「切换 3」「换到 3」都算选第 3 条
  const pick = /^(?:切换|换到|切到)?\s*(\d{1,2})$/.exec(trimmed)
  if (pick && state.awaitingPick && Array.isArray(state.choices) && state.choices.length) {
    const idx = Number(pick[1]) - 1
    const target = state.choices[idx]
    if (!target) {
      await sendNotice(token, chatId, '没有这个编号', `现在只有 1–${state.choices.length}。`)
      return true
    }
    const items = await listSessions()
    const s = items.find(x => x.sessionId === target.id)
    state.sessionId = target.id
    state.lastSeq = headSeq(s)
    state.awaitingPick = false
    writeState(state)
    const turns = await recentTurns(items, target.id, 5)
    const body = turns
      .map(t => `**${t.role === 'user' ? '你' : '我'}**：${t.text.replace(/\s+/g, ' ').slice(0, 200)}`)
      .join('\n\n')
    await sendNotice(
      token, chatId, `已切到「${target.title}」`,
      `对应 DSH 会话 \`${target.id.slice(-12)}\`（和 GUI 里那个聊天窗口是同一个）。\n\n**最近 ${Math.max(1, Math.ceil(turns.length / 2))} 轮**\n\n${body || '（这条还没聊过）'}`,
    )
    log(`command: switch -> ${target.id}`)
    return true
  }

  return false
}

/**
 * 有 ask_user_question 在等我回答时，往飞书推一张卡。
 * 只能推、不能答：回答走的是 WebSocket `/api/remote.mux` 上的
 * `user-questions/request` 瀑布流（客户端 handler 直接 resolve），
 * 没有对应的 unary Remote 方法。详见 README。
 */
async function pumpQuestions(session, token, chatId, state) {
  const uq = session?.projections?.values?.userQuestions
  const active = Array.isArray(uq?.active) ? uq.active : []
  const ids = active.map(q => q?.id || q?.requestId).filter(Boolean)
  state.notifiedQuestions = (state.notifiedQuestions || []).filter(id => ids.includes(id))
  for (const q of active) {
    const id = q?.id || q?.requestId
    if (!id || state.notifiedQuestions.includes(id)) continue
    const options = (q.options || []).map((o, i) => `${i + 1}. ${o.label || o}${o.description ? ` — ${o.description}` : ''}`)
    const body = [
      `**${q.question || q.header || '(无正文)'}**`,
      ...options,
      '',
      '⚠️ 飞书这边暂时只能提醒、不能作答（回答要 WebSocket 流，还没接）。',
      '先回 GUI 点一下；或者等我把「飞书作答」那条路打通。',
    ].join('\n')
    await sendNotice(token, chatId, `❓ 我在等你回答 · ${q.header || '确认'}`, body)
    state.notifiedQuestions.push(id)
    log(`question pushed id=${id}`)
  }
  writeState(state)
}

/**
 * 飞书作答：`ask_user_question` 走的是 `user-questions/request` 瀑布流，
 * 不是 unary Remote —— 必须挂 `/api/remote.mux` 上的 $events 流，
 * 拿到 waterfall 帧后用 POST `$events/result` 把答案 resolve 回去。
 */
let muxClientId = null
let pendingQuestion = null
let pendingApproval = null // { clientId, eventId, toolName }
// { clientId, eventId, items:[{id,header,question}], flat:[{n,label,questionId}],
//   answers: Map<questionId, string[]>, token, chatId }

function flattenQuestions(request) {
  const items = Array.isArray(request?.questions) ? request.questions : []
  const flat = []
  for (const q of items) {
    for (const o of q.options || []) {
      const label = typeof o === 'string' ? o : o.label
      const desc = typeof o === 'object' && o.description ? ` — ${o.description}` : ''
      flat.push({ n: flat.length + 1, label, questionId: q.id, desc })
    }
  }
  return { items, flat }
}

function questionCardText(items, flat, answers) {
  const lines = []
  for (const q of items) {
    const done = answers.has(q.id) ? ' ✅' : ''
    lines.push(`**${q.header ? `${q.header} · ` : ''}${q.question || '(无正文)'}**${done}`)
    for (const o of flat.filter(f => f.questionId === q.id)) {
      lines.push(`${o.n}. ${o.label}${o.desc || ''}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

async function onWaterfall(frame, token, chatId, state) {
  // #5 工具审批：和用户提问是同一套 waterfall，只是事件名和返回值不同
  if (frame.event === 'approval/request') {
    const req = frame.request || {}
    const tool = req.toolName || '(未知工具)'
    pendingApproval = { clientId: muxClientId, eventId: frame.eventId, toolName: tool }
    state.pendingApproval = { eventId: frame.eventId, at: Date.now(), toolName: tool }
    writeState(state)
    log(`waterfall approval tool=${tool} eventId=${frame.eventId}`)
    await sendNotice(
      token, chatId, '🔐 需要你批准',
      `**${tool}** 想要执行一个操作${req.reason ? `\n原因：${req.reason}` : ''}\n\n回 **1** 允许一次，**2** 拒绝。`,
    )
    return
  }

  if (frame.event !== 'user-questions/request') {
    log(`waterfall (ignored) event=${frame.event}`)
    return
  }
  const { items, flat } = flattenQuestions(frame.request)
  if (!items.length) {
    log(`waterfall without questions: ${JSON.stringify(frame.request).slice(0, 300)}`)
    return
  }
  pendingQuestion = { clientId: muxClientId, eventId: frame.eventId, items, flat, answers: new Map(), token, chatId }
  state.pendingQuestion = { eventId: frame.eventId, at: Date.now(), count: items.length }
  writeState(state)
  log(`waterfall questions=${items.length} options=${flat.length} eventId=${frame.eventId}`)
  await sendNotice(
    token, chatId,
    items.length > 1 ? `❓ 我在等你回答（${items.length} 题）` : '❓ 我在等你回答（可直接回数字）',
    `${questionCardText(items, flat, new Map())}\n回**数字**选（多题可一起回，如 \`1 4\`）；回别的文字当作自定义回答。`,
  )
}

/** #5 工具审批：回 1 允许一次，回 2 拒绝。 */
async function answerPendingApproval(text) {
  if (!pendingApproval) return false
  const t = text.trim()
  if (!/^[12]$/.test(t)) return false
  const outcome = t === '1' ? 'allowed-once' : 'rejected'
  const { clientId, eventId, toolName } = pendingApproval
  pendingApproval = null
  try {
    await resolveWaterfall(clientId, eventId, outcome)
  } catch (err) {
    log(`approval answer rejected: ${err.message}`)
    return false
  }
  log(`approval answered ${toolName} -> ${outcome}`)
  return true
}

async function answerPendingQuestion(text) {
  if (!pendingQuestion) return false
  const { items, flat, answers } = pendingQuestion
  const tokens = text.trim().split(/[\s,，、]+/).filter(Boolean)
  const free = tokens.filter(t => !/^\d{1,2}$/.test(t))

  if (free.length) {
    const open = items.find(q => !answers.has(q.id))
    if (!open) return false
    answers.set(open.id, [free.join(' ')])
  }
  for (const t of tokens) {
    if (!/^\d{1,2}$/.test(t)) continue
    const hit = flat.find(f => f.n === Number(t))
    if (hit) answers.set(hit.questionId, [hit.label])
  }

  const missing = items.filter(q => !answers.has(q.id))
  if (missing.length) {
    await sendNotice(
      pendingQuestion.token, pendingQuestion.chatId,
      `还差 ${missing.length} 题`,
      `${questionCardText(items, flat, answers)}\n已经记下 ${answers.size}/${items.length} 题，继续回数字。`,
    )
    return true
  }

  const value = { answers: items.map(q => ({ id: q.id, selected: answers.get(q.id) || [] })) }
  const { clientId, eventId } = pendingQuestion
  pendingQuestion = null
  try {
    await resolveWaterfall(clientId, eventId, value)
  } catch (err) {
    // 多半是这题已经在 GUI 里答过了（瀑布流已结束），别让状态一直卡着
    log(`answer rejected by host: ${err.message}`)
    return false
  }
  log(`answered question ${eventId} -> ${JSON.stringify(value).slice(0, 200)}`)
  return true
}

/** 飞书图片落到本地，返回路径。图片不能直接进 prompt（要 fileUploads 凭证），
 *  所以用「落盘 + 告诉模型路径」的方式，模型自己 read_image。 */
async function downloadImage(token, messageId, imageKey) {  const res = await fetch(
    `${FEISHU_BASE}/im/v1/messages/${messageId}/resources/${imageKey}?type=image`,
    { headers: { authorization: `Bearer ${token}` } },
  )
  if (res.status !== 200) throw new Error(`download image ${res.status}`)
  const type = res.headers.get('content-type') || 'image/jpeg'
  const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg'
  const buf = Buffer.from(await res.arrayBuffer())
  const dir = join(HERE, 'media')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = join(dir, `feishu-${Date.now()}.${ext}`)
  writeFileSync(file, buf)
  log(`image saved ${file} (${buf.length} bytes)`)
  return file
}

/**
 * 飞书文件消息 → 下载到 media/ → 返回本地绝对路径。
 * 走的是 /im/v1/messages/{id}/resources/{key}?type=file。
 */
async function downloadFile(token, messageId, fileKey, fileName) {
  const res = await fetch(
    `${FEISHU_BASE}/im/v1/messages/${messageId}/resources/${fileKey}?type=file`,
    { headers: { authorization: `Bearer ${token}` } },
  )
  if (res.status !== 200) throw new Error(`download file ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const dir = join(HERE, 'media')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const safe = String(fileName || 'file.bin').replace(/[\\/:*?"<>|]/g, '_')
  const file = join(dir, `${Date.now()}_${safe}`)
  writeFileSync(file, buf)
  log(`file saved ${file} (${buf.length} bytes)`)
  return file
}

/**
 * 「会话不在这个实例里」= 桥连错了 DSH（机器上还开着别的实例，连接是通的、列表里没有这条）。
 * 每 60 秒最多重新发现一次，别每 5 秒都去扫一遍端口。
 */
let lastWrongInstanceResolveAt = 0

async function pickSession(state) {
  let items = await listSessions()
  const wanted = process.env.DSH_SESSION || state?.sessionId || CONFIG.sessionId
  if (!wanted) {
    const candidates = items.filter(s => !s.parentSessionId && !s.blank)
    const running = candidates.find(s => s.running)
    const pick = running ?? candidates.sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (!pick) throw new Error('no candidate session')
    return pick
  }

  const find = (list) => list.find(s => s.sessionId === wanted || s.sessionId.startsWith(wanted))
  let hit = find(items)
  if (!hit && Date.now() - lastWrongInstanceResolveAt > 60 * 1000) {
    // 换一个「确实有这条会话」的实例再找一次
    lastWrongInstanceResolveAt = Date.now()
    log(`当前实例（${authority()}）里没有会话 ${wanted}，重新找一个有它的实例`)
    try {
      await ensureAuthority({ force: true, requireSession: true, log })
      items = await listSessions()
      hit = find(items)
    } catch (err) {
      throw new Error(`${err.message}；桥配置的 sessionId 是 ${wanted}`)
    }
  }
  if (!hit) {
    throw new Error(`session ${wanted} 不在这台 DSH 里（当前 ${authority()}，共 ${items.length} 条会话）——检查 bridge-config.json 的 sessionId，或在飞书发「列出目前的 dsh 对话框」`)
  }
  return hit
}

function headSeq(session) {
  const asOf = session?.projections?.asOfSeq
  return typeof asOf === 'number' ? asOf : 0
}

function format(item) {
  const who = item.role === 'user' ? '你' : '我'
  const text = item.text.length > 1500 ? item.text.slice(0, 1500) + '…' : item.text
  return `${who}：${text}`
}

/** 出站：GUI 会话 → 飞书。 */
// 进程内已推到哪一条：state 写盘万一失败（或被外部改坏），也不会把同一条重推好几遍。
let lastPushedSeq = 0
// lastPushedSeq 属于哪一条会话。换会话（GUI 里切、或飞书发 new chat）时必须归零：
// 新会话的 seq 从 1 数起，拿着旧会话的几千号去比，会把新会话整段过滤掉，
// 表现成「入站正常、出站一条都不推、日志里连报错都没有」（2026-12-05 实测踩到）。
let lastPushedSid = null

const MAX_REPLAY = 5 // 状态损坏/回退时，最多补最近 5 条，绝不刷屏
const MAX_BACKLOG = 50 // 落后超过这么多就直接跳到头部

// 上一拍的判定结果，只用来决定「这条日志要不要打」（冷投影每 5 秒一次，不能刷屏）
let lastCursorPlan = null

/** 这批事件里已经跑完的回合（能看到它的 turn/end）。 */
function endedTurnSet(records) {
  const set = new Set()
  for (const r of records) {
    const ev = r.event
    if (ev?.type === 'turn/end' && ev.data?.turn !== undefined) set.add(ev.data.turn)
  }
  return set
}

/**
 * 把「整回合合计用量」挂到该回合最后一张卡片上；其余卡片不挂用量。
 * 只在回合已结束时挂——回合还没跑完就标「合计」是在说假话。
 */
async function attachTurnUsage(sid, head, records, fresh) {
  if (!fresh.length) return
  const ended = endedTurnSet(records)
  // 「已有更新回合开始」同样说明上一回合结束了：turn/end 可能比最后一张卡片晚一拍
  // 才落库，只看 ended 会让合计永远标不上。
  const latestTurn = records.reduce((m, r) => {
    const t = r.event?.type === 'turn/start' ? r.event.data?.turn : undefined
    return t !== undefined && t > m ? t : m
  }, -1)
  if (!ended.size && latestTurn < 0) return

  const targetSeqs = new Set(turnUsageTargets(fresh, ended, latestTurn))
  if (!targetSeqs.size) return
  const targets = fresh.filter(it => targetSeqs.has(it.seq))

  // 长回合会超出 pageSession 的 50 条窗口：看不到 turn/start 就重取一段再算，
  // 否则合计会少算前面那几步。
  const needWide = targets.some(it =>
    !records.some(r => r.event?.type === 'turn/start' && r.event.data?.turn === it.turn))
  const wide = needWide ? await pageSession(sid, head, 400) : null

  for (const it of targets) {
    const src = wide ?? records
    const usages = src
      .filter(r => r.event?.type === 'assistant/message'
        && r.event.data?.turn === it.turn
        && r.event.data?.usage)
      .map(r => r.event.data.usage)
    const sum = sumUsage(usages)
    if (sum.inputTokens || sum.outputTokens || sum.cacheReadTokens || sum.cacheWriteTokens) {
      it.usage = sum
      it.usageLabel = '本回合'
      log(`turn usage attached: turn=${it.turn} seq=${it.seq} ${fmtUsage(sum)}`)
    }
  }
}

async function pumpOutbound(session, token, chatId, state) {
  const sid = session.sessionId
  const head = headSeq(session)

  if (lastPushedSid !== sid) {
    if (lastPushedSid) log(`会话换了（${lastPushedSid} -> ${sid}），进程内游标归零`)
    lastPushedSid = sid
    lastPushedSeq = 0
  }

  // 游标怎么动由纯函数决定（cursor.mjs）。这里只负责执行 + 记日志。
  const plan = planCursor({
    sessionId: sid,
    stateSessionId: state.sessionId,
    lastSeq: state.lastSeq,
    head,
    maxBacklog: MAX_BACKLOG,
    maxReplay: MAX_REPLAY,
  })

  if (shouldAnnounce(plan, lastCursorPlan)) {
    if (plan.action === 'wait') {
      log(`投影未就绪（head=${head}），游标保持 ${plan.nextSeq} —— 不动，动了会吞掉这段回复`)
    } else if (plan.reason === 'session-changed') {
      log(`watching ${sid} from seq ${plan.nextSeq}`)
    } else if (plan.reason === 'cursor-ahead') {
      log(`游标跑到 head 前面：lastSeq=${state.lastSeq} head=${head}，锚回 ${plan.nextSeq}（不补历史）`)
    } else if (plan.reason === 'cursor-invalid') {
      log(`游标不可用：lastSeq=${state.lastSeq}，锚到 ${plan.nextSeq}（不补历史）`)
    } else if (plan.reason === 'backlog') {
      log(`backlog ${head - state.lastSeq} too large, skipping to head-${MAX_REPLAY}`)
    }
  }
  lastCursorPlan = plan

  if (plan.action === 'wait') {
    // 纯冷投影不碰状态；只有「换了会话」或「携带的游标被纠正」才落盘。
    if (state.sessionId !== sid || state.lastSeq !== plan.nextSeq) {
      state.sessionId = sid
      state.lastSeq = plan.nextSeq
      writeState(state)
    }
    return 0
  }
  if (plan.action === 'idle') return 0
  if (plan.action === 'anchor') {
    state.sessionId = sid
    state.lastSeq = plan.nextSeq
    writeState(state)
    if (plan.nextSeq >= head) return 0
    // backlog 裁剪之后还有最后几条要补，继续往下走
  }

  const records = await pageSession(sid, head, 50)
  const toolMap = collectTools(records)
  // 这一轮什么时候开始的：用 turn/start 的时间戳算"思考总时长"
  const turnStart = new Map()
  for (const r of records) {
    if (r.event?.type === 'turn/start') turnStart.set(r.event.data?.turn, r.event.time)
  }
  const fresh = records
    .map(renderRecord)
    .filter(Boolean)
    .map(item => {
      const extra = {}
      if (toolMap.has(item.seq)) extra.tools = toolMap.get(item.seq)
      const ev = records.find(r => r.event?.seq === item.seq)?.event
      const turn = ev?.data?.turn
      const startedAt = turn !== undefined ? turnStart.get(turn) : undefined
      if (startedAt && item.time) extra.elapsedMs = Math.max(0, item.time - startedAt)
      if (turn !== undefined) extra.turn = turn
      return { ...item, ...extra }
    })
    .filter(item => item.seq > Math.max(state.lastSeq, lastPushedSeq))
    .sort((a, b) => a.seq - b.seq)
  // 用量按「回合合计」挂，且只挂在回合最后一张卡片上——每张都标几百 tok
  // 会让人以为每条回复都在烧（2026-12-05 反馈）。
  await attachTurnUsage(sid, head, records, fresh)
  if (fresh.length === 0) {
    state.lastSeq = head
    writeState(state)
    return 0
  }

  const title = sessionTitle(session)
  for (const item of fresh) {
    const chunks = splitText(item.text || '', CARD_MAX_CHARS).filter(c => c.trim())
    for (let i = 0; i < chunks.length; i++) {
      const part = chunks.length > 1 ? `${i + 1}/${chunks.length}` : ''
      const kind = await sendCard(token, chatId, { ...item, text: chunks[i] }, sid, title, part)
      log(`pushed seq=${item.seq} role=${item.role} len=${chunks[i].length} as=${kind} tools=${item.tools?.length || 0}${part ? ` part=${part}` : ''}`)
    }
    for (const img of item.images || []) {
      try {
        await sendImage(token, chatId, attachmentPath(img.attachmentId))
        log(`pushed image seq=${item.seq} ${img.name || String(img.attachmentId).slice(7, 23)}`)
      } catch (err) {
        log(`image push failed: ${err.message}`)
      }
    }
    state.lastSeq = item.seq
    lastPushedSeq = item.seq
    writeState(state)
  }
  return fresh.length
}

/** 机器人的 open_id：用来识别「这条消息 @ 了我」。config 里钉死，缺了再问飞书。 */
let cachedBotOpenId = CONFIG.botOpenId || null
async function botOpenId(token) {
  if (cachedBotOpenId) return cachedBotOpenId
  const res = await fetch(`${FEISHU_BASE}/bot/v3/info`, { headers: { authorization: `Bearer ${token}` } })
  const json = await res.json()
  cachedBotOpenId = json.bot?.open_id || null
  if (!cachedBotOpenId) throw new Error(`bot/v3/info ${json.code} ${json.msg}`)
  return cachedBotOpenId
}

/** 入站：飞书你发的消息 → GUI 会话（session/prompt）。 */
async function pumpInbound(token, chatId, state) {
  if (!INBOUND) return 0
  if (!(process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId)) {
    throw new Error('inbound 需要 bridge-config.json 里钉死 sessionId')
  }

  const fb = state.feishu || readFeishuState()
  if (!fb) {
    // 第一次启用：从“现在”开始，不把群里的旧消息灌进会话
    state.feishu = { lastTs: Date.now(), seen: [] }
    writeState(state)
    writeFeishuState(state.feishu)
    log(`inbound baseline at ${new Date(state.feishu.lastTs).toISOString()} (旧消息不补发)`)
    return 0
  }
  if (!state.feishu) state.feishu = fb // 从独立文件恢复
  if (!existsSync(FEISHU_STATE_PATH)) writeFeishuState(fb) // 老状态迁移：把水位落一份独立副本

  const bot = await botOpenId(token)
  const items = await listMessages(token, chatId, 20)
  // 忙的时候用 steer 直接插进当前轮，闲的时候用 queue（落成普通用户消息）。
  // 只用 queue 的话，忙碌期间的消息会排队，卡片上看不出来 → 用户以为"没反应"。
  let liveRunning = null
  const isRunning = async (id) => {
    if (liveRunning === null) {
      try {
        const all = await listSessions()
        liveRunning = new Set(all.filter(s => s.running).map(s => s.sessionId))
      } catch { liveRunning = new Set() }
    }
    return liveRunning.has(id)
  }
  const seen = new Set(fb.seen || [])
  const fresh = items
    .filter(m => m.sender?.sender_type === 'user')
    .filter(m => !CONFIG.userOpenId || m.sender?.id === CONFIG.userOpenId)
    .filter(m => Number(m.create_time) >= fb.lastTs)
    .filter(m => !seen.has(m.message_id))
    .sort((a, b) => Number(a.create_time) - Number(b.create_time))

  let injected = 0
  for (const msg of fresh) {
    seen.add(msg.message_id)
    fb.lastTs = Math.max(fb.lastTs, Number(msg.create_time))
    if (!shouldInject(msg, bot)) {
      log(`inbound skip msg=${msg.message_id} (@机器人 / @all / 非本人) -> 留给 cc-connect`)
      continue
    }
    let text = extractText(msg)
    if (!text && msg.msg_type === 'image') {
      // 图片：落盘 + 把路径当正文注入，模型自己去 read_image
      try {
        const key = JSON.parse(msg.body?.content || '{}').image_key
        if (key) {
          const file = await downloadImage(token, msg.message_id, key)
          text = `[飞书发来一张图片，已保存到 ${file}。用 read_image 看过再回答。]`
        }
      } catch (err) {
        log(`image download failed: ${err.message}`)
      }
    }
    if (!text && msg.msg_type === 'file') {
      // 文件：落盘 + 把路径当正文注入，模型自己去读（docx/xlsx/pdf 都能处理）
      try {
        const c = JSON.parse(msg.body?.content || '{}')
        if (c.file_key) {
          const f = await downloadFile(token, msg.message_id, c.file_key, c.file_name)
          text = `[飞书发来文件「${c.file_name || '未命名'}」，已保存到 ${f}。请先读取这个文件的内容再回答；若需要产出文件，写到 F:\\code harness\\dsh-bridge\\media 下并说明路径。]`
        }
      } catch (err) {
        log(`file download failed: ${err.message}`)
      }
    }
    if (!text) { log(`inbound skip msg=${msg.message_id} type=${msg.msg_type} (非文本)`); continue }
    if (pendingApproval) {
      try {
        if (await answerPendingApproval(text)) {
          log(`inbound answered approval msg=${msg.message_id}`)
          continue
        }
      } catch (err) {
        log(`approval answer failed: ${err.message}`)
      }
    }
    if (pendingQuestion) {
      try {
        if (await answerPendingQuestion(text)) {
          log(`inbound answered question msg=${msg.message_id}`)
          continue
        }
      } catch (err) {
        log(`answer failed: ${err.message}`)
      }
    }
    try {
      if (await handleCommand(text, token, chatId, state)) continue
    } catch (err) {
      log(`command failed: ${err.message}`)
      await sendNotice(token, chatId, '命令没执行成功', `\`${err.message}\``).catch(() => {})
      continue
    }
    const sid = process.env.DSH_SESSION || state.sessionId || CONFIG.sessionId
    const mode = (await isRunning(sid)) ? 'steer' : 'queue'
    const res = await promptSession(sid, text, `feishu:${msg.message_id}`, mode)
    injected++
    log(`inbound seq=${res?.accepted ? 'accepted' : JSON.stringify(res)} msg=${msg.message_id} len=${text.length} mode=${mode} -> ${sid}`)
    // #29 回执：给原消息贴个表情，比再发一条"收到"安静
    reactReceipt(token, msg.message_id).catch(err => log(`receipt failed: ${err.message}`))
  }
  if (fresh.length) {
    state.feishu = { lastTs: fb.lastTs, seen: [...seen].slice(-SEEN_MAX) }
    writeState(state)
    writeFeishuState(state.feishu)
  }
  return injected
}

async function pump(once) {
  const state = readState()
  const session = await pickSession(state)
  const token = await feishuToken()
  const chatId = process.env.DSH_CHAT_ID || DEFAULT_CHAT
  const pushed = await pumpOutbound(session, token, chatId, state)
  await pumpQuestions(session, token, chatId, state)
  const injected = await pumpInbound(token, chatId, state)
  return { pushed, injected }
}

/** 建一条一次性测试会话（只在 --selftest 用，绝不碰正式会话）。 */
async function selftest() {
  const cwd = process.env.DSH_TEST_CWD || 'F:\\code harness\\_tmp'
  const created = await createSession(cwd)
  const sid = created?.sessionId || created?.value?.sessionId || created
  log(`selftest session: ${JSON.stringify(created)}`)
  if (!sid || typeof sid !== 'string') throw new Error('session/create 没返回 sessionId')
  const marker = 'M2OK' + Date.now().toString().slice(-4)
  const res = await promptSession(sid, `只回复这五个字符：${marker}，不要调用任何工具。`, `selftest:${marker}`)
  log(`selftest prompt: ${JSON.stringify(res)}`)
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 2000))
    const items = await listSessions()
    const s = items.find(x => x.sessionId === sid)
    const head = headSeq(s)
    const records = await pageSession(sid, head, 50)
    const texts = records.map(renderRecord).filter(Boolean)
    const hit = texts.find(t => t.role === 'assistant' && t.text.includes(marker))
    if (hit) {
      const injected = texts.find(t => t.role === 'user' && t.text.includes(marker))
      const injectedRecord = records.find(r => r.event?.data?.source?.rpcId === `selftest:${marker}`)
      const filtered = renderRecord(injectedRecord) === null
      log(`selftest OK session=${sid} marker=${marker}`)
      log(`selftest injected-user-event: ${JSON.stringify(injectedRecord?.event?.data?.source)}`)
      log(`selftest injected-echo-filtered: ${filtered}`)
      log(`selftest assistant: ${hit.text.slice(0, 200).replace(/\n/g, ' ')}`)
      if (!filtered) throw new Error('写回的消息没有被 renderRecord 过滤，会重复推回飞书')
      console.log(JSON.stringify({ ok: true, sessionId: sid, marker, injectedSeq: injected?.seq, assistantSeq: hit.seq, injectedFiltered: filtered }))
      return 0
    }
  }
  throw new Error('selftest timeout: 没有等到 assistant 回复')
}

/** 只读演练：拉最近群消息，打印“如果入站打开会注入什么”，不写状态、不碰会话。 */
async function dryInbound() {  const token = await feishuToken()
  const chatId = process.env.DSH_CHAT_ID || DEFAULT_CHAT
  const items = await listMessages(token, chatId, 20)
  const users = items.filter(m => m.sender?.sender_type === 'user')
  for (const m of users.reverse()) {
    const text = extractText(m)
    console.log(`${new Date(Number(m.create_time)).toISOString()}  ${m.message_id}  ${m.msg_type}  ` +
      (text ? `would-inject: ${JSON.stringify(text)}` : '(非文本，跳过)'))
  }
  console.log(`total ${items.length}, user ${users.length}`)
}

/** 卡片样式自检：发一条样例到群里，确认代码块/标题栏渲染正常。 */
async function cardTest() {
  const token = await feishuToken()
  const chatId = process.env.DSH_CHAT_ID || DEFAULT_CHAT
  const sample = {
    role: 'assistant',
    time: Date.now(),
    text: [
      '**卡片自检**',
      '',
      '这段是普通 markdown：**加粗**、`行内代码`、[链接](https://feishu.cn)。',
      '',
      '```python',
      'def hello(name):',
      '    return f"你好，{name}"',
      '```',
      '',
      '- 列表项一',
      '- 列表项二',
    ].join('\n'),
  }
  const kind = await sendCard(token, chatId, sample, 'session-6d421c38')
  console.log(`sent as ${kind}`)
}

/** 纯逻辑自检：不连飞书、不碰会话，只验那些"错了会静默"的判定。 */
function selfcheck() {
  const checks = []
  const eq = (name, got, want) => checks.push({ name, ok: JSON.stringify(got) === JSON.stringify(want), got, want })

  // 1. 序号健全性：0 / 负数 / 超过 head 都算坏，只有 (0, head] 算好
  eq('seq 0 不健全', isSaneSeq(0, 100), false)
  eq('seq 负数不健全', isSaneSeq(-3, 100), false)
  eq('seq 超过 head 不健全', isSaneSeq(101, 100), false)
  eq('seq 正常', isSaneSeq(50, 100), true)
  eq('seq NaN 不健全', isSaneSeq(Number.NaN, 100), false)

  // 2. 积压裁剪：只补最近 MAX_REPLAY 条
  eq('积压裁剪', clampBacklog(1000), 1000 - MAX_REPLAY)

  // 3. 注入内容必须被过滤
  const injected = (text) => renderRecord({ event: { type: 'user/message', seq: 1, time: 0, data: { content: [{ type: 'text', text }] } } })
  eq('过滤 system-reminder', injected('<system-reminder>\nUpdated instructions'), null)
  eq('过滤 Time sampled', injected('Time sampled while preparing turn 1'), null)
  eq('保留真消息', injected('帮我看看这个报错')?.role, 'user')

  // 4. 自己注入的回声不能再推回飞书
  const echo = (rpcId) => renderRecord({ event: { type: 'user/message', seq: 2, time: 0, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: '你好' }] } } })
  eq('过滤 feishu 回声', echo('feishu:om_xxx'), null)
  eq('过滤 selftest 回声', echo('selftest:M2OK'), null)
  eq('真人消息不被过滤', echo('e9f0ad03')?.role, 'user')

  // 5. 工作区归属：子目录算未分组
  const paths = ['F:\\code harness', 'F:\\AI\\DSH\\school']
  eq('精确匹配', workspaceName('F:\\code harness', paths), 'code harness')
  eq('子目录算未分组', workspaceName('F:\\code harness\\_tmp', paths), '未分组')
  eq('未知路径算未分组', workspaceName('D:\\other', paths), '未分组')

  // 6. 命令正则
  eq('列表命令', LIST_RE.test('列出目前的 dsh 对话框'), true)
  eq('列表命令2', LIST_RE.test('给我目前的dsh聊天框'), true)
  eq('不误触发', LIST_RE.test('把那个对话框改浅一点'), false)
  eq('new chat', NEW_RE.test('new chat'), true)
  eq('取消', CANCEL_RE.test('取消'), true)
  eq('普通消息不算命令', CANCEL_RE.test('帮我取消这个定时任务'), false)
  eq('模型列表', MODEL_LIST_RE.test('看看模型'), false) // 必须整句匹配
  eq('模型列表2', MODEL_LIST_RE.test('模型'), true)
  eq('选模型', MODEL_PICK_RE.test('选模型 3'), true)
  eq('发文件', /^发文件\s+(.+)$/.test('发文件 F:\\a b\\c.txt'), true)

  // 7. 长回复切块（#28）：每块都不超过上限，拼回去等于原文
  const long = Array.from({ length: 200 }, (_, i) => `第 ${i} 行：这是一段用来测试切块的文字。`).join('\n')
  const chunks = splitText(long, CARD_MAX_CHARS)
  eq('切块后每块不超限', chunks.every(c => c.length <= CARD_MAX_CHARS), true)
  eq('切块数量合理', chunks.length > 1, true)
  eq('切块拼回原文', chunks.join('\n').replace(/\s+/g, ''), long.replace(/\s+/g, ''))

  // 8. 卡片带会话标题（#27）
  const cardJson = JSON.stringify(buildCard2({ role: 'assistant', text: 'x', time: Date.now() }, 'session-abcdef123456', '继续接管 dsh 会话'))
  eq('卡片里有标题', cardJson.includes('继续接管 dsh 会话'), true)
  // 9. 卡片体积边界（#13）：飞书卡片上限约 30KB，满长度正文也必须留在里面
  const bigCard = JSON.stringify(buildCard2({ role: 'assistant', text: 'x'.repeat(CARD_MAX_CHARS), time: Date.now() }, 'session-abcdef123456', '一个挺长的会话标题'))
  eq('满长卡片 < 30KB', Buffer.byteLength(bigCard, 'utf8') < 30 * 1024, true)
  eq('会话标题不再截断', sessionTitle({ projections: { values: { title: 'A'.repeat(80) } } }).length, 80)

  // 11. 脚注要有"用时 / 用量"（#54 用户要求）
  const timed = JSON.stringify(buildCard2({
    role: 'assistant', text: '正文', time: Date.now(), elapsedMs: 41000,
    usage: { inputTokens: 1200, outputTokens: 800, totalTokens: 12000, cacheReadTokens: 10000 },
  }, 'session-abcdef123456', '标题'))
  eq('用时在脚注里', timed.includes('41s'), true)
  eq('用量显示新增（1200+800），不把缓存重读算成消耗', timed.includes('2.0k tok'), true)
  eq('用量不再出现含缓存的总量 12.0k', timed.includes('12.0k tok'), false)
  const turnCard = JSON.stringify(buildCard2({
    role: 'assistant', text: 'x', time: Date.now(),
    usage: { inputTokens: 2000, outputTokens: 1000 }, usageLabel: '本回合',
  }, 'session-abcdef123456', '标题'))
  eq('回合合计标成「本回合」', turnCard.includes('本回合 3.0k tok'), true)
  eq('没有数据就不硬编', JSON.stringify(buildCard2({ role: 'assistant', text: 'x', time: Date.now() }, 'session-abcdef123456', 'T')).includes('⏱'), false)

  // 10. #2 工具调用 / 思考过程必须进折叠面板，不能平铺刷屏
  const withTools = JSON.stringify(buildCard2({
    role: 'assistant', text: '正文', time: Date.now(),
    reasoning: '先看看文件',
    tools: [{ name: 'read_file', args: 'x.md', ok: true }, { name: 'pwsh', args: 'ls', ok: false }],
  }, 'session-abcdef123456', '标题'))
  eq('有折叠面板', withTools.includes('collapsible_panel'), true)
  eq('面板默认收起', withTools.includes('"expanded":false'), true)
  eq('工具数量对', withTools.includes('2 次工具调用'), true)
  eq('失败数对', withTools.includes('1 失败'), true)
  eq('思考也在面板里', withTools.includes('思考过程'), true)

  // 10b. 成败未知时不能嘴硬说「0 成功」（2026-12-06 群里看到的正是这句）
  const unknownTools = JSON.stringify(buildCard2({
    role: 'assistant', text: 'x', time: Date.now(),
    tools: [{ name: 'pwsh', args: 'ls', ok: null }],
  }, 'session-abcdef123456', '标题'))
  eq('成败未知时不显示「0 成功」', unknownTools.includes('0 成功'), false)

  // 10c. 工具结果要能配上 callId：DSH 把 id 放在 message.toolCallId 上，
  // 成败在 message.isError 里（不是 data.callId / data.error）。
  const toolRecs = [
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    { event: { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'call_A', name: 'pwsh', arguments: '{"command":"echo 1"}' } } },
    { event: { type: 'tool/result', seq: 3, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_A', isError: false, content: [{ type: 'text', text: 'ok' }] } } } },
    { event: { type: 'tool/call', seq: 4, data: { turn: 1, step: 2, callId: 'call_B', name: 'read', arguments: '{"file_path":"a.txt"}' } } },
    { event: { type: 'tool/result', seq: 5, data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'call_B', isError: true, content: [{ type: 'text', text: 'boom' }] } } } },
    { event: { type: 'assistant/message', seq: 6, data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: '结果如上' }] } } } },
  ]
  eq('工具成败按 toolCallId/isError 判', (collectTools(toolRecs).get(6) || []).map(t => t.ok), [true, false])

  // 11. 正文超长时的截断边界：飞书卡片放不下 2800 字以上，硬塞会被平台截成乱码
  const exactItem = { role: 'assistant', text: 'x'.repeat(CARD_MAX_CHARS), time: Date.now() }
  eq('正文正好等于上限不截断', cardText(exactItem).includes('已截断'), false)
  const overItem = { role: 'assistant', text: 'x'.repeat(CARD_MAX_CHARS + 1), time: Date.now() }
  eq('正文超限时截断并提示', cardText(overItem).includes('已截断'), true)
  eq('截断后的正文正好等于上限', cardText(overItem).split('\n\n…')[0].length === CARD_MAX_CHARS, true)
  // 长消息切成多张卡片时，脚注要写明「第几段/共几段」，否则读者不知道还有后续
  const paged = JSON.stringify(buildCard2({ role: 'assistant', text: 'x', time: Date.now() }, 'session-abcdef123456', '标题', '2/3'))
  eq('分段序号在脚注里', paged.includes('2/3'), true)
  const unpaged = JSON.stringify(buildCard2({ role: 'assistant', text: 'x', time: Date.now() }, 'session-abcdef123456', '标题'))
  eq('不分段时不出现分段序号', /\d+\/\d+/.test(unpaged.replace(/session-abcdef123456/g, '')), false)

  // 12. 端口自动发现（#55）：DSH 端口每次启动现挑，写死一个必瞎
  const fakeNetstat = [
    '  TCP    0.0.0.0:3080           0.0.0.0:0              LISTENING       26312',
    '  TCP    127.0.0.1:3080         0.0.0.0:0              LISTENING       26312',
    '  TCP    127.0.0.1:46795        0.0.0.0:0              LISTENING       9936',
    '  TCP    127.0.0.1:17747        127.0.0.1:46795        ESTABLISHED     53032',
    '  TCP    127.0.0.1:46795        127.0.0.1:17747        ESTABLISHED     9936',
    '  TCP    [::1]:9000             [::]:0                 LISTENING       1234',
  ].join('\r\n')
  const ns = parseNetstat(fakeNetstat)
  eq('只留 loopback 监听', ns.listeners.map(l => l.port), [3080, 46795])
  const names = new Map([[9936, 'DeepSeekRuntime.exe'], [26312, 'node.exe'], [53032, 'DeepSeekRuntime.exe']])
  const ranked = rankCandidates(ns, names)
  eq('桌面端进程占的排第一', ranked.map(r => r.port), [46795, 3080])
  eq('GUI 连着的那个能认出来', ranked[0].desktopPeers, 1)
  eq('进程名认不出也照样列出全部', rankCandidates(ns, new Map([[26312, 'node.exe']])).length, 2)

  // 13. 连对实例（#56）：机器上还开着 dsh --profile web（3080），它连接正常但列表里没有目标会话
  const also = [
    { port: 3080, hasSession: false, desktop: false, desktopPeers: 0 },
    { port: 64217, hasSession: true, desktop: true, desktopPeers: 3 },
  ]
  eq('两个实例里挑有会话的', selectAuthority(also, { sessionId: 'x' })?.port, 64217)
  eq('不许连没有目标会话的实例', selectAuthority([{ port: 3080, hasSession: false, desktop: false, desktopPeers: 0 }], { sessionId: 'x', requireSession: true }), null)
  eq('没配会话时允许退而求其次', selectAuthority([{ port: 3080, hasSession: false, desktop: false, desktopPeers: 0 }], {})?.port, 3080)
  eq('桌面实例优先于命令行实例', selectAuthority([{ port: 3080, hasSession: false, desktop: false, desktopPeers: 9 }, { port: 64217, hasSession: false, desktop: true, desktopPeers: 0 }], {})?.port, 64217)

  const failed = checks.filter(c => !c.ok)
  for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`)
  console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
  return failed.length === 0 ? 0 : 1
}

const follow = process.argv.includes('--follow')
const once = process.argv.includes('--once') || !follow

if (process.argv.includes('--selfcheck')) {
  process.exit(selfcheck())
} else if (process.argv.includes('--card-test')) {
  await cardTest()
  process.exit(0)
} else if (process.argv.includes('--cmd-test')) {
  const idx = process.argv.indexOf('--cmd-test')
  const text = process.argv[idx + 1] || '给我目前的dsh聊天框'
  const token = await feishuToken()
  const state = readState()
  const handled = await handleCommand(text, token, process.env.DSH_CHAT_ID || DEFAULT_CHAT, state)
  console.log(`handled=${handled} text=${JSON.stringify(text)}`)
  process.exit(0)
} else if (process.argv.includes('--questions-test')) {
  const token = await feishuToken()
  const chatId = process.env.DSH_CHAT_ID || DEFAULT_CHAT
  const fake = {
    sessionId: 'session-test',
    projections: {
      values: {
        userQuestions: {
          active: [{
            id: 'q-test-1',
            header: '确认「一整个」',
            question: '你这句我怕会做反（关系到你的额度和缓存命中率），先确认一下「一整个的，不是分开的几个」指的是哪个：',
            options: [
              { label: '飞书这边默认永远用同一条会话（推荐）', description: '正常聊天不新建会话，缓存前缀不变。' },
              { label: '「new chat」也不该新建 DSH 会话', description: '只清空飞书侧显示。' },
            ],
          }],
          settled: [],
        },
      },
    },
  }
  const state = readState()
  await pumpQuestions(fake, token, chatId, { ...state, notifiedQuestions: [] })
  console.log('questions-test sent')
  process.exit(0)
} else if (process.argv.includes('--dry-inbound')) {
  await dryInbound()
  process.exit(0)
} else if (process.argv.includes('--selftest')) {
  const code = await selftest()
  process.exit(code)
} else if (once) {
  const n = await pump(true)
  log(`done, pushed ${n.pushed}, injected ${n.injected}`)
  process.exit(0)
} else {
  log(`follow mode (inbound=${INBOUND})`)
  // 先把 DSH 的端口找到（DSH 每次启动现挑，写死必瞎）：找不到也不退出，
  // 下面的循环会每 5 秒重试，DSH 起来后自己接上。
  try { await ensureAuthority({ log }) } catch (err) { log(`dsh 暂不可达：${err.message}`) }
  // 别在启动时就因为拿不到 token 退掉：那样 supervisor 会不停重启（实测重启了 54 次），
  // 而每次重启都会把失败计数清零，于是"连续失败 6 次就喊人"永远触发不了。
  let token = ''
  try { token = await feishuToken() } catch (err) { log(`飞书 token 暂时拿不到：${err.message}（循环里会重试）`) }
  const chatId = process.env.DSH_CHAT_ID || DEFAULT_CHAT
  const boot = readState()
  if (boot.pendingQuestion) {
    // 桥重启 → 旧的瀑布流随连接失效，这题在飞书已经答不了了，得明说
    const q = boot.pendingQuestion
    log(`cleared stale pendingQuestion (eventId=${q.eventId})`)
    delete boot.pendingQuestion
    delete boot.pendingApproval
    writeState()
    await sendNotice(
      token, chatId, '桥重启了，刚才那题得回 GUI 答',
      `重启前挂着一个提问（${q.count || 1} 题，${new Date(q.at || Date.now()).toLocaleString('zh-CN', { hour12: false })}）。\n` +
      'WebSocket 一断，那条提问通道就失效了，飞书这边再回也不会生效——回电脑点一下吧。',
    ).catch(() => {})
  }
  // DSH 关着的这段时间里，发现失败是「预期内的事」，别每 5 秒刷一行：
  // 第一次说一声，之后每分钟（12 次）说一次就够；顺带把次数记上，排障时一眼看出等了多久
  let muxRetries = 0
  // 事件流连在哪个端口上：pump 那边一旦发现「实例换了」，这条流就作废了（见下面的 checkMuxPort）
  let muxPort = 0
  let muxHandle = null
  const startMux = () => {
    void (async () => {
      // 每次（重）连之前重新确认端口：DSH 重启后端口会变，旧地址只会 ECONNREFUSED
      try {
        await ensureAuthority({ force: true, log })
      } catch (err) {
        muxRetries += 1
        if (muxRetries === 1 || muxRetries % 12 === 0) {
          log(`dsh 不可达：${err.message}（第 ${muxRetries} 次，5 秒后重试）`)
        }
        setTimeout(startMux, 5000)
        return
      }
      if (muxRetries > 0) { log(`dsh 回来了（等 ${muxRetries} 次重试）`); muxRetries = 0 }
      muxPort = authorityInfo()?.port || 0
      muxHandle = openEventStream(
        (frame) => {
          if (frame.type === 'ready') { muxClientId = frame.clientId; return }
          if (frame.type === 'cancel') { pendingQuestion = null; pendingApproval = null; log('waterfall cancelled by host'); return }
          if (frame.type === 'waterfall') {
            onWaterfall(frame, token, chatId, readState()).catch(err => log(`waterfall failed: ${err.message}`))
          }
        },
        (line) => log(line),
        () => { muxHandle = null; muxPort = 0; log('mux closed, reconnect in 5s'); setTimeout(startMux, 5000) },
      )
    })()
  }
  /** pump 那边可能把实例换掉了（连错实例），事件流得跟着换，否则提问/审批永远收不到 */
  const checkMuxPort = () => {
    const now = authorityInfo()?.port
    if (now && muxPort && now !== muxPort) {
      log(`dsh 实例换了（${muxPort} → ${now}），重连事件流`)
      try { muxHandle?.close() } catch {}
    }
  }
  startMux()

  // #18 健康上报：连续失败就喊一声，恢复也喊一声（都限频，不刷屏）
  let failures = 0
  let unhealthy = false
  let lastAlertAt = 0
  let alertCount = 0
  for (;;) {
    try {
      // token 缓存 90 分钟自动刷新；这里拿一次既能兜住启动时没拿到的情况，
      // 也能在发送因 token 失效报错后（invalidateToken）这里补回来。
      token = await feishuToken()
      await pump(false)
      checkMuxPort()
      if (unhealthy) {
        unhealthy = false
        await sendNotice(token, chatId, '桥恢复正常', '刚才连续失败，现在能正常读写了。').catch(() => {})
        log('health: recovered')
      }
      failures = 0
    } catch (err) {
      failures++
      // 前 6 次逐条记（决定要不要喊人），之后每分钟一条，别把日志刷成一片
      if (failures <= 6 || failures % 12 === 0) log(`error: ${err.message} (连续 ${failures} 次)`)
      const now = Date.now()
      // 首次 30 秒就喊；之后每 30 分钟再提醒一次（不会一天刷 168 条）
      if (failures >= 6 && now - lastAlertAt > 30 * 60 * 1000) {
        lastAlertAt = now
        alertCount++
        unhealthy = true
        // 喊完记一行：不然「到底有没有提醒过用户」只能靠猜
        await sendNotice(
          token, chatId, `⚠️ 桥不健康${alertCount > 1 ? `（第 ${alertCount} 次提醒）` : ''}`,
          `连续 ${failures} 次失败（约 ${Math.round((failures * 5) / 60)} 分钟）：\n\`${err.message}\`\n\n` +
          '常见原因：DSH 桌面端关了 / 连错了实例（那台里没有这条会话）/ 飞书接口临时故障。\n' +
          '恢复后我会再发一条「桥恢复正常」。',
        ).then(() => log(`health alert sent (失败 ${failures} 次，第 ${alertCount} 次提醒)`)).catch(e => log(`health alert failed: ${e.message}`))
      }
    }
    await new Promise(r => setTimeout(r, 5000))
  }
}
