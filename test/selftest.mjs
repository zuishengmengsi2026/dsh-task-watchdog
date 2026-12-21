// 任务看门狗自测：三档——推进→续期；可疑→只提醒不拦工具；死循环→强制收尾。
import { apply } from '../index.js'

const results = []
const ok = (name, cond, extra = '') => results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realDateNow = Date.now
let fakeNow = 1000000
Date.now = () => fakeNow
let timers = []
let nextId = 1
globalThis.setTimeout = (fn, delay) => {
  const id = nextId++
  timers.push({ id, fn, delay, cleared: false })
  return id
}
globalThis.clearTimeout = (id) => {
  const t = timers.find((x) => x.id === id)
  if (t) t.cleared = true
}
function fireDelay(delay) {
  const due = timers.filter((t) => !t.cleared && t.delay === delay)
  if (!due.length) return 0
  fakeNow += delay
  for (const t of due) { t.cleared = true; t.fn() }
  return due.length
}
function activeTimers() { return timers.filter((t) => !t.cleared) }
function resetTimers() { timers = []; fakeNow = 1000000 }

function makeHarness(config) {
  const handlers = new Map()
  const guardCalls = []
  const tools = { guard: (g) => { guardCalls.push(g); return () => {} } }
  const ctx = {
    tools,
    get(name) { return name === 'tools' ? tools : undefined },
    on(evt, fn) {
      const a = handlers.get(evt) || []
      a.push(fn)
      handlers.set(evt, a)
      return () => {}
    },
    effect(fn) { fn(); return () => {} },
  }
  apply(ctx, config)
  return { ctx, handlers, guardCalls }
}
function emit(h, evt, payload) { for (const fn of h.get(evt) || []) fn(payload) }

function makeAgent(id) {
  const h = new Map()
  const agentCtx = {
    on(evt, fn) { const a = h.get(evt) || []; a.push(fn); h.set(evt, a); return () => {} },
    effect(fn) { fn(); return () => {} },
  }
  const agent = {
    id, ctx: agentCtx, status: 'running',
    injections: [], cancels: [],
    inject(msg) { this.injections.push(msg) },
    steer(msg) { this.injections.push(msg) },
    followup(msg) { this.injections.push(msg) },
    cancel(cause) { this.cancels.push(cause) },
  }
  return { agent, h }
}
function emitAgent(h, evt, payload) { for (const fn of h.get(evt) || []) fn(payload) }
async function newTurn(h, turn, taskText = '') {
  await emitAgent(h, 'agent/pre-step', {
    turn, step: 0,
    messages: [{ role: 'user', content: [{ type: 'text', text: taskText }] }],
  }, async () => ({ kind: 'enter' }))
}
const msgText = (a, i) => a.injections[i]?.content?.[0]?.text || ''
function relatedTool(agent, text) { return { agent, name: 'write', arguments: { content: text } } }
function searchOnly(agent, text) { return { agent, name: 'web_search', arguments: { query: text } } }

// 1) 关闭：不注册
{
  resetTimers()
  const x = makeHarness({ enabled: false })
  ok('关闭时不注册守卫', x.guardCalls.length === 0)
  ok('关闭时不注册事件', x.handlers.size === 0)
}

// 2) 开启：注册守卫 + 事件
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  ok('开启时注册工具守卫', x.guardCalls.length === 1)
  ok('注册 tools/result', (x.handlers.get('tools/result') || []).length === 1)
  ok('注册 agent/created', (x.handlers.get('agent/created') || []).length === 1)
}

// 3) 新 turn：只布一个 120s 检查点
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s1')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 0)
  const delays = activeTimers().map((t) => t.delay)
  ok('新 turn 只布一个 120s 检查点', delays.length === 1 && delays[0] === 120000, delays.join(','))
}

// 4) 2 分钟没干活：只提醒，不拦工具、不收尾
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s2')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一个东西')
  fireDelay(120000)
  ok('120s 无进展→只提醒', agent.injections.length === 1 && /看门狗/.test(msgText(agent, 0)))
  ok('提醒不是强制收尾', !/强制收尾/.test(msgText(agent, 0)))
  ok('提醒不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
  ok('提醒后继续每 60s 再查', activeTimers().map((t) => t.delay).join(',') === '60000')
  ok('绝不 cancel 会话', agent.cancels.length === 0)
}

