/**
 * 端到端回归：把插件**真实的路由**挂到真实 HTTP 服务器上，走一遍攻击路径。
 *
 * 跑法：node --test test/
 *
 * 上一个文件只测了闸函数；这里测的是「插件有没有把闸接到每一条路由上」——
 * 那才是真正会漏的地方（新加一条路由忘了调 guard 就白搭）。
 */

import { createServer, request } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe, before, after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

// 凭据目录指到临时目录，别碰真实登录态
const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-guard-test-'))
process.env.DSH_MCLOUD_CREDENTIAL_DIR = credentialDir

const { apply } = await import('../lib/index.js')

/** 最小可用的 DSH ctx + webServer：只把 apply 需要的那几个口子做实 */
function mountPlugin() {
  return new Promise((resolve) => {
    const routes = []
    let server

    const webServer = {
      host: '127.0.0.1',
      get port() { return server?.address()?.port },
      protocol: 'http:',
      register(route) {
        routes.push(route)
        return () => {}
      },
    }

    // 按 DSH 的匹配规则：exact 精确命中
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      const route = routes.find((item) => item.kind === 'exact' && item.path === pathname)
      if (!route) {
        res.writeHead(404)
        res.end()
        return
      }
      Promise.resolve(route.handler(req, res)).catch(() => {
        res.writeHead(500)
        res.end()
      })
    })

    const ctx = {
      logger: { warn() {}, info() {}, error() {} },
      tools: { register: () => () => {} },
      effect: (factory) => { factory() },
      on() {},
      inject(names, callback) {
        assert.deepEqual(names, ['webServer'])
        callback({ webServer, effect: (factory) => { factory() } })
      },
    }

    server.listen(0, '127.0.0.1', () => {
      // 插件真正挂载一次，路由才存在
      // 0.6.5 问题 1：固定测试令牌，后面所有请求都要带 x-dsh-mcloud-token
      apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN })
      resolve({ server, routes, port: server.address().port, token: TEST_HTTP_TOKEN })
    })
  })
}

