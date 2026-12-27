// dsh-model-fallback-mini：主模型硬伤时同一轮内切备用模型。
// 方案：PLAN v8（project/dsh-model-fallback-mini/PLAN.md §9「v0.2.0 挪层」）。
// v0.2.0：兜底从 llm/stream 挪到失败尝试瀑布，排在官方 llm-retry 之后——
// 可重试码先由 llm-retry 退避重试，耗尽（或码不可重试）才轮到本插件换兜底。
// v0.2.3（DSH 0.4.0）：agent/request-error 已移除，改挂 agent/request-finish——
// 成功尝试也会触发，故先按 reason.kind 只处理 error / aborted。
// 零运行时依赖：能力走 ctx.inject(['llm']) 服务访问；消息自建字面量。
import { randomUUID } from 'node:crypto'
import {
  isHard,
  truncate,
  boundSummary,
  normalizeConfig,
} from './classify.js'

export const name = 'model-fallback-mini'
// webServer 进 inject 由 cordis 保证挂载顺序（照 dsh-my-mem 模式；ctx.get 在 apply 时刻可能取不到）。
export const inject = ['llm', 'webServer']

// ── v0.2.1 忙词退避：切兜底前先给主路由几次退避自愈机会 ──
// 场景：loomy「模型服务当前繁忙」抛裸 Error，落码非可重试 ⇒ llm-retry 放行，
// 本插件若直接切兜底等于替暂时性故障永久换模型。忙词命中 ⇒ 本路由退避重跑（{kind:'retry'}），
// 次数用完才走硬伤切兜底。词表 message 驱动 ⇒ 对所有 provider 生效。
export const busyPolicy = { maxRetries: 3, delaysMs: [2000, 4000, 8000] }
const BUSY_RE = /繁忙|overloaded|busy|try\s*again/i

function busyDelayMs(retryIndex) {
  const d = busyPolicy.delaysMs
  return d[Math.min(retryIndex, d.length - 1)] ?? 0
}

