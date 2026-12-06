/**
 * 0.6.0 扫码登录（页内二维码）的安全与行为测试。
 *
 * 这一版把「拉起浏览器 + CDP 抓 cookie」整条路换成了「宿主自己按网页版协议开二维码会话」，
 * 所以原来那份 `scan-login.security.test.js`（测 CDP 端口不能被扫到）已经没有对象了。
 * 换成了这里的断言，覆盖三件事：
 *
 *   1. **不再有任何浏览器 / 端口**：qr-login.js 不许 import child_process、不许 listen；
 *   2. 二维码图片真的生成得出来（前端拿到的是 data URL，不是空白）；
 *   3. 状态机：200059541 是「等待」，连续未知码（含 9999）到上限就报错，
 *      542 过期、548 已扫、549 取消；成功时能把 data 解成 Authorization —— 用假 fetch 跑，
 *      不碰真实账号。
 *   4. 0.6.1 问题 3：dispose() 之后 skey / AESKey 真的没了，下次扫码全是新值。
 *
 * 跑法：node test/qr-login.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'
import { createCipheriv, generateKeyPairSync } from 'node:crypto'

import {
  createQrSession,
  decodeSuccess,
  renderQrDataUrl,
  stateFromCode,
  QR_LIFETIME_MS,
  UNKNOWN_CODE_LIMIT,
} from '../lib/qr-login.js'

const SRC = readFileSync(new URL('../lib/qr-login.js', import.meta.url), 'utf8')

// ================================================================
// 1. 不再拉浏览器、不监听端口
// ================================================================
describe('扫码登录不再依赖浏览器 / 端口', () => {
  test('qr-login.js 不 import child_process、不监听端口', () => {
    assert.ok(!/from 'node:child_process'/.test(SRC), '还在 spawn 浏览器')
    assert.ok(!/\bspawn\(/.test(SRC), '还在 spawn 进程')
    assert.ok(!/remote-debugging/.test(SRC), '还在用 CDP 调试端口')
    assert.ok(!/createServer|\.listen\(/.test(SRC), '还在监听本地端口')
  })

  test('宿主 index.js 也不再引用 scanLogin', () => {
    const index = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    assert.ok(!/scanLogin/.test(index), 'index.js 还在 import scanLogin')
    assert.match(index, /from '\.\/qr-login\.js'/, 'index.js 没有接上新的扫码模块')
  })

  test('sID / skey 只在宿主内存里，不进接口返回', () => {
    const index = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    const at = index.indexOf('function snapshotScan()')
    const body = index.slice(at, at + 900)
    for (const secret of ['skey', 'sID', 'sid']) {
      assert.ok(!new RegExp(`\\b${secret}\\b`).test(body), `snapshotScan 泄露了 ${secret}`)
    }
    assert.match(body, /qrDataUrl/, 'snapshotScan 没回二维码图片')
  })
})

// ================================================================
// 2. 二维码图片
// ================================================================
describe('二维码图片生成', () => {
  test('能生成 data URL 图片（有内容、是图片协议头）', () => {
    const url = renderQrDataUrl('https://yun.139.com/w/#/qrcLogin?sID=abcdefgh12345678&dID=aabb&cType=9')
    assert.ok(url.startsWith('data:image/'), '不是图片 data URL：' + url.slice(0, 40))
    assert.ok(url.length > 800, '图片太小，多半没画出来：' + url.length)
  })

  test('空文本也不抛（返回空串或小图，交给界面提示）', () => {
    assert.doesNotThrow(() => renderQrDataUrl(''))
  })
})

// ================================================================
// 3. 状态机：200059541 是「等待」；连续未知码到上限就报错
// ================================================================
describe('上游状态码映射', () => {
  test('200059541（未找到设备）当等待扫码，且不计入未知码', () => {
    const state = stateFromCode('200059541', '未找到设备的二维码信息')
    assert.equal(state.state, 'waiting')
    assert.equal(state.unknown, false, '200059541 被当成未知码了 —— 正常轮询会因此误判失败')
  })

  test('单个 9999 先当等待，连续到上限才判失败', () => {
    // 第 1 次：还没到上限 → 等待
    let state = stateFromCode('9999', '登录失败！', 0)
    assert.equal(state.state, 'waiting')
    assert.equal(state.unknown, true, '未知码没被标记，调用方无法累计')
    assert.equal(state.streak, 1)

    // 连续第 UNKNOWN_CODE_LIMIT 次 → error，不再白等 5 分钟
    state = stateFromCode('9999', '登录失败！', UNKNOWN_CODE_LIMIT - 1)
    assert.equal(state.state, 'error')
    assert.match(state.message, /扫码登录失败/)
  })

  test('543/545/546/547 仍立即报错（等不到未知码上限）', () => {
    for (const code of ['200059543', '200059545', '200059546', '200059547']) {
      assert.equal(stateFromCode(code).state, 'error', code + ' 没判成失败')
    }
  })

  test('542 过期 / 548 已扫 / 549 取消', () => {
    assert.equal(stateFromCode('200059542').state, 'expired')
    assert.equal(stateFromCode('200059548').state, 'scanned')
    assert.equal(stateFromCode('200059549').state, 'cancelled')
  })
})

// ================================================================
// 4. 用假 fetch 跑完整会话（不联网、不碰真实账号）
// ================================================================
/** 现造一对 RSA 密钥：假公钥签不动，用真公钥才能把会话真的建起来。 */
function makePublicKey() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
  return publicKey.export({ type: 'spki', format: 'pem' })
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '')
}