// 5) 真在干活：2 分钟→3 分钟→4 分钟逐级续期
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s3')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 大纲'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 正文'))
  fireDelay(120000)
  ok('2 分钟到点→续期 1 分钟', agent.injections.length === 1 && /续期/.test(msgText(agent, 0)), msgText(agent, 0))
  ok('续期后下一次检查在 60s 后', activeTimers().map((t) => t.delay).join(',') === '60000')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 新段落'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 新章节'))
  fireDelay(60000)
  ok('3 分钟到点→再续期 1 分钟', agent.injections.length === 2 && /续期/.test(msgText(agent, 1)))
  ok('续期后仍不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 5b) 续期后这一个周期没有新产出 → 只提醒，不续期
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s3b')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 大纲'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 正文'))
  fireDelay(120000)
  ok('首轮续期成功', /续期/.test(msgText(agent, 0)))
  fireDelay(60000)
  const last = msgText(agent, agent.injections.length - 1)
  ok('无新产出→只提醒而非强制收尾', /看门狗/.test(last) && !/强制收尾/.test(last), last)
  ok('此时仍不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 6) 只搜不产出：2 分钟只提醒，不拦工具
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s4')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我搜一下新能源汽车的价格')
  emit(x.handlers, 'tools/result', searchOnly(agent, '新能源汽车 价格'))
  emit(x.handlers, 'tools/result', searchOnly(agent, '新能源汽车 价格 报价'))
  fireDelay(120000)
  ok('只搜不产出→只提醒', agent.injections.length === 1 && /看门狗/.test(msgText(agent, 0)) && !/强制收尾/.test(msgText(agent, 0)))
  ok('只搜不产出→不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 7) 续期到上限后：只提醒，不强制收尾
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxExtendTimes: 2 })
  const { agent, h } = makeAgent('s5')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '人工智能 文章 写作')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 大纲'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 正文'))
  fireDelay(120000) // 续期 1
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 新段落'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 新正文'))
  fireDelay(60000)  // 续期 2
  const exts = agent.injections.filter((m) => /续期/.test(m.content?.[0]?.text || '')).length
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 新章'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 新节'))
  fireDelay(60000)  // 到上限 → 提醒
  ok('到续期上限后不再续期', agent.injections.filter((m) => /续期/.test(m.content?.[0]?.text || '')).length === exts)
  ok('到上限→只提醒', /看门狗/.test(msgText(agent, agent.injections.length - 1)) && !/强制收尾/.test(msgText(agent, agent.injections.length - 1)))
}

// 8) 关掉相关度判定：只要有实质产出就续期
{
  resetTimers()
  const x = makeHarness({ enabled: true, relevanceEnabled: false })
  const { agent, h } = makeAgent('s6')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '人工智能 文章 写作')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作'))
  fireDelay(120000)
  ok('关闭相关度→有产出即续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 8b) 相关度放宽：长内容里哪怕只命中 1 个任务词，也算在干活→续期
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s6b')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '写一篇关于人工智能的文章')
  const longText = '人工智能' + '，'.repeat(1) + Array.from({ length: 120 }, (_, i) => '这是第' + i + '句普通的叙述文字').join('，')
  emit(x.handlers, 'tools/result', relatedTool(agent, longText))
  emit(x.handlers, 'tools/result', relatedTool(agent, longText))
  fireDelay(120000)
  ok('长内容只命中1个任务词→仍算在干活（续期）', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 8c) 有产出但完全没命中任务词 → 不算相关，只提醒
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s6c')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', relatedTool(agent, '今天天气不错，出去走走看看花草树木'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '明天好像会下雨，记得带伞出门'))
  fireDelay(120000)
  ok('产出与任务不相关→只提醒', /看门狗/.test(msgText(agent, 0)) && !/续期/.test(msgText(agent, 0)) && !/强制收尾/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 8d) 提醒节奏：前两次 60s，之后放慢到 120s
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s6d')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(120000) // 第 1 次提醒
  ok('第1次提醒后 60s 再查', activeTimers().map((t) => t.delay).join(',') === '60000')
  fireDelay(60000)  // 第 2 次提醒
  ok('第2次提醒后放慢到 120s', activeTimers().map((t) => t.delay).join(',') === '120000', activeTimers().map((t) => t.delay).join(','))
}

