/**
 * 0.6.8 新功能：粘贴分享链接 → 查看分享文件 → 转存到指定文件夹。
 *
 * 覆盖：
 *   · parseShareLink 能认几种常见 139 分享链形态并抽出 linkID / 提取码（纯函数）；
 *   · /share/info 路由：打到 share 域 getOutLinkInfoV6，正确解析 caLst / coLst；
 *   · /share/save 路由：打到 createOuterLinkBatchOprTask，轮询 queryBatchOprTaskDetail 到 Succeed；
 *     并用对称密钥解开请求体，确认真实发出的字段（linkID / newCatalogID / 选择项）没走样。
 *
 * 跑法：node --test test/share-link.068.test.js
 */

import { createServer, request as httpRequest } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDecipheriv } from 'node:crypto'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

const { apply, __test } = await import('../lib/index.js')

const FAKE_ACCOUNT = '13800000000'
const SHARE_KEY = Buffer.from('PVGDwmcvfs1uV3d1', 'utf8')

/** 解开 shareCall 发给 share 域的 AES-128-CBC 信封（IV 前置）。 */
function decryptShareBody(bodyText) {
  const raw = Buffer.from(String(bodyText || ''), 'base64')
  const iv = raw.subarray(0, 16)
  const decipher = createDecipheriv('aes-128-cbc', SHARE_KEY, iv)
  const plain = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8')
  return JSON.parse(plain)
}

function seedCredential(dir) {
  const store = __test.createCredentialStore(dir, [])
  const expiration = Date.now() + 30 * 24 * 60 * 60 * 1000
  const raw = `pc:${FAKE_ACCOUNT}:fake-token-part|a|b|${expiration}`
  store.write({ authorization: Buffer.from(raw, 'utf8').toString('base64'), userDomainId: 'ud-test' })
  store.dispose?.()
}

function fakeFetch(responder) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const entry = { url: String(url), body: String(init.body ?? ''), method: init.method || 'GET' }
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

function post(port, path, payload) {
  const body = JSON.stringify(payload ?? {})
  return new Promise((resolvePost, rejectPost) => {
    const req = httpRequest({
      host: '127.0.0.1', port, method: 'POST', path, setHost: false,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-dsh-mcloud': '1',
        'content-length': Buffer.byteLength(body),
        [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolvePost({ status: res.statusCode, text }))
    })
    req.on('error', rejectPost)
    req.write(body)
    req.end()
  })
}

