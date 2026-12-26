/**
 * 0.6.8：拖拽「上传文件夹」的提示横幅「正在上传文件夹里的 N 个文件…」不能一直挂着。
 *
 * 现象：拖一个 41 个文件的文件夹上传，结束后（或把这次上传删掉后）
 * 页面顶部仍然显示「正在上传文件夹里的 41 个文件到「/」…」，看起来像永远没停。
 *
 * 根因：dropNote 只在开始/下一次拖放时设置，批次结束/取消/删除时从不清。
 * 这里用源码形状回归钉住「几个终态都要清掉 dropNote」。
 *
 * 跑法：node --test test/client.dropnote.068.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** a 出现之后、在 window 个字符内出现 b。 */
function near(a, b, window = 400) {
  const i = src.indexOf(a)
  if (i < 0) return false
  const j = src.indexOf(b, i)
  return j >= 0 && j - i <= window
}

describe('0.6.8：上传文件夹的「正在上传…」横幅要随终态清掉', () => {
  test('批次结束（finally）清掉 dropNote', () => {
    const i = src.lastIndexOf('finishUploadBatch()')
    const j = i >= 0 ? src.indexOf("setDropNote('')", i) : -1
    assert.ok(i >= 0 && j >= 0 && j - i <= 400, 'finishUploadBatch() 之后没有清 dropNote —— 横幅会一直挂着')
  })

  test('批次异常（catch）清掉 dropNote', () => {
    const i = src.indexOf("logWarn('drop collect failed'")
    const j = i >= 0 ? src.lastIndexOf("setDropNote('')", i) : -1
    assert.ok(i >= 0 && j >= 0 && i - j <= 260, '上传失败分支没有清 dropNote')
  })

  test('取消传输时清掉 dropNote', () => {
    assert.ok(
      near("t('transferCanceled')", "setDropNote('')", 220) ||
        (() => {
          const i = src.indexOf("setNotice(t('transferCanceled'))")
          const j = src.lastIndexOf("setDropNote('')", i)
          return i >= 0 && j >= 0 && i - j <= 220
        })(),
      '取消传输后没有清 dropNote',
    )
  })

  test('删除/清理传输时清掉 dropNote', () => {
    // cleanupUrlItem 的 then 里，setCancelBusy('') 之后应有 setDropNote('')
    assert.ok(
      near("function cleanupUrlItem", "setDropNote('')", 1400),
      '清理/删除传输时没有清 dropNote',
    )
  })
})