// 9) 同一工具相同参数连续空转 → 强制收尾 + 拦工具
{
  resetTimers()
  const x = makeHarness({ enabled: true, repeatThreshold: 3 })
  const { agent, h } = makeAgent('s7')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 2, '任务')
  for (let i = 0; i < 3; i++) emit(x.handlers, 'tools/result', { agent, name: 'grep', arguments: { q: 'x' } })
  ok('连续重复→强制收尾', agent.injections.length === 1 && /强制收尾/.test(msgText(agent, 0)))
  ok('连续重复→拦工具', !!x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
  ok('仍未 cancel 会话', agent.cancels.length === 0)
}

// 10) 工具调用超上限 → 强制收尾
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxToolCalls: 2, repeatThreshold: 99 })
  const { agent, h } = makeAgent('s8')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 3, '任务')
  emit(x.handlers, 'tools/result', { agent, name: 'a', arguments: { i: 1 } })
  emit(x.handlers, 'tools/result', { agent, name: 'b', arguments: { i: 2 } })
  ok('工具超上限→强制收尾', agent.injections.length === 1 && /强制收尾/.test(msgText(agent, 0)))
}

// 11) 新 turn 重置：守卫放行、重新布一个 120s 检查点
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s9')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(120000)
  const guard = x.guardCalls[0]
  ok('提醒状态守卫放行', !guard({ agent, name: 'x', arguments: {} }))
  await newTurn(h, 2, '新任务')
  const delays = activeTimers().map((t) => t.delay)
  ok('新 turn 重新布防 120s', delays.length === 1 && delays[0] === 120000, delays.join(','))
}

// 12) turn 结束 / agent 销毁清定时器
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s10')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  emitAgent(h, 'agent/turn-stopping', {})
  ok('turn 结束清空定时器', activeTimers().length === 0)
  await newTurn(h, 2, '任务')
  emit(x.handlers, 'agent/disposed', { agent })
  ok('agent 销毁清空定时器', activeTimers().length === 0)
}

// 13) 任何路径都不调用 agent.cancel
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxExtendTimes: 1 })
  const { agent, h } = makeAgent('s11')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '人工智能 文章')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章'))
  fireDelay(120000)
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章'))
  fireDelay(60000)
  fireDelay(60000)
  ok('全程未 cancel 会话', agent.cancels.length === 0)
}

// 14) 被提醒后用户说"继续"：新的一轮重新计时，且沿用原任务关键词做相关度判断
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s12')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  fireDelay(120000)
  ok('第一轮无进展只提醒', /看门狗/.test(msgText(agent, 0)))
  await newTurn(h, 2, '继续')
  ok('说“继续”后重新计时 120s', activeTimers().map((t) => t.delay).join(',') === '120000')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 新章节'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 大纲'))
  fireDelay(120000)
  ok('“继续”仍按原任务判相关→续期', /续期/.test(msgText(agent, agent.injections.length - 1)))
}

// 15) 等待子任务也算在干活 → 续期，不误伤
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s13')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', { agent, name: 'subagent', arguments: { description: '写文章', prompt: '写一篇关于人工智能的文章' } })
  emit(x.handlers, 'tools/result', { agent, name: 'wait_agent', arguments: { timeout_ms: 60000 } })
  fireDelay(120000)
  ok('等待子任务→算在干活→续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 16) 真实执行环境里用 pwsh（命令行）写文件也算实质产出 → 续期
//（v1.0.7 漏了 pwsh/bash 这类工具名，导致子任务明明在写文件却只收到提醒、0 次续期）
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s14')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '把一篇关于人工智能的文章写到 medium.md，共 6 段')
  const pwsh = (desc, text) => ({ agent, name: 'pwsh', arguments: { description: desc, command: 'Start-Sleep -Seconds 40; Add-Content -Encoding UTF8 C:\\ProgramData\\watchdog_test\\medium.md "' + text + '"' } })
  emit(x.handlers, 'tools/result', pwsh('写第1段', '人工智能 机器学习 医疗 交通 教育 风险 展望 第一段'))
  emit(x.handlers, 'tools/result', pwsh('写第2段', '人工智能 机器学习 第二段 内容'))
  emit(x.handlers, 'tools/result', { agent, name: 'read', arguments: { file_path: 'C:\\ProgramData\\watchdog_test\\medium.md' } })
  fireDelay(120000)
  ok('pwsh 写文件→算实质产出→续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
  emit(x.handlers, 'tools/result', pwsh('写第3段', '人工智能 机器学习 第三段 新内容'))
  emit(x.handlers, 'tools/result', pwsh('写第4段', '人工智能 机器学习 第四段 新内容'))
  fireDelay(60000)
  ok('pwsh 持续产出→继续续期', agent.injections.length === 2 && /续期/.test(msgText(agent, 1)), msgText(agent, 1))
  ok('pwsh 续期路径仍不拦工具、不 cancel', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }) && agent.cancels.length === 0)
}

