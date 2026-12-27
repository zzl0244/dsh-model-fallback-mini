// 单测：agent/request-finish 瀑布（v0.2.3，DSH 0.4.0）+ agent/request 方言剥离 + pre-step 播报。
// 通过 apply(ctx, config) 注册真实监听器后驱动，不直接调内部函数。
// 瀑布语义：监听器返回 {kind:'retry'} = 接管；调 next() = 放行；默认 undefined = 终止。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, busyPolicy } from '../lib/index.js'

// 忙退避延迟置 0：单测不真等 2s/4s/8s。
busyPolicy.delaysMs = [0, 0, 0]

// ── 假件 ──────────────────────────────────────────────
function makeCtx(modelInfo) {
  const listeners = { 'agent/request-finish': [], 'agent/request': [], 'agent/pre-step': [] }
  const logs = []
  const selections = []
  const ctx = {
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
    },
    llm: {
      resolveModelInfo: async () => modelInfo ?? { reasoning: { efforts: [{ id: 'high' }] }, defaultMaxTokens: 8000 },
    },
    on(event, fn) { listeners[event].push(fn) },
    get(name) {
      if (name === 'agents') return { get: () => ({ model: { select: (sel) => selections.push(sel) } }) }
      return undefined
    },
    __logs: logs,
    __listeners: listeners,
    __selections: selections,
  }
  return ctx
}

const hard = (code = 'QUOTA', message = 'quota exceeded') => ({ code, message })

// 驱动 agent/request-finish 瀑布；next 记录是否被放行。
// kind 缺省按 aborted 推导（true→aborted，否则 error）；成功尝试传 kind:'stop'。
async function fireFinish(ctx, { provider = 'main', failure, turn = 1, step = 1, sessionId = 's1', aborted = false, kind } = {}) {
  let delegated = false
  const reason = { kind: kind ?? (aborted ? 'aborted' : 'error'), failure }
  const action = await ctx.__listeners['agent/request-finish'][0](
    { agent: { session: { id: sessionId } }, turn, step, config: { provider, model: 'm' }, reason, signal: { aborted } },
    async () => { delegated = true; return undefined },
  )
  return { action, delegated }
}

// 驱动 agent/request 瀑布；next 返回脚本 config。
async function fireRequest(ctx, config, { turn = 1, step = 1, sessionId = 's1' } = {}) {
  return ctx.__listeners['agent/request'][0](
    { agent: { session: { id: sessionId } }, turn, step, signal: { aborted: false } },
    async () => config,
  )
}

async function firePreStep(ctx, sessionId = 's1', selection = undefined) {
  // payload 带 modelSelection（loop preStep 的真实形状：selection 随 payload 下发，不在 decision 里）
  return ctx.__listeners['agent/pre-step'][0](
    { agent: { session: { id: sessionId } }, signal: { aborted: false }, ...(selection === undefined ? {} : { modelSelection: selection }) },
    async () => ({ kind: 'accept', messages: [] }),
  )
}

// ── 0. v0.2.3：成功尝试也会触发 request-finish，必须放行 ──────────
test('成功尝试（reason.kind=stop）：next() 放行，不切不播报', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action, delegated } = await fireFinish(ctx, { kind: 'stop' })
  assert.equal(action, undefined)
  assert.equal(delegated, true)
  assert.equal(ctx.__selections.length, 0)
  assert.equal(ctx.__logs.some(l => String(l.args[0]).includes('fallback switch')), false)
})

// ── 1. 硬伤 → {kind:'retry'} + 同步选择 + 播报 + 日志 ──────────────
test('硬伤：接管重试 + 选择翻兜底 + 播报入队 + 日志', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action, delegated } = await fireFinish(ctx, { failure: hard() })
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(delegated, false)
  assert.deepEqual(ctx.__selections, [{ provider: 'fb', model: 'm2' }])
  assert.ok(ctx.__logs.some(l => l.level === 'info' && String(l.args[0]).includes('fallback switch')))
  // 播报
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 1)
  const notice = decision.messages[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'model-fallback-mini')
  assert.equal(notice.source.form, 'notice')
  assert.equal(typeof notice.id, 'string')
  assert.match(notice.source.summary, /切 fb\/m2/)
  assert.ok(notice.source.summary.length <= 120)
  // 注入后即删：第二次 pre-step 不再追加
  const again = await firePreStep(ctx)
  assert.equal(again.messages.length, 0)
})

// ── 2. B2 回归：[主,A,B] 主挂→A、A挂→B，不重试 A；全挂放行 ──────────
test('tried 集合：A 挂后选 B，不重试 A；全挂 next() 终止', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'A', model: 'm' }, { provider: 'B', model: 'm' }] })
  const r1 = await fireFinish(ctx, { failure: hard('QUOTA', 'x') })
  assert.deepEqual(r1.action, { kind: 'retry' })
  assert.deepEqual(ctx.__selections.at(-1), { provider: 'A', model: 'm' })
  // A 挂（同 step 再失败，provider=A）→ 选 B
  const r2 = await fireFinish(ctx, { provider: 'A', failure: hard('SERVER', 'A 挂') })
  assert.deepEqual(r2.action, { kind: 'retry' })
  assert.deepEqual(ctx.__selections.at(-1), { provider: 'B', model: 'm' })
  // B 挂 → 全试完，放行（失败终止）
  const r3 = await fireFinish(ctx, { provider: 'B', failure: hard('SERVER', 'B 挂') })
  assert.equal(r3.action, undefined)
  assert.equal(r3.delegated, true)
})

