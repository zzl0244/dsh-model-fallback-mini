// classify.js 单测：硬/软判定、词表、形状判定、repair 判据、配置归一。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  KNOWN_CODES,
  DEFAULT_HARD_CODES,
  QUOTA_WORDS,
  isHard,
  isLlmFailureShaped,
  normalizeThrow,
  repairable,
  matchesHead,
  truncate,
  boundSummary,
  normalizeConfig,
} from '../lib/classify.js'

const cfgDefault = { quotaText: true }

test('KNOWN_CODES：53 键、含 S2 扩充码', () => {
  assert.equal(KNOWN_CODES.size, 53)
  for (const code of ['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_REASONING_EFFORT']) {
    assert.ok(KNOWN_CODES.has(code), code)
  }
})

test('isHard：默认硬集', () => {
  for (const code of DEFAULT_HARD_CODES) {
    assert.equal(isHard({ code, message: 'x' }, cfgDefault), true, code)
  }
  for (const code of ['TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'INVALID_REQUEST', 'PI_AI_ERROR', 'CONTEXT_WINDOW_EXCEEDED', 'UNKNOWN', 'MALFORMED_RESPONSE']) {
    assert.equal(isHard({ code, message: 'x' }, cfgDefault), false, code)
  }
  assert.equal(isHard(undefined, cfgDefault), false)
  assert.equal(isHard(null, cfgDefault), false)
})

test('isHard：MiniMax 倒序语序案例（内核词表盲区）', () => {
  const f = { code: 'RATE_LIMIT', message: "429 rate_limit_error: You've reached your weekly usage limit" }
  assert.equal(isHard(f, cfgDefault), true)
  // 词表对软码的优先性：同一文案挂软码也切
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: f.message }, cfgDefault), true)
})

test('isHard：中文词表与其它语序', () => {
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '余额不足，请充值' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '额度用完' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'insufficient quota' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'out of credits' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'weekly usage limit reached' }, cfgDefault), true)
  // 普通错误文案不误伤
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'connection reset' }, cfgDefault), false)
})

test('isHard：账户封禁（code 431 / Account Suspension，2026-12-22 实测）', () => {
  // deepseek 适配器路径：type=invalid_request_error ⇒ 内核归 INVALID_REQUEST（软码）
  const deepseekShape = {
    code: 'INVALID_REQUEST',
    message: 'Account Suspension (request_id: 40724e3e857e605b-20261222074000737)',
  }
  assert.equal(isHard(deepseekShape, cfgDefault), true)
  // pi-ai 路径：整段 body 当 message（含 invalid_request_error 字样，内核同样归 INVALID_REQUEST）
  const piAiShape = {
    code: 'INVALID_REQUEST',
    message: '{"message":"Account Suspension (request_id: xxx)","type":"invalid_request_error","param":null,"code":"431"}',
  }
  assert.equal(isHard(piAiShape, cfgDefault), true)
  // 英文变体：系动词/长间隔/倒装
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'Your account is suspended' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'account is temporarily suspended' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'The account associated with this API key has been suspended' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'accounts are suspended' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'Suspended account, please contact support' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'suspended, your account cannot be used' }, cfgDefault), true)
  // 中文变体：账号/帐号/账户 × 已/已被/被/暂时
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账户被封禁' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账号被封禁' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账号已被停用' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账户已暂停' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账户被暂时停用' }, cfgDefault), true)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '账号临时被封禁' }, cfgDefault), true)
  // 否定句不误伤
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'account is not suspended, please retry' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'no account suspension detected; retry later' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'no  account suspension' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'no user account is suspended' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'never any account was suspended' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'not suspended account' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'no suspended account, please retry' }, cfgDefault), false)
  // JSON 跨字段拼接不误伤：account 与 suspended 被引号/冒号/逗号隔断
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '{"account":"ok","model":"suspended"}' }, cfgDefault), false)
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: '{"account": "not suspended", "message": "rate limited"}' }, cfgDefault), false)
  // 含 account 但非封禁语义
  assert.equal(isHard({ code: 'PI_AI_ERROR', message: 'account balance is fine, rate limited' }, cfgDefault), false)
})

test('isHard：quotaText=false 关词表；codes 整体覆盖', () => {
  const f = { code: 'PI_AI_ERROR', message: 'You\'ve reached your weekly usage limit' }
  assert.equal(isHard(f, { quotaText: false }), false)
  assert.equal(isHard({ code: 'TIMEOUT', message: 'x' }, { quotaText: false, codes: ['TIMEOUT'] }), true)
  assert.equal(isHard({ code: 'QUOTA', message: 'x' }, { quotaText: false, codes: ['TIMEOUT'] }), false)
})