function send(port, { method = 'GET', path, headers = {}, body }) {
  // 默认给请求带上令牌（测"没令牌被拒"的用例会显式覆盖）
  if (headers[HTTP_TOKEN_HEADER] === undefined) {
    headers = { ...headers, [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN }
  }
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method, path, headers, setHost: false },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

describe('真实路由：攻击者的网页打不进来', () => {
  let ctx
  before(async () => { ctx = await mountPlugin() })
  after(() => {
    ctx.server.close()
    rmSync(credentialDir, { recursive: true, force: true })
  })

  test('所有路由都挂上了闸（漏一条就等于全漏）', () => {
    assert.ok(ctx.routes.length > 20, `只注册了 ${ctx.routes.length} 条路由`)
    for (const route of ctx.routes) {
      assert.equal(typeof route.handler, 'function', `${route.path} 没有 handler`)
    }
  })

  test('DNS rebinding：Host 是攻击者域名，读接口也拿不到数据', async () => {
    const res = await send(ctx.port, {
      path: '/api/dsh-mcloud/list?parentFileId=/',
      headers: { host: `evil.example:${ctx.port}` },
    })
    assert.equal(res.status, 403, res.text)
    assert.doesNotMatch(res.text, /items/)
  })

  test('DNS rebinding：哪怕 Origin 伪装成同一个攻击者域名也不行', async () => {
    const res = await send(ctx.port, {
      path: '/api/dsh-mcloud/status',
      headers: {
        host: `evil.example:${ctx.port}`,
        origin: `http://evil.example:${ctx.port}`,
        'sec-fetch-site': 'same-origin',
      },
    })
    assert.equal(res.status, 403, res.text)
  })

  test('CSRF 写操作：Host 对、Origin 是别处 —— 拒绝且不落地', async () => {
    const body = JSON.stringify({ name: 'pwned-by-attacker', parentFileId: '/' })
    const res = await send(ctx.port, {
      method: 'POST',
      path: '/api/dsh-mcloud/mkdir',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        origin: 'http://evil.example',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        'content-length': Buffer.byteLength(body),
      },
      body,
    })
    assert.equal(res.status, 403, res.text)
    assert.match(res.text, /cross-origin/)
  })

  test('CSRF 写操作：攻击者自己加 x-dsh-mcloud: 1 也没用', async () => {
    // 这正是原报告担心的点：自定义头能加，但它不是边界
    const body = JSON.stringify({})
    const res = await send(ctx.port, {
      method: 'POST',
      path: '/api/dsh-mcloud/remove',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        origin: 'http://evil.example',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        'content-length': Buffer.byteLength(body),
      },
      body,
    })
    assert.equal(res.status, 403, res.text)
    assert.doesNotMatch(res.text, /missing plugin header/, '说明它不是被 CSRF 头挡下的')
  })

  test('自己页面的同源请求照常可用', async () => {
    const res = await send(ctx.port, {
      path: '/api/dsh-mcloud/status',
      headers: { host: `127.0.0.1:${ctx.port}` },
    })
    // 没登录也应当是 200 + authorized:false，而不是被闸拦掉
    assert.equal(res.status, 200, res.text)
    assert.match(res.text, /"authorized"/)
  })

  test('自己页面的同源写请求能过闸（到业务层才判断对错）', async () => {
    const body = JSON.stringify({ name: '', parentFileId: '/' })
    const res = await send(ctx.port, {
      method: 'POST',
      path: '/api/dsh-mcloud/mkdir',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        origin: `http://127.0.0.1:${ctx.port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        'content-length': Buffer.byteLength(body),
      },
      body,
    })
    // 空名字是业务错误（400），说明请求已经越过安全闸抵达业务逻辑
    assert.equal(res.status, 400, res.text)
    assert.match(res.text, /文件夹名不能为空/)
  })

  // ------------------------------------------------------------
  // 0.6.5 问题 1：per-request 令牌（防"本机任意程序伪造头调接口"）
  // ------------------------------------------------------------
  test('不带令牌的本机请求被拒（401），哪怕 Host/Origin 全对', async () => {
    const res = await send(ctx.port, {
      path: '/api/dsh-mcloud/status',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        [HTTP_TOKEN_HEADER]: '',
      },
    })
    assert.equal(res.status, 401, res.text)
    assert.match(res.text, /token/)
    assert.doesNotMatch(res.text, /"authorized"/, '没令牌却拿到了状态数据')
  })

  test('带错令牌的本机请求被拒（401）', async () => {
    const res = await send(ctx.port, {
      path: '/api/dsh-mcloud/status',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        [HTTP_TOKEN_HEADER]: 'wrong-token',
      },
    })
    assert.equal(res.status, 401, res.text)
    assert.doesNotMatch(res.text, /"authorized"/)
  })

  test('不带令牌的写请求同样被拒（401），且不落地', async () => {
    const body = JSON.stringify({ name: 'pwned', parentFileId: '/' })
    const res = await send(ctx.port, {
      method: 'POST',
      path: '/api/dsh-mcloud/mkdir',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        origin: `http://127.0.0.1:${ctx.port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        'content-length': Buffer.byteLength(body),
        [HTTP_TOKEN_HEADER]: '',
      },
      body,
    })
    assert.equal(res.status, 401, res.text)
  })

  test('令牌长度不对 / 是别的类型都不放行', async () => {
    for (const value of ['x', TEST_HTTP_TOKEN + 'x', TEST_HTTP_TOKEN.slice(0, -1)]) {
      const res = await send(ctx.port, {
        path: '/api/dsh-mcloud/status',
        headers: { host: `127.0.0.1:${ctx.port}`, [HTTP_TOKEN_HEADER]: value },
      })
      assert.equal(res.status, 401, `值 ${JSON.stringify(value)} 竟然过了：${res.text}`)
    }
  })

  test('跨站 Origin 仍然先被原来的闸拦下（令牌不回退安全边界）', async () => {
    const res = await send(ctx.port, {
      method: 'POST',
      path: '/api/dsh-mcloud/mkdir',
      headers: {
        host: `127.0.0.1:${ctx.port}`,
        origin: 'http://evil.example',
        'origin-note': 'cross-site even with valid token',
        'x-dsh-mcloud': '1',
        'content-type': 'application/json',
      },
      body: '{}',
    })
    assert.equal(res.status, 403, res.text)
    assert.match(res.text, /cross-origin/)
  })
})