// ── 3. 软故障 → next()，不切 ────────────────────────────────────
test('软故障：放行宿主，不切不播报', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action, delegated } = await fireFinish(ctx, { failure: hard('TIMEOUT', 'slow') })
  assert.equal(action, undefined)
  assert.equal(delegated, true)
  assert.equal(ctx.__selections.length, 0)
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 0)
})

// ── 4. abort → 放行不白打 ────────────────────────────────────────
test('abort：硬伤但用户已停止 → 放行，不切', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action, delegated } = await fireFinish(ctx, { failure: hard(), aborted: true })
  assert.equal(action, undefined)
  assert.equal(delegated, true)
  assert.equal(ctx.__selections.length, 0)
})

// ── 5. 步骤隔离：不同 step 各自独立 tried ─────────────────────────
test('tried 按 session|turn|step 隔离：新 step 重新从主路由开始', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const r1 = await fireFinish(ctx, { failure: hard(), step: 1 })
  assert.deepEqual(r1.action, { kind: 'retry' })
  // step 2 再次硬伤：fb 在 step 1 已试过，但 step 2 是独立键 → 仍可切 fb
  const r2 = await fireFinish(ctx, { failure: hard(), step: 2 })
  assert.deepEqual(r2.action, { kind: 'retry' })
  assert.equal(ctx.__selections.length, 2)
})

// ── 6. heads 过滤（v0.2.0 只按 provider）──────────────────────────
test('heads：provider 命中接管，不命中放行', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }], heads: [{ provider: 'main', model: 'm1' }] })
  const r1 = await fireFinish(ctx, { failure: hard() })
  assert.deepEqual(r1.action, { kind: 'retry' })
  const r2 = await fireFinish(ctx, { provider: 'other', failure: hard() })
  assert.equal(r2.action, undefined)
  assert.equal(r2.delegated, true)
})

// ── 7. 方言主动剥：兜底路由上剥不支持 effort / 超限 maxTokens ──────
test('agent/request：兜底路由剥不支持的 reasoningEffort 与超限 maxTokens', async () => {
  const ctx = makeCtx({ reasoning: { efforts: [{ id: 'low' }] }, defaultMaxTokens: 4000 })
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const out = await fireRequest(ctx, { provider: 'fb', model: 'm2', reasoningEffort: 'high', maxTokens: 9000 })
  assert.equal(out.reasoningEffort, undefined)
  assert.equal(out.maxTokens, undefined)
})

test('agent/request：主路由（非兜底、无台账）不动', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const cfg = { provider: 'main', model: 'm1', reasoningEffort: 'high', maxTokens: 9000 }
  const out = await fireRequest(ctx, cfg)
  assert.equal(out, cfg)
})

// ── 8. reactive repair：UNSUPPORTED_REASONING_EFFORT → retry + 台账剥 ──
test('reactive repair：effort 不支持 → {kind:retry}，重试请求已剥；同字段不再修', async () => {
  const ctx = makeCtx({ reasoning: { efforts: [] }, defaultMaxTokens: 8000 })
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const r1 = await fireFinish(ctx, { failure: hard('UNSUPPORTED_REASONING_EFFORT', 'not supported') })
  assert.deepEqual(r1.action, { kind: 'retry' })
  assert.ok(ctx.__logs.some(l => String(l.args[0]).includes('fallback repair')))
  // 重试请求到达 agent/request：台账在场 → 无条件剥 effort
  const out = await fireRequest(ctx, { provider: 'main', model: 'm1', reasoningEffort: 'high' })
  assert.equal(out.reasoningEffort, undefined)
  // 同 step 再次同类失败：台账挡第二次 repair → 它不在硬集 ⇒ 软 ⇒ 放行
  const r2 = await fireFinish(ctx, { failure: hard('UNSUPPORTED_REASONING_EFFORT', 'again') })
  assert.equal(r2.action, undefined)
  assert.equal(r2.delegated, true)
})

// ── 9. reactive repair：max_tokens 拒绝（INVALID_REQUEST + 文案）──────
test('reactive repair：max_tokens 拒绝 → retry + 重试请求剥 maxTokens', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const r = await fireFinish(ctx, { failure: hard('INVALID_REQUEST', 'max_tokens is invalid: too large') })
  assert.deepEqual(r.action, { kind: 'retry' })
  const out = await fireRequest(ctx, { provider: 'main', model: 'm1', maxTokens: 99999 })
  assert.equal(out.maxTokens, undefined)
})

test('reactive repair 判据：INVALID_REQUEST 无 max_tokens 文案 → 不修', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action, delegated } = await fireFinish(ctx, { failure: hard('INVALID_REQUEST', 'bad image') })
  assert.equal(action, undefined)
  assert.equal(delegated, true)
})

