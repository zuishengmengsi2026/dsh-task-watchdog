/**
 * dsh-task-watchdog — 任务看门狗（硬刹车 + 相关度自适应）
 *
 * 解决：纯文本模型"摸鱼"——两分钟能做完的活跑一个多小时，反复调用工具空转；
 * 提示词里写"限时"模型可以不听，所以把约束放到框架层，绕不过去。
 *
 * 时间线 + 行为信号：
 *   1. 预期线（softLimitSeconds，默认 120s）：到点先判相关度——
 *      工具调用与任务强相关、且有实质产出 → 放宽预期线（extendSeconds），继续跑；
 *      否则逐级催办（最多 NUDGE_MAX 次），不拦工具。
 *   2. 兜底线（hardLimitSeconds，默认 480s）：无论如何到这就硬刹车——注入"立即收尾"
 *      强指令 + 拒绝后续所有工具调用；宽限后仍不停则 agent.cancel() 掐断整轮。
 *   3. 转圈信号：同一工具用相同参数连续重复 → 立即硬刹车（不看时间）。
 *   4. 总量信号：一轮工具调用超过上限 → 立即硬刹车。
 *
 * 相关度来自真实轨迹：工具调用的名字与参数（tools/result）对比任务消息里的词，
 * 纯本地关键词比对，不额外调用模型、不花钱。
 *
 * 只依赖事件与可选 ctx.tools，不写死任何模型或供应商。
 */

import { randomUUID } from 'node:crypto'

export const inject = []

let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch {}

export const Config = Schema ? Schema.object({
  enabled: Schema.boolean().default(true)
    .description('总开关。关掉后本插件不挂任何拦截。'),
  softLimitSeconds: Schema.number().min(10).default(120)
    .description('预期线（秒）：到点先判相关度，不强就催它收尾（不拦工具）。默认 120 秒（2 分钟）。'),
  hardLimitSeconds: Schema.number().min(30).default(480)
    .description('兜底线（秒）：无论如何到这就硬刹车并掐断，防止无限跑。需大于预期线。默认 480 秒（8 分钟）。'),
  relevanceEnabled: Schema.boolean().default(true)
    .description('是否根据工具与任务的相关度动态放宽预期线。默认开启。'),
  extendSeconds: Schema.number().min(0).default(180)
    .description('判为强相关且有实质产出时，预期线延长多少秒。默认 180 秒（延到 5 分钟）。'),
  minRelevance: Schema.number().min(0).max(1).default(0.15)
    .description('相关度阈值：工具参数里命中任务词的占比，达到才算强相关。默认 0.15。'),
  minSamples: Schema.number().min(1).default(2)
    .description('至少观察几次带参数的工具调用才判相关，避免样本太少误判。默认 2。'),
  maxToolCalls: Schema.number().min(1).default(60)
    .description('一轮任务最多调用多少次工具。超过就判定为空转并强制收尾。默认 60。'),
  repeatThreshold: Schema.number().min(2).default(5)
    .description('同一个工具用完全相同的参数连续调用几次，判定为死循环并强制收尾。默认 5。'),
  graceSeconds: Schema.number().min(0).default(45)
    .description('硬刹车后给模型多少秒收尾，之后仍不停就强制掐断整轮。默认 45。'),
  hardStop: Schema.boolean().default(true)
    .description('硬刹车后仍不停时，是否强制掐断整轮。默认开启。'),
}) : undefined

const DEFAULTS = {
  enabled: true,
  softLimitSeconds: 120,
  hardLimitSeconds: 480,
  relevanceEnabled: true,
  extendSeconds: 180,
  minRelevance: 0.15,
  minSamples: 2,
  maxToolCalls: 60,
  repeatThreshold: 5,
  graceSeconds: 45,
  hardStop: true,
}

const NUDGE_MAX = 3   // 预期线之后最多再催几次（控制消息量与成本）

// 常见参数键/通用词，不计入相关度，避免"path/file/query"这类噪音抬高分数。
const STOPWORDS = new Set([
  'file', 'path', 'content', 'text', 'name', 'value', 'type', 'args', 'arg',
  'cmd', 'command', 'input', 'output', 'true', 'false', 'null', 'object',
  'string', 'number', 'boolean', 'json', 'index', 'offset', 'limit', 'query',
  '帮我', '一下', '这个', '那个', '可以', '需要', '现在', '怎么', '什么',
  '一个', '进行', '使用', '看看', '告诉', '请', '把', '给',
])

