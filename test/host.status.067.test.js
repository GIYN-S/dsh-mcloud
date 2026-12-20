/**
 * 0.6.7 回归：点击「移动云盘」标签要等好几秒「加载中…」。
 *
 * 两条真因：
 *   ① 宿主 `/status` 以前把「令牌续期 → 容量查询 → host 解析」串行 await，
 *      route policy 冷启动 1~3 秒 + 容量几百毫秒全部叠在首屏之前；
 *   ② 客户端每次切标签都重新挂载，先回到 `status=null / statusLoading=true`，
 *      再等完整 /status 回来才离开「加载中…」。
 *
 * 这里钉住宿主这一半：
 *   ① host 解析与容量查询**并行**（route policy 慢时容量不等它）；
 *   ② host 解析 in-flight 去重：/status 与 /list 同时进来只问一次 route policy；
 *   ③ 容量 30 秒短缓存：连续两次 /status 只打一次 quota；
 *   ④ 容量很慢（>1.2 秒）时 /status 也先回 authorized，不把页面卡在加载中；
 *   ⑤ 换账号 / 清除授权后缓存失效。
 *
 * 客户端那一半（挂载用快照秒开 + 后台校准）见 client.panel.067.test.js。
 *
 * 跑法：node --test test/host.status.067.test.js
 */

import { createServer, request as httpRequest } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

const { apply, __test } = await import('../lib/index.js')

const FAKE_ACCOUNT = '13800000000'

function seedCredential(dir, account = FAKE_ACCOUNT) {
  const store = __test.createCredentialStore(dir, [])
  const expiration = Date.now() + 30 * 24 * 60 * 60 * 1000
  const raw = `pc:${account}:fake-token-part|a|b|${expiration}`
  store.write({
    authorization: Buffer.from(raw, 'utf8').toString('base64'),
    userDomainId: 'ud-test',
  })
  store.dispose?.()
}

function mountPlugin(credentialDir) {
  return new Promise((resolveMount) => {
    const routes = []
    let server
    const webServer = {
      host: '127.0.0.1',
      get port() { return server?.address()?.port },
      protocol: 'http:',
      register(route) { routes.push(route); return () => {} },
      tapIndex() { return () => {} },
    }
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      const route = routes.find((item) => item.kind === 'exact' && item.path === pathname)
      if (!route) { res.writeHead(404); res.end(); return }
      Promise.resolve(route.handler(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    const ctx = {
      logger: { warn() {}, info() {}, error() {} },
      tools: { register: () => () => {} },
      effect: (factory) => { factory() },
      on() {},
      inject(names, callback) { callback({ webServer, effect: (factory) => { factory() } }) },
    }
    server.listen(0, '127.0.0.1', () => {
      apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN, credentialDir, downloadDir: mkdtempSync(join(tmpdir(), 'mcloud-067-dl-')) })
      resolveMount({ server, port: server.address().port })
    })
  })
}

