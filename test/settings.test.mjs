// 设置 API 单测：GET config / PUT config（校验 + configEditor）/ GET models / 405。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

function makeFakeRes() {
  const res = {
    statusCode: null,
    body: null,
    writeHead(status) { this.statusCode = status },
    end(payload) { this.body = payload ? JSON.parse(payload) : null },
  }
  return res
}

function makeReq(method, body) {
  const handlers = {}
  const req = {
    method,
    on(event, fn) { (handlers[event] ??= []).push(fn) },
    emitData() { (handlers.data || []).forEach(fn => fn(Buffer.from(JSON.stringify(body)))) },
    emitEnd() { (handlers.end || []).forEach(fn => fn()) },
  }
  return req
}

function makeCtx(opts = {}) {
  const routes = new Map()
  const edits = []
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {
      listProviders: () => opts.providers ?? [{ id: 'p1', name: 'Provider 1' }],
      listModels: async (id) => opts.models ?? [{ id: 'm1', name: 'Model 1' }],
      resolveModelInfo: async () => ({}),
    },
    get(name) {
      if (name === 'webServer') return ctx.__webServer
      if (name === 'configEditor') return opts.noEditor ? undefined : { edit: async (entry, updater) => { edits.push(updater({})) } }
      return undefined
    },
    on() {},
    fiber: { entry: { id: 'model-fallback-mini' } },
    __routes: routes,
    __edits: edits,
  }
  ctx.__webServer = {
    register: (route) => { routes.set(route.path, route) },
  }
  return ctx
}

const BASE = { fallbacks: [{ provider: 'fb', model: 'm' }] }

test('GET config：返回当前兜底配置', async () => {
  const ctx = makeCtx()
  apply(ctx, BASE)
  const res = makeFakeRes()
  await ctx.__routes.get('/api/model-fallback-mini/config').handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.fallbacks, [{ provider: 'fb', model: 'm' }])
  assert.equal(res.body.codes, null)
  assert.equal(res.body.quotaText, true)
})

test('GET models：provider 分组清单', async () => {
  const ctx = makeCtx()
  apply(ctx, BASE)
  const res = makeFakeRes()
  await ctx.__routes.get('/api/model-fallback-mini/models').handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.groups.length, 1)
  assert.equal(res.body.groups[0].id, 'p1')
  assert.deepEqual(res.body.groups[0].models, [{ id: 'm1', name: 'Model 1' }])
})

test('PUT config：合法请求经 configEditor 保存', async () => {
  const ctx = makeCtx()
  apply(ctx, BASE)
  const req = makeReq('PUT', { fallbacks: [{ provider: 'x', model: 'y' }] })
  const res = makeFakeRes()
  const handler = ctx.__routes.get('/api/model-fallback-mini/config').handler
  const p = handler(req, res)
  req.emitData(); req.emitEnd()
  await p
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(ctx.__edits.length, 1)
})

test('PUT config：非法兜底链返回 400 带信息', async () => {
  const ctx = makeCtx()
  apply(ctx, BASE)
  const req = makeReq('PUT', { fallbacks: [{ provider: 'x' }] })   // 缺 model ⇒ 400
  const res = makeFakeRes()
  const handler = ctx.__routes.get('/api/model-fallback-mini/config').handler
  const p = handler(req, res)
  req.emitData(); req.emitEnd()
  await p
  assert.equal(res.statusCode, 400)
  assert.match(res.body.error, /model 须为非空字符串|0~3 条/)
})

test('PUT config：无 configEditor 返回 501', async () => {
  const ctx = makeCtx({ noEditor: true })
  apply(ctx, BASE)
  const req = makeReq('PUT', { fallbacks: [{ provider: 'x', model: 'y' }] })
  const res = makeFakeRes()
  const handler = ctx.__routes.get('/api/model-fallback-mini/config').handler
  const p = handler(req, res)
  req.emitData(); req.emitEnd()
  await p
  assert.equal(res.statusCode, 501)
})

test('错误方法返回 405', async () => {
  const ctx = makeCtx()
  apply(ctx, BASE)
  const res = makeFakeRes()
  await ctx.__routes.get('/api/model-fallback-mini/config').handler({ method: 'DELETE' }, res)
  assert.equal(res.statusCode, 405)
})

test('webServer 缺失：apply 不炸，仅告警', () => {
  const ctx = makeCtx()
  ctx.__webServer = undefined
  apply(ctx, BASE)                                          // 不应 throw
  assert.equal(ctx.__routes.size, 0)
})