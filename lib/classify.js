// 失败分类：硬伤集 + 额度词表 + 形状判定 + 修复判据。
// 零运行时依赖：不 import @deepseek-ai/*（PLAN v4 B1）。
// 设计依据：project/dsh-model-fallback-mini/PLAN.md §3.2 / §3.3 辅助函数判据。

// ── 内核失败码全集（逐字照抄 dsh-llm/src/error.ts#LLM_FAILURE_CODES，53 键）──
export const KNOWN_CODES = new Set([
  'ABORTED',
  'ACCOUNT_QUOTA',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'AUTH',
  'CLIENT_UPGRADE_REQUIRED',
  'CONTENT_REFUSED',
  'CONTEXT_WINDOW_EXCEEDED',
  'DISCOVERY_FAILED',
  'DISCOVERY_UNSUPPORTED',
  'DUPLICATE_ADAPTER',
  'DUPLICATE_DIRECTORY',
  'DUPLICATE_DISCOVERY',
  'EMPTY_RESPONSE',
  'FILES_API',
  'IMAGE_OFFLOAD_REQUIRED',
  'INVALID_ADAPTER',
  'INVALID_CATALOG',
  'INVALID_CONFIG',
  'INVALID_CREDENTIAL',
  'INVALID_DIRECTORY',
  'INVALID_DISCOVERY',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'INVALID_PREPARED_CALL',
  'INVALID_REPLAY_STATE',
  'INVALID_REQUEST',
  'INVALID_RESPONSE',
  'MALFORMED_RESPONSE',
  'MISSING_CREDENTIAL',
  'MODEL_SWITCH_COMPACTION_FAILED',
  'MODEL_UNSUPPORTED',
  'NO_ADAPTER',
  'NO_CREDENTIAL_STORE',
  'NO_DISCOVERY',
  'PI_AI_ERROR',
  'QUOTA',
  'RATE_LIMIT',
  'REGISTRATION_DISPOSED',
  'REQUEST_EXTENSION',
  'REQUEST_HEADERS',
  'SERVER',
  'STREAM_CLOSED',
  'TIMEOUT',
  'TRANSPORT',
  'UNKNOWN',
  'UNKNOWN_MODEL',
  'UNSTORABLE_PROVIDER_ID',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
])

// ── 默认硬伤集（PLAN §3.2，S2 扩充版）；config.codes 可整体覆盖 ──
export const DEFAULT_HARD_CODES = Object.freeze([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'AUTH',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'RATE_LIMIT',
  'SERVER',
])

