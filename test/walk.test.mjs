// 走查状态机单测：假 ctx + 假流注入，覆盖 PLAN §5 第 2 组全部场景。
// 通过 apply(ctx, config) 注册真实监听器后驱动，不直接调内部函数。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, MARK } from '../lib/index.js'

// ── 假件 ──────────────────────────────────────────────
async function* streamOf(chunks) {
  for (const c of chunks) yield c
}

function makeCtx(streamFactories, modelInfo) {
  const listeners = { 'llm/stream': [], 'agent/pre-step': [] }
  const logs = []
  const dispatched = []
  const selections = []
  const queue = [...streamFactories]
  const ctx = {
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
    },
    llm: {
      stream(options) {
        dispatched.push(options)
        const factory = queue.shift()
        if (!factory) throw new Error('no more scripted streams')
        return factory(options)
      },
      resolveModelInfo: async () => modelInfo ?? { reasoning: { efforts: [{ id: 'high' }] }, defaultMaxTokens: 8000 },
    },
    on(event, fn) { listeners[event].push(fn) },
    get(name) {
      if (name === 'agents') return { get: () => ({ model: { select: (sel) => selections.push(sel) } }) }
      return undefined
    },
    __dispatched: dispatched,
    __logs: logs,
    __listeners: listeners,
    __selections: selections,
  }
  return ctx
}

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function convOptions(over = {}) {
  return { provider: 'main', model: 'm1', sessionId: 's1', toolHistory: [], ...over }
}

const usage = n => ({ type: 'usage', usage: { input: n } })
const blockStart = i => ({ type: 'block-start', index: i })
const textDelta = t => ({ type: 'text-delta', text: t })
const errFinish = (code, message) => ({ type: 'finish', reason: { kind: 'error', failure: { code, message } } })
const stopFinish = () => ({ type: 'finish', reason: { kind: 'stop' } })

async function firePreStep(ctx, sessionId = 's1') {
  return ctx.__listeners['agent/pre-step'][0](
    { agent: { session: { id: sessionId } }, signal: { aborted: false } },
    async () => ({ kind: 'accept', messages: [] }),
  )
}

// ── 1. 硬伤无内容 → 切换 → 备用成功 + 播报 ──────────────
test('硬伤切换：chunk 完整转发 + 播报入队 + 日志', async () => {
  const ctx = makeCtx([() => streamOf([usage(9), stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'quota exceeded')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [usage(9), stopFinish()])
  assert.equal(ctx.__dispatched.length, 1)
  assert.equal(ctx.__dispatched[0].provider, 'fb')               // B3：换路由本体
  assert.equal(ctx.__dispatched[0].model, 'm2')
  assert.equal(ctx.__dispatched[0][MARK], true)                  // 重入标记
  // 播报
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 1)
  const notice = decision.messages[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'model-fallback-mini')
  assert.equal(notice.source.form, 'notice')
  assert.equal(typeof notice.id, 'string')
  assert.match(notice.source.summary, /正在切 fb\/m2/)
  assert.ok(notice.source.summary.length <= 120)
  // 注入后即删：第二次 pre-step 不再追加
  const again = await firePreStep(ctx)
  assert.equal(again.messages.length, 0)
  // 日志
  assert.ok(ctx.__logs.some(l => l.level === 'info' && String(l.args[0]).includes('fallback switch')))
})

// ── 2. B2 回归：[主,A,B] 主挂→A、A挂→B，不重试 A ──────────
test('tried 集合：A 挂后选 B，不重试 A', async () => {
  const ctx = makeCtx([
    () => streamOf([errFinish('SERVER', '5xx')]),                // A 跳
    () => streamOf([stopFinish()]),                              // B 跳
  ])
  apply(ctx, { fallbacks: [{ provider: 'A', model: 'm' }, { provider: 'B', model: 'm' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])
  assert.equal(ctx.__dispatched.length, 2)
  assert.equal(ctx.__dispatched[0].provider, 'A')
  assert.equal(ctx.__dispatched[1].provider, 'B')
})

// ── 3. B3 回归：冻结源对象不抛 + 派发的 options 已换路由 ────
test('冻结 options：adaptOptions 先复制，换跳正常', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const options = Object.freeze(convOptions())
  const upstream = streamOf([errFinish('AUTH', '401')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](options, () => upstream))
  assert.deepEqual(chunks, [stopFinish()])
  assert.equal(ctx.__dispatched[0].provider, 'fb')
})

// ── 4. 软故障不切 ────────────────────────────────────
test('软故障：不切，error 原样下发，宿主接管', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('TIMEOUT', 'timeout')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [errFinish('TIMEOUT', 'timeout')])
  assert.equal(ctx.__dispatched.length, 0)
})

