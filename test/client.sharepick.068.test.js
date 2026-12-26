/**
 * 0.6.8：分享转存的「选择保存到的文件夹」必须和「转移文件」时一模一样 ——
 * 也就是复用同一套树形转移面板（同一套树 / 三角标 / 懒加载 / 单击选中），
 * 而不是另做一个小列表选择器。
 *
 * 这是源码形状回归：一旦有人把分享转存改回自研列表、或不再复用转移树，这里会红。
 * 跑法：node --test test/client.sharepick.068.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

describe('0.6.8：分享转存复用「转移文件」的树形选文件夹面板', () => {
  test('打开分享选文件夹 = 走转移面板（share-save 用途）', () => {
    assert.match(src, /function openShareSaveFolderPicker\(\)/, '缺少 openShareSaveFolderPicker')
    const fn = src.slice(src.indexOf('function openShareSaveFolderPicker'))
    assert.match(fn.slice(0, 600), /setMovePurpose\('share-save'\)/, '没有切到 share-save 用途')
    assert.match(fn.slice(0, 600), /loadMoveTreeChildren\('\/'\)/, '没有复用转移树加载')
  })

  test('转移面板按用途切换标题/提示/确认动作', () => {
    assert.match(src, /movePurpose === 'share-save'/, 'renderMovePicker 没有根据用途分支')
    assert.match(src, /confirmShareSaveFolder/, '缺少分享转存的确认动作')
    assert.match(src, /shareSaveHereIn/, '缺少分享转存的底部按钮文案')
    // 分享转存时没有「源项」，也必须能打开面板
    assert.match(src, /if \(!sources\.length && !isShareSave\) return null/, '没有放行「无源项」的分享转存场景')
  })

  test('分享面板的「选择文件夹…」按钮调用的是转移面板', () => {
    assert.match(src, /onClick: openShareSaveFolderPicker/, '按钮没有复用转移面板')
    // 旧的自研列表选择器应已删除
    assert.equal(src.includes('function renderShareFolderPicker'), false, '旧的自研选文件夹面板还在')
  })

  test('转移面板渲染在分享弹层之后（portal 才会盖在上面）', () => {
    assert.match(
      src,
      /renderShareListModal\(\),\s*[\s\S]*?renderMovePicker\(\)\s*\n\s*\)/,
      'renderMovePicker 没有放到分享弹层之后，树面板会被分享弹层遮住',
    )
  })
})
