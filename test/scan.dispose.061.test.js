/**
 * 0.6.1 问题 3 / 4 的宿主行为测试（真会话对象 + 假 fetch，不联网）。
 *
 * 问题 3：扫码会话 dispose() 没有真正清掉 skey / AESKey。
 *   验收：扫码成功 / 过期 / 取消后，会话对象里已无 skey、aesKey 残留；
 *         再次扫码生成的是全新的值；index.js 的 scanSession.qr 被置 null。
 *
 * 问题 4：扫码轮询把未知错误码（含 9999）都当「还没扫」，会空等满 5 分钟。
 *   验收：连续几轮 9999 在约 6 秒内变成失败；200059541 仍正常等待。
 *
 * 跑法：node --test test/scan.dispose.061.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { generateKeyPairSync, createCipheriv } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createQrSession,
  stateFromCode,
  QR_POLL_INTERVAL_MS,
  UNKNOWN_CODE_LIMIT,
} from '../lib/qr-login.js'

const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

/** 现造一对 RSA 密钥，让会话真的能建起来（假公钥签不动）。 */
function makePublicKey() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
  return publicKey
    .export({ type: 'spki', format: 'pem' })
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '')
}

/**
 * 假上游。`pollResponses` 里每一项是对象（自动 JSON.stringify）或字符串。
 * 每条响应都会记下来，便于断言「dispose 后一个请求都不再发」。
 */
function fakeFetch(pollResponses) {
  let index = 0
  const calls = []
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers, body: init?.body })
      if (String(url).includes('getRsaPublicKey')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ success: true, data: { publicKey: makePublicKey() } }),
        }
      }
      const next = pollResponses[Math.min(index, pollResponses.length - 1)]
      index += 1
      const text = typeof next === 'string' ? next : JSON.stringify(next)
      return { ok: true, status: 200, text: async () => text }
    },
  }
}

// ================================================================
// 问题 3：dispose 真的清掉敏感字段
// ================================================================
describe('0.6.1 问题 3：dispose 清掉 skey / AESKey', () => {
  test('dispose() 之后不残留：disposed 为 true，且 poll 不再发请求', async () => {
    const fake = fakeFetch([{ success: false, code: '200059541', message: '未找到设备的二维码信息' }])
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    assert.equal(session.disposed, false, '新会话不该已经是 disposed')
    const callsBefore = fake.calls.length

    session.dispose()
    assert.equal(session.disposed, true, 'dispose 之后 skey / aesKey 仍然在闭包里')
    const state = await session.poll()
    assert.equal(state.state, 'cancelled')
    assert.equal(fake.calls.length, callsBefore, 'dispose 之后还在往上游发请求（会带着 skey）')
  })

  test('登录成功后敏感字段立刻清掉（不等 dispose）', async () => {
    const plain = JSON.stringify({ account: '13800000000', authToken: 'tok', userDomainId: 'ud' })
    const cipher = createCipheriv('aes-128-ecb', Buffer.from('qPqDw263XgFgL3u8', 'utf8'), null)
    const hex = Buffer.concat([cipher.update(plain), cipher.final()]).toString('hex')
    const fake = fakeFetch([{ success: true, data: hex }])
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    const result = await session.poll()
    assert.equal(result.state, 'done')
    assert.equal(result.authorization, Buffer.from('pc:13800000000:tok', 'utf8').toString('base64'))
    // 令牌已经拿到，skey 用一次就废：成功的同一轮就该清掉
    const before = fake.calls.length
    await session.poll()
    assert.equal(fake.calls.length, before, '登录成功后还在轮询（skey 没清）')
  })

  test('两次会话的 sID / dID / skey 全是新的', async () => {
    const a = await createQrSession({ fetchImpl: fakeFetch(['{}']).fetchImpl })
    const b = await createQrSession({ fetchImpl: fakeFetch(['{}']).fetchImpl })
    assert.notEqual(a.content, b.content, '两次扫码的二维码内容一样（sID/dID 复用）')
  })

  test('宿主 disposeScanSession 把 session.qr 置 null', () => {
    const at = INDEX_SRC.indexOf('function disposeScanSession')
    assert.ok(at > 0, '找不到 disposeScanSession')
    const body = INDEX_SRC.slice(at, at + 800)
    assert.match(body, /session\.qr\.dispose/, '没有调 qr.dispose()')
    assert.match(body, /session\.qr = null/, '调用 dispose 之后没把 session.qr 丢掉')
  })
})

