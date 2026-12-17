// dsh-model-fallback-mini：主模型硬伤时同一轮内切备用模型。
// 方案：PLAN v7（project/dsh-model-fallback-mini/PLAN.md）。
// 零运行时依赖：能力走 ctx.inject(['llm']) 服务访问；消息自建字面量。
import { randomUUID } from 'node:crypto'
import {
  isHard,
  isLlmFailureShaped,
  normalizeThrow,
  repairable,
  matchesHead,
  truncate,
  boundSummary,
  normalizeConfig,
} from './classify.js'

export const name = 'model-fallback-mini'
// webServer 进 inject 由 cordis 保证挂载顺序（照 dsh-my-mem 模式；ctx.get 在 apply 时刻可能取不到）。
export const inject = ['llm', 'webServer']

// 重入守护标记（P5）：本插件发出的备用/修复调用带此标记 ⇒ 直通，防死循环。
// export 仅供单测构造重入调用。
export const MARK = Symbol('model-fallback-mini.reentry')

export function apply(ctx, config) {
  const { config: normalized } = normalizeConfig(config, msg => ctx.logger.warn(msg))
  ctx.logger.info('model-fallback-mini: llm/stream listener registered')

  // 实例级状态（不跨 apply 共享；单测因此互不污染）
  const pendingNotices = new Map()                                // sessionId -> {summary, text}；上限 64 条 FIFO

  // 播报记录：换跳那一刻调用，备用尚未成功 ⇒ 文案用「正在切」（v6 §三-7）
  function recordNotice(sessionId, headRoute, target, failure) {
    const summary = `[兜底] 主模型 ${headRoute} 失败（${failure.code}: ${truncate(failure.message, 60)}），正在切 ${target.provider}/${target.model}（本跳失败后自动改道）`
    pendingNotices.delete(sessionId)                              // S5：先 delete 再 set，刷新插入序
    pendingNotices.set(sessionId, { summary: boundSummary(summary), text: summary })
    if (pendingNotices.size > 64) pendingNotices.delete(pendingNotices.keys().next().value)
  }

  // 走查状态机：跳循环（每条目标路由一跳）套跳内 attempt 循环（至多 1 次修复）。
  // ctx 由 apply 显式串入（B1）；tried 集合承载已试路由（B2）；repaired 跳内局部。
  async function* walk(options, next) {
    // B2 三合一判据：会话主请求 = purpose 未设 ∧ system 未设 ∧ toolHistory 存在。
    // 只用 purpose===undefined 不够：dsh-drawai 旁路调用带真 sessionId、无 purpose ⇒ 会误播报。
    const recordNoticeFlag = options.purpose === undefined
      && options.system === undefined
      && options.toolHistory !== undefined
    const sessionId = options.sessionId
    const headRoute = `${options.provider}/${options.model}`
    const tried = new Set([headRoute])                             // 主路由预置，跨跳累积
    let committed = false                                          // 已发出「非 usage」chunk（含 block-start，S1）⇒ 不可换
    let upstream = next()
    let attemptOptions = options                                   // 本跳实际派发的 options（冻结对象，改前必复制）

    for (;;) {                                                     // —— 跳循环 ——
      let outcome = null                                          // {kind:'end'} | {kind:'error', failure}
      const pendingUsage = []                                     // 仅本跳有效；换跳即丢弃（P1）
      const repaired = new Set()                                  // 本跳修复台账（换跳重置 ⇒ 每跳至多修复 1 次）

      while (outcome === null) {                                  // —— 跳内：消费流 + 至多 1 次 repair ——
        let restart = null                                       // 待剥字段名（null = 不修复）
        try {
          for await (const chunk of upstream) {
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'aborted') {
                for (const u of pendingUsage) yield u; pendingUsage.length = 0
                yield chunk; outcome = { kind: 'end' }; break
              }
              if (!committed) {
                const f = chunk.reason.failure
                const what = repairable(f, attemptOptions, repaired)
                if (what !== null) { restart = what; break }
                if (isHard(f, normalized)) { outcome = { kind: 'error', failure: f }; break }
              }
              for (const u of pendingUsage) yield u; pendingUsage.length = 0
              // S2：备用跳的 replayState 属备用路由，assistant source 记主路由 ⇒ 内核 replay 校验必降级，丢弃。
              // 注意必须「删键」而非置 undefined：snapshotJsonValue 逐键走查，值为 undefined 的键
              // 会判为不可无损序列化（assistant-stream.ts#snapshotChunk）⇒ 整轮抛 TypeError。
              if (tried.size > 1 && chunk.replayState !== undefined) {
                const stripped = { ...chunk }
                delete stripped.replayState
                yield stripped
              } else {
                yield chunk
              }
              outcome = { kind: 'end' }; break
            }
            if (chunk.type === 'usage' && !committed) { pendingUsage.push(chunk); continue }
            for (const u of pendingUsage) yield u; pendingUsage.length = 0
            yield chunk
            if (chunk.type !== 'usage') committed = true          // S1：block-start 也置位
          }
        } catch (err) {
          if (committed) throw err
          if (!isLlmFailureShaped(err)) throw err                 // P3：中间件错误原样上抛（fail-closed）
          const f = normalizeThrow(err)
          const what = repairable(f, attemptOptions, repaired)    // throw 形态同样先判 repair
          if (what !== null) restart = what
          else if (isHard(f, normalized)) outcome = { kind: 'error', failure: f }
          else throw err                                          // 软码 shaped throw → 原样上抛，交宿主
        }
        if (restart !== null) {                                   // —— repair：剥字段、重打本跳、continue 消费新流 ——
          repaired.add(restart)
          pendingUsage.length = 0                                 // P5：失败 attempt 的 usage 随 attempt 丢弃
          attemptOptions = { ...attemptOptions }; delete attemptOptions[restart]
          upstream = ctx.llm.stream(markReentry(attemptOptions))
          continue                                                 // 回到跳内循环顶部；outcome 仍为 null ⇒ 消费重打的流
        }
        if (outcome === null) outcome = { kind: 'end' }           // 防御：流无终止 finish 即结束
        break
      }

      if (outcome.kind === 'end') return                          // 正常完成 / abort / 软故障已原样抛出

      // —— 硬伤：换跳（tried 集合保证不重复、不漏备用）——
      if (options.signal?.aborted) {                              // S4：用户已停止，不白打注定作废的请求。
        // 发 aborted finish 而非 error chunk：与内核 abort 语义一致，避免 loop 把「用户点停止」当失败再走一轮。
        yield { type: 'finish', reason: { kind: 'aborted', failure: outcome.failure } }
        return
      }
      const target = pickFallback(normalized.fallbacks, tried)
      if (!target) { yield errorChunk(outcome.failure); return }  // 全挂 → 以 error chunk 下发最后一个失败，轮次照旧红
      tried.add(`${target.provider}/${target.model}`)
      ctx.logger.info(
        'fallback switch %s -> %s/%s (code=%s, msg=%s)',
        headRoute, target.provider, target.model, outcome.failure.code, outcome.failure.message,
      )
      if (recordNoticeFlag && sessionId !== undefined) {
        recordNotice(sessionId, headRoute, target, outcome.failure)
        selectSession(ctx, sessionId, target)                     // 同步会话选择 ⇒ UI 选择器立即翻到兜底模型
      }
      attemptOptions = await adaptOptions(ctx, attemptOptions, target)   // 复制 + 换路由 + 方言剥离
      upstream = ctx.llm.stream(markReentry(attemptOptions))      // 重入 waterfall → MARK 守护放行
      // pendingUsage 随跳丢弃（P1）；repaired 随跳循环重置
    }
  }

  ctx.on('llm/stream', (options, next) => {
    if (options[MARK] === true) return next()                    // 重入守护：备用/修复调用直通
    if (normalized.fallbacks.length === 0) return next()
    if (normalized.heads.length > 0 && !matchesHead(normalized.heads, options)) return next()
    return walk(options, next)
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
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

function markReentry(options) {
  return { ...options, [MARK]: true }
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

// 与内核 adapterFailureChunk 形状一致。
function errorChunk(failure) {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

// 方言剥离（B3）：① 先复制（源对象被 Object.freeze）② 换 provider/model（换跳本体）③ 剥不支持的方言参数。
async function adaptOptions(ctx, options, target) {
  const next = { ...options }
  next.provider = target.provider
  next.model = target.model
  let info
  try {
    info = await ctx.llm.resolveModelInfo(target.provider, target.model, options.signal)
  } catch {
    return next                                                 // 查不到能力 → 不剥，直接试
  }
  // 目标不支持当前 reasoningEffort → 剥掉
  const efforts = info.reasoning?.efforts.map(e => e.id) ?? []
  if (next.reasoningEffort !== undefined && !efforts.includes(next.reasoningEffort)) delete next.reasoningEffort
  // 超过目标默认上限 → 剥掉，让备用用自己的配置默认值
  if (next.maxTokens !== undefined && info.defaultMaxTokens !== undefined && next.maxTokens > info.defaultMaxTokens) {
    delete next.maxTokens
  }
  return next
}