test('isLlmFailureShaped：KNOWN_CODES / HTTP_ 前缀 / name 兜底', () => {
  assert.equal(isLlmFailureShaped({ code: 'QUOTA', message: 'x' }), true)
  assert.equal(isLlmFailureShaped({ code: 'HTTP_503', message: 'x' }), true)          // S1：HTTP_ 前缀
  assert.equal(isLlmFailureShaped({ code: 'BRAND_NEW_CODE', message: 'x', name: 'LlmError' }), true) // S1：name 兜底
  assert.equal(isLlmFailureShaped(new Error('boom')), false)                          // 无码普通 Error
  assert.equal(isLlmFailureShaped({ code: 'QUOTA' }), false)                          // 无 message
  assert.equal(isLlmFailureShaped({ message: 'x' }), false)                           // 无码
  assert.equal(isLlmFailureShaped(null), false)
  assert.equal(isLlmFailureShaped('QUOTA'), false)
})

test('normalizeThrow：读码 / 缺码记 UNKNOWN', () => {
  assert.deepEqual(normalizeThrow({ code: 'QUOTA', message: 'x' }), { code: 'QUOTA', message: 'x' })
  const e = new Error('boom')
  assert.deepEqual(normalizeThrow(e), { code: 'UNKNOWN', message: 'boom' })
  assert.equal(normalizeThrow(null).code, 'UNKNOWN')
})

test('repairable：effort / max_tokens / 台账 / undefined', () => {
  assert.equal(repairable(undefined, { reasoningEffort: 'high' }, new Set()), null)   // R1
  assert.equal(repairable(null, {}, new Set()), null)
  const opts = { reasoningEffort: 'high' }
  const f = { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'x' }
  assert.equal(repairable(f, opts, new Set()), 'reasoningEffort')
  assert.equal(repairable(f, opts, new Set(['reasoningEffort'])), null)               // 台账挡重复
  assert.equal(repairable(f, {}, new Set()), null)                                     // 无该字段不修
  const mt = { code: 'INVALID_REQUEST', message: 'max_tokens 4000 is invalid, range 1-2000' }
  assert.equal(repairable(mt, { maxTokens: 4000 }, new Set()), 'maxTokens')
  assert.equal(repairable(mt, { maxTokens: 4000 }, new Set(['maxTokens'])), null)
  assert.equal(repairable(mt, {}, new Set()), null)                                     // 无 maxTokens 不修
  assert.equal(repairable({ code: 'INVALID_REQUEST', message: 'bad tools spec' }, { maxTokens: 9 }, new Set()), null) // 文案不命中
})

test('truncate / boundSummary', () => {
  assert.equal(truncate('abc', 10), 'abc')
  assert.equal(truncate('abcdef', 4), 'abc…')
  assert.equal(truncate('abcdef', 4).length, 4)
  assert.equal(boundSummary('x'.repeat(120)).length, 120)
  assert.equal(boundSummary('x'.repeat(121)).length, 120)
  assert.ok(boundSummary('x'.repeat(121)).endsWith('…'))
})

test('matchesHead', () => {
  assert.equal(matchesHead([{ provider: 'a', model: 'b' }], { provider: 'a', model: 'b' }), true)
  assert.equal(matchesHead([{ provider: 'a', model: 'b' }], { provider: 'a', model: 'c' }), false)
})

test('normalizeConfig：合法 + 默认值归一（S3）', () => {
  const { config, warnings } = normalizeConfig({
    fallbacks: [{ provider: 'fb', model: 'm' }],
  })
  assert.deepEqual(config.heads, [])
  assert.equal(config.codes, undefined)
  assert.equal(config.quotaText, true)
  assert.deepEqual(warnings, [])
})

test('normalizeConfig：非法输入 throw（P7/S4）', () => {
  assert.doesNotThrow(() => normalizeConfig({ fallbacks: [] }))   // 0 条 = 关闭兜底（合法）
  assert.throws(() => normalizeConfig({}), /0~3 条/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }, { provider: 'd', model: 'm' }] }), /0~3 条/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: '', model: 'm' }] }), /provider/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: '' }] }), /model/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: 'm' }, { provider: 'a', model: 'm' }] }), /重复/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: 'm' }], codes: [] }), /非空/)   // P7
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: 'm' }], heads: 'x' }), /heads/)
  assert.throws(() => normalizeConfig({ fallbacks: [{ provider: 'a', model: 'm' }], heads: [{ provider: 'a' }] }), /heads\[i\]/)
})

test('normalizeConfig：codes 合法覆盖通过；未知键告警不 throw', () => {
  const { config, warnings } = normalizeConfig({
    fallbacks: [{ provider: 'a', model: 'm' }],
    codes: ['TIMEOUT'],
    quotaText: false,
    bogusKey: 1,
  })
  assert.deepEqual(config.codes, ['TIMEOUT'])
  assert.equal(config.quotaText, false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /bogusKey/)
})