async function withPlugin(responder, run) {
  const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-068sl-cred-'))
  const downloadDir = mkdtempSync(join(tmpdir(), 'mcloud-068sl-dl-'))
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

describe('0.6.8 分享链接解析（纯函数）', () => {
  const { parseShareLink } = __test
  test('带命名 linkID 的完整链接', () => {
    const r = parseShareLink('https://yun.139.com/shareweb/?linkID=ABCD1234&needPassword=true')
    assert.equal(r.linkId, 'ABCD1234')
    assert.equal(r.url.includes('linkID='), true)
  })

  test('hash 路由 /w/i/<id> + pwd 提取码', () => {
    const r = parseShareLink('https://yun.139.com/shareweb/#/w/i/ABCD1234?pwd=xy12')
    assert.equal(r.linkId, 'ABCD1234')
    assert.equal(r.passwd, 'xy12')
  })

  test('路径 /w/i/<id> + 中文「提取码」', () => {
    const r = parseShareLink('请看 https://yun.139.com/w/i/ID9999 提取码：ab12')
    assert.equal(r.linkId, 'ID9999')
    assert.equal(r.passwd, 'ab12')
  })

  test('短链 /m/i?<token> 把 token 当 linkID 兜底', () => {
    const r = parseShareLink('https://caiyun.139.com/m/i?2abcDEF123')
    assert.equal(r.linkId, '2abcDEF123')
  })

  test('非 URL 文本里的 linkID= 也能抓到', () => {
    const r = parseShareLink('linkID=QQQQ1234&needPassword=true')
    assert.equal(r.linkId, 'QQQQ1234')
  })

  test('纯编号 / 纯 token 直接当 linkID', () => {
    assert.equal(parseShareLink('PLAINID123').linkId, 'PLAINID123')
  })

  test('空串返回空', () => {
    assert.deepEqual(parseShareLink(''), { linkId: '', passwd: '', url: '' })
    assert.deepEqual(parseShareLink(null), { linkId: '', passwd: '', url: '' })
  })
})

describe('0.6.8 分享者账号归一化（转存用）', () => {
  const { normalizeOwnerAccount } = __test
  test('+86 前缀 / 带符号都能归一成手机号', () => {
    assert.equal(normalizeOwnerAccount('+8613911112222'), '13911112222')
    assert.equal(normalizeOwnerAccount('8613911112222'), '13911112222')
    assert.equal(normalizeOwnerAccount('139-1111-2222'), '13911112222')
  })
  test('脱敏号 / 空值不能用（交给回退）', () => {
    assert.equal(normalizeOwnerAccount('138****0000'), '')
    assert.equal(normalizeOwnerAccount(''), '')
    assert.equal(normalizeOwnerAccount(null), '')
  })
})

describe('0.6.8 /share/info 查看分享内容', () => {
  test('成功：解析 caLst / coLst，并确认请求字段', async () => {
    await withPlugin(
      (entry) => {
        if (entry.url.includes('getOutLinkInfoV6')) {
          return {
            success: true,
            data: {
              pCaID: 'root',
              linkName: '我的分享',
              owner: '+8613911112222',
              needPassword: true,
              caLst: [{ caID: 'CA1', caName: '子文件夹', udTime: '20240101000000' }],
              coLst: [{ coID: 'CO1', coName: 'a.txt', coSize: 12, coType: 1, udTime: '20240101000000' }],
            },
          }
        }
        return { success: true, data: {} }
      },
      async (ctx, fake) => {
        const link = encodeURIComponent('https://yun.139.com/shareweb/?linkID=ABCD1234')
        const res = await get(ctx.port, `/api/dsh-mcloud/share/info?link=${link}&passwd=xy12`)
        assert.equal(res.status, 200, res.text)
        const doc = JSON.parse(res.text)
        assert.equal(doc.ok, true)
        assert.equal(doc.linkId, 'ABCD1234')
        assert.equal(doc.entries.length, 2)
        assert.equal(doc.folders.length, 1)
        assert.equal(doc.files.length, 1)
        assert.equal(doc.files[0].name, 'a.txt')
        assert.equal(doc.files[0].size, 12)
        assert.equal(doc.ownerAccount, '13911112222', '没有从响应里解析出分享者账号')
        assert.equal(doc.needPassword, true)

        const infoCall = fake.calls.find((c) => c.url.includes('getOutLinkInfoV6'))
        assert.ok(infoCall, '没有打到 getOutLinkInfoV6')
        const plain = decryptShareBody(infoCall.body)
        assert.equal(plain.getOutLinkInfoReq.linkID, 'ABCD1234')
        assert.equal(plain.getOutLinkInfoReq.passwd, 'xy12')
        assert.equal(plain.getOutLinkInfoReq.pCaID, 'root')
        assert.equal(plain.getOutLinkInfoReq.account, FAKE_ACCOUNT)
      },
    )
  })

  test('链接里识别不出 linkID → 400 且原因清楚', async () => {
    await withPlugin(
      () => ({ success: true, data: {} }),
      async (ctx) => {
        const res = await get(ctx.port, `/api/dsh-mcloud/share/info?link=${encodeURIComponent('随便一段没有编号的话')}`)
        assert.equal(res.status, 400)
        assert.match(JSON.parse(res.text).error, /分享编号|linkID/)
      },
    )
  })
})

describe('0.6.8 /share/save 转存到指定文件夹', () => {
  test('成功：创建任务 → 轮询到 Succeed，请求字段正确', async () => {
    await withPlugin(
      (entry) => {
        if (entry.url.includes('createOuterLinkBatchOprTask')) {
          return { success: true, data: { taskId: 'T-1' } }
        }
        if (entry.url.includes('queryBatchOprTaskDetail')) {
          return { success: true, data: { batchOprTask: { status: 'Succeed' } } }
        }
        return { success: true, data: {} }
      },
      async (ctx, fake) => {
        const res = await post(ctx.port, '/api/dsh-mcloud/share/save', {
          link: 'https://yun.139.com/shareweb/?linkID=ABCD1234',
          passwd: 'xy12',
          ownerAccount: '13911112222',
          needPassword: true,
          name: '我的分享',
          toParentFileId: 'DEST-9',
          contentIds: ['CO1'],
          catalogIds: ['CA1'],
        })
        assert.equal(res.status, 200, res.text)
        const doc = JSON.parse(res.text)
        assert.equal(doc.ok, true)
        assert.equal(doc.settled, true)
        assert.equal(doc.status, 'Succeed')
        assert.equal(doc.saved, 2)

        const createCall = fake.calls.find((c) => c.url.includes('createOuterLinkBatchOprTask'))
        assert.ok(createCall, '没有打到 createOuterLinkBatchOprTask')
        const plain = decryptShareBody(createCall.body)
        const req = plain.createOuterLinkBatchOprTaskReq
        assert.equal(req.linkID, 'ABCD1234')
        assert.equal(req.needPassword, true, 'needPassword 应该是布尔值（不是提取码字符串）')
        assert.equal(req.msisdn, FAKE_ACCOUNT)
        assert.equal(req.ownerAccount, '13911112222', '没有带上分享者账号（会导致用户账号鉴权失败）')
        assert.equal(req.actionType, 310)
        assert.equal(req.taskInfo.linkID, 'ABCD1234', 'taskInfo.linkID 缺失')
        assert.equal(req.taskInfo.newCatalogID, 'DEST-9')
        assert.equal(req.taskInfo.newCatalogName, '我的分享')
        assert.equal(req.taskInfo.needPassword, true)
        assert.deepEqual(req.taskInfo.contentInfoList, ['CO1'])
        assert.deepEqual(req.taskInfo.catalogInfoList, ['CA1'])

        assert.ok(fake.calls.some((c) => c.url.includes('queryBatchOprTaskDetail')), '没有轮询任务状态')
      },
    )
  })

  test('没选任何文件 → 400', async () => {
    await withPlugin(
      () => ({ success: true, data: {} }),
      async (ctx) => {
        const res = await post(ctx.port, '/api/dsh-mcloud/share/save', {
          link: 'https://yun.139.com/shareweb/?linkID=ABCD1234',
          toParentFileId: 'DEST-9',
        })
        assert.equal(res.status, 400)
        assert.match(JSON.parse(res.text).error, /没有选中/)
      },
    )
  })
})
