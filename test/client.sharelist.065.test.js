/**
 * 0.6.5 问题 8 的界面行为测试：命令栏「我的分享」+ 列表 + 逐条取消。
 *
 * 验收：
 *   ① 命令栏里有「我的分享」入口，点开真的发 GET /share/list；
 *   ② 列表显示链接 / 提取码 / 有效期（长期 / 到期时间 / 已失效）；
 *   ③ 点「取消分享」→ POST /share/cancel 带对的 linkId → 成功后那一行消失；
 *   ④ 取消失败 → 那一行**不消失**，并显示错误原因（不假装成功）。
 *
 * 跑法：node --test test/client.sharelist.065.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function createFakeReact() {
  const slots = []
  let index = 0
  const pendingEffects = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[i]
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (value !== slot.value) { slot.value = value; state.dirty = true }
      }
      return [slot.value, set]
    },
    useRef(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { value: { current: initial } }
      return slots[i].value
    },
    useEffect(fn, deps) {
      const i = index++
      const prev = slots[i]
      const nextDeps = deps || []
      const changed = !prev || !prev.deps || nextDeps.some((d, k) => d !== prev.deps[k])
      if (changed) { slots[i] = { deps: nextDeps }; pendingEffects.push(fn) }
    },
  }
  React.useLayoutEffect = React.useEffect
  const state = { dirty: true }
  return { React, pendingEffects, state, reset() { index = 0 } }
}

function createHarness(options = {}) {
  const fake = createFakeReact()
  const calls = []
  let cancelShouldFail = options.cancelFails === true
  const backend = {
    status: {
      ok: true, authorized: true, accountMasked: '138******00',
      expiresAt: Date.now() + 20 * 864e5, credentialFileName: 'authorization.dpapi', quota: null,
    },
    items: [{ id: 'F1', name: 'a.txt', size: 1, type: 'file', updatedAt: '2026-12-01 10:00:00' }],
    shares: options.shares || [
      {
        linkId: 'L-ACTIVE', name: '长期分享的文件夹', url: 'https://yun.139.com/share/L-ACTIVE',
        code: 'ab12', withPassword: true, expireAt: 0, expireAtMs: null, expired: false,
        invalid: false, active: true, type: 'folder', fileCount: 3,
      },
      {
        linkId: 'L-EXPIRED', name: '过期的分享', url: 'https://yun.139.com/share/L-EXPIRED',
        code: '', withPassword: false, expireAt: 1700000000, expireAtMs: 1700000000000,
        expired: true, invalid: false, active: false, type: 'file', fileCount: 1,
      },
    ],
  }

  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, method: (init && init.method) || 'GET', body })
    const json = (data, status = 200) => ({
      ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data),
    })
    if (path.startsWith('/api/dsh-mcloud/status')) return json(backend.status)
    if (path.startsWith('/api/dsh-mcloud/list')) {
      const q = path.includes('?') ? path.slice(path.indexOf('?')) : ''
      const parent = new URLSearchParams(q).get('parentFileId') || '/'
      return json({ ok: true, parentFileId: parent, items: parent === '/' ? backend.items : [], nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/share/list')) {
      const q = path.includes('?') ? path.slice(path.indexOf('?')) : ''
      const sp = new URLSearchParams(q)
      const off = Number(sp.get('offset')) || 0
      const lim = Number(sp.get('limit')) || 50
      const qryType = Number(sp.get('qryType')) || 1
      return json({
        ok: true,
        shares: backend.shares.slice(off, off + lim),
        total: backend.shares.length,
        offset: off,
        limit: lim,
        qryType,
      })
    }
    if (path.startsWith('/api/dsh-mcloud/share/cancel')) {
      if (cancelShouldFail) return json({ ok: false, error: '取消分享失败（测试模拟）' }, 400)
      const ids = new Set((body.linkIds || []).map(String))
      backend.shares = backend.shares.filter((row) => !ids.has(String(row.linkId)))
      return json({ ok: true, removed: ids.size })
    }
    if (path.startsWith('/api/dsh-mcloud/login/saved')) return json({ ok: true, hasSaved: false })
    if (path.startsWith('/api/dsh-mcloud/transfers')) {
      return json({ ok: true, jobs: [], total: 0, offset: 0, limit: 50, family: '' })
    }
    if (path.startsWith('/api/dsh-mcloud/share')) return json({ ok: true, url: 'https://yun.139.com/x', code: 'zz' })
    return json({ ok: true })
  }

  const doc = {
    createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, removeEventListener() {}, select() {} }),
    querySelector: () => null, querySelectorAll: () => [], head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {}, style: {} }, documentElement: { appendChild() {}, removeChild() {} },
    addEventListener() {}, removeEventListener() {}, getElementById: () => null, execCommand: () => true,
  }
  const win = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame(fn) { return setTimeout(fn, 0) }, cancelAnimationFrame() {},
    localStorage: {
      store: new Map(),
      getItem(k) { return this.store.has(k) ? this.store.get(k) : null },
      setItem(k, v) { this.store.set(k, String(v)) },
      removeItem(k) { this.store.delete(k) },
    },
    document: doc, open() { return null }, confirm() { return true }, prompt: undefined,
  }
  const loader = { def: null, load(def) { this.def = def } }
  Object.defineProperty(win, '__ModuleLoader__', { get: () => loader })

  const sandbox = {
    window: win, document: doc, navigator: { clipboard: null }, console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    XMLHttpRequest: function () { this.upload = {} }, localStorage: win.localStorage,
    Math, Date, JSON, Object, Array, String, Number, Boolean, Promise, Error, RegExp,
    isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    fetch: (...a) => globalThis.fetch(...a), AbortController, URL, undefined,
  }
  sandbox.globalThis = sandbox
  sandbox.__DSH_MCLOUD_HTTP_TOKEN__ = 'test-http-token'
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: 'client.js' })

  const mod = loader.def.factory((name) => {
    if (name === 'react') return fake.React
    if (name === 'react-dom') return { createPortal: (n) => n }
    throw new Error('unexpected require ' + name)
  })
  const slotDefs = []
  mod.apply({
    effect(fn) { fn(); return () => {} }, logger: { warn() {}, error() {}, info() {} }, locale: null,
    slots: { register(def, component) { slotDefs.push({ def, component }); return () => {} }, inject(n, fn) { fn(); return () => {} } },
  })
  const Component = slotDefs[0].component

  let tree = null
  const texts = []
  function collect(node) {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return }
    if (typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collect); return }
    ;(node.children || []).forEach(collect)
  }
  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    if (typeof node.type === 'function') return renderNode(node.type(node.props || {}))
    return { type: node.type, props: node.props || {}, children: (node.children || []).map(renderNode) }
  }
  function render() {
    fake.reset()
    tree = renderNode({ type: Component, props: {}, children: [] })
    collect(tree)
    return tree
  }
  async function settle(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      if (fake.state.dirty || fake.pendingEffects.length) { fake.state.dirty = false; render() }
      while (fake.pendingEffects.length) { const fn = fake.pendingEffects.shift(); try { fn() } catch (e) { throw e } }
      await new Promise((r) => setTimeout(r, 4))
    }
    render()
  }
  function walk(node, visit) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
    visit(node); (node.children || []).forEach((n) => walk(n, visit))
  }
  function findAll(p) { const out = []; walk(tree, (n) => { if (p(n)) out.push(n) }); return out }
  function byClass(c) { return findAll((n) => String((n.props && n.props.className) || '').split(/\s+/).includes(c)) }

  return {
    backend, calls, render, settle, findAll, byClass,
    text() { return texts.join('\n') },
    get tree() { return tree },
    setCancelShouldFail(v) { cancelShouldFail = v === true },
  }
}

const cmdButton = (host, label) =>
  host.findAll(
    (n) => n.type === 'button' &&
      String(n.props.className || '').includes('mc-cmdBtn') &&
      JSON.stringify(n).includes(label),
  )[0]

/** 打开「我的分享」弹层。 */
async function openMine(host) {
  const btn = cmdButton(host, '我的分享')
  assert.ok(btn, '命令栏里没有「我的分享」入口')
  btn.props.onClick({})
  await host.settle(8)
}