// ── 5. S1：内容已出（含 block-start）后硬伤 → 不切 ───────
test('内容已出后硬伤：不切', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([blockStart(0), textDelta('半截'), errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [blockStart(0), textDelta('半截'), errFinish('QUOTA', 'x')])
  assert.equal(ctx.__dispatched.length, 0)
})

test('S1：只发过 block-start 也置 committed（第二个 block-start 是 no-op）', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([blockStart(0), errFinish('SERVER', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [blockStart(0), errFinish('SERVER', 'x')])
  assert.equal(ctx.__dispatched.length, 0)
})

// ── 6. 全挂 → 最后一个 error chunk 下发 ────────────────
test('所有备用都挂：最后一个失败以 error chunk 下发', async () => {
  const ctx = makeCtx([() => streamOf([errFinish('SERVER', 'A 也挂')])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].type, 'finish')
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, 'SERVER')          // 最后一个失败的码
})

// ── 7. 重入守护 ─────────────────────────────────────
test('重入守护：带 MARK 的 options 直通', async () => {
  const ctx = makeCtx([])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const options = { ...convOptions(), [MARK]: true }
  const upstream = streamOf([stopFinish()])
  const returned = ctx.__listeners['llm/stream'][0](options, () => upstream)
  assert.equal(returned, upstream)                               // 原样返回 next() 的流
})

// ── 8. usage 语义：失败跳 usage 随跳丢弃 ──────────────
test('usage：失败跳的 usage 丢弃，最终只有备用跳的', async () => {
  const ctx = makeCtx([() => streamOf([usage(2), stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([usage(1), errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [usage(2), stopFinish()])             // usage(1) 已丢弃
})

// ── 9. abort 直通 ───────────────────────────────────
test('abort：finish(aborted) 直通，前置 usage 先 flush', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const aborted = { type: 'finish', reason: { kind: 'aborted' } }
  const upstream = streamOf([usage(1), aborted])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [usage(1), aborted])
  assert.equal(ctx.__dispatched.length, 0)
})

// ── 10. S4：换跳前 signal 已 abort → 发 aborted finish，不白打 ──
test('S4：硬伤但用户已停止 → aborted finish，不换跳', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ signal: { aborted: true } }), () => upstream))
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'aborted')
  assert.equal(ctx.__dispatched.length, 0)
})

// ── 11. 中间件 throw（非 LLM 形状）→ 原样上抛 ─────────
test('中间件 throw：无码 Error 原样上抛，不换跳', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  async function* boom() { throw new Error('checkpoint flush failed') }
  await assert.rejects(
    collect(ctx.__listeners['llm/stream'][0](convOptions(), () => boom())),
    /checkpoint flush failed/,
  )
  assert.equal(ctx.__dispatched.length, 0)
})

test('软码 shaped throw：原样上抛，不换跳', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  async function* boom() { throw { code: 'TRANSPORT', message: 'socket hang up' } }
  await assert.rejects(
    collect(ctx.__listeners['llm/stream'][0](convOptions(), () => boom())),
    err => err.code === 'TRANSPORT' && err.message === 'socket hang up',   // throw 的是普通对象，用谓词
  )
  assert.equal(ctx.__dispatched.length, 0)
})

// ── 12. repair：chunk 形态 ──────────────────────────
test('repair（chunk 形态）：剥 reasoningEffort 重打，yield 重打流的完整 chunk', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('UNSUPPORTED_REASONING_EFFORT', 'not supported')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ reasoningEffort: 'high' }), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])                       // B1：重打后必须消费到新流
  assert.equal(ctx.__dispatched.length, 1)
  assert.equal(ctx.__dispatched[0].provider, 'main')             // repair 不换路由
  assert.equal(ctx.__dispatched[0].reasoningEffort, undefined)   // 已剥
  assert.equal(ctx.__dispatched[0][MARK], true)
})

// ── 13. repair：throw 形态 ──────────────────────────
test('repair（throw 形态）：同样进 repair 分支', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  async function* boom() { throw { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'x' } }
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ reasoningEffort: 'high' }), () => boom()))
  assert.deepEqual(chunks, [stopFinish()])
  assert.equal(ctx.__dispatched.length, 1)
  assert.equal(ctx.__dispatched[0].reasoningEffort, undefined)
})

// ── 14. repair 至多 1 次；修复后再硬挂 → 换跳 ─────────
test('repair 后再硬挂：换跳（台账已挡第二次 repair）', async () => {
  const ctx = makeCtx([
    () => streamOf([errFinish('SERVER', 'still dead')]),               // 修复重打仍失败（硬码）
    () => streamOf([stopFinish()]),                                     // 换跳后成功
  ])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('UNSUPPORTED_REASONING_EFFORT', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ reasoningEffort: 'high' }), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])
  assert.equal(ctx.__dispatched.length, 2)
  assert.equal(ctx.__dispatched[0].provider, 'main')               // repair 重打（同路由）
  assert.equal(ctx.__dispatched[1].provider, 'fb')                 // 然后换跳
})