// 有实质产出的工具类型（写/改/执行），区别于纯搜索/读取。
const PRODUCE_RE = /(write|edit|patch|create|new|save|move|delete|remove|upload|generate|build|terminal|cua|run|exec|apply|install|touch|mkdir|deploy|send|post)/i

function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (key, lo) => Number.isFinite(c[key]) && c[key] >= lo ? c[key] : DEFAULTS[key]
  let soft = num('softLimitSeconds', 10)
  let hard = num('hardLimitSeconds', 30)
  if (hard <= soft) hard = soft + 60
  let minRel = Number.isFinite(c.minRelevance) && c.minRelevance >= 0 && c.minRelevance <= 1
    ? c.minRelevance : DEFAULTS.minRelevance
  return {
    enabled: c.enabled !== false,
    softLimitSeconds: soft,
    hardLimitSeconds: hard,
    relevanceEnabled: c.relevanceEnabled !== false,
    extendSeconds: num('extendSeconds', 0),
    minRelevance: minRel,
    minSamples: num('minSamples', 1),
    maxToolCalls: num('maxToolCalls', 1),
    repeatThreshold: num('repeatThreshold', 2),
    graceSeconds: num('graceSeconds', 0),
    hardStop: c.hardStop !== false,
  }
}

function isZh() {
  const raw = process.env.LANG || process.env.LC_ALL || Intl.DateTimeFormat().resolvedOptions().locale || ''
  return String(raw).toLowerCase().startsWith('zh')
}

// 轻量分词：英文按词，中文按 2 字滑窗（无需分词库），过滤停用词。
function tokenize(text) {
  const out = new Set()
  const s = String(text || '')
  for (const m of s.matchAll(/[a-zA-Z][a-zA-Z0-9_-]{1,}/g)) {
    const w = m[0].toLowerCase()
    if (w.length >= 2 && !STOPWORDS.has(w)) out.add(w)
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0]
    for (let i = 0; i + 2 <= run.length; i++) {
      const bg = run.slice(i, i + 2)
      if (!STOPWORDS.has(bg)) out.add(bg)
    }
  }
  return out
}

function messageText(msg) {
  const c = msg?.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('\n')
}

function safeStringify(value) {
  try {
    const s = JSON.stringify(value ?? null)
    return typeof s === 'string' ? s.slice(0, 2000) : ''
  } catch {
    return ''
  }
}

function nudgeText(level) {
  if (isZh()) {
    if (level === 0) return '【看门狗】如果这件事基本做完了，请现在收尾给出答案；不要再扩展搜索或追加尝试。'
    if (level === 1) return '【看门狗】已经过了一段时间。请用手头已有的信息收尾，不要再去查更多东西。'
    return '【看门狗】请立即收尾并给出最终答案，马上就要强制停止了。'
  }
  if (level === 0) return '[Watchdog] If this is essentially done, wrap up and answer now; do not expand the search or add more attempts.'
  if (level === 1) return '[Watchdog] Some time has passed. Wrap up with the information you already have instead of looking for more.'
  return '[Watchdog] Finish and give your final answer now — a forced stop is imminent.'
}

function extensionText(seconds) {
  const m = Math.max(1, Math.round(seconds / 60))
  return isZh()
    ? `【看门狗】已确认你调用的工具与当前任务直接相关、且有实质推进，预期线放宽 ${m} 分钟；兜底时限仍在，请继续保持推进并适时收尾。`
    : `[Watchdog] Your tool calls are directly relevant to the task with real progress; the expected line is extended by ${m} minute(s). The hard deadline still applies — keep making progress and wrap up in time.`
}

function finalizeText(reason) {
  const why = reason === 'loop'
    ? (isZh() ? '检测到反复调用工具或调用次数过多' : 'repeated tool calls / too many tool calls')
    : (isZh() ? '本轮任务已到兜底时限' : 'this turn reached its hard deadline')
  return isZh()
    ? `【看门狗·强制收尾】${why}。从现在起不要再调用任何工具，请立即用你已经掌握的信息给出最终答案。如果信息不够，就明确说明还缺什么，不要继续空转。`
    : `[Watchdog — forced finish] ${why}. Do not call any more tools. Give your final answer now with the information you already have; if something is missing, say what, but do not keep spinning.`
}