// ── 额度词表（文本证据优先于错误码；先查）──
// 首条即内核词表盲区：MiniMax 实测倒序语序（PLAN §1 事实 9）。
export const QUOTA_WORDS = Object.freeze([
  /weekly usage limit/i,
  /reached[\s\S]{0,40}usage limit/i,
  /usage[\s_-]limit[\s_-]*(reached|exceeded|exhausted)/i,
  /quota[\s_-]*(exceeded|exhausted|reached)/i,
  /insufficient[\s_-]+(quota|balance|credits?)/i,
  /out[\s_-]of[\s_-]+(credits?|budget)/i,
  // 账户级封禁/停用：内核按 type=invalid_request_error 归 INVALID_REQUEST（软码），
  // 但账号被停是终态，重打同一账号必再挂 ⇒ 按硬伤切兜底（2026-12-22 实测 code 431）。
  // 否定防护三段：① account 前至多隔 2 个词的 not/never/no（可变长 lookbehind，容忍多空格）；
  // ② 窗口内（仅字母数字下划线撇号空格连字符）tempered 排除 not/never/no 词头，
  //    挡 "account is not suspended" 与 JSON 跨字段拼接；③ 倒装规则同样带否定 lookbehind。
  /(?<!\b(?:not|never|no)\b\s*(?:[A-Za-z']+\s+){0,2})\baccounts?\b(?:(?!(?:not|never|no)\b)[A-Za-z0-9_' -]){0,48}?\b(?:suspended|suspension)\b/i,
  /(?<!\b(?:not|never|no)\b\s)suspended\b[^.\n]{0,12}?\baccount\b/i,
  // 中文：账号/帐号/账户 三写法；修饰允许「已/被+暂时/临时」与「暂时/临时+被」两种语序
  /(?:账[号户]|帐号)(?:(?:已|被|已被)(?:暂时|临时)?|(?:暂时|临时)被)?(?:封禁|封停|停用|暂停)/,
  /余额不足|额度(用完|耗尽|不足)/,
])

// INVALID_REQUEST 正文里的 max_tokens 拒绝文案（repair 判据之一）
const MAX_TOKENS_RE = /max_tokens[\s\S]{0,40}?(非法|invalid|range|范围|exceed|too\s+large)/i

// ── 硬伤判定：词表命中（quotaText 开启时）→ 硬；否则码 ∈ 硬集 → 硬 ──
export function isHard(failure, cfg) {
  if (failure === undefined || failure === null) return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (cfg.quotaText && QUOTA_WORDS.some(re => re.test(message))) return true
  const codes = cfg.codes ?? DEFAULT_HARD_CODES
  return codes.includes(failure.code)
}

// ── 形状判定（S1）：有 message ∧（码 ∈ KNOWN_CODES / HTTP_<status> / name==='LlmError' 兜底）──
// 零依赖鸭子类型，弃 instanceof LlmError；name 兜底挡未来新增码。
export function isLlmFailureShaped(err) {
  if (err === null || typeof err !== 'object') return false
  if (typeof err.message !== 'string') return false
  if (typeof err.code === 'string') {
    if (KNOWN_CODES.has(err.code)) return true
    if (/^HTTP_\d+$/.test(err.code)) return true
  }
  return err.name === 'LlmError'
}

// ── throw 形态归一：读不到码记 UNKNOWN ──
export function normalizeThrow(err) {
  const code = err && typeof err.code === 'string' ? err.code : 'UNKNOWN'
  const message = err && typeof err.message === 'string' ? err.message : String(err)
  return { code, message }
}

// ── repair 判据：返回待剥字段名或 null（每跳每字段至多 1 次，repaired 台账挡重复）──
export function repairable(failure, attemptOptions, repaired) {
  if (failure === undefined || failure === null) return null
  if (
    failure.code === 'UNSUPPORTED_REASONING_EFFORT'
    && attemptOptions.reasoningEffort !== undefined
    && !repaired.has('reasoningEffort')
  ) return 'reasoningEffort'
  if (
    failure.code === 'INVALID_REQUEST'
    && attemptOptions.maxTokens !== undefined
    && !repaired.has('maxTokens')
    && MAX_TOKENS_RE.test(typeof failure.message === 'string' ? failure.message : '')
  ) return 'maxTokens'
  return null
}

// ── heads 过滤：空 = 全路由；非空 = 只在主路由命中时接管 ──
export function matchesHead(heads, options) {
  return heads.some(h => h.provider === options.provider && h.model === options.model)
}

// ── 文案截断（B3）：与 boundSummary 同形、长度不同 ──
export function truncate(s, n) {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`
}

// ── boundContextSummary 等价（message.ts#boundContextSummary）──
export function boundSummary(s) {
  return s.length <= 120 ? s : `${s.slice(0, 119)}…`
}

// ── 配置归一（§3.1）：校验 + 默认值；不合法 throw 带明确信息 ──
// 返回 { config, warnings }；warn 回调可选（apply 里接 ctx.logger.warn）。
export function normalizeConfig(config, warn) {
  const cfg = config && typeof config === 'object' ? config : {}
  const known = new Set(['fallbacks', 'heads', 'codes', 'quotaText'])
  const warnings = []
  for (const key of Object.keys(cfg)) {
    if (!known.has(key)) warnings.push(`model-fallback-mini: 未知配置键 "${key}"，已忽略`)
  }

  const fallbacks = cfg.fallbacks
  if (!Array.isArray(fallbacks) || fallbacks.length > 3) {
    throw new Error(`model-fallback-mini: fallbacks 须为 0~3 条数组（收到 ${Array.isArray(fallbacks) ? fallbacks.length : typeof fallbacks}）`)
  }
  const seen = new Set()
  for (const f of fallbacks) {
    if (!f || typeof f.provider !== 'string' || f.provider.trim() === '') {
      throw new Error('model-fallback-mini: fallbacks[i].provider 须为非空字符串')
    }
    if (typeof f.model !== 'string' || f.model.trim() === '') {
      throw new Error(`model-fallback-mini: fallbacks[${f.provider}].model 须为非空字符串`)
    }
    const route = `${f.provider}/${f.model}`
    if (seen.has(route)) throw new Error(`model-fallback-mini: fallbacks 路由重复：${route}`)
    seen.add(route)
  }

  let heads = cfg.heads
  if (heads === undefined) heads = []
  if (!Array.isArray(heads)) throw new Error('model-fallback-mini: heads 须为数组')
  for (const h of heads) {
    if (!h || typeof h.provider !== 'string' || typeof h.model !== 'string') {
      throw new Error('model-fallback-mini: heads[i] 须为 {provider, model}')
    }
  }

  let codes = cfg.codes
  if (codes !== undefined) {
    if (!Array.isArray(codes) || codes.length === 0) {
      throw new Error('model-fallback-mini: codes 显式给出时必须非空（整体替换默认硬集；要全关请删掉该键）')
    }
  }

  const quotaText = cfg.quotaText ?? true

  for (const w of warnings) if (warn) warn(w)
  return { config: { fallbacks, heads, codes, quotaText }, warnings }
}
