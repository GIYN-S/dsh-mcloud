/**
 * 0.6.8 问题 1：缺分片 URL / 少返回分片时不能报上传完成（数据完整性）。
 *
 * 这里钉住四件事：
 *  ① verifyPartCoverage：跨批次累计覆盖全部 size>0 分片；0 字节分片（空文件）不计入；
 *     缺哪个分片要能报出来。
 *  ② putParts：跨批次调用（同一 completedParts Set）能拼出全量覆盖；
 *     条目缺 uploadUrl → 直接报错（不静默跳过）。
 *  ③ 端到端：服务端对某个分片「返回了条目但没 uploadUrl」→ 任务失败、**不调用 complete**。
 *  ④ 端到端：秒传 / 空文件仍能正常完成（不能因为新校验误杀）。
 *
 * 跑法：node --test test/transfer.integrity.068.test.js
 */

import { createServer, request as httpRequest } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPartInfos, putParts, verifyPartCoverage } from '../lib/transfer.js'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

const { apply, __test } = await import('../lib/index.js')

const FAKE_ACCOUNT = '13800000000'

// ------------------------------------------------------------------ 纯函数 / putParts 单元

describe('0.6.8 问题 1：分片完整性校验（跨批次）', () => {
  test('空文件 0 字节分片不纳入「应传」集合', () => {
    const parts = buildPartInfos(0, 100)
    const result = verifyPartCoverage(parts, new Set())
    assert.equal(result.ok, true)
    assert.deepEqual(result.missing, [])
    assert.equal(result.expectedCount, 0)
  })

  test('缺分片会被报出来（只覆盖了一部分）', () => {
    const parts = [
      { partNumber: 1, partSize: 4, parallelHashCtx: { partOffset: 0 } },
      { partNumber: 2, partSize: 4, parallelHashCtx: { partOffset: 4 } },
      { partNumber: 3, partSize: 4, parallelHashCtx: { partOffset: 8 } },
    ]
    const result = verifyPartCoverage(parts, new Set([1, 3]))
    assert.equal(result.ok, false)
    assert.deepEqual(result.missing, [2])
    assert.equal(result.expectedCount, 3)
    assert.equal(result.doneCount, 2)
  })

  test('跨批次：105 个分片分两批（100 + 5）累计后覆盖完整', async () => {
    const FILE = join(tmpdir(), `mcloud-068-parts-${Date.now()}.bin`)
    writeFileSync(FILE, Buffer.alloc(105, 7))
    const cdn = await startCdn()
    try {
      const parts = buildPartInfos(105, 1) // 105 个 1 字节分片
      const completed = new Set()
      const opts = { allowAnyUploadHost: true, allowInsecureUploads: true, completedParts: completed }
      const batch1 = parts.slice(0, 100).map((p) => ({ partNumber: p.partNumber, uploadUrl: `http://127.0.0.1:${cdn.port}/p${p.partNumber}` }))
      const batch2 = parts.slice(100).map((p) => ({ partNumber: p.partNumber, uploadUrl: `http://127.0.0.1:${cdn.port}/p${p.partNumber}` }))
      await putParts(parts, batch1, FILE, null, undefined, null, opts)
      await putParts(parts, batch2, FILE, null, undefined, null, opts)
      const coverage = verifyPartCoverage(parts, completed)
      assert.equal(coverage.ok, true, '跨批次累计后应覆盖完整：' + JSON.stringify(coverage))
      assert.equal(coverage.expectedCount, 105)
      assert.equal(cdn.hits.length, 105, '应真的 PUT 105 个分片')
    } finally {
      cdn.server.close()
      rmSync(FILE, { force: true })
    }
  })

  test('条目缺 uploadUrl → 直接报错（不静默跳过）', async () => {
    const FILE = join(tmpdir(), `mcloud-068-nourl-${Date.now()}.bin`)
    writeFileSync(FILE, Buffer.alloc(4, 1))
    try {
      const parts = buildPartInfos(4, 4)
      await assert.rejects(
        () => putParts(parts, [{ partNumber: 1 }], FILE, null, undefined, null, {}),
        /uploadUrl/,
      )
    } finally {
      rmSync(FILE, { force: true })
    }
  })

  test('越界分片号仍报错', async () => {
    const FILE = join(tmpdir(), `mcloud-068-oob-${Date.now()}.bin`)
    writeFileSync(FILE, Buffer.alloc(4, 1))
    try {
      const parts = buildPartInfos(4, 4)
      await assert.rejects(
        () => putParts(parts, [{ partNumber: 99, uploadUrl: 'https://x/y' }], FILE, null, undefined, null, {}),
        /越界/,
      )
    } finally {
      rmSync(FILE, { force: true })
    }
  })
})

// ------------------------------------------------------------------ 端到端：假 139 后端

function seedCredential(dir) {
  const store = __test.createCredentialStore(dir, [])
  const expiration = Date.now() + 30 * 24 * 60 * 60 * 1000
  const raw = `pc:${FAKE_ACCOUNT}:fake-token-part|a|b|${expiration}`
  store.write({ authorization: Buffer.from(raw, 'utf8').toString('base64'), userDomainId: 'ud-test' })
  store.dispose?.()
}

function startCdn() {
  return new Promise((resolveCdn) => {
    const hits = []
    const server = createServer((req, res) => {
      let bytes = 0
      req.on('data', (chunk) => { bytes += chunk.length })
      req.on('end', () => {
        hits.push({ url: req.url, bytes })
        res.writeHead(200)
        res.end('ok')
      })
    })
    server.listen(0, '127.0.0.1', () => resolveCdn({ server, port: server.address().port, hits }))
  })
}