// 16b) bash 同理
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s15')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', { agent, name: 'bash', arguments: { command: 'cat >> a.md <<EOF\n人工智能 文章\nEOF' } })
  emit(x.handlers, 'tools/result', { agent, name: 'bash', arguments: { command: 'echo 人工智能 >> a.md' } })
  fireDelay(120000)
  ok('bash 写文件→算实质产出→续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 17) 轮询/等待类工具同参数反复调用 → 不算重复，不触发强制收尾
{
  resetTimers()
  const x = makeHarness({ enabled: true, repeatThreshold: 3 })
  const { agent, h } = makeAgent('s16')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '跑个后台任务等结果')
  for (let i = 0; i < 10; i++) {
    emit(x.handlers, 'tools/result', { agent, name: 'job_output', arguments: { job_id: 'abc' } })
  }
  ok('轮询同参数 10 次→不强制收尾', !agent.injections.some((m) => /强制收尾/.test(m.content?.[0]?.text || '')))
  ok('轮询同参数 10 次→不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 17b) 但非轮询工具照旧：同参数连续重复仍要刹车
{
  resetTimers()
  const x = makeHarness({ enabled: true, repeatThreshold: 3 })
  const { agent, h } = makeAgent('s17')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  for (let i = 0; i < 3; i++) {
    emit(x.handlers, 'tools/result', { agent, name: 'grep', arguments: { pattern: 'x' } })
  }
  ok('非轮询工具重复→仍刹车', agent.injections.some((m) => /强制收尾/.test(m.content?.[0]?.text || '')))
}

// 18) 有产出的长任务：工具调用超过 maxToolCalls 也不收尾（放宽到 8 倍）
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxToolCalls: 3, repeatThreshold: 99 })
  const { agent, h } = makeAgent('s18')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '改很多文件')
  for (let i = 0; i < 6; i++) {
    emit(x.handlers, 'tools/result', { agent, name: 'write', arguments: { file_path: 'f' + i + '.md', content: '第' + i + '段' } })
  }
  ok('有产出→超过 maxToolCalls 不刹车', !agent.injections.some((m) => /强制收尾/.test(m.content?.[0]?.text || '')))
}

// 18b) 完全没产出、纯搜索堆量 → 仍按 maxToolCalls 刹车
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxToolCalls: 3, repeatThreshold: 99 })
  const { agent, h } = makeAgent('s19')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '搜一下')
  for (let i = 0; i < 3; i++) {
    emit(x.handlers, 'tools/result', { agent, name: 'web_search', arguments: { queries: ['q' + i] } })
  }
  ok('无产出堆量→按上限刹车', agent.injections.some((m) => /强制收尾/.test(m.content?.[0]?.text || '')))
}

// 19) 续期通知降频：前 3 次逐条说，之后每 3 次说一次
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxExtendTimes: 8 })
  const { agent, h } = makeAgent('s20')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '人工智能 文章 写作')
  const produce = () => {
    emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 新段落'))
    emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 新正文'))
  }
  produce(); fireDelay(120000)   // 第 1 次续期 → 说
  produce(); fireDelay(60000)    // 第 2 次 → 说
  produce(); fireDelay(60000)    // 第 3 次 → 说
  const after3 = agent.injections.length
  produce(); fireDelay(60000)    // 第 4 次 → 不说
  ok('第 4 次续期不刷屏', agent.injections.length === after3)
  produce(); fireDelay(60000)    // 第 5 次 → 不说
  ok('第 5 次续期不刷屏', agent.injections.length === after3)
  produce(); fireDelay(60000)    // 第 6 次 → 说
  ok('第 6 次续期再说一次', agent.injections.length === after3 + 1)
  ok('降频不影响续期本身', activeTimers().map((t) => t.delay).join(',') === '60000')
}