function get(port, path) {
  return new Promise((resolveGet, rejectGet) => {
    const req = httpRequest({
      host: '127.0.0.1', port, method: 'GET', path, setHost: false,
      headers: { host: `127.0.0.1:${port}`, [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolveGet({ status: res.statusCode, text }))
    })
    req.on('error', rejectGet)
    req.end()
  })
}

/** 假 139：route policy / quota 各自可设延迟，并记录被调用次数与时间。 */
function fakeCloud({ routeDelayMs = 0, quotaDelayMs = 0, routeThrows = false } = {}) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const entry = { url: href, at: Date.now(), body }
    calls.push(entry)
    const reply = (data) => ({
      ok: true, status: 200,
      text: async () => JSON.stringify(data),
      json: async () => data,
    })
    if (href.includes('/user/route/qryRoutePolicy')) {
      if (routeDelayMs > 0) await new Promise((r) => setTimeout(r, routeDelayMs))
      entry.finishedAt = Date.now()
      if (routeThrows) throw new Error('route policy down')
      return reply({ success: true, data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal.example.test/hcy' }] } })
    }
    if (href.includes('/user/disk/quota/detail')) {
      if (quotaDelayMs > 0) await new Promise((r) => setTimeout(r, quotaDelayMs))
      entry.finishedAt = Date.now()
      // 数值用 MB 单位：1024 MB = 1 GB
      return reply({ success: true, data: { diskSize: 1024, freeDiskSize: 512 } })
    }
    if (href.endsWith('/file/list')) {
      return reply({ success: true, data: { items: [], nextPageCursor: '' } })
    }
    return reply({ success: true, data: {} })
  }
  return {
    calls,
    routeCalls() { return calls.filter((c) => c.url.includes('qryRoutePolicy')) },
    quotaCalls() { return calls.filter((c) => c.url.includes('quota/detail')) },
    restore() { globalThis.fetch = original },
  }
}

async function withPlugin(fakeOptions, run) {
  const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-status-'))
  seedCredential(credentialDir)
  const fake = fakeCloud(fakeOptions)
  const ctx = await mountPlugin(credentialDir)
  try {
    return await run(ctx, fake)
  } finally {
    fake.restore()
    ctx.server.close()
    rmSync(credentialDir, { recursive: true, force: true })
  }
}

describe('0.6.7 /status：host 解析与容量并行，不再串行叠延迟', () => {
  test('route policy 600ms + 容量 600ms：总耗时接近 600ms 而不是 1200ms', async () => {
    await withPlugin({ routeDelayMs: 600, quotaDelayMs: 600 }, async (ctx, fake) => {
      const t0 = Date.now()
      const res = await get(ctx.port, '/api/dsh-mcloud/status')
      const elapsed = Date.now() - t0
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.authorized, true)
      assert.ok(doc.quota && doc.quota.totalBytes > 0, '没拿到容量：' + res.text)
      assert.equal(doc.host, 'https://personal.example.test/hcy')
      assert.ok(
        elapsed < 1100,
        `还是串行在等：总耗时 ${elapsed}ms（两个 600ms 并行应约 600ms）`,
      )
      // 两个请求确实都发出去了
      assert.equal(fake.routeCalls().length, 1)
      assert.equal(fake.quotaCalls().length, 1)
    })
  })

  test('容量 30 秒短缓存：连续两次 /status 只打一次 quota，第二次立刻返回', async () => {
    await withPlugin({ quotaDelayMs: 80 }, async (ctx, fake) => {
      const first = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(first.status, 200, first.text)
      assert.equal(fake.quotaCalls().length, 1)
      const t0 = Date.now()
      const second = await get(ctx.port, '/api/dsh-mcloud/status')
      const elapsed = Date.now() - t0
      assert.equal(second.status, 200, second.text)
      assert.equal(fake.quotaCalls().length, 1, '第二次 /status 又打了容量接口')
      assert.ok(elapsed < 60, '第二次 /status 没有立刻返回：' + elapsed + 'ms')
      const doc = JSON.parse(second.text)
      assert.ok(doc.quota && doc.quota.totalBytes > 0, '缓存里丢了容量：' + second.text)
    })
  })

  test('容量慢到 1.5 秒时，/status 1.2 秒左右先回 authorized，不卡死页面', async () => {
    await withPlugin({ quotaDelayMs: 1500 }, async (ctx) => {
      const t0 = Date.now()
      const res = await get(ctx.port, '/api/dsh-mcloud/status')
      const elapsed = Date.now() - t0
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.authorized, true)
      assert.ok(doc.host, 'host 还没解析出来')
      assert.ok(elapsed < 1400, `/status 被慢容量拖住了：${elapsed}ms`)
    })
  })

  test('route policy 并发去重：/status 与 /list 同时进来只问一次路由', async () => {
    await withPlugin({ routeDelayMs: 200 }, async (ctx, fake) => {
      const [statusRes, listRes] = await Promise.all([
        get(ctx.port, '/api/dsh-mcloud/status'),
        get(ctx.port, '/api/dsh-mcloud/list?parentFileId=/'),
      ])
      assert.equal(statusRes.status, 200, statusRes.text)
      assert.equal(listRes.status, 200, listRes.text)
      assert.equal(fake.routeCalls().length, 1, '并发时路由策略被问了多次：' + fake.routeCalls().length)
    })
  })

  test('route policy 失败时不拖垮 /status（仍回 authorized 与默认 host）', async () => {
    await withPlugin({ routeThrows: true }, async (ctx) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.authorized, true)
    })
  })

  test('清除授权后容量缓存与 host 都失效', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-clear-'))
    seedCredential(credentialDir)
    const fake = fakeCloud({})
    const ctx = await mountPlugin(credentialDir)
    try {
      const first = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(JSON.parse(first.text).authorized, true)
      assert.equal(fake.quotaCalls().length, 1)
      const clear = await new Promise((resolvePost) => {
        const body = '{}'
        const req = httpRequest({
          host: '127.0.0.1', port: ctx.port, method: 'POST', path: '/api/dsh-mcloud/auth/clear', setHost: false,
          headers: {
            host: `127.0.0.1:${ctx.port}`, origin: `http://127.0.0.1:${ctx.port}`,
            'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-dsh-mcloud': '1', 'content-length': Buffer.byteLength(body),
            [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN,
          },
        }, (res) => {
          res.resume()
          res.on('end', () => resolvePost(res.statusCode))
        })
        req.end(body)
      })
      assert.equal(clear, 200)
      const after = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(JSON.parse(after.text).authorized, false, '清除授权后仍显示已授权')
    } finally {
      fake.restore()
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
    }
  })

  test('写操作会让容量缓存失效（上传后 /status 拿到新数字）', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-write-'))
    seedCredential(credentialDir)
    let used = 500
    const original = globalThis.fetch
    globalThis.fetch = async (url) => {
      const href = String(url)
      const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data })
      if (href.includes('qryRoutePolicy')) {
        return reply({ success: true, data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal.example.test/hcy' }] } })
      }
      if (href.includes('quota/detail')) {
        return reply({ success: true, data: { diskSize: 1024, freeDiskSize: 1024 - used } })
      }
      return reply({ success: true, data: {} })
    }
    const ctx = await mountPlugin(credentialDir)
    try {
      const first = JSON.parse((await get(ctx.port, '/api/dsh-mcloud/status')).text)
      assert.equal(first.quota.usedBytes, used * 1024 * 1024)
      // 模拟一次显式建文件夹（会 invalidateListings）
      const body = JSON.stringify({ parentFileId: '/', name: 'newdir' })
      await new Promise((resolvePost, rejectPost) => {
        const req = httpRequest({
          host: '127.0.0.1', port: ctx.port, method: 'POST', path: '/api/dsh-mcloud/mkdir', setHost: false,
          headers: {
            host: `127.0.0.1:${ctx.port}`, origin: `http://127.0.0.1:${ctx.port}`,
            'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-dsh-mcloud': '1', 'content-length': Buffer.byteLength(body),
            [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN,
          },
        }, (res) => { res.resume(); res.on('end', resolvePost) })
        req.on('error', rejectPost)
        req.end(body)
      })
      used = 600
      const second = JSON.parse((await get(ctx.port, '/api/dsh-mcloud/status')).text)
      assert.equal(second.quota.usedBytes, used * 1024 * 1024, '写操作后 /status 仍返回旧容量')
    } finally {
      globalThis.fetch = original
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
    }
  })
})