function mountPlugin(config = {}) {
  const credentialDir = config.credentialDir || mkdtempSync(join(tmpdir(), 'mcloud-068-cred-'))
  const downloadDir = config.downloadDir || mkdtempSync(join(tmpdir(), 'mcloud-068-dl-'))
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
  headers = { host: `127.0.0.1:${port}`, ...headers }
  if (headers[HTTP_TOKEN_HEADER] === undefined) headers[HTTP_TOKEN_HEADER] = TEST_HTTP_TOKEN
  return new Promise((resolveSend, rejectSend) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolveSend({ status: res.statusCode, text }))
    })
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

function installFake139({ create, completeHits }) {
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data })
    if (href.includes('/user/route/qryRoutePolicy')) {
      return reply({ success: true, data: { routePolicyList: [{ modName: 'personal', httpsUrl: 'https://personal.example.test/hcy' }] } })
    }
    if (href.endsWith('/file/create')) return reply(create(init))
    if (href.endsWith('/file/complete')) { completeHits.count += 1; return reply({ success: true, data: {} }) }
    return reply({ success: true, data: {} })
  }
  return () => { globalThis.fetch = original }
}

async function waitJob(port, jobId) {
  let job = null
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 80))
    const list = JSON.parse((await send(port, { path: `/api/dsh-mcloud/transfers?jobId=${encodeURIComponent(jobId)}` })).text)
    job = list.job
    if (job && job.state !== 'running') break
  }
  return job
}

describe('0.6.8 问题 1：端到端完整性（不上传残缺文件却报完成）', () => {
  test('缺 uploadUrl → 任务失败，且不调用 /file/complete', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-068-e1-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-068-e1-${Date.now()}.bin`)
    writeFileSync(localFile, Buffer.from('hello integrity'))
    const completeHits = { count: 0 }
    const restore = installFake139({
      completeHits,
      create: () => ({
        success: true,
        data: { fileId: 'F1', uploadId: 'U1', partInfos: [{ partNumber: 1 }] }, // 有条目、没 uploadUrl
      }),
    })
    const ctx = await mountPlugin({ credentialDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      const jobId = JSON.parse(res.text).jobId
      const job = await waitJob(ctx.port, jobId)
      assert.equal(job?.state, 'error', '残缺上传不应显示完成：' + JSON.stringify(job))
      assert.match(String(job?.error || ''), /uploadUrl|分片/, '错误信息没点明分片问题：' + job?.error)
      assert.equal(completeHits.count, 0, '缺分片时竟然调用了 /file/complete')
    } finally {
      restore()
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })

  test('秒传（exist）→ 正常完成，不调用 complete', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-068-e2-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-068-e2-${Date.now()}.bin`)
    writeFileSync(localFile, Buffer.from('dedup me'))
    const completeHits = { count: 0 }
    const restore = installFake139({
      completeHits,
      create: () => ({ success: true, data: { exist: true, fileId: 'F2' } }),
    })
    const ctx = await mountPlugin({ credentialDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      const job = await waitJob(ctx.port, JSON.parse(res.text).jobId)
      assert.equal(job?.state, 'done', JSON.stringify(job))
      assert.equal(job?.dedup, true)
      assert.equal(completeHits.count, 0, '秒传不该调 complete')
    } finally {
      restore()
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })

  test('空文件（0 字节）→ 正常完成（0 字节分片跳过合法）', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-068-e3-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-068-e3-${Date.now()}.bin`)
    writeFileSync(localFile, Buffer.alloc(0))
    const completeHits = { count: 0 }
    const restore = installFake139({
      completeHits,
      create: () => ({ success: true, data: { fileId: 'F3', uploadId: 'U3', partInfos: [] } }),
    })
    const ctx = await mountPlugin({ credentialDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      const job = await waitJob(ctx.port, JSON.parse(res.text).jobId)
      assert.equal(job?.state, 'done', '空文件被新校验误杀：' + JSON.stringify(job))
      assert.equal(completeHits.count, 1, '空文件应正常调用一次 complete')
    } finally {
      restore()
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })

  test('分片齐全 → 正常完成（回归：不能误杀正常上传）', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-068-e4-cred-'))
    seedCredential(credentialDir)
    const localFile = join(tmpdir(), `mcloud-068-e4-${Date.now()}.bin`)
    const payload = Buffer.from('complete me ok')
    writeFileSync(localFile, payload)
    const completeHits = { count: 0 }
    const cdn = await startCdn()
    const restore = installFake139({
      completeHits,
      create: () => ({
        success: true,
        data: {
          fileId: 'F4', uploadId: 'U4',
          partInfos: [{ partNumber: 1, uploadUrl: `http://127.0.0.1:${cdn.port}/p1` }],
        },
      }),
    })
    const ctx = await mountPlugin({ credentialDir, allowAnyUploadHost: true, allowInsecureUploads: true })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/upload', { localPath: localFile, parentFileId: '/' })
      const job = await waitJob(ctx.port, JSON.parse(res.text).jobId)
      assert.equal(job?.state, 'done', JSON.stringify(job))
      assert.equal(completeHits.count, 1)
      assert.equal(cdn.hits.length, 1)
      assert.equal(cdn.hits[0].bytes, payload.length)
    } finally {
      restore()
      ctx.server.close()
      cdn.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
      rmSync(localFile, { force: true })
    }
  })
})