// ================================================================
// 问题 4：未知错误码不能空等
// ================================================================
describe('0.6.1 问题 4：连续未知码判失败', () => {
  test('连续 9999：第 UNKNOWN_CODE_LIMIT 轮就 error（约 6 秒，不是 5 分钟）', async () => {
    const fake = fakeFetch([{ success: false, code: '9999', message: '登录失败！' }])
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    let state = null
    for (let i = 0; i < UNKNOWN_CODE_LIMIT; i += 1) state = await session.poll()
    assert.equal(state.state, 'error', '连续 9999 仍停在 waiting —— 用户会空等到二维码过期')
    assert.match(state.message, /扫码登录失败/)
    // 3 轮 × 2 秒 = 6 秒；这里顺带钉住轮询间隔没被改慢
    assert.ok(UNKNOWN_CODE_LIMIT * QR_POLL_INTERVAL_MS <= 6000, '判失败要超过 6 秒了')
  })

  test('200059541 连续 6 轮都还是等待', async () => {
    const fake = fakeFetch([{ success: false, code: '200059541', message: '未找到设备的二维码信息' }])
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    for (let i = 0; i < 6; i += 1) {
      const state = await session.poll()
      assert.equal(state.state, 'waiting', `第 ${i + 1} 轮 200059541 被误判成 ${state.state}`)
    }
  })

  test('未知码 + 正常等待交替：累计清零，不会误判', async () => {
    const fake = fakeFetch([
      { success: false, code: '9999', message: '登录失败！' },
      { success: false, code: '200059541', message: '未找到设备的二维码信息' },
      { success: false, code: '9999', message: '登录失败！' },
      { success: false, code: '9999', message: '登录失败！' },
    ])
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    assert.equal((await session.poll()).state, 'waiting') // 9999 #1
    assert.equal((await session.poll()).state, 'waiting') // 200059541 → 清零
    assert.equal((await session.poll()).state, 'waiting') // 9999 #1（重新数）
    assert.equal((await session.poll()).state, 'waiting') // 9999 #2
  })

  test('明确失败码（543）第一轮就报错，不等累计', () => {
    assert.equal(stateFromCode('200059543').state, 'error')
  })

  test('已扫 / 过期 / 取消不受未知码计数影响', () => {
    assert.equal(stateFromCode('200059548', '', 5).state, 'scanned')
    assert.equal(stateFromCode('200059542', '', 5).state, 'expired')
    assert.equal(stateFromCode('200059549', '', 5).state, 'cancelled')
  })
})

