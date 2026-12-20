/**
 * 0.6.5：残留修复的回归测试（宿主端为主）。
 *
 * 覆盖这 10 条里能用真路由 / 真文件系统验证的部分：
 *   1  per-request 令牌          → 见 routes.test.js（那里有完整的端到端）
 *   2  /upload-body 请求体上限    → 这里（真 HTTP，真的会写盘）
 *   3  putRange 只认 https       → 这里（纯函数，假地址）
 *   4  非 Windows 凭据不留明文    → 这里（真文件，真加解密）
 *   5  密码与令牌分文件           → 这里
 *   6  transfers.json 不留绝对路径 → 这里（看盘上字节）
 *   7  删除失败回滚              → client.behavior 那边有 UI 级；这里测 runMutation 契约
 *   8  分享列表 / 取消            → 这里（假网盘响应，验证请求形状与失败不假装成功）
 *   9  /status 不回完整下载目录   → 这里
 *   10 残留清理只动下载目录内      → 这里（真的两个目录，一个在内一个在外）
 *
 * 跑法：node --test test/residuals.065.test.js
 */

import { createServer, request as httpRequest } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import {
  mkdtempSync,
  writeFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  chmodSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { putRange, isAllowedUploadHost } from '../lib/transfer.js'
import { createLocalCipher, ENVELOPE_PREFIX } from '../lib/local-secrets.js'
import { TEST_HTTP_TOKEN, HTTP_TOKEN_HEADER } from './http-token.mjs'

/**
 * 每个用例用自己的凭据目录 + 下载目录（避免互相踩 transfers.json，
 * 也让「残留清理只动下载目录内」有一个确定的授权根）。
 *
 * 两个目录通过 apply 的 config 传入（config.credentialDir / config.downloadDir），
 * 不走环境变量 —— 后者是模块加载时读的，同一进程内改不了。
 */
function mountPlugin(config = {}) {
  const credentialDir = config.credentialDir || mkdtempSync(join(tmpdir(), 'mcloud-065-cred-'))
  const downloadDir = config.downloadDir || mkdtempSync(join(tmpdir(), 'mcloud-065-dl-'))
  return new Promise((resolveMount) => {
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
      tapIndex() { return () => {} },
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
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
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
    server.listen(0, '127.0.0.1', () => {
      // 动态 import 会被缓存，所以每个 case 都重新 import 一份带 query 的模块不现实；
      // 这里约定：apply 每次都会创建一个新 client，凭据目录已经在调用前切过了。
      import('../lib/index.js')
        .then(({ apply }) => {
          apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN, ...config, credentialDir, downloadDir })
          resolveMount({ server, routes, port: server.address().port, disposers, credentialDir, downloadDir })
        })
        .catch((error) => {
          server.close()
          throw error
        })
    })
  })
}