describe('0.6.5 问题 8：我的分享（列表 + 取消）', () => {
  test('点「我的分享」→ 发 GET /share/list，并列出链接 / 提取码 / 有效期', async () => {
    const h = createHarness()
    h.render()
    await h.settle(10)
    await openMine(h)

    const listCalls = h.calls.filter((c) => c.path.startsWith('/api/dsh-mcloud/share/list'))
    assert.equal(listCalls.length, 1, '没有发 /share/list')
    assert.match(listCalls[0].path, /qryType=1/)

    const text = h.text()
    assert.match(text, /我的分享/, '弹层标题没出现')
    // 链接在只读 <input value=...> 里，不是文本节点 —— 用整棵树找
    assert.match(JSON.stringify(h.tree), /https:\/\/yun\.139\.com\/share\/L-ACTIVE/, '列表里没有链接')
    assert.match(text, /ab12/, '列表里没有提取码')
    assert.match(text, /长期有效/, '长期分享没有标「长期有效」')
    assert.match(text, /已过期|到期：/, '过期状态 / 到期时间没显示')
  })

  test('点「取消分享」→ POST /share/cancel 带对的 linkId，成功后那行消失', async () => {
    const h = createHarness()
    h.render()
    await h.settle(10)
    await openMine(h)

    const cancelBtn = h.findAll(
      (n) => n.type === 'button' && JSON.stringify(n).includes('取消分享'),
    )[0]
    assert.ok(cancelBtn, '列表里没有「取消分享」按钮')
    cancelBtn.props.onClick({})
    await h.settle(8)

    const cancels = h.calls.filter((c) => c.path.startsWith('/api/dsh-mcloud/share/cancel'))
    assert.equal(cancels.length, 1, '没有发 /share/cancel')
    assert.deepEqual(cancels[0].body.linkIds, ['L-ACTIVE'], '取消的不是那一条：' + JSON.stringify(cancels[0].body))

    const text = h.text() + JSON.stringify(h.tree)
    assert.doesNotMatch(text, /share\/L-ACTIVE/, '取消成功后那一条还在列表里')
    assert.match(text, /已取消分享/, '没有「已取消分享」的确认')
    assert.match(text, /share\/L-EXPIRED/, '不该把别的分享也弄没了')
  })

  test('取消失败 → 那一行不消失，并显示失败原因', async () => {
    const h = createHarness({ cancelFails: true })
    h.render()
    await h.settle(10)
    await openMine(h)

    const before = h.text() + JSON.stringify(h.tree)
    assert.match(before, /share\/L-ACTIVE/)
    const cancelBtn = h.findAll(
      (n) => n.type === 'button' && JSON.stringify(n).includes('取消分享'),
    )[0]
    assert.ok(cancelBtn)
    cancelBtn.props.onClick({})
    await h.settle(8)

    const after = h.text() + JSON.stringify(h.tree)
    assert.match(after, /share\/L-ACTIVE/, '取消失败了，那一行却消失了（假装成功）')
    assert.match(after, /取消分享失败/, '没有报出取消失败')
    assert.match(after, /测试模拟/, '没有带上服务端原因')
  })

  test('「分享给我的」页签只列不取消（避免误退出别人的分享）', async () => {
    const h = createHarness()
    h.render()
    await h.settle(10)
    await openMine(h)

    const incomingTab = h.findAll(
      (n) => n.type === 'button' && JSON.stringify(n).includes('分享给我的'),
    )[0]
    assert.ok(incomingTab, '没有「分享给我的」页签')
    incomingTab.props.onClick({})
    await h.settle(8)

    const listCalls = h.calls.filter((c) => c.path.startsWith('/api/dsh-mcloud/share/list'))
    assert.match(listCalls[listCalls.length - 1].path, /qryType=2/)
    assert.equal(
      h.findAll((n) => n.type === 'button' && JSON.stringify(n).includes('取消分享')).length,
      0,
      '「分享给我的」里不该出现「取消分享」',
    )
  })

  // ---------------- 0.6.6：翻页 / 提示 / 空态 ----------------

  test('超过一页时显示「加载更多」，点它按 offset=已拉取条数 继续拉并追加', async () => {
    const all = []
    for (let i = 0; i < 103; i += 1) {
      all.push({
        linkId: 'L-' + i,
        name: '分享-' + i,
        url: 'https://yun.139.com/share/L-' + i,
        code: '',
        withPassword: false,
        expireAt: null,
        expireAtMs: null,
        expired: false,
        invalid: false,
        active: true,
        type: 'file',
        fileCount: 0,
      })
    }
    const h = createHarness({ shares: all })
    h.render()
    await h.settle(10)
    await openMine(h)

    const listCalls = () => h.calls.filter((c) => c.path.startsWith('/api/dsh-mcloud/share/list'))
    assert.equal(listCalls().length, 1)
    assert.match(listCalls()[0].path, /offset=0/)
    assert.equal(h.byClass('mc-shareField').length, 50, '首页应只显示 50 条')
    assert.match(h.text(), /共 103 条/, '没有显示总条数')

    const more = h.findAll((n) => n.type === 'button' && String(n.props.className || '').includes('mc-btn') && JSON.stringify(n).includes('加载更多'))[0]
    assert.ok(more, '超过一页时没有「加载更多」按钮')
    more.props.onClick({})
    await h.settle(10)

    assert.equal(listCalls().length, 2)
    assert.match(listCalls()[1].path, /offset=50/, '第二页 offset 不对')
    assert.match(listCalls()[1].path, /limit=50/)
    assert.equal(h.byClass('mc-shareField').length, 100, '第二页没有追加到列表里')
  })

  test('「分享给我的」为空时给对应的空态文案，而不是「还没创建过分享」', async () => {
    const h = createHarness()
    h.render()
    await h.settle(10)
    await openMine(h)

    // 切到「分享给我的」，并把后端结果改成空
    const incomingTab = h.findAll(
      (n) => n.type === 'button' && JSON.stringify(n).includes('分享给我的'),
    )[0]
    h.backend.shares = []
    incomingTab.props.onClick({})
    await h.settle(8)
    assert.match(h.text(), /还没有收到别人分享给你的内容/, '空态文案不对')
    assert.doesNotMatch(h.text(), /还没有创建过分享链接/, '把「分享给我的」空态写成了「我分享的」')
  })

  test('复制链接的提示显示在分享弹层里（不写主面板的 notice）', async () => {
    const h = createHarness()
    h.render()
    await h.settle(10)
    await openMine(h)

    const copyBtn = h.findAll((n) => n.type === 'button' && JSON.stringify(n).includes('复制链接'))[0]
    assert.ok(copyBtn, '没有复制链接按钮')
    copyBtn.props.onClick({})
    await h.settle(6)
    assert.match(h.text(), /已复制/, '弹层里没有复制成功提示')
  })
})
