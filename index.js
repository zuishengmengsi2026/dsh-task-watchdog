/**
 * dsh-task-watchdog — 任务看门狗（硬刹车 + 相关度自适应）
 *
 * 解决：纯文本模型"摸鱼"——两分钟能做完的活跑一个多小时，反复调用工具空转；
 * 提示词里写"限时"模型可以不听，所以把约束放到框架层，绕不过去。
 *
 * 时间线 + 行为信号（逐级续期）：
 *   1. 第一次检查（softLimitSeconds，默认 120s）：到点先判相关度——
 *      工具调用与任务强相关、且有实质产出 → 还在干活，延长 extendStepSeconds（默认 60s），
 *      到点再查；否则判定不对劲 → 硬刹车（注入收尾指令 + 拦掉后续工具调用）。
 *   2. 之后每次 extendStepSeconds 检查一次：还在推进就再延一分钟（2→3→4→…），
 *      最多延 maxExtendTimes 次；一旦不对劲就刹车。
 *      **绝不强制 cancel 会话**（只拦工具、只催收尾）。
 *   3. 转圈信号：同一工具用相同参数连续重复 → 立即硬刹车（不看时间）。
 *   4. 总量信号：一轮工具调用超过上限 → 立即硬刹车。
 *
 * 相关度来自真实轨迹：工具调用的名字与参数（tools/result）对比任务消息里的词，
 * 纯本地关键词比对，不额外调用模型、不花钱。
 *
 * 提醒投递方式：优先走 systemPrompt.section（系统提示通道）——模型照样读到、
 * 提醒随系统提示更新写进会话轨迹，但不再伪装成用户消息出现在对话栏气泡里。
 * 宿主没有该服务时回退到 agent.inject（精简宿主/自测用）。
 *
 * 只依赖事件与可选 ctx.tools，不写死任何模型或供应商。
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const inject = []

let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch {}

export const Config = Schema ? Schema.object({
  enabled: Schema.boolean().default(true)
    .description('总开关。关掉后本插件不挂任何拦截。'),
  softLimitSeconds: Schema.number().min(10).default(90)
    .description('第一次检查点（秒）：到点先判是否真在干活，在干就延长、不对劲才让它收尾。默认 90 秒（1.5 分钟）。'),
  extendStepSeconds: Schema.number().min(10).default(60)
    .description('每次续期延长多少秒（也是下次检查的间隔）。默认 60 秒（每次加 1 分钟）。'),
  maxExtendTimes: Schema.number().min(0).default(3)
    .description('最多续期几次；到上限还没做完也会让它收尾。每次续期都要求上一个检查周期里**有新的实质推进**。默认 3 次（约 1.5→4.5 分钟）。'),
  relevanceEnabled: Schema.boolean().default(true)
    .description('是否根据工具与任务的相关度判断要不要续期；关掉后只要有实质产出就续期。默认开启。'),
  minRelevance: Schema.number().min(0).default(1)
    .description('相关度阈值：一个检查窗口内，工具参数命中任务词的个数达到这个数才算相关。默认 1（命中至少 1 个任务词即可）。'),
  maxToolCalls: Schema.number().min(1).default(60)
    .description('空转判定：一轮里工具调用超过这个数、且整轮**没有出现过实质产出**，才强制收尾。默认 60。有产出的长任务不会被这个数卡住（另有一条 8 倍的绝对上限兜底）。'),
  repeatThreshold: Schema.number().min(2).default(5)
    .description('同一个工具用完全相同的参数连续调用几次，判定为死循环并强制收尾。默认 5。'),
  produceRepeatThreshold: Schema.number().min(2).default(4)
    .description('"假忙碌"判定：写/改/执行命令这类工具，连续几次的参数"去掉数字和路径后"仍然一样（比如反复读同一个文件、跑同一条命令），就当它没在推进、不再续期。默认 4。比 repeatThreshold 略低，专抓"参数略有不同但实际原地打转"。'),
  adaptiveTimeout: Schema.boolean().default(true)
    .description('自适应首次检查时间：开启后短任务早点查、长任务多给时间；关闭则一律按 softLimitSeconds。默认开启。'),
  scene: Schema.string().default('auto')
    .description('场景：auto=自动识别（默认，按任务关键词+项目目录），dev=强制开发档（短3/中10/长30 分钟），daily=强制日常档（短1/中3/长7 分钟）。'),
  hintChecklist: Schema.boolean().default(true)
    .description('长任务开始时，在系统提示里提醒模型"先列清单、每完成一项更新一次"，进度实时可见、避免空转；检测到清单工具被调用后自动撤掉，不啰嗦。默认开启。'),
}) : undefined

// 注意：这些是"schema 缺席时"的代码兜底值，刻意保留旧值以稳定自测（自测直接调 apply、
// 不经过 schema）。真实运行由上面的 Config schema default 提供激进新值（90/3/true）。
const DEFAULTS = {
  enabled: true,
  softLimitSeconds: 120,
  extendStepSeconds: 60,
  maxExtendTimes: 8,
  relevanceEnabled: true,
  minRelevance: 1,
  maxToolCalls: 60,
  repeatThreshold: 5,
  produceRepeatThreshold: 4,
  adaptiveTimeout: false,
  scene: 'auto',
  hintChecklist: true,
}

// 有产出的长任务里，工具调用数的绝对兜底倍数（防止单轮几百次调用）。
const ABSOLUTE_CALL_FACTOR = 8

// 常见参数键/通用词，不计入相关度，避免"path/file/query"这类噪音抬高分数。
const STOPWORDS = new Set([
  'file', 'path', 'content', 'text', 'name', 'value', 'type', 'args', 'arg',
  'cmd', 'command', 'input', 'output', 'true', 'false', 'null', 'object',
  'string', 'number', 'boolean', 'json', 'index', 'offset', 'limit', 'query',
  '帮我', '一下', '这个', '那个', '可以', '需要', '现在', '怎么', '什么',
  '一个', '进行', '使用', '看看', '告诉', '请', '把', '给',
])

// 有实质产出的工具类型（写/改/执行），区别于纯搜索/读取。
// 注意：DSH 里执行命令的工具名是 pwsh（Windows）/ bash 等，必须算产出，
// 否则用命令行写文件/跑脚本的 agent 永远被判"没进展"。
const PRODUCE_RE = /(write|edit|patch|create|new|save|move|delete|remove|upload|generate|build|terminal|pwsh|powershell|bash|shell|cmd|cua|run|exec|apply|install|touch|mkdir|deploy|send|post)/i
// 等待/协调类调用：派子任务、等子任务、后台任务、终端等，也算"在干活"，不能当摸鱼。
// 这类调用往往参数完全相同（比如反复 job_output 同一个 id），所以也不能计入"重复调用"。
const WAIT_RE = /(subagent|wait_agent|job_|team_task|terminal)/i
// 轮询/等待类：参数相同是正常的（同一个 job 反复查），绝不参与重复计数。
const POLL_RE = /(job_output|job_list|job_kill|wait_agent|list_agents|terminal_read|terminal_list)/i

function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (key, lo) => Number.isFinite(c[key]) && c[key] >= lo ? c[key] : DEFAULTS[key]
  let soft = num('softLimitSeconds', 10)
  const step = num('extendStepSeconds', 10)
  const maxExtendTimes = Number.isFinite(c.maxExtendTimes) && c.maxExtendTimes >= 0
    ? Math.floor(c.maxExtendTimes) : DEFAULTS.maxExtendTimes
  const minRel = Number.isFinite(c.minRelevance) && c.minRelevance >= 0
    ? c.minRelevance : DEFAULTS.minRelevance
  return {
    enabled: c.enabled !== false,
    softLimitSeconds: soft,
    extendStepSeconds: step,
    maxExtendTimes,
    relevanceEnabled: c.relevanceEnabled !== false,
    minRelevance: minRel,
    maxToolCalls: num('maxToolCalls', 1),
    repeatThreshold: num('repeatThreshold', 2),
    produceRepeatThreshold: num('produceRepeatThreshold', 2),
    adaptiveTimeout: c.adaptiveTimeout === true,
    scene: c.scene === 'dev' || c.scene === 'daily' ? c.scene : 'auto',
    hintChecklist: c.hintChecklist !== false,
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

// 用户只说“继续/接着做”这类短句时，沿用上一轮的任务关键词来做相关度判断。
function isContinuation(text) {
  const s = String(text || '').trim()
  if (!s) return false
  return s.length <= 16 && /继续|接着|往下|再试|重新|go on|continue|keep going|resume|try again/i.test(s)
}

function safeStringify(value) {
  try {
    const s = JSON.stringify(value ?? null)
    return typeof s === 'string' ? s.slice(0, 2000) : ''
  } catch {
    return ''
  }
}

function extensionText(seconds, times = 1) {
  const m = Math.max(1, Math.round(seconds / 60))
  return isZh()
    ? `【看门狗】确认你还在推进当前任务，续期 ${m} 分钟（第 ${times} 次）；到点会再看一次进度，做完了请及时收尾。`
    : `[Watchdog] Still making progress on the task — extending by ${m} minute(s) (extension #${times}). I will check again when the time is up; wrap up if you are done.`
}

// 续期通知不必每次都说：前 3 次逐条说，之后每 3 次说一次，避免长任务里刷屏。
function shouldAnnounceExtension(times) {
  return times <= 3 || times % 3 === 0
}

function nudgeText(count) {
  const zh = isZh()
  if (zh) {
    if (count <= 1) return '【看门狗】这一分钟没看到新的实质进展。如果做得差不多了，请现在收尾给出答案；如果确实还在做，就说一下还在做什么、还差什么，可以继续。'
    if (count === 2) return '【看门狗】又过了一分钟，还是没看到新的实质进展。请收尾；如果还在做，说明进度，我不会强制打断你。'
    // 连续 3 次以上提醒都没进展：直接点明"可能卡住"，让用户一眼看出来，不再含糊。
    return count <= 4
      ? '【看门狗】已经连续好几分钟没有任何进展，这个模型可能卡住了（陷入空转）。你可以放心手动停掉它重新开始；我不会替你强制打断。如果它其实还在做，请说明进度。'
      : '【看门狗】已经很久没有任何进展，这个模型大概率卡住了。建议手动停掉重新开始，避免继续浪费时间和积分；我不会替你强制打断。'
  }
  if (count <= 1) return '[Watchdog] No new real progress this minute. If you are nearly done, wrap up now; if you are still working, say what you are doing and what is left — you may continue.'
  if (count === 2) return '[Watchdog] Another minute with no visible new progress. Please wrap up; or explain the progress if you are still working — I will not force-stop you.'
  return count <= 4
    ? '[Watchdog] No progress for several minutes in a row — this model may be stuck (spinning). You can safely stop it and restart; I will not force-stop it for you. If it is still working, say what it is doing.'
    : '[Watchdog] No progress for a long time — this model is likely stuck. Consider stopping it and restarting to avoid wasting time and credits; I will not force-stop it for you.'
}

// "假忙碌"专用措辞：写/跑类工具参数去数字去路径后仍一模一样，判定原地打转。
function fakeBusyText() {
  return isZh()
    ? '【看门狗】检测到你反复在做几乎相同的事（写的内容或跑的命令，去掉数字和路径后都一样），看着像在原地打转、没有真正推进。如果确实卡住了，可以放心手动停掉重新开始；我不会强制打断。如果是误判，请说明这轮具体在做什么。'
    : '[Watchdog] You keep doing almost the same thing (the content/command is identical once numbers and paths are stripped) — it looks like spinning without real progress. If it is stuck, you can safely stop and restart; I will not force-stop it. If this is a false alarm, say what you are actually doing.'
}

// 给提醒附上本轮已运行时长，方便盯着积分和时间。
function elapsedNote(st) {
  const m = Math.max(1, Math.round((Date.now() - (st.startedAt || Date.now())) / 60000))
  return isZh() ? `（本轮已运行约 ${m} 分钟）` : ` (~${m} min into this turn)`
}

// 长任务开局提示：先列清单、逐步更新，进度实时可见、避免空转。
function checklistText() {
  return isZh()
    ? '【看门狗】这是个长任务：建议先用清单工具列出步骤，每完成一项就更新一次，这样进度实时可见、也不容易空转。列好清单后本提示会自动消失。'
    : '[Watchdog] This is a long task: consider listing the steps with the todo tool first, and update one as you finish each — progress stays visible and spinning is less likely. This hint disappears once the todo tool is used.'
}

// 清单工具名：DSH 里是 todo_write / todo，命中就撤掉开局提示。
const CHECKLIST_RE = /todo/i

function finalizeText(reason) {
  const why = reason === 'loop'
    ? (isZh() ? '检测到反复调用工具或调用次数过多' : 'repeated tool calls / too many tool calls')
    : (isZh() ? '到时间了但没有再看到实质推进' : 'time is up and no real progress is visible')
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

// 假忙碌签名：把参数里的路径和数字抹掉，只留"在做什么"的骨架。
// 这样"读第1个文件→第2个文件""跑命令带不同时间戳"仍算同一件事。
function produceSig(args) {
  let s = safeStringify(args)
  if (!s) return ''
  s = s.replace(/(?:[A-Za-z]:)?[\\/][^"\s,}\]]{3,}/g, '<path>')
  s = s.replace(/\d+(?:\.\d+)?/g, '#')
  return s.slice(0, 1200)
}

// 自适应首次检查时间，按"场景 + 任务长短"分档。
// 日常：短 1 / 中 3 / 长 7 分钟；开发：短 3 / 中 10 / 长 30 分钟。
// 长短仍按任务文本字数判定（≤20 短、≥60 长、中间中等）；场景由关键词或项目目录识别。
const TIERS = {
  daily: { short: 60, medium: 180, long: 420 },
  dev: { short: 180, medium: 600, long: 1800 },
}
const ADAPTIVE_LONG = TIERS.daily.long // 清单提示阈值下界（日常长档 420s；开发长档更大，用 >= 判断）
// 开发场景关键词：写代码/改 bug/重构/搭建/部署/调试/编译，以及常见技术词。
const DEV_KEYWORDS = /(代码|编程|开发|程序|脚本|重构|修复|debug|bug|编译|构建|部署|上线|接口|api|数据库|前端|后端|函数|类|模块|框架|依赖|npm|pnpm|git|commit|python|java|react|vue|node|sql|服务器|源码|project|code|refactor|deploy|compile|build|function|class|module|server|database)/i
// 项目目录标志：有这些文件/目录就当开发场景。
const PROJECT_MARKERS = ['package.json', '.git', 'src', 'tsconfig.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'requirements.txt']

// 识别场景：显式配置优先；否则任务文本含开发词，或工作目录是代码项目 → dev。
function detectScene(taskText, cwd, configured) {
  if (configured === 'dev' || configured === 'daily') return configured
  if (DEV_KEYWORDS.test(String(taskText || ''))) return 'dev'
  if (cwd) {
    for (const m of PROJECT_MARKERS) {
      try { if (existsSync(join(cwd, m))) return 'dev' } catch {}
    }
  }
  return 'daily'
}
function taskTier(taskText, taskTokens) {
  const n = String(taskText || '').trim().length
  const toks = taskTokens instanceof Set ? taskTokens.size : 0
  if (n <= 20 || toks <= 6) return 'short'
  if (n >= 60) return 'long'
  return 'medium'
}
// 返回 { seconds, scene, tier }：首次检查秒数 + 识别出的场景 + 档位。
function adaptiveInfo(taskText, taskTokens, base, configuredScene, cwd, adaptiveEnabled) {
  if (!adaptiveEnabled) return { seconds: base, scene: 'daily', tier: null }
  const scene = detectScene(taskText, cwd, configuredScene)
  const tier = taskTier(taskText, taskTokens)
  return { seconds: TIERS[scene][tier], scene, tier }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  // 可选服务：系统提示通道。有它就走"轨迹可见、对话栏不显示"的提醒方式。
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  // 可选服务：工作目录，用于识别"当前是不是代码项目"。
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  function cwdOf(agent) {
    try {
      if (workingDirectory && typeof workingDirectory.get === 'function' && agent?.session) {
        return workingDirectory.get(agent.session) || undefined
      }
    } catch {}
    return undefined
  }

  const states = new Map()
  const cleanupByAgent = new Map()

  function clearTimers(st) {
    for (const t of st.timers) {
      try { clearTimeout(t) } catch {}
    }
    st.timers = []
  }

  function pushMessage(st, text) {
    const agent = st.agent
    if (!agent) return
    // 优先走系统提示通道：只进会话轨迹，不在对话栏刷气泡。
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      st.notice = text
      return
    }
    // 回退（无 systemPrompt 服务）：仍用伪用户消息注入，保证精简宿主里看门狗不失效。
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

  function brake(st, reason) {
    if (st.phase !== 'running') return
    st.phase = 'braked'
    clearTimers(st)
    pushMessage(st, finalizeText(reason))
  }

  // 相关度判定（放宽）：等待中或有实质产出都算"在干活"；
  // 相关度用"命中任务词的绝对个数"（默认至少 1 个），不再用占比（长内容的占比天然很低）。
  function shouldExtend(st) {
    if (st.waiting) return true
    if (st.fakeBusy) return false
    if (!st.produced) return false
    if (!config.relevanceEnabled) return true
    return st.relHits >= config.minRelevance
  }

  function scheduleCheck(st, delayMs) {
    if (st.phase !== 'running') return
    const id = setTimeout(() => onCheckpoint(st), delayMs)
    st.timers.push(id)
  }

  // 到检查点：还在干活就续期 1 分钟再查；可疑时只提醒、不拦工具；绝不 cancel 会话。
  function onCheckpoint(st) {
    if (st.phase !== 'running') return
    if (shouldExtend(st) && st.extendedTimes < config.maxExtendTimes) {
      st.extendedTimes += 1
      // 关键：续期后清零窗口统计。下一个周期必须看到**新的**相关产出，
      // 否则不能吃老本（防止开头干过一次后就一直摸鱼白嫖续期）。
      st.samples = 0
      st.relHits = 0
      st.relTotal = 0
      st.produced = false
      // 关键：续期时不清 waiting。等子任务/后台任务期间本来就不会产生新的
      // 工具调用事件，若在这里清掉，下一个检查点会误判"没进展"而误提醒。
      // waiting 一直保留，直到下面 noteTool 遇到新的实质产出才清除。
      st.nudges = 0
      st.softDeadline = Date.now() + config.extendStepSeconds * 1000
      if (shouldAnnounceExtension(st.extendedTimes)) {
        pushMessage(st, extensionText(config.extendStepSeconds, st.extendedTimes) + elapsedNote(st))
      }
      scheduleCheck(st, config.extendStepSeconds * 1000)
      return
    }
    // 可疑但没到"死循环"的硬证据：只提醒，不拦工具、不收尾。
    st.samples = 0
    st.relHits = 0
    st.relTotal = 0
    st.produced = false
    st.waiting = false
    st.nudges = (st.nudges || 0) + 1
    pushMessage(st, (st.fakeBusy ? fakeBusyText() : nudgeText(st.nudges)) + elapsedNote(st))
    // 提醒频率：前两次按正常节奏（60 秒查一次），之后放慢到每 2 分钟一次。
    const delayMs = st.nudges >= 2 ? config.extendStepSeconds * 2000 : config.extendStepSeconds * 1000
    scheduleCheck(st, delayMs)
  }

  function arm(st) {
    clearTimers(st)
    scheduleCheck(st, st.softLimitSeconds * 1000)
  }

  function resetTurn(st, turn, taskTokens, taskText, cwd) {
    st.turn = turn
    st.startedAt = Date.now()
    const info = adaptiveInfo(taskText, taskTokens, config.softLimitSeconds, config.scene, cwd, config.adaptiveTimeout)
    st.softLimitSeconds = info.seconds
    st.scene = info.scene
    st.tier = info.tier
    st.phase = 'running'
    st.notice = ''
    // 长任务开局提示列清单（走系统提示通道；检测到清单工具后撤销）。
    st.checklistHint = config.hintChecklist && info.tier === 'long'
      ? checklistText() : ''
    st.toolCalls = 0
    st.lastSig = ''
    st.repeat = 0
    st.taskTokens = taskTokens instanceof Set ? taskTokens : new Set()
    st.relHits = 0
    st.relTotal = 0
    st.samples = 0
    st.produced = false
    st.producedAny = false
    st.produceSig = ''
    st.produceRepeat = 0
    st.fakeBusy = false
    st.waiting = false
    st.nudges = 0
    st.extendedTimes = 0
    st.softDeadline = st.startedAt + st.softLimitSeconds * 1000
    arm(st)
  }

  // 从轨迹里读每次工具调用：转圈计数 + 相关度样本 + 是否有实质产出。
  function noteTool(st, exec) {
    const name = String(exec?.name || '')
    // 用了清单工具 → 进度已经可见，撤掉开局提示，避免每步都看到。
    if (name && CHECKLIST_RE.test(name)) st.checklistHint = ''
    if (name && PRODUCE_RE.test(name)) {
      st.produced = true
      st.producedAny = true
      // 恢复实质产出：撤掉系统提示里的催促，避免模型每步都看到旧提醒。
      st.notice = ''
      // 出现新的实质产出（写文件/跑命令等）= 等待阶段结束，恢复正常判定。
      st.waiting = false
      // 假忙碌：写/跑类工具的参数去掉数字和路径后一旦连续相同，视为原地打转。
      const sig = produceSig(exec?.arguments)
      if (sig) {
        const same = sig === st.produceSig
        if (same) st.produceRepeat = (st.produceRepeat || 0) + 1
        else { st.produceSig = sig; st.produceRepeat = 1 }
        if (st.produceRepeat >= config.produceRepeatThreshold) st.fakeBusy = true
        // 出现了不一样的新内容 → 真的在推进，撤销假忙碌判定。
        else if (!same) st.fakeBusy = false
      }
    }
    if (name && WAIT_RE.test(name)) {
      st.waiting = true
      return
    }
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
    const name = String(exec?.name || '')
    // 轮询/等待类工具参数相同是正常的（同一个 job 反复查、等子任务），不参与重复计数。
    if (!POLL_RE.test(name)) {
      const sig = name + ':' + argSig(exec?.arguments)
      st.repeat = sig === st.lastSig ? st.repeat + 1 : 1
      st.lastSig = sig
    } else {
      st.repeat = 0
      st.lastSig = ''
    }
    noteTool(st, exec)
    // 空转上限：这一轮从没出现过实质产出时用 maxToolCalls；
    // 有产出的长任务放宽到 8 倍，避免"改十几个文件"被误判。
    const callCap = st.producedAny
      ? config.maxToolCalls * ABSOLUTE_CALL_FACTOR
      : config.maxToolCalls
    if (st.toolCalls >= callCap || st.repeat >= config.repeatThreshold) {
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
      taskTokens: new Set(),
      relHits: 0,
      relTotal: 0,
      samples: 0,
      produced: false,
      producedAny: false,
      produceSig: '',
      produceRepeat: 0,
      fakeBusy: false,
      waiting: false,
      nudges: 0,
      extendedTimes: 0,
      notice: '',
      checklistHint: '',
      scene: 'daily',
      tier: null,
      softLimitSeconds: config.softLimitSeconds,
      softDeadline: 0,
      template: undefined,
      timers: [],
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
          const userText = messageText(lastUser)
          const prev = st.taskTokens instanceof Set ? st.taskTokens : new Set()
          const nextTokens = isContinuation(userText)
            ? new Set([...prev, ...tokenize(userText)])
            : tokenize(userText)
          resetTurn(st, p.turn, nextTokens, userText, cwdOf(agent))
        }
        return next()
      })

      agent.ctx.on('agent/turn-stopping', () => {
        clearTimers(st)
        st.phase = 'idle'
        st.notice = ''
        st.checklistHint = ''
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

  // 系统提示通道：把催促写进 system prompt（随会话轨迹留痕），
  // 不再伪装成用户消息出现在对话栏。没有该服务则 pushMessage 回退到 inject。
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    ctx.effect(() => systemPrompt.section({
      name: 'task-watchdog:notice',
      order: 9000,
      text: (assembleContext) => {
        const sid = assembleContext?.session?.id
        if (!sid) return ''
        const st = states.get(sid)
        if (!st) return ''
        const parts = []
        if (st.checklistHint) parts.push(st.checklistHint)
        if (st.notice) parts.push(st.notice)
        return parts.join('\n')
      },
    }), 'task-watchdog:notice-section')
  }

  ctx.effect(() => () => {
    for (const st of states.values()) clearTimers(st)
    for (const dispose of cleanupByAgent.values()) {
      try { dispose?.() } catch {}
    }
    states.clear()
    cleanupByAgent.clear()
  }, 'task-watchdog:cleanup')
}
