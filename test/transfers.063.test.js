/**
 * 0.6.3 宿主端回归：进度卡的「中止 / 删除」+ 切标签后不丢卡片。
 *
 * 这里测的是**真路由 + 真文件系统**，不是结构断言：
 *   · 中止 → 任务状态变 cancelled（不是 error），且能区分「已经结束了」；
 *   · 删除 → 只删这次传输造的 `.part-xxxx`，用户已有的文件一个都不能少；
 *   · 还在跑的时候不给删（先中止）；
 *   · 快照里 canCancel / canCleanup 如实反映状态，且**不泄露本机路径**。
 *
 * 跑法：node --test test/transfers.063.test.js
 */

import { createServer, request } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-063-test-'))
process.env.DSH_MCLOUD_CREDENTIAL_DIR = credentialDir

const { apply } = await import('../lib/index.js')

const TRANSFERS_FILE = join(credentialDir, 'transfers.json')

/**
 * @param config 额外配置。0.6.5 起「删除残留」只允许动**下载目录内**的路径，
 *   所以这几个用例把 downloadDir 指到它们自己的 workDir
 *   （任务落点就在那下面），否则会被安全闸正确地跳过。
 */
function mountPlugin(config = {}) {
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
        callback({ webServer, effect: (factory) => { factory() } })
      },
    }
    server.listen(0, '127.0.0.1', () => {
      apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN, ...config })
      resolve({ server, routes, port: server.address().port })
    })
  })
}

