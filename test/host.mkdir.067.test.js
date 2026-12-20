/**
 * 0.6.7 回归：上传文件夹时内层内容被弄到外面 / 出现同名副本。
 *
 * 真因链路（已用假 139 复现）：
 *   1. 宿主 `/mkdir-path` 对传入的整条相对路径**逐段** ensureFolder；
 *   2. `ensureFolder` 先读列表（以前还会命中宿主 60 秒缓存），
 *      刚建好的目录在 139 列表里可能还看不到（索引滞后）→ 又建一个同名目录；
 *   3. `create` 成功后没有失效/回写缓存，于是 `A` 和 `A/B` 两次调用会把 `A` 建两遍。
 *
 * 这里覆盖：
 *   ① 同一批 `/mkdir-path`：第一次建 `A` 返回 id1，第二次建 `A/B`
 *      的 `B` 必须挂在同一个 id1 下，不能再新建一个 `A`；
 *   ② 创建后再建同名子目录，不会重复创建（最近创建映射 / 列表强制新鲜）；
 *   ③ 并发 ensureFolder 同一 parent|name 只发一次 create；
 *   ④ 用户显式删除 / 改名 / 新建之后，最近创建映射必须失效（不会指向已删目录）；
 *   ⑤ 列表「索引滞后」（建完后第一次 list 还看不到）时仍复用同一 id。
 *
 * 跑法：node --test test/host.mkdir.067.test.js
 */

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

import { createServer, request as httpRequest } from 'node:http'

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
    req.end(body)
  })
}

/**
 * 假 139：内存文件夹树 + 可选「索引滞后」开关。
 * create 会立刻落盘，但设置 lag=true 时第一次 list 返回建之前的快照（模拟 139 列表延迟）。
 */
function makeFakeCloud({ lag = false } = {}) {
  const folders = new Map()
  folders.set('/', { id: '/', parentId: null, name: '/', type: 'folder' })
  const created = []
  let seq = 0
  let lagPending = 0
  const original = globalThis.fetch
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
    if (href.endsWith('/file/create')) {
      seq += 1
      const id = 'new-' + seq
      const entry = { id, parentId: body.parentFileId || '/', name: body.name, type: 'folder' }
      folders.set(id, entry)
      created.push({ id, parentId: entry.parentId, name: entry.name })
      if (lag) lagPending += 1
      return reply({ success: true, data: { fileId: id } })
    }
    if (href.endsWith('/file/list')) {
      const parent = body.parentFileId || '/'
      const all = [...folders.values()].filter((f) => f.parentId === parent)
      // 索引滞后：刚建出来的先不返回（只看得到建之前的）
      const items = lag && lagPending > 0 ? all.slice(0, Math.max(0, all.length - 1)) : all
      return reply({ success: true, data: { items: items.map((f) => ({ fileId: f.id, name: f.name, type: 'folder', updatedAt: '2026-12-20 10:00:00' })), nextPageCursor: '' } })
    }
    if (href.endsWith('/recyclebin/batchTrash') || href.endsWith('/file/update') || href.endsWith('/file/batchMove')) {
      return reply({ success: true, data: {} })
    }
    return reply({ success: true, data: {} })
  }
  return {
    folders, created,
    restore() { globalThis.fetch = original },
  }
}

async function withPlugin(run) {
  const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-cred-'))
  seedCredential(credentialDir)
  const fake = makeFakeCloud()
  const ctx = await mountPlugin(credentialDir)
  try {
    return await run(ctx, fake)
  } finally {
    fake.restore()
    ctx.server.close()
    rmSync(credentialDir, { recursive: true, force: true })
  }
}

describe('0.6.7 上传文件夹：内层目录必须挂在同一个外层目录下', () => {
  test('先建「照片」再建「照片/2024」：只有一个「照片」，2024 在它里面', async () => {
    await withPlugin(async (ctx, fake) => {
      const first = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '照片' })
      assert.equal(first.status, 200, first.text)
      const outerId = JSON.parse(first.text).fileId
      assert.ok(outerId, '第一次建目录没回 fileId')

      // 客户端 0.6.7 会传「父 id + 末级名」；这里模拟老客户端 / 直接调用仍传整条路径
      const second = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '照片/2024' })
      assert.equal(second.status, 200, second.text)
      const innerId = JSON.parse(second.text).fileId

      const roots = [...fake.folders.values()].filter((f) => f.parentId === '/')
      assert.equal(
        roots.filter((f) => f.name === '照片').length,
        1,
        '根目录出现了多个同名「照片」：' + JSON.stringify(fake.created),
      )
      const inner = fake.folders.get(innerId)
      assert.equal(inner.name, '2024')
      assert.equal(inner.parentId, outerId, '内层目录没有挂在外层目录返回的 id 下：' + JSON.stringify(fake.created))
      assert.equal(fake.created.length, 2, '只应创建两个文件夹：' + JSON.stringify(fake.created))
    })
  })

  test('索引滞后（建完第一次 list 还看不到）也不会重复创建同名目录', async () => {
    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-067-lag-cred-'))
    seedCredential(credentialDir)
    const fake = makeFakeCloud({ lag: true })
    const ctx = await mountPlugin(credentialDir)
    try {
      const first = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '照片' })
      const outerId = JSON.parse(first.text).fileId
      const second = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: outerId, path: '2024' })
      assert.equal(second.status, 200, second.text)
      const innerId = JSON.parse(second.text).fileId
      assert.equal(fake.folders.get(innerId).parentId, outerId)
      assert.equal([...fake.folders.values()].filter((f) => f.name === '照片').length, 1)
    } finally {
      fake.restore()
      ctx.server.close()
      rmSync(credentialDir, { recursive: true, force: true })
    }
  })

  test('并发建同名目录只创建一次（in-flight 去重）', async () => {
    await withPlugin(async (ctx, fake) => {
      const results = await Promise.all([
        post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '并发目录' }),
        post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '并发目录' }),
        post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '并发目录' }),
      ])
      const ids = results.map((r) => JSON.parse(r.text).fileId)
      assert.equal(new Set(ids).size, 1, '并发请求返回了多个不同 id：' + JSON.stringify(ids))
      assert.equal(fake.created.filter((c) => c.name === '并发目录').length, 1, '并发时重复创建了同名目录')
    })
  })

  test('显式删除 / 改名之后最近创建映射失效，同名目录会重新按列表判断', async () => {
    await withPlugin(async (ctx, fake) => {
      const first = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '待删目录' })
      const id = JSON.parse(first.text).fileId
      // 服务端真把它删掉（从假云里拿掉）
      fake.folders.delete(id)
      const del = await post(ctx.port, '/api/dsh-mcloud/remove', { fileIds: [id] })
      assert.equal(del.status, 200, del.text)
      // 再 ensure 同名目录：不能再返回已删的旧 id，要新建一个
      const again = await post(ctx.port, '/api/dsh-mcloud/mkdir-path', { parentFileId: '/', path: '待删目录' })
      const newId = JSON.parse(again.text).fileId
      assert.notEqual(newId, id, '删除后仍复用了已删目录的旧 id')
      assert.equal(fake.folders.has(newId), true)
    })
  })
})
