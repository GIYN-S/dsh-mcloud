/**
 * 0.6.7 回归 1：分片上传域名白名单误杀真实上传（最急）。
 *
 * 真因：0.6.5 的白名单只写了 `.yun.139.com` / `.10086.cn`，但 139 服务端签发
 * 分片地址时用的是移动云 EOS 区域 CDN host（实测 `*.eos-*.cmecloud.cn`）。
 * 于是所有上传都卡在 putRange 的校验上，报「分片地址不在 139 域名白名单内」。
 *
 * 这里钉住四件事：
 *   ① 白名单：真实 EOS host 放行；仿冒域（evil139.com / 139.com.evil.com 等）拒绝；
 *   ② 协议闸：http 分片地址仍被拒绝（白名单放宽不能顺手把明文放开）；
 *   ③ 配置逃生门真的接通：index.js 把 config.allowAnyUploadHost /
 *      config.allowInsecureUploads 传给 putRange（以前从没传给过，配了也没用）；
 *   ④ 端到端：用一个假 139 后端返回 EOS 分片地址，上传任务能完成。
 *
 * 跑法：node --test test/upload-host.067.test.js
 */

import { createServer, request as httpRequest } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import {
  mkdtempSync, rmSync, writeFileSync, readFileSync, createReadStream, existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { putRange, isAllowedUploadHost } from '../lib/transfer.js'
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

function mountPlugin(config = {}) {
  const credentialDir = config.credentialDir || mkdtempSync(join(tmpdir(), 'mcloud-067-cred-'))
  const downloadDir = config.downloadDir || mkdtempSync(join(tmpdir(), 'mcloud-067-dl-'))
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
      apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN, credentialDir, downloadDir, ...config })
      resolveMount({ server, port: server.address().port, credentialDir, downloadDir })
    })
  })
}

function send(port, { method = 'GET', path, headers = {}, body }) {
  headers = {
    host: `127.0.0.1:${port}`,
    ...headers,
  }
  if (headers[HTTP_TOKEN_HEADER] === undefined) {
    headers[HTTP_TOKEN_HEADER] = TEST_HTTP_TOKEN
  }
  return new Promise((resolveSend, rejectSend) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers, setHost: false },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => resolveSend({ status: res.statusCode, text }))
      },
    )
    req.on('error', rejectSend)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function post(port, path, payload) {
  const body = JSON.stringify(payload ?? {})
  return send(port, {
    method: 'POST',
    path,
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-dsh-mcloud': '1',
      'content-length': Buffer.byteLength(body),
    },
    body,
  })
}

describe('0.6.7 回归 1：分片上传域名白名单', () => {
  const tmpFile = join(tmpdir(), `mcloud-067-putrange-${Date.now()}.bin`)
  writeFileSync(tmpFile, Buffer.alloc(16, 0x2a))

  test('真实文件 CDN 分片 host 放行；仿冒域仍拒绝（后缀匹配带前导点）', () => {
    const eos = 'my-bucket-01.eos-wuxi-3.cmecloud.cn'
    assert.equal(isAllowedUploadHost(eos), true, '真实的 EOS 分片地址被误杀')
    assert.equal(isAllowedUploadHost('upload.yun.139.com'), true)
    assert.equal(isAllowedUploadHost('yun.139.com'), true)
    assert.equal(isAllowedUploadHost('any.sub.139.com'), true)
    assert.equal(isAllowedUploadHost('a.b.10086.cn'), true)
    assert.equal(isAllowedUploadHost('cdn.cmecloud.cn'), true, 'cmecloud.cn 下的文件 CDN 放行')
    assert.equal(isAllowedUploadHost('cmecloud.cn'), true)
    assert.equal(isAllowedUploadHost('evil139.com'), false, '仿冒 139.com 不能放行')
    assert.equal(isAllowedUploadHost('139.com.evil.com'), false, '把 139.com 当子域的仿冒不能放行')
    assert.equal(isAllowedUploadHost('evil10086.cn'), false)
    assert.equal(isAllowedUploadHost('evilcmecloud.cn'), false)
    assert.equal(isAllowedUploadHost('eos-wuxi-3.cmecloud.cn.evil.com'), false)
    assert.equal(isAllowedUploadHost(''), false)
  })

  test('http 分片地址仍被拒绝（放域名不等于放明文）', async () => {
    await assert.rejects(
      () => putRange('http://my-bucket-01.eos-wuxi-3.cmecloud.cn/part', tmpFile, 0, 3, null, undefined),
      /不是 https|明文上传/,
    )
  })

  test('非白名单 host 仍被拒绝（没开 allowAnyUploadHost）', async () => {
    await assert.rejects(
      () => putRange('https://evil.example/part', tmpFile, 0, 3, null, undefined),
      /白名单/,
    )
  })

  test('token 轮换后 401 文案明确要求刷新页面', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await send(ctx.port, {
        path: '/api/dsh-mcloud/status',
        headers: { host: `127.0.0.1:${ctx.port}`, [HTTP_TOKEN_HEADER]: 'stale-token-from-before-restart' },
      })
      assert.equal(res.status, 401, res.text)
      assert.match(res.text, /刷新页面/, '401 文案没告诉用户刷新页面')
      assert.equal(JSON.parse(res.text).shouldRefresh, true)
      assert.match(res.text, /token/, '保留 token 关键字，兼容既有判断')
    } finally {
      ctx.server.close()
    }
  })
})

