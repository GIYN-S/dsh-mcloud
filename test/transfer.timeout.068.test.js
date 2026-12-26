/**
 * 0.6.8 问题 2：分片 PUT / 下载流没有超时（CDN 挂起就一直等）。
 *
 * 钉住「空闲超时」的几个要害：
 *   · 必须是**空闲/无进展**超时，不是总时长超时 —— 慢但持续流动的传输不能被误杀；
 *   · 超时要能和「用户中止」区分：用户中止保留 .part 残留，超时（真失败）清掉；
 *   · 分片空闲超时可重试；超声错误要可识别（code = PART_IDLE_TIMEOUT / STREAM_IDLE_TIMEOUT）。
 *
 * 跑法：node --test test/transfer.timeout.068.test.js
 */

import { createServer } from 'node:http'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { putRange, putParts, buildPartInfos, streamToFile } from '../lib/transfer.js'

function tmpFile(bytes) {
  const p = join(tmpdir(), `mcloud-068-to-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.bin`)
  writeFileSync(p, Buffer.alloc(bytes, 0x2a))
  return p
}

const OPEN = { allowAnyUploadHost: true, allowInsecureUploads: true }

describe('0.6.8 问题 2：上传分片空闲超时', () => {
  test('CDN 收到后不回响应 → 空闲超时失败（可识别）', async () => {
    const file = tmpFile(8)
    const server = createServer((req) => {
      req.resume() // 读掉 body，但**永不**回响应
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      const started = Date.now()
      await assert.rejects(
        () => putRange(`http://127.0.0.1:${port}/part`, file, 0, 7, null, undefined, { ...OPEN, idleTimeoutMs: 200 }),
        (error) => {
          assert.equal(error.idleTimeout, true, '超时错误没有 idleTimeout 标记')
          assert.equal(error.code, 'PART_IDLE_TIMEOUT')
          assert.match(String(error.message), /超时/)
          return true
        },
      )
      const elapsed = Date.now() - started
      assert.ok(elapsed < 3000, '超时没在预期时间内触发：' + elapsed + 'ms')
    } finally {
      server.close()
      rmSync(file, { force: true })
    }
  })

  test('及时响应的分片不受影响', async () => {
    const file = tmpFile(8)
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => { res.writeHead(200); res.end('ok') })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      await putRange(`http://127.0.0.1:${port}/part`, file, 0, 7, null, undefined, { ...OPEN, idleTimeoutMs: 2000 })
    } finally {
      server.close()
      rmSync(file, { force: true })
    }
  })

  test('分片空闲超时会重试：第一次挂起、第二次成功 → 整体成功', async () => {
    const file = tmpFile(8)
    let attempts = 0
    const server = createServer((req, res) => {
      attempts += 1
      req.resume()
      req.on('end', () => {
        if (attempts > 1) { res.writeHead(200); res.end('ok') }
        // 第一次：不回响应，等客户端空闲超时后销毁连接
      })
      req.on('error', () => {})
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      const parts = buildPartInfos(8, 8)
      const completed = new Set()
      await putParts(
        parts,
        [{ partNumber: 1, uploadUrl: `http://127.0.0.1:${port}/part` }],
        file, null, undefined, null,
        { ...OPEN, idleTimeoutMs: 200, partRetry: 1, completedParts: completed },
      )
      assert.equal(attempts, 2, '应该重试了一次（共两次尝试）')
      assert.equal(completed.has(1), true, '重试成功后应记入已完成分片')
    } finally {
      server.close()
      rmSync(file, { force: true })
    }
  })

  test('不重试（partRetry:0）时空闲超时直接失败', async () => {
    const file = tmpFile(8)
    let attempts = 0
    const server = createServer((req) => { attempts += 1; req.resume() })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      const parts = buildPartInfos(8, 8)
      await assert.rejects(
        () => putParts(parts, [{ partNumber: 1, uploadUrl: `http://127.0.0.1:${port}/part` }], file, null, undefined, null,
          { ...OPEN, idleTimeoutMs: 150, partRetry: 0 }),
        (error) => error.idleTimeout === true && error.code === 'PART_IDLE_TIMEOUT',
      )
      assert.equal(attempts, 1, 'partRetry:0 不该重试')
    } finally {
      server.close()
      rmSync(file, { force: true })
    }
  })
})

describe('0.6.8 问题 2：下载流空闲超时', () => {
  test('下载中途无数据 → 空闲超时，且清掉 .part 临时文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-068-dl-'))
    const target = join(dir, 'file.bin')
    // 一个只吐一个 chunk 就再也不动的 web 流
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
    })
    try {
      await assert.rejects(
        () => streamToFile(body, target, null, undefined, null, { idleTimeoutMs: 200 }),
        (error) => {
          assert.equal(error.idleTimeout, true)
          assert.equal(error.code, 'STREAM_IDLE_TIMEOUT')
          return true
        },
      )
      assert.equal(existsSync(target), false, '超时不该留下成品文件')
      const leftovers = readdirSync(dir).filter((name) => name.startsWith('file.bin.part-'))
      assert.equal(leftovers.length, 0, '空闲超时（真失败）应清掉 .part 残留：' + leftovers.join(','))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('慢但持续流动的下载不被误杀（空闲超时 ≠ 总时长超时）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-068-slow-'))
    const target = join(dir, 'slow.bin')
    const chunks = [[1], [2], [3], [4], [5]]
    let i = 0
    const body = new ReadableStream({
      start(controller) {
        const tick = () => {
          if (i < chunks.length) {
            controller.enqueue(new Uint8Array(chunks[i]))
            i += 1
            setTimeout(tick, 50)
          } else {
            controller.close()
          }
        }
        setTimeout(tick, 50)
      },
    })
    // 总共约 5×50 = 250ms > idle 120ms；但每两片间隔 50ms < 120ms → 不该被误杀
    try {
      await streamToFile(body, target, null, undefined, null, { idleTimeoutMs: 120 })
      assert.deepEqual([...readFileSync(target)], [1, 2, 3, 4, 5])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('用户中止 ≠ 超时：保留 .part 残留（删除按钮可清）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcloud-068-abort-'))
    const target = join(dir, 'aborted.bin')
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
    })
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('user abort')), 50)
    try {
      await assert.rejects(
        () => streamToFile(body, target, null, controller.signal, null, { idleTimeoutMs: 5000 }),
      )
      assert.equal(existsSync(target), false, '中止不该产出成品')
      const leftovers = readdirSync(dir).filter((name) => name.startsWith('aborted.bin.part-'))
      assert.equal(leftovers.length, 1, '用户中止应保留一份 .part 残留交给「删除」按钮')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