// ── 10. 播报与 pre-step 直通分支 ─────────────────────────────────
test('pre-step：reject 决策直通，播报保留待下次', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  await fireFinish(ctx, { failure: hard() })
  const rejectDecision = await ctx.__listeners['agent/pre-step'][0](
    { agent: { session: { id: 's1' } }, signal: { aborted: false } },
    async () => ({ kind: 'reject', reason: 'x' }),
  )
  assert.equal(rejectDecision.kind, 'reject')
  const ok = await firePreStep(ctx)
  assert.equal(ok.messages.length, 1)
})

// ── 11. 额度词表仍生效（文案证据优先于码）──────────────────────────
test('额度词表：软码但命中「余额不足」→ 按硬伤切', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const { action } = await fireFinish(ctx, { failure: hard('INVALID_REQUEST', '账户 余额不足') })
  assert.deepEqual(action, { kind: 'retry' })
})

// ── 12. v0.2.1 忙词退避：先原路由重试，次数用完才切兜底 ─────────────
test('忙词：前 3 次原路由退避重试（不切兜底），第 4 次才切', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const busy = hard('SERVER', '模型服务当前繁忙')
  // 第 1~3 次（同 step）：忙退避 → {kind:'retry'}，不动会话选择
  for (let i = 1; i <= 3; i++) {
    const r = await fireFinish(ctx, { failure: busy, step: 1 })
    assert.deepEqual(r.action, { kind: 'retry' }, `第 ${i} 次应忙退避`)
    assert.equal(ctx.__selections.length, 0)
  }
  assert.ok(ctx.__logs.filter(l => String(l.args[0]).includes('fallback busy retry')).length === 3)
  // 同 step 第 4 次：次数用完 → 硬伤切兜底
  const r4 = await fireFinish(ctx, { failure: busy, step: 1 })
  assert.deepEqual(r4.action, { kind: 'retry' })
  assert.deepEqual(ctx.__selections, [{ provider: 'fb', model: 'm2' }])
})

test('忙词：次数用完且码为软 → 放行宿主（不切）', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const busySoft = hard('TIMEOUT', 'service busy, try again later')
  for (let i = 1; i <= 3; i++) await fireFinish(ctx, { failure: busySoft, step: 1 })
  const r = await fireFinish(ctx, { failure: busySoft, step: 1 })
  assert.equal(r.action, undefined)                                // TIMEOUT 软码 + 忙次数用完 → next()
  assert.equal(r.delegated, true)
  assert.equal(ctx.__selections.length, 0)
})

test('忙词：台账按 step 隔离，新 step 重新有 3 次退避', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const busy = hard('SERVER', '模型服务当前繁忙')
  await fireFinish(ctx, { failure: busy, step: 1 })
  await fireFinish(ctx, { failure: busy, step: 1 })
  await fireFinish(ctx, { failure: busy, step: 1 })
  // step 1 用完；step 2 独立计数 → 仍退避不切
  const r = await fireFinish(ctx, { failure: busy, step: 2 })
  assert.deepEqual(r.action, { kind: 'retry' })
  assert.equal(ctx.__selections.length, 0)
})

// ── 13. v0.2.2：本步 selection 原地改写（loop 冻结 decision.selection，selectSession 只管下一步）──
test('换跳原地改写本步 selection：重试真打兜底路由', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  const sel = { provider: 'main', model: 'm1', reasoningEffort: 'high' }
  await firePreStep(ctx, 's1', sel)                                // pre-step 捕获引用
  await fireFinish(ctx, { failure: hard(), step: 1 })               // 硬伤换跳
  assert.equal(sel.provider, 'fb')                                 // 原地改写生效
  assert.equal(sel.model, 'm2')
  assert.equal(sel.reasoningEffort, undefined)                     // effort 剥掉（新模型未必支持）
  assert.ok(ctx.__logs.some(l => String(l.args[0]).includes('selection mutated')))
})

test('无 selection 的 pre-step（旧假件形态）：不炸，换跳照常', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'fb', model: 'm2' }] })
  await firePreStep(ctx)                                           // decision 无 selection
  const { action } = await fireFinish(ctx, { failure: hard(), step: 1 })
  assert.deepEqual(action, { kind: 'retry' })
})

// ── 14. v0.2.2：同一步多次换跳播报累加，不互相覆盖 ─────────────────
test('播报累加：两步换跳合成一条多行播报', async () => {
  const ctx = makeCtx()
  apply(ctx, { fallbacks: [{ provider: 'A', model: 'm' }, { provider: 'B', model: 'm' }] })
  await fireFinish(ctx, { failure: hard('QUOTA', 'x'), step: 1 })   // → A
  await fireFinish(ctx, { provider: 'A', failure: hard('SERVER', 'y'), step: 1 })  // → B
  const decision = await firePreStep(ctx)
  assert.equal(decision.messages.length, 1)
  const text = decision.messages[0].content[0].text
  assert.match(text, /切 A\/m/)
  assert.match(text, /切 B\/m/)
  assert.ok(text.length <= 120 * 3 + 20)                           // 三行上限，不炸 summary 预算
})
