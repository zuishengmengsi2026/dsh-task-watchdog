// 任务看门狗自测：假 ctx / agent / 可控定时器，验证"相关度放宽 + 双线刹车"。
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
function resetTimers() { timers = [] }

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
// 相关工具：参数里含任务词；产出型工具名（write/edit/terminal）算实质产出。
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

// 3) 新 turn：布防预期线120s + 兜底线480s，催办定时器一次排 3 个
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s1')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 0)
  const delays = activeTimers().map((t) => t.delay).sort((a, b) => a - b)
  ok('新 turn 布防：120s催办+210s+300s+480s硬线', delays.join(',') === '120000,210000,300000,480000', delays.join(','))
}

// 4) 预期线不强相关：正常催办、不拦工具
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s2')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一个完全不同的东西')
  fireDelay(120000)
  ok('不强相关→预期线正常催办', agent.injections.length === 1 && /如果这件事基本做完/.test(msgText(agent, 0)))
  ok('催办不是强制收尾', !/强制收尾/.test(msgText(agent, 0)))
  ok('催办不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 5) 强相关 + 有产出：预期线放宽，不催、改为"已放宽"通知
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s3')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  // 两次带参数的产出型工具，参数命中任务词
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 写作 大纲'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章 正文 段落'))
  fireDelay(120000)
  ok('强相关有产出→放宽而不催', agent.injections.length === 1 && /放宽/.test(msgText(agent, 0)), msgText(agent, 0))
  ok('放宽通知不是收尾要求', !/请现在收尾/.test(msgText(agent, 0)))
  ok('放宽后仍不拦工具', !x.guardCalls[0]({ agent, name: 'x', arguments: {} }))
}

// 6) 相关但只有搜索、无产出：不放宽，照常催
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s4')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我搜一下新能源汽车的价格')
  emit(x.handlers, 'tools/result', searchOnly(agent, '新能源汽车 价格'))
  emit(x.handlers, 'tools/result', searchOnly(agent, '新能源汽车 价格 报价'))
  fireDelay(120000)
  ok('只搜不产出→不放宽、照常催', agent.injections.length === 1 && !/放宽/.test(msgText(agent, 0)), msgText(agent, 0))
}

// 7) 关掉相关度开关：即使强相关也不放宽
{
  resetTimers()
  const x = makeHarness({ enabled: true, relevanceEnabled: false })
  const { agent, h } = makeAgent('s5')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '帮我写一篇关于人工智能的文章')
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 文章'))
  emit(x.handlers, 'tools/result', relatedTool(agent, '人工智能 段落'))
  fireDelay(120000)
  ok('关闭相关度→不强相关放宽', agent.injections.length === 1 && !/放宽/.test(msgText(agent, 0)))
}

// 8) 兜底线：强制收尾 + 拦工具 + 掐断（放宽不影响兜底线）
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s6')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(480000)
  ok('兜底线注入强制收尾', agent.injections.length === 1 && /强制收尾/.test(msgText(agent, 0)))
  ok('兜底线拦工具', !!x.guardCalls[0]({ agent, name: 'bash', arguments: {} }))
  ok('宽限后掐断', fireDelay(45000) === 1 && agent.cancels.length === 1 && agent.cancels[0].kind === 'user')
}

// 9) 同一工具相同参数连续空转 → 提前刹车
{
  resetTimers()
  const x = makeHarness({ enabled: true, repeatThreshold: 3 })
  const { agent, h } = makeAgent('s7')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 2, '任务')
  for (let i = 0; i < 3; i++) emit(x.handlers, 'tools/result', { agent, name: 'grep', arguments: { q: 'x' } })
  ok('连续重复立即刹车', agent.injections.length === 1 && /强制收尾/.test(msgText(agent, 0)))
}

// 10) 工具超上限 → 刹车
{
  resetTimers()
  const x = makeHarness({ enabled: true, maxToolCalls: 2, repeatThreshold: 99 })
  const { agent, h } = makeAgent('s8')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 3, '任务')
  emit(x.handlers, 'tools/result', { agent, name: 'a', arguments: { i: 1 } })
  emit(x.handlers, 'tools/result', { agent, name: 'b', arguments: { i: 2 } })
  ok('工具超上限刹车', agent.injections.length === 1)
}

// 11) 新 turn 重置所有状态：守卫放行、重新布防、相关样本清零
{
  resetTimers()
  const x = makeHarness({ enabled: true })
  const { agent, h } = makeAgent('s9')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(480000) // 刹车
  const guard = x.guardCalls[0]
  ok('刹车中守卫拒绝', !!guard({ agent, name: 'x', arguments: {} }))
  await newTurn(h, 2, '新任务')
  ok('新 turn 守卫放行', !guard({ agent, name: 'x', arguments: {} }))
  const delays = activeTimers().map((t) => t.delay).sort((a, b) => a - b)
  ok('新 turn 重新布防', delays.join(',') === '120000,210000,300000,480000', delays.join(','))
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

// 13) 兜底线配反自动纠正
{
  resetTimers()
  const x = makeHarness({ enabled: true, softLimitSeconds: 300, hardLimitSeconds: 100 })
  const { agent, h } = makeAgent('s11')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  const delays = activeTimers().map((t) => t.delay).sort((a, b) => a - b)
  ok('兜底线自动晚于预期线', delays.length === 4 && delays[0] === 300000 && delays[3] === 360000, delays.join(','))
  ok('预期线300s早于兜底360s', delays[3] > delays[0])
}

// 14) 关掉强制掐断
{
  resetTimers()
  const x = makeHarness({ enabled: true, hardStop: false })
  const { agent, h } = makeAgent('s12')
  emit(x.handlers, 'agent/created', { agent })
  await newTurn(h, 1, '任务')
  fireDelay(480000)
  fireDelay(45000)
  ok('关闭强制掐断后不 cancel', agent.cancels.length === 0)
}

globalThis.setTimeout = realSetTimeout
globalThis.clearTimeout = realClearTimeout
Date.now = realDateNow

for (const line of results) console.log(line)
const failed = results.filter((r) => r.startsWith('FAIL')).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