function guardReason() {
  return isZh()
    ? '任务看门狗：本轮已被强制收尾，禁止继续调用工具，请立即用已有信息给出最终答案。'
    : 'Watchdog: this turn was braked. Further tool calls are blocked; answer with what you have.'
}

// 用最近一条真实消息当模板，改掉 id/content，保证结构完全合法。
function makeMessage(template, text) {
  const base = template && typeof template === 'object' ? template : {}
  return {
    ...base,
    id: randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
}

function argSig(args) {
  try {
    return JSON.stringify(args ?? null).slice(0, 600)
  } catch {
    return String(args)
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  const states = new Map()
  const cleanupByAgent = new Map()

  function clearTimers(st) {
    for (const t of st.timers) {
      try { clearTimeout(t) } catch {}
    }
    st.timers = []
    st.nudgeTimerIds = []
  }

  function clearNudges(st) {
    for (const id of st.nudgeTimerIds) {
      try { clearTimeout(id) } catch {}
      const i = st.timers.indexOf(id)
      if (i >= 0) st.timers.splice(i, 1)
    }
    st.nudgeTimerIds = []
  }

  function pushMessage(st, text) {
    const agent = st.agent
    if (!agent) return
    const msg = makeMessage(st.template, text)
    try {
      if (agent.status === 'running' && typeof agent.inject === 'function') {
        agent.inject(msg)
      } else if (typeof agent.steer === 'function') {
        agent.steer(msg)
      } else if (typeof agent.followup === 'function') {
        agent.followup(msg)
      }
    } catch {}
  }

  function hardStop(st) {
    if (st.phase === 'idle' || st.phase === 'stopped') return
    st.phase = 'stopped'
    clearTimers(st)
    const agent = st.agent
    try {
      if (agent && agent.status === 'running' && typeof agent.cancel === 'function') {
        agent.cancel({ kind: 'user' })
      }
    } catch {}
  }

  function brake(st, reason) {
    if (st.phase !== 'running') return
    st.phase = 'braked'
    clearTimers(st)
    pushMessage(st, finalizeText(reason))
    if (config.hardStop) {
      st.timers.push(setTimeout(() => hardStop(st), config.graceSeconds * 1000))
    }
  }

  // 相关度：工具参数里命中任务词的占比。样本太少 / 没有实质产出都不放宽。
  function shouldExtend(st) {
    if (!config.relevanceEnabled) return false
    if (st.samples < config.minSamples) return false
    if (!st.produced) return false
    if (st.relTotal <= 0) return false
    return (st.relHits / st.relTotal) >= config.minRelevance
  }

  function onNudge(st, level) {
    if (st.phase !== 'running') return
    // 预期线第一次触发时判相关度：强相关且有产出 → 只放宽、不催。
    if (level === 0 && !st.extended && shouldExtend(st)) {
      st.extended = true
      const hardAt = st.startedAt + config.hardLimitSeconds * 1000
      st.softDeadline = Math.min(st.softDeadline + config.extendSeconds * 1000, hardAt - 30000)
      pushMessage(st, extensionText(config.extendSeconds))
      scheduleNudges(st)
      return
    }
    pushMessage(st, nudgeText(level))
    st.nudges = Math.max(st.nudges, level + 1)
  }

  // 按当前 softDeadline 排布剩余催办；兜底线单独一个定时器，不受放宽影响。
  function scheduleNudges(st) {
    clearNudges(st)
    if (st.phase !== 'running') return
    const soft = Math.max(0, st.softDeadline - st.startedAt)
    const hard = config.hardLimitSeconds * 1000
    const span = (hard - soft) / (NUDGE_MAX + 1)
    if (span <= 0) return
    for (let level = st.nudges; level < NUDGE_MAX; level++) {
      const at = soft + level * span
      const delay = Math.max(0, at - (Date.now() - st.startedAt))
      const id = setTimeout(() => onNudge(st, level), delay)
      st.nudgeTimerIds.push(id)
      st.timers.push(id)
    }
  }

  function arm(st) {
    clearTimers(st)
    st.timers.push(setTimeout(() => brake(st, 'time'), config.hardLimitSeconds * 1000))
    scheduleNudges(st)
  }

  function resetTurn(st, turn, taskTokens) {
    st.turn = turn
    st.startedAt = Date.now()
    st.phase = 'running'
    st.toolCalls = 0
    st.lastSig = ''
    st.repeat = 0
    st.nudges = 0
    st.taskTokens = taskTokens instanceof Set ? taskTokens : new Set()
    st.relHits = 0
    st.relTotal = 0
    st.samples = 0
    st.produced = false
    st.extended = false
    st.softDeadline = st.startedAt + config.softLimitSeconds * 1000
    arm(st)
  }

  // 从轨迹里读每次工具调用：转圈计数 + 相关度样本 + 是否有实质产出。
  function noteTool(st, exec) {
    const name = String(exec?.name || '')
    if (name && PRODUCE_RE.test(name)) st.produced = true
    const argText = safeStringify(exec?.arguments)
    if (!argText) return
    const toks = tokenize(argText)
    if (!toks.size) return
    st.samples += 1
    let hit = 0
    for (const t of toks) if (st.taskTokens.has(t)) hit += 1
    st.relHits += hit
    st.relTotal += toks.size
  }

  // 硬刹车后拒绝一切工具调用（同步 guard，顺序无关，最稳）。
  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (tools && typeof tools.guard === 'function') {
    ctx.effect(() => tools.guard((exec) => {
      const id = exec?.agent?.id
      const st = id ? states.get(id) : undefined
      if (st && (st.phase === 'braked' || st.phase === 'stopped')) {
        return { reason: guardReason() }
      }
    }), 'task-watchdog:tool-guard')
  }

  ctx.on('tools/result', (exec) => {
    const id = exec?.agent?.id
    const st = id ? states.get(id) : undefined
    if (!st || st.phase !== 'running') return
    st.toolCalls += 1
    const sig = String(exec?.name || '') + ':' + argSig(exec?.arguments)
    st.repeat = sig === st.lastSig ? st.repeat + 1 : 1
    st.lastSig = sig
    noteTool(st, exec)
    if (st.toolCalls >= config.maxToolCalls || st.repeat >= config.repeatThreshold) {
      brake(st, 'loop')
    }
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!agent || !agent.ctx) return
    const id = agent.id
    if (!id) return
    const st = {
      agent,
      id,
      turn: -1,
      startedAt: 0,
      phase: 'idle',
      toolCalls: 0,
      lastSig: '',
      repeat: 0,
      nudges: 0,
      taskTokens: new Set(),
      relHits: 0,
      relTotal: 0,
      samples: 0,
      produced: false,
      extended: false,
      softDeadline: 0,
      template: undefined,
      timers: [],
      nudgeTimerIds: [],
    }
    states.set(id, st)

    const dispose = agent.ctx.effect(() => {
      agent.ctx.on('agent/pre-step', async (payload, next) => {
        const p = payload || {}
        if (Array.isArray(p.messages) && p.messages.length) {
          st.template = p.messages[p.messages.length - 1]
        }
        if (Number.isFinite(p.turn) && p.turn !== st.turn) {
          const msgs = Array.isArray(p.messages) ? p.messages : []
          const users = msgs.filter((m) => m && m.role === 'user')
          const lastUser = users[users.length - 1]
          resetTurn(st, p.turn, tokenize(messageText(lastUser)))
        }
        return next()
      })

      agent.ctx.on('agent/turn-stopping', () => {
        clearTimers(st)
        st.phase = 'idle'
      })
    }, 'task-watchdog:agent')

    cleanupByAgent.set(id, () => {
      try { dispose?.() } catch {}
      clearTimers(st)
    })
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (!id) return
    const st = states.get(id)
    if (st) clearTimers(st)
    const dispose = cleanupByAgent.get(id)
    if (dispose) { try { dispose() } catch {} }
    states.delete(id)
    cleanupByAgent.delete(id)
  })

  ctx.effect(() => () => {
    for (const st of states.values()) clearTimers(st)
    for (const dispose of cleanupByAgent.values()) {
      try { dispose?.() } catch {}
    }
    states.clear()
    cleanupByAgent.clear()
  }, 'task-watchdog:cleanup')
}
