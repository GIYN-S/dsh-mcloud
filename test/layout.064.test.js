/**
 * 0.6.4 回归：布局自适应 + 容量单位。
 *
 * 两条都是「看着能用、其实算错」的坑，所以断言的是**算式和结构**，不是截图：
 *   1. 容量条必须贴在面板底部 —— 靠 flex 结构保证，不能靠一次像素测量；
 *   2. 容量接口单位是 KB —— 靠 diskSize-freeDiskSize 与 quotaList 合计互校。
 *
 * 跑法：node --test test/layout.064.test.js
 */

import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

function cssRule(cls) {
  const m = new RegExp('\\.' + cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{[^}]*\\}').exec(SRC)
  return m ? m[0] : ''
}

// ================================================================
// 1. 容量条贴底：靠结构，不靠测量
// ================================================================
describe('0.6.4：容量条在任何分辨率下都贴在面板底部', () => {
  test('外壳高度由 JS 直接钉到可视区底部，不再依赖 height:100%', () => {
    const rule = cssRule('mc-root-ide')
    assert.ok(rule, '找不到 .mc-root-ide')
    // 关键：不能再用 height:100%（父容器没确定高度时会静默失效）
    assert.doesNotMatch(rule, /(^|;)height:100%/, '外壳还在用 height:100%（父容器没高度时会静默失效）')
    // 也不能用 absolute+inset（父容器高度由内容决定时，inset:0 只铺满内容高度）
    assert.doesNotMatch(rule, /position:absolute/, '外壳还在用 absolute —— 父容器不够高时会留白')
    assert.doesNotMatch(rule, /inset:0/, '外壳还在用 inset:0 —— 父容器不够高时会留白')
  })

  test('中间区可伸缩、容量条不可伸缩 —— 这是贴底的机制', () => {
    const explorer = cssRule('mc-explorer')
    assert.match(explorer, /flex:1 1 0/, '中间区不是可伸缩项，容量条会被挤下去')
    assert.match(explorer, /min-height:0/, '中间区没有 min-height:0，内容会把它撑破')

    const quota = cssRule('mc-exQuotaLine')
    assert.match(quota, /flex:none/, '容量条可伸缩 —— 它就不是固定贴在底部的状态栏了')
  })

  test('容量条是外壳的最后一个子节点', () => {
    const at = SRC.indexOf("className: 'mc-root mc-root-ide'")
    assert.ok(at > 0, '找不到外壳节点')
    // 取这段 render 到 mc-explorer 之后的一小段
    const body = SRC.slice(at, at + 4000)
    const quotaAt = body.indexOf('renderExQuota()')
    const explorerAt = body.indexOf("className: 'mc-explorer'")
    assert.ok(quotaAt > 0, '外壳里没有 renderExQuota()')
    assert.ok(explorerAt > 0, '外壳里没有 .mc-explorer')
    assert.ok(quotaAt > explorerAt, '容量条出现在中间区之前 —— 它不会在底部')
  })

  test('JS 直接设 height（钉到算出来的可用高度）', () => {
    const at = SRC.indexOf("className: 'mc-root mc-root-ide'")
    const body = SRC.slice(at, at + 1600)
    const codeOnly = body.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.match(codeOnly, /height:\s*ideHeight/, '根节点没有按可用高度设 height')
  })

  test('高度双向跟随：底边上拖再拖回来能恢复（不能只收紧）', () => {
    const at = SRC.indexOf('function measure()')
    assert.ok(at > 0, '找不到 measure')
    // 只查代码，先剥掉注释（注释里就写着上一版那行示例，会误伤）
    const body = SRC.slice(at, at + 1400).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    /**
     * 上一版写成 `h < previous ? h : previous` —— 只收紧不放宽，
     * 于是「拖小再拖大」回来的那次永远不生效，容量条下面又留白。
     */
    assert.doesNotMatch(body, /h < previous \? h : previous/, 'measure 还在只收紧不放大')
    assert.match(body, /previous === h \? previous : h/, 'measure 没有双向跟随最新值')
  })

  test('可用高度算式正确，且量不出来时返回 0（不猜）', () => {
    const at = SRC.indexOf('function availablePanelHeight')
    assert.ok(at > 0, '没有 availablePanelHeight 纯函数')
    const body = SRC.slice(at, at + 700)
    // 不再有 0.72 之类的拍脑袋系数
    assert.doesNotMatch(body, /0\.72/, '算式里还有 0.72 这种拍脑袋系数')
    assert.match(body, /vh <= 0\) return 0/, '量不出可视区高度时没有返回 0')
  })
})
