/**
 * 0.6.8 问题 3：文件夹下载可经符号链接 / junction 写出目标目录。
 *
 * safeJoin / isInside 全是**词法**判断，不解析符号链接。这里钉住新的 realpath 校验：
 *   · 普通嵌套目录正常创建；
 *   · 下载目录里预置的、指向外部的 junction → 越界条目被拦下（外部不会建出空目录）；
 *   · 下载目录**本身**是 junction（用户故意设的）→ 仍能正常下载（不能误拒）；
 *   · realpath 归一化能处理 Windows `\\?\` 前缀 / 大小写，不会字符串直比翻车。
 *
 * 跑法：node --test test/download-realpath.068.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, existsSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const { __test } = await import('../lib/index.js')
const { ensureDirInsideReal, realPathInside, normalizeRealPath } = __test

const WIN = process.platform === 'win32'
const LINK_TYPE = WIN ? 'junction' : 'dir'

describe('0.6.8 问题 3：真实路径归一化 / 包含判断', () => {
  test('normalizeRealPath 处理 Windows 长路径前缀与大小写', () => {
    if (WIN) {
      assert.equal(normalizeRealPath('\\\\?\\C:\\Foo\\Bar\\'), 'c:\\foo\\bar')
      assert.equal(normalizeRealPath('\\\\?\\UNC\\srv\\share\\x'), '\\\\srv\\share\\x')
      assert.equal(normalizeRealPath('C:/Foo//Bar'), 'c:\\foo\\bar')
    } else {
      assert.equal(normalizeRealPath('/a/b/'), '/a/b')
    }
  })

  test('realPathInside 用分隔符边界，前缀相近的兄弟目录不算在里面', () => {
    if (WIN) {
      assert.equal(realPathInside('C:\\A', 'c:\\a\\b'), true)
      assert.equal(realPathInside('C:\\A', 'C:\\A'), true)
      assert.equal(realPathInside('C:\\A', 'C:\\AB\\x'), false, '前缀相近的兄弟目录被误判为里面')
    } else {
      assert.equal(realPathInside('/a', '/a/b'), true)
      assert.equal(realPathInside('/a', '/ab/x'), false)
    }
  })
})

describe('0.6.8 问题 3：逐级 realpath 建目录', () => {
  test('普通多层目录正常建成', () => {
    const root = mkdtempSync(join(tmpdir(), 'mcloud-068-real-'))
    try {
      const rootResolved = resolve(root)
      const rootReal = realpathSync(root)
      const ok = ensureDirInsideReal(rootResolved, rootReal, join(root, 'a', 'b', 'c'))
      assert.equal(ok, true)
      assert.equal(existsSync(join(root, 'a', 'b', 'c')), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('下载目录里预置指向外部的 junction → 越界目录被拦，外部不建空目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'mcloud-068-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'mcloud-068-outside-'))
    try {
      const esc = join(root, 'esc')
      symlinkSync(outside, esc, LINK_TYPE)
      const rootResolved = resolve(root)
      const rootReal = realpathSync(root)
      const ok = ensureDirInsideReal(rootResolved, rootReal, join(root, 'esc', 'sub'))
      assert.equal(ok, false, '经 junction 越界的目录没被拦下')
      assert.equal(existsSync(join(outside, 'sub')), false, '竟然在目标目录外建出了空目录')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('下载目录本身是 junction（用户故意设的）→ 正常放行，不误拒', () => {
    const parent = mkdtempSync(join(tmpdir(), 'mcloud-068-parent-'))
    const realTarget = mkdtempSync(join(tmpdir(), 'mcloud-068-target-'))
    try {
      const linkRoot = join(parent, 'rootlink')
      symlinkSync(realTarget, linkRoot, LINK_TYPE)
      const rootResolved = resolve(linkRoot)
      const rootReal = realpathSync(linkRoot)
      const ok = ensureDirInsideReal(rootResolved, rootReal, join(linkRoot, 'a', 'b'))
      assert.equal(ok, true, '下载目录本身是 junction 时被误拒')
      assert.equal(existsSync(join(realTarget, 'a', 'b')), true, '没有落到 junction 的真实目标下')
    } finally {
      rmSync(parent, { recursive: true, force: true })
      rmSync(realTarget, { recursive: true, force: true })
    }
  })

  test('正常子目录照常建（回归：不能把普通下载全误拒）', () => {
    const root = mkdtempSync(join(tmpdir(), 'mcloud-068-ok-'))
    try {
      const rootResolved = resolve(root)
      const rootReal = realpathSync(root)
      assert.equal(ensureDirInsideReal(rootResolved, rootReal, join(root, '照片', '2024')), true)
      assert.equal(existsSync(join(root, '照片', '2024')), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