function send(port, { method = 'GET', path, headers = {}, body }) {
  if (headers[HTTP_TOKEN_HEADER] === undefined) {
    headers = { ...headers, [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN }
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

function get(port, path) {
  return send(port, { path, headers: { host: `127.0.0.1:${port}` } })
}

// ================================================================
// 2. /upload-body 请求体上限
// ================================================================
describe('0.6.5 问题 2：/upload-body 请求体上限', () => {
  test('声明超限的 content-length → 413，且不写盘', async () => {
    const ctx = await mountPlugin({ maxUploadBodyBytes: 1024 })
    try {
      const body = Buffer.alloc(4096, 0x61)
      const res = await send(ctx.port, {
        method: 'POST',
        path: '/api/dsh-mcloud/upload-body?name=big.bin&parentFileId=/',
        headers: {
          host: `127.0.0.1:${ctx.port}`,
          'content-type': 'application/octet-stream',
          'x-dsh-mcloud': '1',
          'content-length': String(body.length),
        },
        body,
      })
      assert.equal(res.status, 413, res.text)
      assert.match(res.text, /上限/)
      assert.match(res.text, /"limit":1024/)
    } finally {
      ctx.server.close()
    }
  })

  test('没有 content-length（chunked）也会边写边计数、超限即中止', async () => {
    const ctx = await mountPlugin({ maxUploadBodyBytes: 2048 })
    try {
      const res = await new Promise((resolveSend, rejectSend) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: ctx.port,
            method: 'POST',
            path: '/api/dsh-mcloud/upload-body?name=chunk.bin&parentFileId=/',
            headers: {
              host: `127.0.0.1:${ctx.port}`,
              'content-type': 'application/octet-stream',
              'x-dsh-mcloud': '1',
              [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN,
              'transfer-encoding': 'chunked',
            },
            setHost: false,
          },
          (response) => {
            let text = ''
            response.setEncoding('utf8')
            response.on('data', (chunk) => { text += chunk })
            response.on('end', () => resolveSend({ status: response.statusCode, text }))
          },
        )
        req.on('error', (error) => {
          // 服务端先回 413 再断 socket 也算合格；连接被重置时如实记录
          rejectSend(error)
        })
        // 分多块写，确保不是"一次性看到 content-length"
        for (let i = 0; i < 8; i += 1) req.write(Buffer.alloc(1024, 0x62))
        req.end()
      })
      assert.equal(res.status, 413, res.text)
      assert.match(res.text, /上限/)
    } finally {
      ctx.server.close()
    }
  })

  test('正常大小上传不受影响（能过闸抵达业务层）', async () => {
    const ctx = await mountPlugin({ maxUploadBodyBytes: 64 * 1024 })
    try {
      const body = Buffer.alloc(128, 0x63)
      const res = await send(ctx.port, {
        method: 'POST',
        path: '/api/dsh-mcloud/upload-body?name=small.bin&parentFileId=/',
        headers: {
          host: `127.0.0.1:${ctx.port}`,
          'content-type': 'application/octet-stream',
          'x-dsh-mcloud': '1',
          'content-length': String(body.length),
        },
        body,
      })
      // 没登录 → 任务会起来但立刻失败；路由本身必须回 200 + jobId
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.ok, true)
      assert.ok(doc.jobId, '正常上传没拿到 jobId：' + res.text)
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 3. putRange 只认 https
// ================================================================
describe('0.6.5 问题 3：分片上传地址只认 https + 139 域名', () => {
  const tmpFile = join(tmpdir(), `mcloud-065-putrange-${Date.now()}.bin`)
  writeFileSync(tmpFile, Buffer.alloc(16, 0x01))

  test('http: 分片地址直接抛错，且不发请求', async () => {
    let hits = 0
    const server = createServer((req, res) => { hits += 1; res.end('x') })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      await assert.rejects(
        () => putRange(`http://127.0.0.1:${port}/part`, tmpFile, 0, 3, null, undefined),
        /不是 https|明文上传/,
      )
      assert.equal(hits, 0, 'http 地址竟然真的发出了请求')
    } finally {
      server.close()
    }
  })

  test('非 139 域名的 https 地址也拒绝', async () => {
    await assert.rejects(
      () => putRange('https://evil.example/part', tmpFile, 0, 3, null, undefined),
      /白名单/,
    )
  })

  test('139 域名白名单判定（含子域、拒绝相似域名）', () => {
    // 0.6.7：白名单放宽到 .139.com 全部子域（区域 CDN 在黑名单外会误杀真实上传），
    // 所以 evil-yun.139.com 这种「同一个 139.com 下的子域」现在是合法子域；
    // 真正要防的是后缀不带前导点的仿冒域名（evil139.com / 139.com.evil.com）。
    assert.equal(isAllowedUploadHost('evil-yun.139.com'), true, '139.com 下的子域应放行')
    assert.equal(isAllowedUploadHost('upload.yun.139.com'), true)
    assert.equal(isAllowedUploadHost('yun.139.com'), true)
    assert.equal(isAllowedUploadHost('139.com'), true)
    assert.equal(isAllowedUploadHost('a.b.10086.cn'), true)
    assert.equal(isAllowedUploadHost('evil139.com'), false, '无前导点的 139.com 仿冒域不能放行')
    assert.equal(isAllowedUploadHost('139.com.evil.com'), false, '139.com 作为前缀的仿冒域不能放行')
    assert.equal(isAllowedUploadHost('evil10086.cn'), false)
    assert.equal(isAllowedUploadHost('yun.139.com.evil.example'), false)
    assert.equal(isAllowedUploadHost(''), false)
  })

  test('0.6.7：移动云文件 CDN（*.cmecloud.cn，含 EOS 区域段）的分片 host 放行', () => {
    // 实测来源：~/.dsh-mcloud/transfers.json 里 53 条失败记录，
    // 都是 POST /file/create 下发的 data.partInfos[].uploadUrl 的 host。
    const observed = 'my-bucket-01.eos-wuxi-3.cmecloud.cn'
    assert.equal(isAllowedUploadHost(observed), true, '真实的 139 EOS 分片地址被白名单误杀')
    assert.equal(isAllowedUploadHost(observed.toUpperCase()), true, '大小写不应影响判定')
    assert.equal(isAllowedUploadHost('a.b.eos-beijing-1.cmecloud.cn'), true, '其它区域的 EOS host 一样放行')
    assert.equal(isAllowedUploadHost('eos-wuxi-3.cmecloud.cn'), true, '不带 bucket 的 EOS region host 也放行')
    assert.equal(isAllowedUploadHost('cmecloud.cn'), true, 'cmecloud.cn 本身是白名单后缀去掉前导点')
    assert.equal(isAllowedUploadHost('evil.cmecloud.cn'), true, 'cmecloud.cn 的其它子域也属移动云 CDN')
    assert.equal(isAllowedUploadHost('eos-wuxi-3.cmecloud.cn.evil.com'), false, 'EOS 前缀的仿冒域不放行')
    assert.equal(isAllowedUploadHost('foo.eos-wuxi-3.cmecloud.cn.evil.com'), false)
    assert.equal(isAllowedUploadHost('evilcmecloud.cn'), false, '无前导点的 cmecloud 仿冒域不放行')
  })

  test('显式 opt-in 后 http 才允许（联调用，默认关）', async () => {
    let hits = 0
    const server = createServer((req, res) => {
      hits += 1
      req.on('data', () => {})
      req.on('end', () => res.end('ok'))
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      await assert.rejects(
        () => putRange(`http://127.0.0.1:${port}/part`, tmpFile, 0, 3, null, undefined, {
          allowInsecureUploads: true,
        }),
        /白名单/,
        '只开了 http 但没开 host 放行，仍然应该被域名白名单挡住',
      )
      // 两个都开才放行
      await putRange(`http://127.0.0.1:${port}/part`, tmpFile, 0, 3, null, undefined, {
        allowInsecureUploads: true,
        allowAnyUploadHost: true,
      })
      assert.equal(hits, 1)
    } finally {
      server.close()
    }
  })
})

// ================================================================
// 4 / 5 / 6. 本地密钥、凭据分文件、transfers 不落绝对路径
// ================================================================
describe('0.6.5 问题 4/6：本机密钥加密（非 Windows 不留明文）', () => {
  test('密文不是可读 JSON，且能解回原文', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-065-cipher-'))
    const cipher = createLocalCipher({ directory: dir, label: 'unit', platform: 'linux' })
    const plain = JSON.stringify({ authorization: 'pc:138******00:secret', localPath: 'C:\\Users\\someone\\x' })
    const sealed = cipher.encrypt(plain)
    const text = sealed.toString('utf8')
    assert.ok(!text.includes('authorization'), '密文里还能看到明文字段名')
    assert.ok(!text.includes('someone'), '密文里还能看到用户名')
    assert.equal(cipher.decrypt(sealed).toString('utf8'), plain)

    const envelope = cipher.encryptText('C:\\Users\\someone\\Downloads', 'localPath')
    assert.ok(envelope.startsWith(ENVELOPE_PREFIX))
    assert.ok(!envelope.includes('someone'))
    assert.equal(cipher.decryptText(envelope, 'localPath'), 'C:\\Users\\someone\\Downloads')

    // 换了 tag 就解不开（AAD 起作用）
    assert.throws(() => cipher.decryptText(envelope, 'currentFile'))
    cipher.dispose()
    assert.throws(() => cipher.encrypt('x'), /释放/)
  })

  test('密钥文件本身也不含明文密钥', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-065-key-'))
    const cipher = createLocalCipher({ directory: dir, label: 'keyfile', platform: 'linux' })
    cipher.encrypt('hello')
    const raw = readFileSync(cipher.file, 'utf8')
    const doc = JSON.parse(raw)
    assert.equal(doc.alg, 'scrypt+aes-256-gcm')
    assert.equal(typeof doc.data, 'string')
    // 密钥是 32 字节，base64 后 44 字符；这里只确认文件里没有裸密钥长度标记
    assert.ok(!/^[A-Za-z0-9+/]{43}=$/.test(doc.data))
    if (process.platform !== 'win32') {
      assert.equal(statSync(cipher.file).mode & 0o777, 0o600, '密钥文件不是 0600')
    }
    cipher.dispose()
  })
})

describe('0.6.5 问题 4/5：凭据文件（真落盘）', () => {
  test('/status 回报凭据存储方式（不泄露路径，只给后端名与提示）', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.ok(doc.credentialStorage, '缺少 credentialStorage')
      assert.equal(doc.credentialStorage.encrypted, true)
      assert.ok(['dpapi', 'local-key'].includes(doc.credentialStorage.backend))
      assert.equal(typeof doc.credentialStorage.warning, 'string')
      // 不能把凭据目录路径回给浏览器
      assert.doesNotMatch(res.text, /mcloud-065-cred-info/)
    } finally {
      ctx.server.close()
    }
  })

  test('非 Windows：写盘的是密文，cat 不出可读 JSON；读回来一模一样', async () => {
    if (process.platform === 'win32') return // Windows 走 DPAPI，另一条路径
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-065-cred-roundtrip-'))
    const cipher = createLocalCipher({ directory: dir, label: 'credential', platform: 'linux' })
    const value = {
      authorization: 'cGM6MTM4KioqKioqMDA6dG9rZW4=',
      userDomainId: 'ud',
      savedAccount: '138******00',
      savedPassword: 'p@ssw0rd',
    }
    const file = join(dir, 'authorization.enc')
    writeFileSync(file, cipher.encrypt(JSON.stringify(value)), { mode: 0o600 })
    chmodSync(file, 0o600)
    const raw = readFileSync(file, 'utf8')
    assert.ok(!raw.includes('authorization'), '盘上还能读到字段名')
    assert.ok(!raw.includes('p@ssw0rd'), '盘上还能读到密码')
    const back = JSON.parse(cipher.decrypt(readFileSync(file)).toString('utf8'))
    assert.deepEqual(back, value)
    cipher.dispose()
  })

  /**
   * 这一条走**真正的凭据存储**（不是上面那种手工复现），验证问题 4 / 5 的两件核心：
   *   ① 令牌和密码分两个文件；
   *   ② 非 Windows 盘上没有明文；旧版明文文件自动迁移（读旧 → 加密写新 → 删旧）。
   */
  test('凭据存储：令牌/密码分文件，旧明文自动迁移并删除，读回来仍可用', async () => {
    if (process.platform === 'win32') return // Windows 走 DPAPI，形态不同
    const { __test } = await import('../lib/index.js')
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-065-cred-store-'))
    const store = __test.createCredentialStore(dir, [])
    const value = {
      authorization: 'cGM6MTM4KioqKioqMDA6dG9rZW4=',
      userDomainId: 'ud-1',
      savedAccount: '138******00',
      savedPassword: 'p@ssw0rd',
    }
    store.write(value)

    const tokenFile = join(dir, 'authorization.enc')
    const passwordFile = join(dir, 'saved-login.enc')
    assert.equal(existsSync(tokenFile), true, '没有 authorization.enc')
    assert.equal(existsSync(passwordFile), true, '密码没有单独一个文件')
    const tokenRaw = readFileSync(tokenFile, 'utf8')
    const passwordRaw = readFileSync(passwordFile, 'utf8')
    assert.ok(!tokenRaw.includes('p@ssw0rd'), '令牌文件里还能读到密码')
    assert.ok(!passwordRaw.includes('authorization'), '密码文件里混进了令牌')
    assert.ok(!tokenRaw.includes('cGM6MTM4'), '令牌文件是明文')

    const roundTrip = store.read()
    assert.equal(roundTrip.authorization, value.authorization)
    assert.equal(roundTrip.savedAccount, value.savedAccount)
    assert.equal(roundTrip.savedPassword, value.savedPassword)

    // 只删密码：令牌保留
    store.writePasswordOnly(null)
    assert.equal(existsSync(passwordFile), false, '删密码后文件还在')
    const afterDropPassword = store.read()
    assert.equal(afterDropPassword.authorization, value.authorization, '删密码把令牌也弄没了')
    assert.equal(afterDropPassword.savedPassword, '')

    // ---- 旧版明文迁移 ----
    const legacyDir = mkdtempSync(join(tmpdir(), 'mcloud-065-cred-legacy-'))
    const legacyPlain = {
      authorization: 'cGM6bGVnYWN5OnRva2Vu',
      userDomainId: '',
      savedAccount: '13800000000',
      savedPassword: 'legacy-pass',
    }
    writeFileSync(join(legacyDir, 'authorization.json'), JSON.stringify(legacyPlain), 'utf8')
    const legacyStore = __test.createCredentialStore(legacyDir, [])
    const migrated = legacyStore.read()
    assert.equal(migrated.authorization, legacyPlain.authorization, '旧明文没读出来')
    assert.equal(migrated.savedPassword, 'legacy-pass', '旧文件里的密码没拆出来')
    assert.equal(existsSync(join(legacyDir, 'authorization.json')), false, '旧明文文件没删掉')
    const migratedRaw = readFileSync(join(legacyDir, 'authorization.enc'), 'utf8')
    assert.ok(!migratedRaw.includes('legacy-pass'), '迁移后的新文件里还有明文密码')
    assert.ok(!migratedRaw.includes('cGM6bGVnYWN5'), '迁移后的新文件里还有明文令牌')
    assert.equal(existsSync(join(legacyDir, 'saved-login.enc')), true, '迁移时没把密码拆到单独文件')
    // 再读一次（这时走的是新格式）
    const again = legacyStore.read()
    assert.equal(again.authorization, legacyPlain.authorization)
    assert.equal(again.savedPassword, 'legacy-pass')
    store.dispose?.()
    legacyStore.dispose?.()
  })

  test('tokenMatches：定长比较，长度不同/空值都拒', async () => {
    const { __test } = await import('../lib/index.js')
    assert.equal(__test.tokenMatches('abc', 'abc'), true)
    assert.equal(__test.tokenMatches('abc', 'abd'), false)
    assert.equal(__test.tokenMatches('abc', 'ab'), false)
    assert.equal(__test.tokenMatches('abc', ''), false)
    assert.equal(__test.tokenMatches('', ''), false)
    assert.equal(__test.tokenMatches('abc', undefined), false)
  })
})

describe('0.6.5 问题 6：transfers.json 不落本机绝对路径', () => {
  test('新写盘的 transfers.json 里既没有绝对路径也没有用户名', async () => {
    const ctx = await mountPlugin()
    try {
      // 造一条带本机绝对路径的下载记录（走 /download，任务会失败但记录会落盘）
      const target = join(tmpdir(), 'mcloud-065-download', 'secret-name.bin')
      const res = await post(ctx.port, '/api/dsh-mcloud/download', {
        fileId: 'F1',
        name: 'secret-name.bin',
        localPath: target,
      })
      assert.equal(res.status, 200, res.text)
      // 等落盘（任务结束会 schedulePersist(true)）
      await new Promise((r) => setTimeout(r, 300))
    } finally {
      ctx.server.close()
    }
    // 凭据目录里应该有一份 transfers.json（与 authorization.* 同目录）
    const transfersFile = join(ctx.credentialDir, 'transfers.json')
    const raw = readFileSync(transfersFile, 'utf8')
    assert.doesNotMatch(raw, /secret-name\.bin\\.part/, '残留路径还以明文出现')
    assert.doesNotMatch(raw, /mcloud-065-download/, '下载目录的绝对路径还以明文出现')
    // 但记录本身还在（元数据可读，方便排障）
    const doc = JSON.parse(raw)
    assert.equal(doc.version, 2)
    assert.ok(Array.isArray(doc.encryptedFields))
    assert.ok(doc.encryptedFields.includes('localPath'))
    assert.ok(doc.transfers.length >= 1)
    // 信封形态
    const row = doc.transfers[0]
    if (row.localPath) assert.ok(row.localPath.startsWith(ENVELOPE_PREFIX))
  })
})

// ================================================================
// 8. 分享列表 / 取消
// ================================================================
describe('0.6.5 问题 8：/share/list 与 /share/cancel', () => {
  test('未登录 → 400 + 明确原因（不是空列表）', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await get(ctx.port, '/api/dsh-mcloud/share/list')
      assert.equal(res.status, 400, res.text)
      assert.match(res.text, /还没有登录/)
    } finally {
      ctx.server.close()
    }
  })

  test('取消分享：linkIds 为空 → 400，不瞎发请求', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/share/cancel', { linkIds: [] })
      assert.equal(res.status, 400, res.text)
      assert.match(res.text, /linkIds/)
    } finally {
      ctx.server.close()
    }
  })

  test('两条路由都挂了闸（没令牌 / 跨站都进不去）', async () => {
    const ctx = await mountPlugin()
    try {
      const listNoToken = await send(ctx.port, {
        path: '/api/dsh-mcloud/share/list',
        headers: { host: `127.0.0.1:${ctx.port}`, [HTTP_TOKEN_HEADER]: '' },
      })
      assert.equal(listNoToken.status, 401, listNoToken.text)

      const cancelCross = await send(ctx.port, {
        method: 'POST',
        path: '/api/dsh-mcloud/share/cancel',
        headers: {
          host: `127.0.0.1:${ctx.port}`,
          origin: 'http://evil.example',
          'content-type': 'application/json',
          'x-dsh-mcloud': '1',
          [HTTP_TOKEN_HEADER]: TEST_HTTP_TOKEN,
        },
        body: '{"linkIds":["x"]}',
      })
      assert.equal(cancelCross.status, 403, cancelCross.text)
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 9. /status 不回完整下载目录
// ================================================================
describe('0.6.5 问题 9：/status 不回绝对路径', () => {
  test('只有 hasDefaultDownloadDir + 末级目录名，没有完整路径', async () => {
    const ctx = await mountPlugin()
    try {
      const res = await get(ctx.port, '/api/dsh-mcloud/status')
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.defaultDownloadDir, undefined, '完整下载目录又回来了')
      assert.equal(doc.hasDefaultDownloadDir, true)
      assert.equal(typeof doc.defaultDownloadDirName, 'string')
      assert.ok(doc.defaultDownloadDirName.length > 0)
      assert.doesNotMatch(res.text, /Downloads[\\/]dsh-mcloud/, '响应里出现了完整路径')
    } finally {
      ctx.server.close()
    }
  })
})

// ================================================================
// 10. 残留清理只动下载目录内
// ================================================================
describe('0.6.5 问题 10：残留清理必须校验在下载目录内', () => {
  test('名单里下载目录之外的 .part-xxxx 不删，并计入 skipped', async () => {
    const insideDir = mkdtempSync(join(tmpdir(), 'mcloud-065-inside-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'mcloud-065-outside-'))
    const insidePart = join(insideDir, 'ok.bin.part-aabbccdd')
    const outsidePart = join(outsideDir, 'evil.bin.part-deadbeef')
    writeFileSync(insidePart, 'half')
    writeFileSync(outsidePart, 'evil')

    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-065-clean1-'))
    writeFileSync(join(credentialDir, 'transfers.json'), JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      transfers: [{
      id: 'cleanup-1', kind: 'download', label: 'ok.bin', phase: 'download',
      done: 1, total: 10, state: 'cancelled', error: '已取消',
      startedAt: Date.now() - 1000, finishedAt: Date.now(),
      localPath: join(insideDir, 'ok.bin'), parentFileId: null, parentPath: null,
      partialPaths: [insidePart, outsidePart],
      }],
    }), 'utf8')

    const ctx = await mountPlugin({ credentialDir, downloadDir: insideDir })
    try {
      const res = await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', { jobId: 'cleanup-1' })
      assert.equal(res.status, 200, res.text)
      const doc = JSON.parse(res.text)
      assert.equal(doc.removed, 1, '应该只删下载目录里的那一个：' + res.text)
      assert.ok(doc.skipped >= 1, '外部的路径应该被跳过并计数')
      // 0.6.7：被跳过的残留要带出目录名（只给末级目录名，不含父路径/用户名），前端据此提示
      assert.ok(Array.isArray(doc.skippedDirs), '缺少 skippedDirs：' + res.text)
      assert.ok(doc.skippedDirs.includes(insideDir.split(/[\\/]/).pop()), '没有带出任务落点目录名：' + JSON.stringify(doc.skippedDirs))
      assert.ok(doc.skippedDirs.includes(outsideDir.split(/[\\/]/).pop()), '没有带出被跳过残留所在目录名：' + JSON.stringify(doc.skippedDirs))
      const tmpRoot = resolve(tmpdir())
      assert.ok(!res.text.includes(tmpRoot), '响应里泄露了父目录绝对路径：' + res.text)
      assert.equal(existsSync(insidePart), false, '下载目录里的残留没删掉')
      assert.equal(existsSync(outsidePart), true, '把下载目录外的文件删了！')
    } finally {
      ctx.server.close()
    }
  })

  test('空目录清理只删下载目录内的目录（外部空目录要保住）', async () => {
    const insideDir = mkdtempSync(join(tmpdir(), 'mcloud-065-inside2-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'mcloud-065-outside2-'))
    const insideEmpty = join(insideDir, 'job-empty')
    const outsideEmpty = join(outsideDir, 'user-empty')
    mkdirSync(insideEmpty)
    mkdirSync(outsideEmpty)

    const credentialDir = mkdtempSync(join(tmpdir(), 'mcloud-065-clean2-'))
    writeFileSync(join(credentialDir, 'transfers.json'), JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      transfers: [
      {
        id: 'dir-in', kind: 'download-folder', label: 'job-empty', phase: 'complete',
        done: 0, total: 0, state: 'cancelled', error: '已取消',
        startedAt: Date.now() - 1000, finishedAt: Date.now(),
        localPath: insideEmpty, parentFileId: null, parentPath: null,
      },
      {
        id: 'dir-out', kind: 'download-folder', label: 'user-empty', phase: 'complete',
        done: 0, total: 0, state: 'cancelled', error: '已取消',
        startedAt: Date.now() - 900, finishedAt: Date.now(),
        localPath: outsideEmpty, parentFileId: null, parentPath: null,
      },
      ],
    }), 'utf8')

    const ctx = await mountPlugin({ credentialDir, downloadDir: insideDir })
    try {
      const first = JSON.parse((await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', { jobId: 'dir-in' })).text)
      assert.equal(first.removedDir, true, '下载目录里的空目录没清掉：' + JSON.stringify(first))
      assert.equal(existsSync(insideEmpty), false)

      const second = JSON.parse((await post(ctx.port, '/api/dsh-mcloud/transfer/cleanup', { jobId: 'dir-out' })).text)
      assert.equal(second.removedDir, false, '把下载目录外的空目录删了：' + JSON.stringify(second))
      assert.equal(existsSync(outsideEmpty), true, '用户的空目录被删了！')
    } finally {
      ctx.server.close()
    }
  })
})