// ================================================================
// 端到端：直接调真实路由 handler（不开端口，免得 keep-alive 拖住进程）
// ================================================================
describe('0.6.1 问题 3：真路由上的扫码会话', () => {
  /** 最小 req/res：只满足 guard / readJsonBody / writeJson 用到的那些成员。 */
  function fakeRes() {
    return {
      status: 0,
      headers: null,
      body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
    }
  }

  function fakeReq({ method = 'POST', path, headers = {}, body = '' }) {
    const emitter = {
      method,
      url: path,
      headers,
      /** 安全闸第一道看的就是它：必须像一条真的环回连接。 */
      socket: { remoteAddress: '127.0.0.1' },
      on(event, handler) {
        if (event === 'data' && body) handler(Buffer.from(body))
        if (event === 'end') handler()
        return emitter
      },
      destroy() {},
    }
    return emitter
  }

  function invoke(route, { path, headers, body, method }) {
    const res = fakeRes()
    const req = fakeReq({
      method: method || 'POST',
      path: path || route.path,
      headers: {
        host: '127.0.0.1:59999',
        origin: 'http://127.0.0.1:59999',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        // 0.6.5 问题 1：per-request 令牌
        'x-dsh-mcloud-token': 'test-http-token-0.6.5',
        'content-length': String(Buffer.byteLength(body || '')),
        ...headers,
      },
      body: body || '',
    })
    return Promise.resolve(route.handler(req, res)).then(() => ({
      status: res.status,
      json: res.body ? JSON.parse(res.body) : null,
    }))
  }

  test('取消后不再下发二维码；再次扫码是全新的二维码', async (t) => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-scan-test-'))
    process.env.DSH_MCLOUD_CREDENTIAL_DIR = credentialDir
    t.after(() => rmSync(credentialDir, { recursive: true, force: true }))

    const fake = fakeFetch([{ success: false, code: '200059541', message: '未找到设备的二维码信息' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = fake.fetchImpl

    const routes = []
    const webServer = {
      host: '127.0.0.1',
      port: 59999,
      protocol: 'http:',
      register(route) { routes.push(route); return () => {} },
    }
    const find = (p) => {
      const route = routes.find((item) => item.kind === 'exact' && item.path === p)
      assert.ok(route, '没有注册路由 ' + p)
      return route
    }

    let started = false
    try {
      const { apply } = await import('../lib/index.js')
      const ctx = {
        logger: { warn() {}, info() {}, error() {} },
        tools: { register: () => () => {} },
        effect: (factory) => { factory() },
        on() {},
        inject(names, callback) { callback({ webServer, effect: (factory) => { factory() } }) },
      }
      apply(ctx, { __testHttpToken: 'test-http-token-0.6.5' })

      const started1 = await invoke(find('/api/dsh-mcloud/scan/start'), { body: '{}' })
      started = true
      assert.equal(started1.status, 200, JSON.stringify(started1.json))
      const status1 = await invoke(find('/api/dsh-mcloud/scan/status'), {
        method: 'GET', body: '',
      })
      assert.equal(status1.json.state, 'waiting', '扫码会话没进入等待态')
      assert.match(String(status1.json.qrDataUrl || ''), /^data:image\//, '没有下发二维码图片')
      const firstQr = String(status1.json.qrDataUrl)

      // 取消：之后不应再下发二维码
      const cancelled = await invoke(find('/api/dsh-mcloud/scan/cancel'), { body: '{}' })
      assert.equal(cancelled.json.cancelled, true, '取消没有生效')
      const afterCancel = await invoke(find('/api/dsh-mcloud/scan/status'), { method: 'GET', body: '' })
      assert.equal(afterCancel.json.state, 'cancelled')
      assert.equal(afterCancel.json.qrDataUrl, '', '取消后还在下发二维码（会话没清干净）')

      // 再扫一次：二维码内容必须是全新的（sID / dID / skey 都重新生成）
      const started2 = await invoke(find('/api/dsh-mcloud/scan/start'), { body: '{}' })
      assert.equal(started2.status, 200, JSON.stringify(started2.json))
      const status2 = await invoke(find('/api/dsh-mcloud/scan/status'), { method: 'GET', body: '' })
      const secondQr = String(status2.json.qrDataUrl || '')
      assert.match(secondQr, /^data:image\//, '第二次扫码没生成二维码')
      assert.notEqual(secondQr, firstQr, '第二次扫码的二维码和第一次一模一样（sID/dID 复用了）')
    } finally {
      // 会话里那个 2 秒 interval 必须停掉，否则 node --test 不会退出
      if (started) {
        try {
          await invoke(find('/api/dsh-mcloud/scan/cancel'), { body: '{}' })
        } catch {
          /* 已经关了 */
        }
      }
      globalThis.fetch = realFetch
      rmSync(credentialDir, { recursive: true, force: true })
    }
  })
})