// 20) 等子任务/后台任务期间：续期后 waiting 保留，后续检查点只续期、不误提醒
//（v1.0.10 修复：主会话等子任务时长达数分钟没有新工具事件，旧逻辑会误发"没进展"提醒）
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxExtendTimes: 8 })
  const { agent, h } = makeAgent('s21')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '派两个子任务写文章')
  emit(x.handlers, 'tools/result', { agent, name: 'subagent', arguments: { description: '写文章' } })
  emit(x.handlers, 'tools/result', { agent, name: 'wait_agent', arguments: { timeout_ms: 60000 } })
  fireDelay(120000)  // 第 1 次：waiting → 续期
  ok('等待中→第1次续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
  fireDelay(60000)   // 等待期间无新工具事件
  fireDelay(60000)   // 再一个检查点
  const nudges = agent.injections.filter((m) => /没看到新的实质进展|又过了一分钟/.test(msgText(agent, agent.injections.indexOf(m))))
  ok('等待期间连查多次→都不误提醒', nudges.length === 0, agent.injections.map((m) => m.content?.[0]?.text).join(' | '))
  ok('等待期间不强制收尾', !agent.injections.some((m) => /强制收尾/.test(m.content?.[0]?.text || '')))
  // 子任务结束后出现实质产出 → waiting 结束，恢复正常
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 子任务结果'))
  fireDelay(60000)
  ok('等待结束后有新产出→继续续期', /续期/.test(msgText(agent, agent.injections.length - 1)))
}

// 20b) 从未等待、纯无进展：仍会按节奏提醒（确认修复没有把提醒逻辑整个关掉）
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s22')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(120000)
  ok('无等待无进展→照常提醒', /没看到新的实质进展/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 21) 连续 3 次以上无进展：提醒措辞升级为"可能卡住"，且前面几次不含糊
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s23')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '一直思考不出结果的任务')
  fireDelay(120000)  // 第 1 次提醒
  fireDelay(60000)   // 第 2 次提醒
  fireDelay(120000)  // 第 3 次提醒（nudges>=2 后间隔 120s）
  const texts = agent.injections.map((m) => m.content?.[0]?.text || '')
  ok('第1次提醒不含"卡住"', !/卡住/.test(texts[0] || ''), texts[0])
  ok('第2次提醒不含"卡住"', !/卡住/.test(texts[1] || ''), texts[1])
  ok('第3次提醒明确提示"可能卡住"', /卡住/.test(texts[2] || ''), texts[2])
  ok('卡住提醒仍不强制收尾', !/强制收尾/.test(texts[2] || ''))
  ok('卡住提醒仍不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
  ok('卡住提醒后仍不 cancel', agent.cancels.length === 0)
}

// 21b) 等子任务期间：即使检查点很多次，也不该出现"卡住"字样（v1.0.10 行为不被破坏）
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s24')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '派子任务')
  emit(x.handlers, 'tools/result', { agent, name: 'subagent', arguments: { description: '写' } })
  for (let i = 0; i < 6; i++) fireDelay(60000)
  ok('等待期间不出现"卡住"', !agent.injections.some((m) => /卡住/.test(m.content?.[0]?.text || '')))
}

// 22) 系统提示通道：有 systemPrompt.section 时，提醒只写进 section（轨迹可见），
//     不再 inject 伪用户消息（对话栏不刷气泡）；文本一致。
{
  resetTimers()
  const sections = []
  const handlers = new Map()
  const tools = { guard: () => () => {} }
  const ctx = {
    tools,
    get(name) {
      if (name === 'tools') return tools
      if (name === 'systemPrompt') return { section: (def) => { sections.push(def); return () => {} } }
      return undefined
    },
    on(evt, fn) { const a = handlers.get(evt) || []; a.push(fn); handlers.set(evt, a); return () => {} },
    effect(fn) { fn(); return () => {} },
  }
  apply(ctx, { enabled: true })
  const { agent, h } = makeAgent('s25')
  // 真实宿主里 agent.id 就是 session.id；假 session 用同一 id 验证映射。
  agent.session = { id: 's25' }
  emit(handlers, 'agent/created', { agent })
  await newTurn(h, 1, '一直思考不出结果的任务')
  ok('systemPrompt 通道已注册 section', sections.length === 1 && sections[0].name === 'task-watchdog:notice')
  const readNotice = () => sections[0].text({ session: { id: 's25' } })
  ok('无提醒时 section 文本为空', readNotice() === '')
  fireDelay(120000)  // 第 1 次提醒
  ok('提醒走系统提示通道：不 inject 对话气泡', agent.injections.length === 0)
  ok('提醒写进 section（轨迹可见）', /看门狗/.test(readNotice()), readNotice())
  // 恢复实质产出 → 催促文本撤销
  emit(handlers, 'tools/result', relatedTool(agent, '一直思考不出结果的任务 新产出'))
  ok('恢复产出后撤销催促文本', readNotice() === '', readNotice())
}