test('repair 台账：第二次同类失败不再 repair（软码 → error chunk 下发，宿主接管）', async () => {
  const ctx = makeCtx([() => streamOf([errFinish('UNSUPPORTED_REASONING_EFFORT', 'again')])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  async function* head() {
    yield errFinish('UNSUPPORTED_REASONING_EFFORT', 'x')           // 第一次 → repair
  }
  // 重打流仍返回同类失败：台账已挡 ⇒ 不再 repair；它不在硬集 ⇒ 软 ⇒ 原样下发，宿主接管
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ reasoningEffort: 'high' }), () => head()))
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.failure.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.equal(chunks[0].reason.failure.message, 'again')
  assert.equal(ctx.__dispatched.length, 1)                        // 只有 repair 重打，无换跳
})

// ── 15. S2：备用跳 finish 的 replayState 被丢弃 ──────
test('S2：备用跳 replayState 丢弃，主跳保留', async () => {
  const ctx = makeCtx([() => streamOf([{ type: 'finish', reason: { kind: 'stop' }, replayState: { a: 1 } }])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.equal(chunks.length, 1)
  // 备用跳：replayState 必须「删键」而非置 undefined（否则 snapshotJsonValue 判不可序列化 ⇒ 内核抛 TypeError）
  assert.ok(!('replayState' in chunks[0]), 'stripped chunk must not carry a replayState key')
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(chunks[0]))), JSON.stringify(chunks[0]))  // 无损 JSON 往返
})

test('S2：主跳（未换跳）finish 的 replayState 保留', async () => {
  const ctx = makeCtx([])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([{ type: 'finish', reason: { kind: 'stop' }, replayState: { a: 1 } }])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks[0].replayState, { a: 1 })
})

// ── 16. heads 过滤 ──────────────────────────────────
test('heads 过滤：不命中直通，命中接管', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }], heads: [{ provider: 'main', model: 'm1' }] })
  // 命中
  const upstream1 = streamOf([errFinish('QUOTA', 'x')])
  const chunks1 = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream1))
  assert.deepEqual(chunks1, [stopFinish()])
  // 不命中
  const upstream2 = streamOf([errFinish('QUOTA', 'x')])
  const chunks2 = await collect(ctx.__listeners['llm/stream'][0](convOptions({ provider: 'other', model: 'x' }), () => upstream2))
  assert.deepEqual(chunks2, [errFinish('QUOTA', 'x')])
  assert.equal(ctx.__dispatched.length, 1)
})

// ── 17. P10/B2：辅助调用与旁路调用切换但不播报 ─────────
test('P10：purpose 辅助调用切换只记日志不记播报', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ purpose: 'session-title' }), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])                        // 切换照常发生
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 0)                       // 但不播报
})

test('B2：drawai 形态（有 system）切换但不播报', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ system: '你是绘图规划器' }), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 0)
})

test('B2：无 toolHistory 的会话调用不播报', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions({ toolHistory: undefined }), () => upstream))
  assert.deepEqual(chunks, [stopFinish()])
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 0)
})

// ── 18. pre-step 直通分支 ───────────────────────────
test('pre-step：reject 决策直通，播报保留待下次', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'x')])
  await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  const rejectDecision = await ctx.__listeners['agent/pre-step'][0](
    { agent: { session: { id: 's1' } }, signal: { aborted: false } },
    async () => ({ kind: 'reject', reason: 'x' }),
  )
  assert.equal(rejectDecision.kind, 'reject')
  // 下一次 accept 决策仍能拿到播报
  const ok = await firePreStep(ctx)
  assert.equal(ok.messages.length, 1)
})

// ── 19. 防御：流无终止 finish 即结束 ─────────────────
test('防御：流提前结束（无 finish）→ 正常返回，不换跳', async () => {
  const ctx = makeCtx([() => streamOf([stopFinish()])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([textDelta('半截无终止')])
  const chunks = await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(chunks, [textDelta('半截无终止')])
  assert.equal(ctx.__dispatched.length, 0)
})
// ── 换跳同步会话选择（UI 选择器翻到兜底模型）──────
test('硬伤换跳：agent.model.select 被调用为兜底路由', async () => {
  const ctx = makeCtx([() => streamOf([textDelta('ok')])])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('QUOTA', 'quota exceeded')])
  await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.deepEqual(ctx.__selections, [{ provider: 'fb', model: 'm2' }])
})

test('软故障不换跳：不调用 select', async () => {
  const ctx = makeCtx([])
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const upstream = streamOf([errFinish('TIMEOUT', 'slow')])
  await collect(ctx.__listeners['llm/stream'][0](convOptions(), () => upstream))
  assert.equal(ctx.__selections.length, 0)
})