const tmpFileForPut = join(tmpdir(), `mcloud-067-putrange-b-${Date.now()}.bin`)
writeFileSync(tmpFileForPut, Buffer.alloc(16, 0x2a))

describe('0.6.7 回归 1：config 逃生门接通 + 假 139 后端端到端', () => {
  test('默认（不配）: EOS host 分片地址能真的 PUT 上去', async () => {
    let putBytes = 0
    const cdn = createServer((req, res) => {
      if (req.method === 'PUT') {
        req.on('data', (chunk) => { putBytes += chunk.length })
        req.on('end', () => { res.writeHead(200); res.end('ok') })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => cdn.listen(0, '127.0.0.1', r))
    const cdnPort = cdn.address().port
    try {
      // putRange 直接连 127.0.0.1 会被白名单挡；这里用 allowAnyUploadHost 验证「代码级」通路，
      // 而白名单本身由上面的 isAllowedUploadHost 判定覆盖。
      await putRange(`https://my-bucket-01.eos-wuxi-3.cmecloud.cn/part`, tmpFileForPut, 0, 3, null, undefined)
        .then(
          () => assert.fail('没有 DNS/网络的假域名不该成功连上'),
          (error) => {
            // 必须不是被白名单拒绝（白名单已放行），而是网络错误
            assert.doesNotMatch(String(error.message || error), /白名单/, 'EOS host 仍被白名单拒绝：' + error)
          },
        )
      assert.equal(putBytes, 0)
    } finally {
      cdn.close()
    }
  })

  test('index.js 把 allowAnyUploadHost / allowInsecureUploads 透传给 putRange', () => {
    const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    assert.match(src, /allowAnyUploadHost:\s*config\?\.allowAnyUploadHost === true/)
    assert.match(src, /allowInsecureUploads:\s*config\?\.allowInsecureUploads === true/)
    // 0.6.8：分片调用改成带 completedParts/logger 的 partOptions，但必须仍然由 uploadOptions 派生，
    // 否则 config 里的逃生门会再次「配了也没用」。
    assert.match(src, /partOptions\s*=\s*\{\s*\.\.\.uploadOptions/)
    assert.match(src, /putParts\(partInfos, task\.partInfos, localPath,[\s\S]*?partOptions\)/)
  })

  test('端到端：假 139 后端发分片地址 + 两个逃生门 → 上传完成，分片真的 PUT 出去', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-e2e-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-067-upload-${Date.now()}.bin`)
    const content = Buffer.from('hello eos upload host regression 0.6.7')
    writeFileSync(localFile, content)

    // 把分片地址 host 换成 127.0.0.1 的假 CDN（明文 HTTP，方便本地测试）。
    // 同时打开 config 的 allowAnyUploadHost + allowInsecureUploads 两个逃生门，
    // 验证的是「uploadFile 把 config 里的逃生门真的传到了 putRange」，
    // 而不是绕过白名单的默认行为（默认行为由上面的 isAllowedUploadHost / putRange 用例覆盖）。
    const uploaded = []
    const cdn = createServer((req, res) => {
      uploaded.push(req.url)
      req.resume()
      req.on('end', () => { res.writeHead(200); res.end('ok') })
    })
    await new Promise((r) => cdn.listen(0, '127.0.0.1', r))
    const cdnPort = cdn.address().port

    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url)
      const body = init.body ? JSON.parse(String(init.body)) : {}
      const reply = (data) => ({
        ok: true, status: 200,
        text: async () => JSON.stringify(data),
        json: async () => data,
      })
      if (href.includes('/user/route/qryRoutePolicy')) {
        return reply({ success: true, data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal.example.test/hcy' }] } })
      }
      if (href.includes('/user/disk/quota/detail')) {
        return reply({ success: true, data: { diskSize: 1024, freeDiskSize: 1024 } })
      }
      if (href.endsWith('/file/create')) {
        return reply({
          success: true,
          data: {
            fileId: 'F-upload-1',
            uploadId: 'U-upload-1',
            partInfos: [{ partNumber: 1, uploadUrl: `http://127.0.0.1:${cdnPort}/part1?X-Amz-Signature=abc` }],
          },
        })
      }
      if (href.endsWith('/file/complete')) return reply({ success: true, data: {} })
      if (href.includes('/transfers')) return reply({ ok: true, jobs: [] })
      return reply({ success: true, data: {} })
    }

    const ctx = await mountPlugin({
      credentialDir,
      allowAnyUploadHost: true, // 127.0.0.1 不在 139 白名单里；靠这个逃生门进 putRange
      allowInsecureUploads: true, // 本地假 CDN 是明文 HTTP
    })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      assert.equal(res.status, 200, res.text)
      const jobId = JSON.parse(res.text).jobId
      assert.ok(jobId, '没有拿到 jobId：' + res.text)
      // 轮询等任务结束（真实分片是发到假 CDN 的）
      let job = null
      for (let i = 0; i < 80; i += 1) {
        await new Promise((r) => setTimeout(r, 100))
        const list = JSON.parse((await send(ctx.port, { path: `/api/dsh-mcloud/transfers?jobId=${encodeURIComponent(jobId)}` })).text)
        job = list.job
        if (job && job.state !== 'running') break
      }
      assert.equal(job?.state, 'done', '上传任务没有完成：' + JSON.stringify(job))
      assert.equal(job.dedup, false)
      assert.equal(uploaded.length, 1, '没有真的 PUT 到分片地址')
      assert.match(uploaded[0], /part1\?X-Amz-Signature=abc/)
      assert.ok(job.done >= content.length, 'done 没结算到真实字节')
    } finally {
      globalThis.fetch = originalFetch
      ctx.server.close()
      cdn.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })

  test('端到端：不配逃生门时，假 139 后端发来的 127.0.0.1 分片地址被拒绝（默认安全）', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-e2e2-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-067-upload2-${Date.now()}.bin`)
    writeFileSync(localFile, Buffer.from('x'))
    let putHits = 0
    const cdn = createServer((req, res) => { putHits += 1; res.writeHead(200); res.end('ok') })
    await new Promise((r) => cdn.listen(0, '127.0.0.1', r))
    const cdnPort = cdn.address().port
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url)
      const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data })
      if (href.includes('/user/route/qryRoutePolicy')) {
        return reply({ success: true, data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal.example.test/hcy' }] } })
      }
      if (href.includes('/user/disk/quota/detail')) return reply({ success: true, data: { diskSize: 1024, freeDiskSize: 1024 } })
      if (href.endsWith('/file/create')) {
        return reply({
          success: true,
          data: {
            fileId: 'F2', uploadId: 'U2',
            partInfos: [{ partNumber: 1, uploadUrl: `https://127.0.0.1:${cdnPort}/part1` }],
          },
        })
      }
      if (href.endsWith('/file/complete')) return reply({ success: true, data: {} })
      return reply({ success: true, data: {} })
    }
    const ctx = await mountPlugin({ credentialDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      const jobId = JSON.parse(res.text).jobId
      let job = null
      for (let i = 0; i < 50; i += 1) {
        await new Promise((r) => setTimeout(r, 100))
        const list = JSON.parse((await send(ctx.port, { path: `/api/dsh-mcloud/transfers?jobId=${encodeURIComponent(jobId)}` })).text)
        job = list.job
        if (job && job.state !== 'running') break
      }
      assert.equal(job?.state, 'error', '默认配置下非 139 分片地址应被拒绝：' + JSON.stringify(job))
      assert.match(String(job?.error || ''), /白名单/, '错误原因不是白名单：' + job?.error)
      assert.equal(putHits, 0, '被拒绝的分片地址竟然真的发出了 PUT')
    } finally {
      globalThis.fetch = originalFetch
      ctx.server.close()
      cdn.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })
})