// 23) 假忙碌：写/跑类工具参数只有数字、路径在变 → 判定原地打转，不再续期
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s26')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '不停写文件')
  // 四次 write，内容骨架相同、只有序号和路径在变 → produceSig 归一化后一致
  for (let i = 1; i <= 4; i++) {
    emit(x.handlers, 'tools/result', {
      agent, name: 'write',
      arguments: { file_path: 'C:\\data\\chunk_' + i + '.md', content: '第' + i + '段 相同的内容模板 人工智能 写文件' },
    })
  }
  fireDelay(120000)
  const last = msgText(agent, agent.injections.length - 1)
  ok('假忙碌→不再续期而是提醒', /看门狗/.test(last) && !/续期/.test(last), last)
  ok('假忙碌→用原地打转专用措辞', /原地打转|相同/.test(last), last)
  ok('假忙碌→仍不强制收尾、不拦工具、不 cancel', !/强制收尾/.test(last) && !x.guardCalls[0]({ agent, name: 'x', arguments: {} }) && agent.cancels.length === 0)
}

// 23b) 真的每次内容不同 → 仍算推进，照常续期（防止误伤正常任务）
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s27')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '不停写文件')
  const chapters = ['第一章 人工智能 起源 写文件', '第二章 机器学习 发展 写文件', '第三章 深度学习 应用 写文件', '第四章 未来 展望 写文件']
  for (const c of chapters) emit(x.handlers, 'tools/result', { agent, name: 'write', arguments: { content: c } })
  fireDelay(120000)
  ok('每次内容不同→照常续期', /续期/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 24) 自适应超时三档：短 60s / 中等 180s / 长 420s；关闭一律 120s
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s28')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '继续')
  ok('自适应：短任务首次检查 60s', activeTimers().map((t) => t.delay).join(',') === '60000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s28b')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于新能源汽车行业的分析文章，包含市场现状、主要品牌和未来发展三个部分')
  ok('自适应：中等任务首次检查 180s', activeTimers().map((t) => t.delay).join(',') === '180000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s29')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能发展史的长文章，要求分成八个章节，每章至少八百字，并且引用近十年的重要论文和数据，最后还要附上完整的参考文献列表和术语表，以及每一章的摘要')
  ok('自适应：长任务首次检查 420s', activeTimers().map((t) => t.delay).join(',') === '420000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: false })
  const { agent, h } = makeAgent('s30')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '继续')
  ok('自适应关闭：短任务仍 120s（老行为不变）', activeTimers().map((t) => t.delay).join(',') === '120000')
}