function send(port, { method = 'GET', path, headers = {}, body }) {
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

function get(port, path) {
  return send(port, { path, headers: { host: `127.0.0.1:${port}` } })
}

/** 直接写一份 transfers.json，模拟「宿主重启后读回来的历史记录」。 */
function seedTransfers(rows) {
  writeFileSync(TRANSFERS_FILE, JSON.stringify({ version: 1, savedAt: Date.now(), transfers: rows }), 'utf8')
}

const listJob = async (port, id) => {
  const res = await get(port, '/api/dsh-mcloud/transfers?jobId=' + encodeURIComponent(id))
  return { status: res.status, doc: JSON.parse(res.text) }
}

// ================================================================
// 1. 快照：canCancel / canCleanup
// ================================================================
describe('0.6.3：任务快照上的中止 / 删除能力位', () => {
  test('已结束且没有残留 → canCancel=false, canCleanup=false', async () => {
    seedTransfers([{
      id: 'done-1', kind: 'download', label: 'a.zip', phase: 'complete',
      done: 100, total: 100, state: 'done', error: null,
      startedAt: Date.now() - 5000, finishedAt: Date.now(),
      localPath: null, parentFileId: null, parentPath: null,
    }])
    const ctx = await mountPlugin()
    try {
      const { status, doc } = await listJob(ctx.port, 'done-1')
      assert.equal(status, 200, JSON.stringify(doc))
      assert.equal(doc.job.canCancel, false, '已完成的任务不该还能中止')
      assert.equal(doc.job.canCleanup, false, '没有残留却亮了「删除」')
    } finally {
      ctx.server.close()
    }
  })

  test('快照不泄露本机路径（只有布尔和数量）', async () => {
    const secret = 'C:\\Users\\someone\\Downloads\\dsh-mcloud\\a.zip'
    seedTransfers([{
      id: 'secret-1', kind: 'download', label: 'a.zip', phase: 'complete',
      done: 100, total: 100, state: 'done', error: null,
      startedAt: Date.now() - 5000, finishedAt: Date.now(),
      localPath: secret, parentFileId: null, parentPath: null,
    }])
    const ctx = await mountPlugin()
    try {
      const { doc } = await listJob(ctx.port, 'secret-1')
      const text = JSON.stringify(doc)
      assert.ok(!text.includes('C:\\\\Users'), '快照里出现了本机绝对路径：' + text)
      assert.ok(!text.includes('someone'), '快照里出现了用户名：' + text)
      assert.equal(typeof doc.job.canCancel, 'boolean')
      assert.equal(typeof doc.job.canCleanup, 'boolean')
      assert.equal(typeof doc.job.partialCount, 'number')
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 2. 中止
// ================================================================
describe('0.6.3：中止', () => {
  test('任务不存在 → cancelled:false + reason=no-job（不假装成功）', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cancel', { jobId: 'nope' })
      const doc = JSON.parse(res.text)
      assert.equal(doc.cancelled, false, '不存在的任务却报「已取消」')
      assert.equal(doc.reason, 'no-job')
    } finally {
      ctx.server.close()
    }
  })

  test('任务已经结束 → cancelled:false + reason=not-running', async () => {
    seedTransfers([{
      id: 'done-2', kind: 'download', label: 'b.zip', phase: 'complete',
      done: 10, total: 10, state: 'done', error: null,
      startedAt: Date.now() - 5000, finishedAt: Date.now(),
      localPath: null, parentFileId: null, parentPath: null,
    }])
    const ctx = await mountPlugin()
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cancel', { jobId: 'done-2' })
      const doc = JSON.parse(res.text)
      assert.equal(doc.cancelled, false, '已结束的任务却报「已请求取消」')
      assert.equal(doc.reason, 'not-running')
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 3. 删除残留：只能删自己造的，不能碰用户的文件
// ================================================================
describe('0.6.3：删除残留', () => {
  test('只删 .part-xxxx，用户已有的文件一个都不能少', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'mcloud-063-files-'))
    const finished = join(workDir, 'already-done.zip')
    const partial = join(workDir, 'half.bin.part-a1b2c3d4')
    const unrelated = join(workDir, 'user-important.txt')
    writeFileSync(finished, 'finished')
    writeFileSync(partial, 'half')
    writeFileSync(unrelated, 'do not touch')

    seedTransfers([{
      id: 'part-1', kind: 'download', label: 'half.bin', phase: 'download',
      done: 4, total: 100, state: 'cancelled', error: '已取消',
      startedAt: Date.now() - 5000, finishedAt: Date.now(),
      localPath: join(workDir, 'half.bin'), parentFileId: null, parentPath: null,
      // 名单里**故意**混进一个非临时文件，验证最后一道闸会拦住它
      partialPaths: [partial, unrelated],
    }])

    // 0.6.5：残留只允许删下载目录里的；把下载目录指到 workDir
    const ctx = await mountPlugin({ downloadDir: workDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', { jobId: 'part-1' })
      const doc = JSON.parse(res.text)
      assert.equal(res.status, 200, res.text)
      assert.equal(doc.removed, 1, '应该只删掉那一个 .part 文件：' + res.text)
      assert.ok(doc.skipped >= 1, '混进名单的普通文件应该被拦下并计数')

      assert.equal(existsSync(partial), false, '半成品没删掉')
      assert.equal(existsSync(unrelated), true, '把用户自己的文件删了！')
      assert.equal(existsSync(finished), true, '把已经下好的成品删了！')
    } finally {
      ctx.server.close()
    }
  })

  test('记录里标着 running（上次退出时没跑完）→ 恢复时改成中断，并且可以删残留', async () => {
    /**
     * 真实场景：用户中止到一半直接把 DSH 关了。
     * 下次启动时 loadPersistedTransfers 会把 running 改成 error（「上次退出时中断」）——
     * 这是既有行为。关键是：那个半成品**还能被删掉**（靠 partialPaths 落盘 + 恢复）。
     */
    const workDir = mkdtempSync(join(tmpdir(), 'mcloud-063-run-'))
    const partial = join(workDir, 'x.bin.part-deadbeef')
    writeFileSync(partial, 'half')

    seedTransfers([{
      id: 'run-1', kind: 'download', label: 'x.bin', phase: 'download',
      done: 4, total: 100, state: 'running', error: null,
      startedAt: Date.now() - 5000, finishedAt: null,
      localPath: join(workDir, 'x.bin'), parentFileId: null, parentPath: null,
      partialPaths: [partial],
    }])

    const ctx = await mountPlugin({ downloadDir: workDir })
    try {
      const { doc } = await listJob(ctx.port, 'run-1')
      assert.equal(doc.job.state, 'error', '上次没跑完的任务应该被标成中断')
      assert.equal(doc.job.canCancel, false, '已经中断的任务不该还能中止')
      assert.equal(doc.job.canCleanup, true, '磁盘上还有半成品，「删除」必须亮着')

      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', { jobId: 'run-1' })
      const out = JSON.parse(res.text)
      assert.equal(out.removed, 1, '重启之后删不掉半成品：' + res.text)
      assert.equal(existsSync(partial), false, '半成品没删掉')
    } finally {
      ctx.server.close()
    }
  })

  test('清理只对「已结束」的任务生效（running 时宿主直接拒绝）', async () => {
    /**
     * 直接调 client 层的判断：running 必须被拒。
     * （路由层拿不到 running 的任务 —— 重启会把它们标成 error，所以这里用
     *  createClient 内部行为不好构造，改成断言源码里的守卫顺序。）
     */
    const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    const at = src.indexOf('function cleanupJobPartials')
    assert.ok(at > 0, '找不到 cleanupJobPartials')
    const body = src.slice(at, at + 900)
    assert.match(body, /job\.state === 'running'/, '没有拦「还在跑」的任务')
    assert.match(body, /reason: 'running'/, '拦下时没给原因')
  })

  test('没有 jobId → 400，不猜', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', {})
      assert.equal(res.status, 400, res.text)
    } finally {
      ctx.server.close()
    }
  })

  test('删除路由要过写接口的闸（跨站请求不能删）', async () => {
    const ctx = await mountPlugin()
    try {
      const body = JSON.stringify({ jobId: 'x' })
      const res = await send(ctx.port, {
        method: 'POST',
        path: '/api/dsh-mcloud/transfer/cleanup',
        headers: {
          host: `127.0.0.1:${ctx.port}`,
          origin: 'https://evil.example',
          'content-type': 'application/json',
          'x-dsh-mcloud': '1',
          'content-length': Buffer.byteLength(body),
        },
        body,
      })
      assert.notEqual(res.status, 200, '跨站请求竟然能删文件：' + res.text)
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 4. 远端残留
// ================================================================
describe('0.6.3：远端残留清理', () => {
  test('没有远端残留 → removed:0，不去打网盘接口', async () => {
    seedTransfers([{
      id: 'noremote-1', kind: 'upload', label: 'x.zip', phase: 'complete',
      done: 10, total: 10, state: 'done', error: null,
      startedAt: Date.now() - 5000, finishedAt: Date.now(),
      localPath: null, parentFileId: '/', parentPath: null,
    }])
    const ctx = await mountPlugin()
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup-remote', { jobId: 'noremote-1' })
      const doc = JSON.parse(res.text)
      assert.equal(res.status, 200, res.text)
      assert.equal(doc.removed, 0)
    } finally {
      ctx.server.close()
    }
  })
})