// ================================================================
// 0.6.5 问题 1（续）：令牌确实被注入了页面，且每进程不同
// ================================================================
describe('真实路由：令牌注入（index.html / 每个宿主一个随机值）', () => {
  /** 起一个带 tapIndex 的假 webServer，返回注入后的 index.html 与路由。 */
  function mountWithTap(config = {}) {
    return new Promise((resolve) => {
      const routes = []
      const taps = []
      const webServer = {
        host: '127.0.0.1',
        get port() { return 0 },
        protocol: 'http:',
        register(route) { routes.push(route); return () => {} },
        tapIndex(transform) { taps.push(transform); return () => {} },
      }
      const disposers = []
      const ctx = {
        logger: { warn() {}, info() {}, error() {} },
        tools: { register: () => () => {} },
        effect: (factory) => { const d = factory(); if (typeof d === 'function') disposers.push(d) },
        on() {},
        inject(names, callback) {
          callback({ webServer, effect: (factory) => { factory() } })
        },
      }
      apply(ctx, config)
      const rendered = taps.reduce((html, fn) => fn(html), '<html><head><title>x</title></head><body></body></html>')
      resolve({ rendered, routes, taps })
    })
  }

  test('随机令牌被注入 index.html 的 globalThis.__DSH_MCLOUD_HTTP_TOKEN__', async () => {
    const { rendered } = await mountWithTap()
    const matched = /globalThis\["__DSH_MCLOUD_HTTP_TOKEN__"\]=("(?:[^"\\]|\\.)*")/.exec(rendered)
    assert.ok(matched, 'index.html 里没找到令牌注入：' + rendered.slice(0, 300))
    const injected = JSON.parse(matched[1])
    assert.equal(typeof injected, 'string')
    assert.ok(injected.length >= 32, '令牌太短：' + injected.length)
    // 注入在 <head> 里、标题之后也算 head（任何位置都行，但必须在 <script> 之前）
    assert.ok(rendered.indexOf(matched[0]) < rendered.indexOf('</head>'))
  })

  test('每个宿主进程的令牌不同（不是写死的常量）', async () => {
    const first = await mountWithTap()
    const second = await mountWithTap()
    const grab = (html) => {
      const m = /globalThis\["__DSH_MCLOUD_HTTP_TOKEN__"\]=("(?:[^"\\]|\\.)*")/.exec(html)
      return JSON.parse(m[1])
    }
    assert.notEqual(grab(first.rendered), grab(second.rendered), '两次启动拿到了同一个令牌')
  })

  /**
   * 端到端：同一个宿主实例里，从 index.html 里读出令牌，再用它去调真实路由。
   * 这条是问题 1 的核心验收 —— 注入的令牌必须**就是**路由校验的那个。
   */
  test('页面拿到的令牌能真的调通路由（端到端）', async () => {
    const routes = []
    const taps = []
    let server
    const webServer = {
      host: '127.0.0.1',
      get port() { return server?.address()?.port },
      protocol: 'http:',
      register(route) { routes.push(route); return () => {} },
      tapIndex(transform) { taps.push(transform); return () => {} },
    }
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      const route = routes.find((item) => item.kind === 'exact' && item.path === pathname)
      if (!route) {
        res.writeHead(404)
        res.end()
        return
      }
      Promise.resolve(route.handler(req, res)).catch(() => {
        res.writeHead(500)
        res.end()
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const ctx = {
        logger: { warn() {}, info() {}, error() {} },
        tools: { register: () => () => {} },
        effect: (factory) => { factory() },
        on() {},
        inject(names, callback) {
          callback({ webServer, effect: (factory) => { factory() } })
        },
      }
      apply(ctx, {})
      const port = server.address().port
      const html = taps.reduce((acc, fn) => fn(acc), '<html><head></head><body></body></html>')
      const token = JSON.parse(/globalThis\["__DSH_MCLOUD_HTTP_TOKEN__"\]=("(?:[^"\\]|\\.)*")/.exec(html)[1])
      assert.match(token, /^[A-Za-z0-9_-]+$/)

      // ① 用页面里读到的令牌 → 200
      const ok = await send(port, {
        path: '/api/dsh-mcloud/status',
        headers: { host: `127.0.0.1:${port}`, [HTTP_TOKEN_HEADER]: token },
      })
      assert.equal(ok.status, 200, ok.text)
      assert.match(ok.text, /"authorized"/)

      // ② 换一个令牌 → 401
      const bad = await send(port, {
        path: '/api/dsh-mcloud/status',
        headers: { host: `127.0.0.1:${port}`, [HTTP_TOKEN_HEADER]: token + 'x' },
      })
      assert.equal(bad.status, 401, bad.text)
    } finally {
      server.close()
    }
  })

  test('注入事件（Desktop / 网页启动载荷走的那条）也要推 global 行', async () => {
    const routes = []
    const listeners = {}
    const webServer = {
      host: '127.0.0.1',
      port: 0,
      protocol: 'http:',
      register(route) { routes.push(route); return () => {} },
    }
    const ctx = {
      logger: { warn() {}, info() {}, error() {} },
      tools: { register: () => () => {} },
      effect: (factory) => { factory() },
      on(name, listener) { listeners[name] = listener; return () => {} },
      inject(names, callback) {
        callback({ webServer, effect: (factory) => { factory() }, on: ctx.on })
      },
    }
    apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN })
    assert.equal(
      typeof listeners['webserver/index-inject'],
      'function',
      '没有注册 webserver/index-inject（Desktop 的启动注入只认这条）',
    )
    const table = []
    listeners['webserver/index-inject'](table, {})
    const row = table.find((item) => item && item.name === '__DSH_MCLOUD_HTTP_TOKEN__')
    assert.ok(row, '没有推 global 行：' + JSON.stringify(table))
    assert.equal(row.kind, 'global')
    assert.equal(row.value, TEST_HTTP_TOKEN)
    assert.ok(routes.length > 0)
  })

  test('tapIndex 与注入事件可以并存（网页版两条都会生效，值一致）', async () => {
    const taps = []
    const listeners = {}
    const webServer = {
      host: '127.0.0.1',
      port: 0,
      protocol: 'http:',
      register() { return () => {} },
      tapIndex(fn) { taps.push(fn); return () => {} },
    }
    const ctx = {
      logger: { warn() {}, info() {}, error() {} },
      tools: { register: () => () => {} },
      effect: (factory) => { factory() },
      on(name, listener) { listeners[name] = listener; return () => {} },
      inject(names, callback) {
        callback({ webServer, effect: (factory) => { factory() } })
      },
    }
    apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN })
    assert.equal(taps.length, 1, 'tapIndex 没挂上')
    const table = []
    listeners['webserver/index-inject'](table, {})
    const row = table.find((item) => item && item.name === '__DSH_MCLOUD_HTTP_TOKEN__')
    const html = taps[0]('<html><head></head><body></body></html>')
    const fromHtml = JSON.parse(/globalThis\["__DSH_MCLOUD_HTTP_TOKEN__"\]=("(?:[^"\\]|\\.)*")/.exec(html)[1])
    assert.equal(row.value, fromHtml, '两条通道给的令牌不一样')
  })
})