// 25) 提醒/续期文本附带本轮已运行时长
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s31')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(120000) // 2 分钟 → 第 1 次提醒
  ok('提醒文本附带已运行时长', /已运行约 2 分钟/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 26) 长任务开局提示列清单，调用清单工具后撤销，短任务不提示
{
  resetTimers()
  const sections = []
  const handlers = new Map()
  const tools = { guard: () => () => {} }
  const ctx = {
    tools,
    get(n) { if (n === 'tools') return tools; if (n === 'systemPrompt') return { section: (d) => { sections.push(d); return () => {} } }; return undefined },
    on(e, f) { const a = handlers.get(e) || []; a.push(f); handlers.set(e, a); return () => {} },
    effect(f) { f(); return () => {} },
  }
  apply(ctx, { enabled: true, adaptiveTimeout: true, hintChecklist: true })
  const { agent, h } = makeAgent('s32')
  agent.session = { id: 's32' }
  emit(handlers, 'agent/created', { agent })
  const read = () => sections[0].text({ session: { id: 's32' } })
  await newTurn(h, 1, '帮我写一篇关于人工智能发展史的长篇分析文章，要求分成八个章节，每章至少八百字，引用近十年的重要学术论文和行业数据，最后附上完整的参考文献列表、术语表和每一章的内容摘要，格式要规范')
  ok('长任务开局有清单提示', /清单/.test(read()), read())
  ok('清单提示不进对话栏（inject 为空）', agent.injections.length === 0)
  emit(handlers, 'tools/result', { agent, name: 'todo_write', arguments: { todos: [] } })
  ok('调用清单工具后提示消失', read() === '', read())
}
{
  resetTimers()
  const sections = []
  const handlers = new Map()
  const tools = { guard: () => () => {} }
  const ctx = {
    tools,
    get(n) { if (n === 'tools') return tools; if (n === 'systemPrompt') return { section: (d) => { sections.push(d); return () => {} } }; return undefined },
    on(e, f) { const a = handlers.get(e) || []; a.push(f); handlers.set(e, a); return () => {} },
    effect(f) { f(); return () => {} },
  }
  apply(ctx, { enabled: true, adaptiveTimeout: true, hintChecklist: true })
  const { agent, h } = makeAgent('s33')
  agent.session = { id: 's33' }
  emit(handlers, 'agent/created', { agent })
  await newTurn(h, 1, '查一下今天天气')
  ok('短任务不提示列清单', sections[0].text({ session: { id: 's33' } }) === '')
}

// 27) 分场景：开发档 短3/中10/长30 分钟；关键词识别 + 项目目录识别 + 手动覆盖
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s34')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '修复登录 bug')  // 含开发词 → dev，短档（≤20字）→ 180s
  ok('开发关键词→短档 180s', activeTimers().map((t) => t.delay).join(',') === '180000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s35')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '重构用户管理模块，把注册、登录、权限校验拆成独立函数并补上单元测试')
  ok('开发关键词→中档 600s', activeTimers().map((t) => t.delay).join(',') === '600000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true, scene: 'dev' })
  const { agent, h } = makeAgent('s36')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '查一下今天天气')  // 手动强制 dev，短档 → 180s
  ok('手动 dev 覆盖→短档 180s', activeTimers().map((t) => t.delay).join(',') === '180000', activeTimers().map((t) => t.delay).join(','))
}
{
  resetTimers()
  const x = makeHarness({ enabled: true, adaptiveTimeout: true, scene: 'daily' })
  const { agent, h } = makeAgent('s37')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '修复登录 bug 和数据库接口')  // 手动强制 daily，短档 → 60s
  ok('手动 daily 覆盖→短档 60s', activeTimers().map((t) => t.delay).join(',') === '60000', activeTimers().map((t) => t.delay).join(','))
}

// 28) 项目目录识别：cwd 下有 package.json → dev 场景（短档 180s）
{
  resetTimers()
  const os = await import('node:os')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-scene-'))
  fs.writeFileSync(path.join(tmp, 'package.json'), '{}')
  const handlers = new Map()
  const tools = { guard: () => () => {} }
  const wd = { get: () => tmp }
  const ctx = {
    tools,
    get(n) { if (n === 'tools') return tools; if (n === 'workingDirectory') return wd; return undefined },
    on(e, f) { const a = handlers.get(e) || []; a.push(f); handlers.set(e, a); return () => {} },
    effect(f) { f(); return () => {} },
  }
  apply(ctx, { enabled: true, adaptiveTimeout: true })
  const { agent, h } = makeAgent('s38')
  agent.session = {}
  emit(handlers, 'agent/created', { agent })
  await newTurn(h, 1, '查一下今天天气')  // 无开发词，但 cwd 是项目 → dev，短档 180s
  ok('项目目录→dev 场景→短档 180s', activeTimers().map((t) => t.delay).join(',') === '180000', activeTimers().map((t) => t.delay).join(','))
  fs.rmSync(tmp, { recursive: true, force: true })
}

globalThis.setTimeout = realSetTimeout
globalThis.clearTimeout = realClearTimeout
Date.now = realDateNow

for (const line of results) console.log(line)
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