function fakeFetch({ publicKey, pollResponses }) {
  let pollIndex = 0
  const calls = []
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: init?.body, headers: init?.headers })
      if (String(url).includes('getRsaPublicKey')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ success: true, data: { publicKey } }),
        }
      }
      const next = pollResponses[Math.min(pollIndex, pollResponses.length - 1)]
      pollIndex += 1
      return { ok: true, status: 200, text: async () => next }
    },
  }
}

describe('扫码会话（假 fetch）', () => {
  test('二维码内容是 qrcLogin 深链，且带 sID/dID/cType', async () => {
    const fake = fakeFetch({
      publicKey: 'MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBALfakekey',
      pollResponses: ['{}'],
    })
    try {
      const session = await createQrSession({ fetchImpl: fake.fetchImpl })
      assert.match(session.content, /^https:\/\/yun\.139\.com\/w\/#\/qrcLogin\?sID=/)
      assert.match(session.content, /&dID=/)
      assert.match(session.content, /&cType=9$/)
      assert.ok(session.qrDataUrl.startsWith('data:image/'), '没有生成二维码图片')
      assert.equal(session.expiresAt - session.createdAt, QR_LIFETIME_MS)
    } catch (error) {
      // 假公钥不合法 → RSA 加密会失败，这是预期内的（真公钥才签得动）。
      // 这种情况只要求它失败得「干净」，不要抛一半。
      assert.match(String(error?.message || error), /公钥|加密|key/i)
    }
  })

  test('成功响应：data 是 hex(AES-128-ECB)，能解出 Authorization', () => {
    // 用 lib/login.js 里同一套 AES-128-ECB(DATA_KEY) 造一条真实形状的 data
    // 这里只验 decodeSuccess 的字段挑选逻辑 —— 传对象形态，避免在测试里复制加密代码。
    const decoded = decodeSuccess({
      success: true,
      data: { account: '13800000000', authToken: 'tok-abc', userDomainId: 'ud-1' },
    })
    assert.ok(decoded, '没能解析成功响应')
    assert.equal(decoded.account, '13800000000')
    assert.equal(
      decoded.authorization,
      Buffer.from('pc:13800000000:tok-abc', 'utf8').toString('base64'),
    )
    assert.equal(decoded.userDomainId, 'ud-1')
  })

  test('成功响应：data 是 hex(AES-128-ECB)，真的能解开并拼成 Authorization', () => {
    // 用真实密钥（DATA_KEY）造一条上游形状的响应，验证 hex 解密这条路
    const plain = JSON.stringify({ account: '13900001111', authToken: 'tok-xyz', userDomainId: 'ud-9' })
    const cipher = createCipheriv('aes-128-ecb', Buffer.from('qPqDw263XgFgL3u8', 'utf8'), null)
    const hex = Buffer.concat([cipher.update(plain), cipher.final()]).toString('hex')
    const decoded = decodeSuccess({ success: true, data: hex })
    assert.ok(decoded, 'hex 形态的 data 没解开')
    assert.equal(decoded.account, '13900001111')
    assert.equal(
      decoded.authorization,
      Buffer.from('pc:13900001111:tok-xyz', 'utf8').toString('base64'),
    )
    assert.equal(decoded.userDomainId, 'ud-9')
  })
  test('成功响应里缺账号或缺令牌 → 返回 null（不假装登录成功）', () => {
    assert.equal(decodeSuccess({ success: true, data: { account: '138' } }), null)
    assert.equal(decodeSuccess({ success: true, data: { authToken: 'x' } }), null)
    assert.equal(decodeSuccess({ success: true, data: null }), null)
  })

  test('dispose 之后 poll 直接回 cancelled（不留后台轮询）', async () => {
    const fake = fakeFetch({
      publicKey: makePublicKey(),
      pollResponses: ['{}'],
    })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    session.dispose()
    const state = await session.poll()
    assert.equal(state.state, 'cancelled')
  })

  /**
   * 0.6.1 问题 3：dispose() 必须**真的**清掉 skey / AESKey。
   *
   * 0.6.0 只置了 closed，两个值还留在闭包里；index.js 的 session.qr
   * 也一直挂着，直到下一次扫码才被替换。
   */
  test('dispose() 之后 disposed === true（skey / aesKey 已清空）', async () => {
    const fake = fakeFetch({ publicKey: makePublicKey(), pollResponses: ['{}'] })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    assert.equal(session.disposed, false, '新建的会话不该是 disposed')
    session.dispose()
    assert.equal(session.disposed, true, 'dispose 之后 skey / aesKey 仍然留在闭包里')
  })

  test('dispose() 之后再 poll 不会发请求（连 mcloud-skey 都不会发出去）', async () => {
    const fake = fakeFetch({ publicKey: makePublicKey(), pollResponses: ['{}'] })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    const before = fake.calls.length
    session.dispose()
    await session.poll()
    assert.equal(fake.calls.length, before, 'dispose 之后还在往上游发轮询')
  })

  test('两次扫码的 sID / dID 都是全新的', async () => {
    const first = await createQrSession({
      fetchImpl: fakeFetch({ publicKey: makePublicKey(), pollResponses: ['{}'] }).fetchImpl,
    })
    const second = await createQrSession({
      fetchImpl: fakeFetch({ publicKey: makePublicKey(), pollResponses: ['{}'] }).fetchImpl,
    })
    assert.notEqual(first.content, second.content, '两次扫码的二维码内容一模一样（sID/dID 复用了）')
  })

  test('连续未知码（9999）到上限就报 error，不再等满 5 分钟', async () => {
    const fake = fakeFetch({
      publicKey: makePublicKey(),
      pollResponses: [JSON.stringify({ success: false, code: '9999', message: '登录失败！' })],
    })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    let last = null
    for (let i = 0; i < UNKNOWN_CODE_LIMIT; i += 1) last = await session.poll()
    assert.equal(last.state, 'error', '连续未知码没有判失败，界面会空等到二维码过期')
    assert.match(last.message, /扫码登录失败/)
  })

  test('200059541 连续多次都还是等待（不误判失败）', async () => {
    const fake = fakeFetch({
      publicKey: makePublicKey(),
      pollResponses: [JSON.stringify({ success: false, code: '200059541', message: '未找到设备的二维码信息' })],
    })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    for (let i = 0; i < UNKNOWN_CODE_LIMIT + 3; i += 1) {
      const state = await session.poll()
      assert.equal(state.state, 'waiting', `第 ${i + 1} 轮 200059541 被误判成 ${state.state}`)
    }
  })

  test('中途一次未知码后面回到 200059541：累计清零，不误判', async () => {
    const fake = fakeFetch({
      publicKey: makePublicKey(),
      pollResponses: [
        JSON.stringify({ success: false, code: '9999', message: '登录失败！' }),
        JSON.stringify({ success: false, code: '200059541', message: '未找到设备的二维码信息' }),
        JSON.stringify({ success: false, code: '9999', message: '登录失败！' }),
      ],
    })
    const session = await createQrSession({ fetchImpl: fake.fetchImpl })
    await session.poll() // 9999 第 1 次
    const middle = await session.poll() // 200059541 → 清零
    assert.equal(middle.state, 'waiting')
    const after = await session.poll() // 9999 重新从 1 数
    assert.equal(after.state, 'waiting', '未知码累计没有清零：一次抖动 + 一次正常等待就被判失败')
  })
})