function sleepCancellable(ms, signal) {
  return new Promise(resolve => {
    if (ms <= 0 || signal?.aborted) { resolve(); return }
    function done() { signal?.removeEventListener('abort', done); resolve() }
    const t = setTimeout(done, ms)
    t.unref?.()
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function apply(ctx, config) {
  const { config: normalized } = normalizeConfig(config, msg => ctx.logger.warn(msg))
  ctx.logger.info('model-fallback-mini: agent/request-finish listener registered（预期排在官方 llm-retry 之后）')

  // 实例级状态（不跨 apply 共享；单测因此互不污染）
  const pendingNotices = new Map()                                // sessionId -> {summary, text}；上限 64 条 FIFO
  const liveSelections = new Map()                                 // sessionId -> 本步 decision.selection 对象引用（pre-step 捕获）；上限 64 FIFO
  const triedByStep = new Map()                                    // `${sessionId}|${turn}|${step}` -> Set(route)；上限 256 FIFO
  const stripSpecs = new Map()                                     // route -> {efforts, defaultMaxTokens}；兜底路由方言剥离缓存
  const stripMarked = new Map()                                    // `${sessionId}|${turn}|${step}|${field}` -> true；reactive repair 每步每字段至多 1 次
  const busyRetries = new Map()                                    // `${sessionId}|${turn}|${step}` -> 已用忙重试次数；上限 256 FIFO
  const fifo = (map, key, value) => {
    map.delete(key)
    map.set(key, value)                                          // 重插刷新 FIFO 序；带上限值 256 防泄漏
    if (map.size > 256) map.delete(map.keys().next().value)
  }

  // 播报记录：换跳那一刻调用，备用尚未成功 ⇒ 文案用「正在切」（v6 §三-7）。
  // v0.2.2：同一步多次换跳**累加**（每条一行），不再互相覆盖——否则前一条兜底的播报会被后一条顶掉，
  // 用户看到「跳过第一条兜底」的假象（2026-12-23 session-73ba8d9e 实测）。
  function recordNotice(sessionId, headRoute, target, failure) {
    const line = `[兜底] ${headRoute} 失败（${failure.code}: ${truncate(failure.message, 44)}）→ 切 ${target.provider}/${target.model}`
    const prev = pendingNotices.get(sessionId)
    const lines = prev === undefined ? [line] : [...prev.lines, line].slice(-3)
    const text = `[兜底] ${lines.join('；')}`
    pendingNotices.delete(sessionId)                              // S5：先 delete 再 set，刷新插入序
    pendingNotices.set(sessionId, { summary: boundSummary(text), text, lines })
    if (pendingNotices.size > 64) pendingNotices.delete(pendingNotices.keys().next().value)
  }

  // ── v0.2.3 主挂点：agent/request-finish 瀑布（预期排在官方 llm-retry 之后）──
  // DSH 0.4.0：每次尝试结束都触发（成功也触发）——先按 reason.kind 过滤失败。
  // llm-retry 先接管可重试码（退避重试，返回 {kind:'retry'} 即终止瀑布）；
  // 重试耗尽或码不可重试时 next() 放行到本监听器：
  //   硬伤 → 换兜底路由 + 同步会话选择 + 记播报 → {kind:'retry'} 让本步用新模型重跑；
  //   兜底链全试完 → next()，失败保持终止，轮次照旧红；
  //   软故障 → next()，交宿主。
  ctx.on('agent/request-finish', async ({ agent, turn, step, config, reason, signal }, next) => {
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
    const failure = reason.failure ?? { code: 'UNKNOWN', message: '' }
    const provider = config?.provider
    if (normalized.fallbacks.length === 0) return next()
    // heads 过滤：本层拿不到 model，只按 provider 匹配（v0.1.0 的 provider+model 匹配随之放宽）。
    if (normalized.heads.length > 0 && !normalized.heads.some(h => h.provider === provider)) return next()
    if (signal?.aborted) return next()                            // S4：用户已停止，不白打注定作废的请求

    const sessionId = agent.session.id
    const key = `${sessionId}|${turn}|${step}`

    // ── v0.2.1 忙词退避：先于 reactive repair 与硬伤判定（忙是文案证据，与码无关）──
    if (BUSY_RE.test(typeof failure.message === 'string' ? failure.message : '')) {
      const used = busyRetries.get(key) ?? 0
      if (used < busyPolicy.maxRetries) {
        const delay = busyDelayMs(used)
        fifo(busyRetries, key, used + 1)
        ctx.logger.info('fallback busy retry %d/%d on %s (code=%s, delay=%dms)', used + 1, busyPolicy.maxRetries, provider, failure.code, delay)
        await sleepCancellable(delay, signal)
        if (signal?.aborted) return next()                         // 等待期间用户停止 → 不白打
        return { kind: 'retry' }                                   // 原路由（未动会话选择）重跑本步
      }
      // 次数用完 → 不再退避，往下走硬伤切兜底
    }

    // reactive repair（v0.1.0 repairable 的挪层版）：先于硬伤判定；每步每字段至多 1 次。
    const what = reactiveRepair(failure, key, stripMarked)
    if (what !== null) {
      stripMarked.set(`${key}|${what}`, true)
      ctx.logger.info('fallback repair: strip %s on %s (code=%s)', what, provider, failure.code)
      return { kind: 'retry' }                                    // 重试请求到达 agent/request 时按台账剥好
    }
    if (!isHard(failure, normalized)) return next()               // 软故障 → 宿主（llm-retry 已先行处理可重试码）

    let tried = triedByStep.get(key)
    if (tried === undefined) { tried = new Set(); fifo(triedByStep, key, tried) }
    tried.add(provider)                                           // 主 provider 预置（本层只有 provider，无 model）
    const target = pickFallback(normalized.fallbacks, tried)
    if (target === undefined) {                                   // 全挂 → 交回宿主，失败终止
      triedByStep.delete(key)
      return next()
    }
    tried.add(`${target.provider}/${target.model}`)
    ctx.logger.info(
      'fallback switch %s -> %s/%s (code=%s, msg=%s)',
      provider, target.provider, target.model, failure.code, failure.message,
    )
    recordNotice(sessionId, provider, target, failure)
    selectSession(ctx, sessionId, target)                         // 同步会话选择 ⇒ UI 选择器立即翻到兜底模型（影响下一步）
    // v0.2.2 关键：本步的 decision.selection 在 pre-step 时刻已冻结（dsh-agent-loop/src/agent.ts#preStep
    // `const selection = this.model.current()`，本步所有重试 attempt 复用它），selectSession 只影响下一步 ⇒
    // 不原地改写的话，本步重试照打旧路由，兜底链在旧路由上烧完（2026-12-23 实测 loomy 429 连烧 antdigital/swift）。
    const live = liveSelections.get(sessionId)
    if (live !== undefined && typeof live === 'object') {
      try {
        live.provider = target.provider
        live.model = target.model
        if (live.reasoningEffort !== undefined) delete live.reasoningEffort   // 新模型未必支持原 effort；agent/request 剥离器兜底
        ctx.logger.info('fallback selection mutated in place -> %s/%s', target.provider, target.model)
      } catch (err) {
        // selection 对象被冻结（投影只读视图）⇒ 原地改写失败，本步重试仍打旧路由；UI 选择已翻，下一步生效。
        ctx.logger.warn('fallback selection mutation failed (%s): 本步重试仍打旧路由，兜底链将在旧路由上烧完', err && err.message)
      }
    }
    return { kind: 'retry' }                                      // 本步用改写后的 selection 重跑 ⇒ 真打兜底路由
  })

  // ── 方言剥离（v0.2.0 经 agent/request 瀑布）──
  // 兜底路由：主动剥（目标不支持的 reasoningEffort / 超默认上限的 maxTokens），info 按路由缓存；
  // 任意路由：reactive repair——UNSUPPORTED_REASONING_EFFORT / max_tokens 拒绝（INVALID_REQUEST + 文案）
  // 首次命中记台账并 {kind:'retry'}，重试请求到达上面时已按缓存剥好；每步每字段至多 1 次。
  ctx.on('agent/request', async (payload, next) => {
    const cfg = await next()
    if (cfg === undefined || cfg === null) return cfg
    const route = `${cfg.provider}/${cfg.model}`
    const key = `${payload.agent.session.id}|${payload.turn}|${payload.step}`
    const markedEffort = stripMarked.has(`${key}|reasoningEffort`)
    const markedTokens = stripMarked.has(`${key}|maxTokens`)
    const isFallbackRoute = normalized.fallbacks.some(f => `${f.provider}/${f.model}` === route)
    if (!markedEffort && !markedTokens && !isFallbackRoute) return cfg
    let spec = stripSpecs.get(route)
    if (spec === undefined) {
      try {
        const info = await ctx.llm.resolveModelInfo(cfg.provider, cfg.model, payload.signal)
        spec = {
          efforts: info?.reasoning?.efforts?.map(e => e.id) ?? [],
          defaultMaxTokens: info?.defaultMaxTokens,
        }
        fifo(stripSpecs, route, spec)
      } catch {
        // 查不到能力：reactive 标记在场则照剥（错误已证明不支持），否则不剥直接试
        if (!markedEffort && !markedTokens) return cfg
        spec = { efforts: [], defaultMaxTokens: undefined }
      }
    }
    let out = cfg
    if (markedEffort) {
      if (cfg.reasoningEffort !== undefined) { out = { ...out }; delete out.reasoningEffort }
    } else if (cfg.reasoningEffort !== undefined && spec.efforts.length > 0 && !spec.efforts.includes(cfg.reasoningEffort)) {
      out = { ...out }; delete out.reasoningEffort
    }
    if (markedTokens) {
      if (cfg.maxTokens !== undefined) { out = { ...out }; delete out.maxTokens }
    } else if (cfg.maxTokens !== undefined && spec.defaultMaxTokens !== undefined && cfg.maxTokens > spec.defaultMaxTokens) {
      out = { ...out }; delete out.maxTokens
    }
    return out
  })

  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    // 捕获本步 selection 对象引用：loop 在 preStep 里 `const selection = this.model.current()` 并随 payload
    // 的 modelSelection 字段下发（dsh-agent-loop/src/agent.ts#preStep），本步所有重试 attempt 复用同一对象
    // ⇒ 换跳时原地改写它，重试才真打兜底路由（v0.2.2，修 2026-12-23 session-73ba8d9e 兜底链空烧）。
    const sel = modelSelection
    if (sel !== undefined && sel !== null && typeof sel === 'object') {
      liveSelections.delete(agent.session.id)
      liveSelections.set(agent.session.id, sel)
      if (liveSelections.size > 64) liveSelections.delete(liveSelections.keys().next().value)
    }
    const notice = pendingNotices.get(agent.session.id)
    if (notice === undefined) return decision
    pendingNotices.delete(agent.session.id)                      // 防重复播报
    return {
      ...decision,
      messages: [
        ...decision.messages,
        {
          id: randomUUID(),                                      // 自建 user 消息（等价 createMessage：brandString(randomUUID())）
          role: 'user',
          content: [{ type: 'text', text: notice.text }],
          source: { kind: 'model-fallback-mini', form: 'notice', summary: notice.summary },
        },
      ],
    }
  })

  registerSettingsApi(ctx, normalized)
}

// reactive repair 判据在 request-finish 层：返回待剥字段名或 null（台账挡重复）。
function reactiveRepair(failure, key, stripMarked) {
  if (failure === undefined || failure === null) return null
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (failure.code === 'UNSUPPORTED_REASONING_EFFORT' && !stripMarked.has(`${key}|reasoningEffort`)) return 'reasoningEffort'
  if (
    failure.code === 'INVALID_REQUEST'
    && /max_tokens[\s\S]{0,40}?(非法|invalid|range|范围|exceed|too\s+large)/i.test(message)
    && !stripMarked.has(`${key}|maxTokens`)
  ) return 'maxTokens'
  return null
}

// ── 设置 API（设置页客户端经 HTTP 调用；照 dsh-my-mem 的 webServer.register 模式）──
// GET  /api/model-fallback-mini/config   当前兜底配置
// GET  /api/model-fallback-mini/models   可选模型清单（provider 分组）
// PUT  /api/model-fallback-mini/config   保存新兜底链（经 configEditor，插件随后自动重启生效）
function registerSettingsApi(ctx, normalized) {
  // inject 已声明 webServer ⇒ 正常路径直接可用；get 兜底 + 缺失告警双保险。
  const webServer = ctx.webServer
    ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (webServer === undefined) {
    ctx.logger.warn('model-fallback-mini: webServer 不可用，设置 API 未挂载（仅影响设置页，兜底功能不受影响）')
    return
  }
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  // 路由绑定插件生命周期（ctx.effect）：插件因保存配置重启时，cordis 先 dispose 旧 fiber
  // ⇒ 旧路由先销毁 ⇒ 新 apply 重注册不撞「duplicate exact route」。照 client-connection 模式。
  const registerRoute = (route, label) => {
    if (typeof ctx.effect === 'function') return ctx.effect(() => webServer.register(route), label)
    return webServer.register(route)
  }

  registerRoute({
    kind: 'exact',
    path: '/api/model-fallback-mini/config',
    handler: async (req, res) => {
      try {
        if (req.method === 'GET') {
          sendJson(res, 200, {
            fallbacks: normalized.fallbacks,
            heads: normalized.heads,
            codes: normalized.codes ?? null,                    // null = 默认硬集
            quotaText: normalized.quotaText,
          })
          return
        }
        if (req.method === 'PUT') {
          const body = await readJsonBody(req)
          const candidate = normalizeConfig({
            fallbacks: body.fallbacks,
            heads: normalized.heads,
            codes: normalized.codes,
            quotaText: normalized.quotaText,
          }, msg => ctx.logger.warn(msg)).config
          const editor = ctx.get('configEditor')
          const entry = ctx.fiber?.entry
          if (editor === undefined || entry === undefined) {
            sendJson(res, 501, { ok: false, error: '此 profile 无 configEditor，无法保存' })
            return
          }
          // 普通字段编辑 ⇒ 内核重启本插件使 apply 重建状态（configuration.md 契约）
          await editor.edit(entry, () => ({
            fallbacks: candidate.fallbacks,
            heads: candidate.heads,
            ...(candidate.codes === undefined ? {} : { codes: candidate.codes }),
            quotaText: candidate.quotaText,
          }))
          sendJson(res, 200, { ok: true, restart: true })
          return
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  }, 'model-fallback-mini: config route')

  registerRoute({
    kind: 'exact',
    path: '/api/model-fallback-mini/models',
    handler: async (req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      try {
        const providers = ctx.llm.listProviders()
        const groups = []
        for (const provider of providers) {
          try {
            const models = await ctx.llm.listModels(provider.id)
            groups.push({
              id: provider.id,
              name: provider.name ?? provider.id,
              models: models.map(m => ({ id: m.id, name: m.name ?? m.id })),
            })
          } catch {
            groups.push({ id: provider.id, name: provider.name ?? provider.id, models: [], error: true })
          }
        }
        sendJson(res, 200, { groups })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  }, 'model-fallback-mini: models route')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (err) { reject(new Error(`请求体不是合法 JSON：${err.message}`)) }
    })
    req.on('error', reject)
  })
}

// 换跳后同步会话模型选择：UI 选择器读 modelSelection 投影（pending ?? lastUsed），
// 用户的显式选择（pending）会盖住实际请求头（lastUsed）⇒ 不同步则界面永远停在主模型。
// 经 agents 服务取 agent.model.select 追加 model/selection 事件，使界面与「会话继续用兜底」一致。
function selectSession(ctx, sessionId, target) {
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    agent?.model?.select({ provider: target.provider, model: target.model })
  } catch {
    // 选择同步失败不阻断换跳（仅界面可能暂不一致）
  }
}

// 已试集合承载「跳过重复与已失败」——[主,A,B] 配置下主挂→A、A挂→B，不会重试 A 两次（B2）。
function pickFallback(fallbacks, tried) {
  for (const f of fallbacks) {
    if (tried.has(`${f.provider}/${f.model}`)) continue
    return f
  }
  return undefined
}
