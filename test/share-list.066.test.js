/**
 * 0.6.6：修复「我的分享 / 分享给我的」报 签名校验失败。
 *
 * 真号实测出来的三个根因，每一条都在这里用「真路 + 假网盘 fetch」钉住：
 *
 *   ① `getOutLinkList` 的 `commonAccountInfo` 必须放在 `getOutLinkLstReq` 里面；
 *      放顶层（0.6.5 的写法）服务端回「鉴权失效」。
 *   ② `call()` 把 `buildHeaders()` 建在重试循环外：同一份 `mcloud-sign` 被发第二次时
 *      139 判重放 →「签名校验失败」。现在每次尝试重新签名，body 仍是同一个字符串。
 *   ③ 业务失败（success:false）必须立即抛、原因要带上 resultDesc；
 *      不能把「鉴权失效」重试成「签名校验失败」。
 *
 * 另外：`expireTime` / `ctTime` 是 `"YYYYMMDDHHmmss"` 字符串（长期为 ""），
 * 以前 `Number()` 成 NaN → 全都显示「长期有效」。这里验证解析结果，
 * 并确认响应里不会带出服务端返回的明文手机号 `owner` / `creator`。
 *
 * 跑法：node --test test/share-list.066.test.js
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

function seedCredential(dir) {
  const store = __test.createCredentialStore(dir, [])
  const expiration = Date.now() + 30 * 24 * 60 * 60 * 1000
  const raw = `pc:${FAKE_ACCOUNT}:fake-token-part|a|b|${expiration}`
  store.write({
    authorization: Buffer.from(raw, 'utf8').toString('base64'),
    userDomainId: 'ud-test',
  })
  store.dispose?.()
}

function fakeFetch(responder) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    let payload = null
    try { payload = init.body ? JSON.parse(String(init.body)) : null } catch { payload = init.body }
    const entry = { url: href, headers: { ...(init.headers || {}) }, body: String(init.body ?? ''), payload }
    calls.push(entry)
    const reply = responder(entry)
    const status = Number(reply?.status) || 200
    const body = reply && reply.body !== undefined ? reply.body : reply
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) }
  }
  return { calls, restore() { globalThis.fetch = original } }
}

function mountPlugin(credentialDir, downloadDir) {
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
      apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN, credentialDir, downloadDir })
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

const routeOk = {
  success: true,
  code: '0000',
  data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal-kd-njs.yun.139.com/hcy' }] },
}

function isOutLink(url) { return url.includes('/outlink/v1.0/getOutLinkList') }

async function withPlugin(responder, run) {
  const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-066-cred-'))
  const downloadDir = mkdtempSync(join(tmpdir(), 'mcloud-066-dl-'))
  seedCredential(credentialDir)
  const fake = fakeFetch(responder)
  let ctx = null
  try {
    ctx = await mountPlugin(credentialDir, downloadDir)
    return await run(ctx, fake)
  } finally {
    fake.restore()
    ctx?.server.close()
    rmSync(credentialDir, { recursive: true, force: true })
    rmSync(downloadDir, { recursive: true, force: true })
  }
}

// ================================================================
// 时间解析 / 行整形（纯函数）
// ================================================================
describe('0.6.6 分享列表：时间与字段整形', () => {
  test('expireTime 的 "YYYYMMDDHHmmss" 字符串按本地时间解析，空串 = 长期', () => {
    const expected = new Date(2099, 11, 31, 23, 59, 59).getTime()
    assert.equal(__test.parseShareTime('20991231235959'), expected)
    assert.equal(__test.parseShareTime(''), null)
    assert.equal(__test.parseShareTime(null), null)
    assert.equal(__test.parseShareTime('20260230235959'), null, '2 月 30 日这种不存在的日期不能被造出来')
    assert.equal(__test.parseShareTime('1700000000'), 1700000000 * 1000)
    assert.equal(__test.parseShareTime(1700000000), 1700000000 * 1000)
    assert.equal(__test.parseShareTime(1700000000000), 1700000000000)
    assert.equal(__test.parseShareTime('2026-12-17 19:25:52'), new Date('2026-12-17T19:25:52').getTime())
  })

  test('shapeShareRow：长期 / 到期 / 已过期 / 已失效 / 类型都对，且不吐 owner', () => {
    const now = Date.now()
    const future = '20991231235959'
    const longTerm = __test.shapeShareRow({
      linkID: 'L-LONG', lkName: '长期文件夹', url: 'https://yun.139.com/share/long',
      encrypt: 0, passwd: '', objType: 2, isOutLinkInvalid: 0, expireTime: '',
      ctTime: '20261213173248', owner: FAKE_ACCOUNT, creator: FAKE_ACCOUNT, fnum: 3,
    }, now)
    assert.equal(longTerm.expireAtMs, null)
    assert.equal(longTerm.expired, false)
    assert.equal(longTerm.invalid, false)
    assert.equal(longTerm.active, true)
    assert.equal(longTerm.type, 'folder')
    assert.equal(longTerm.withPassword, false)
    assert.equal(longTerm.code, '')
    assert.equal(longTerm.createdAtMs, new Date(2026, 11, 13, 17, 32, 48).getTime())
    assert.equal('owner' in longTerm, false, '行里带了 owner')
    assert.equal('creator' in longTerm, false, '行里带了 creator')

    const timed = __test.shapeShareRow({
      linkID: 'L-TIMED', lkName: '限时文件', url: 'https://yun.139.com/share/timed',
      encrypt: 1, passwd: 'ab12', objType: 1, isOutLinkInvalid: 0, expireTime: future,
    }, now)
    assert.equal(timed.expireAtMs, new Date(2099, 11, 31, 23, 59, 59).getTime())
    assert.equal(timed.expireAt, Math.floor(timed.expireAtMs / 1000))
    assert.equal(timed.expired, false)
    assert.equal(timed.active, true)
    assert.equal(timed.withPassword, true)
    assert.equal(timed.code, 'ab12')
    assert.equal(timed.type, 'file')

    const expired = __test.shapeShareRow({ linkID: 'L-OLD', expireTime: '20200101000000', isOutLinkInvalid: 0 }, now)
    assert.equal(expired.expired, true)
    assert.equal(expired.active, false)

    const revoked = __test.shapeShareRow({ linkID: 'L-BAD', expireTime: '', isOutLinkInvalid: 1 }, now)
    assert.equal(revoked.invalid, true)
    assert.equal(revoked.active, false)
    assert.equal(revoked.expired, false)

    const multi = __test.shapeShareRow({ linkID: 'L-MULTI', objType: 3, expireTime: '' }, now)
    assert.equal(multi.type, 'file')
  })
})

// ================================================================
// 真路由：请求形状 + 响应内容
// ================================================================
describe('0.6.6 分享列表：/share/list 发给 139 的请求', () => {
  test('commonAccountInfo 在 getOutLinkLstReq 里面（不在顶层），分页偏移正确', async () => {
    const list = [{
      linkID: 'L-ACTIVE', lkName: '限时文件', url: 'https://yun.139.com/share/active',
      encrypt: 1, passwd: 'ab12', objType: 1, isOutLinkInvalid: 0,
      expireTime: '20991231235959', ctTime: '20261216192552',
      owner: FAKE_ACCOUNT, creator: FAKE_ACCOUNT,
    }]
    await withPlugin((entry) => {
      if (entry.url.includes('qryRoutePolicy')) return { body: routeOk }
      if (isOutLink(entry.url)) {
        return { body: { success: true, code: '0', message: 'OK', data: { getOutLinkLstRes: { count: '103', outLinks: list } } } }
      }
      throw new Error('unexpected outbound url ' + entry.url)
    }, async (ctx, fake) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list?qryType=1&offset=50&limit=50')
      assert.equal(res.status, 200, res.text)
      const outbound = fake.calls.filter((c) => isOutLink(c.url))
      assert.equal(outbound.length, 1)
      const req = outbound[0].payload
      assert.ok(req.getOutLinkLstReq, '缺 getOutLinkLstReq')
      assert.equal(req.commonAccountInfo, undefined, 'commonAccountInfo 又被放到顶层了（服务端会回鉴权失效）')
      assert.deepEqual(req.getOutLinkLstReq.commonAccountInfo, { account: FAKE_ACCOUNT, accountType: 1 })
      assert.equal(req.getOutLinkLstReq.qryType, 1)
      assert.equal(req.getOutLinkLstReq.bNum, 51, 'offset=50 应从第 51 条开始')
      assert.equal(req.getOutLinkLstReq.eNum, 100)
      assert.equal(req.getOutLinkLstReq.needSetAccount, true)

      // 请求头还是那套带签名的 /file 业务头（mcloud-sign 存在且格式对）
      assert.match(outbound[0].headers['mcloud-sign'] || '', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},[A-Za-z0-9]{16},[0-9A-F]{32}$/)

      const doc = JSON.parse(res.text)
      assert.equal(doc.ok, true)
      assert.equal(doc.total, 103)
      assert.equal(doc.offset, 50)
      assert.equal(doc.limit, 50)
      assert.equal(doc.shares.length, 1)
      const row = doc.shares[0]
      assert.equal(row.linkId, 'L-ACTIVE')
      assert.equal(row.expireAtMs, new Date(2099, 11, 31, 23, 59, 59).getTime())
      assert.equal(row.expired, false)
      assert.equal(row.createdAtMs, new Date(2026, 11, 16, 19, 25, 52).getTime())

      // 🔴 服务端返回的 owner / creator 是明文手机号，绝不能透给页面
      assert.equal(res.text.includes(FAKE_ACCOUNT), false, '响应里出现了明文手机号')
      assert.doesNotMatch(res.text, /"owner"|"creator"/)
    })
  })

  test('qryType=2（分享给我的）原样传给服务端', async () => {
    await withPlugin((entry) => {
      if (entry.url.includes('qryRoutePolicy')) return { body: routeOk }
      if (isOutLink(entry.url)) {
        return { body: { success: true, data: { getOutLinkLstRes: { count: '0', outLinks: [] } } } }
      }
      throw new Error('unexpected outbound url ' + entry.url)
    }, async (ctx, fake) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list?qryType=2')
      assert.equal(res.status, 200, res.text)
      assert.equal(fake.calls.filter((c) => isOutLink(c.url))[0].payload.getOutLinkLstReq.qryType, 2)
      const doc = JSON.parse(res.text)
      assert.deepEqual(doc.shares, [])
      assert.equal(doc.total, 0)
    })
  })
})

// ================================================================
// 重试 / 签名 / 失败原因
// ================================================================
describe('0.6.6 call()：每次尝试重新签名，业务失败不重试', () => {
  test('第一次 503、第二次成功：两次签名不同、body 相同，最终成功', async () => {
    let hits = 0
    await withPlugin((entry) => {
      if (entry.url.includes('qryRoutePolicy')) return { body: routeOk }
      if (isOutLink(entry.url)) {
        hits += 1
        if (hits === 1) return { status: 503, body: 'Service Unavailable' }
        return {
          body: {
            success: true,
            data: { getOutLinkLstRes: { count: '1', outLinks: [{ linkID: 'L-OK', lkName: 'ok', url: 'https://yun.139.com/share/ok', expireTime: '' }] } },
          },
        }
      }
      throw new Error('unexpected outbound url ' + entry.url)
    }, async (ctx, fake) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list')
      assert.equal(res.status, 200, res.text)
      assert.equal(JSON.parse(res.text).shares.length, 1, '重试后还是拿不到列表')

      const attempts = fake.calls.filter((c) => isOutLink(c.url))
      assert.equal(attempts.length, 2, '应重试一次并成功')
      assert.equal(attempts[0].body, attempts[1].body, '重试时 body 必须还是同一个字符串')
      assert.notEqual(attempts[0].headers['mcloud-sign'], attempts[1].headers['mcloud-sign'], '重试复用了旧签名（139 会判重放 → 签名校验失败）')
      assert.equal(attempts[0].headers['mcloud-sign'].split(',')[1].length, 16)
      assert.equal(attempts[1].headers['mcloud-sign'].split(',')[1].length, 16)
    })
  })

  test('「鉴权失效」立即抛服务端原因，只发一次，不会被重试成「签名校验失败」', async () => {
    await withPlugin((entry) => {
      if (entry.url.includes('qryRoutePolicy')) return { body: routeOk }
      if (isOutLink(entry.url)) {
        return {
          body: {
            success: false,
            code: '1010010015',
            message: '鉴权失效',
            data: { result: { resultCode: '200000401', resultDesc: 'IP鉴权失败、用户账号鉴权失败' } },
          },
        }
      }
      throw new Error('unexpected outbound url ' + entry.url)
    }, async (ctx, fake) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list')
      assert.equal(res.status, 400, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.ok, false)
      assert.match(doc.error, /鉴权失效/)
      assert.match(doc.error, /IP鉴权失败、用户账号鉴权失败/)
      assert.doesNotMatch(doc.error, /签名校验失败/, '原始错误被重试后的「签名校验失败」盖掉了')
      assert.equal(fake.calls.filter((c) => isOutLink(c.url)).length, 1, '鉴权失败不该重试')
    })
  })

  test('「签名校验失败」本身也不重试，原样报给界面', async () => {
    await withPlugin((entry) => {
      if (entry.url.includes('qryRoutePolicy')) return { body: routeOk }
      if (isOutLink(entry.url)) {
        return { body: { success: false, code: '1010010014', message: '签名校验失败' } }
      }
      throw new Error('unexpected outbound url ' + entry.url)
    }, async (ctx, fake) => {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list')
      assert.equal(res.status, 400, res.text)
      assert.match(JSON.parse(res.text).error, /签名校验失败/)
      assert.equal(fake.calls.filter((c) => isOutLink(c.url)).length, 1, '签名失败不该重试')
    })
  })
})
