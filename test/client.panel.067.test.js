/**
 * 0.6.7 回归：切走「移动云盘」标签再切回来，不再每次都卡在「加载中…」重等 /status，
 * 左树箭头 / 目录列表也不重新探测。
 *
 * 已用真渲染复现：槽位只渲染当前标签，切走 = 卸载组件、切回 = 全新挂载；
 * 以前 status / listingCache / kidProbeCache 全是组件内 state/ref，一卸载全清零，
 * 于是每次回标签都先 `status=null, statusLoading=true` 等一整轮 /status，
 * 然后所有目录箭头重新探测。现在提到 createPanel 级共享：
 *   ① 二次挂载立刻用上次 status 快照渲染资源管理器（不出现「加载中…」），
 *      后台仍然发一次 /status 校准；
 *   ② 再切回来时目录列表用共享缓存秒开（后台仍刷新）；
 *   ③ 跨挂载共享 kidProbeCache：已知的「有没有下级」不再重复探测；
 *   ④ 快照只在 authorized 时保留；退出 / 未授权 / 401 清掉，不泄漏旧账号资源。
 *
 * 跑法：node --test test/client.panel.067.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * 这个假 React 故意模拟「卸载再挂载」：
 *   · unmount 时把所有 state / ref 槽位清空（组件内的东西都会丢）；
 *   · effect cleanup 照常执行；
 *   · client.js 里 createPanel 级闭包（sharedPanel）在 factory 阶段创建，不随卸载丢失。
 */
function createFakeReact() {
  let slots = []
  let index = 0
  const pendingEffects = []
  const cleanups = []

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const i = index++
      if (!(i in slots)) {
        slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = slots[i]
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (value !== slot.value) {
          slot.value = value
          state.dirty = true
        }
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
      if (changed) {
        slots[i] = { deps: nextDeps }
        pendingEffects.push(fn)
      }
    },
  }
  React.useLayoutEffect = React.useEffect
  const state = { dirty: true }
  return {
    React,
    pendingEffects,
    state,
    reset() { index = 0 },
    unmount() {
      while (cleanups.length) {
        const fn = cleanups.pop()
        try { fn() } catch { /* ignore */ }
      }
      slots = []
      index = 0
      pendingEffects.length = 0
    },
    runEffects() {
      while (pendingEffects.length) {
        const fn = pendingEffects.shift()
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
    },
  }
}

function createHarness() {
  const fake = createFakeReact()
  const calls = []
  const backend = {
    status: {
      ok: true,
      authorized: true,
      accountMasked: '138******00',
      expiresAt: Date.now() + 20 * 864e5,
      credentialFileName: 'authorization.dpapi',
      quota: { totalBytes: 1e11, usedBytes: 4e10, freeBytes: 6e10 },
      host: 'https://personal.example.test/hcy',
    },
    statusDelay: 0,
    items: [
      { id: 'A', name: 'A-目录', size: 0, type: 'folder', updatedAt: '2026-12-01 10:00:00' },
      { id: 'f1', name: 'a.txt', size: 10, type: 'file', updatedAt: '2026-12-01 10:00:00' },
    ],
    children: {
      A: [{ id: 'A1', name: 'A1-子目录', size: 0, type: 'folder', updatedAt: '2026-12-02 10:00:00' }],
    },
  }

  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, method: init.method || 'GET', body })
    const json = (data) => ({
      ok: true,
      status: 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
    })
    if (path.startsWith('/api/dsh-mcloud/status')) {
      if (backend.statusDelay > 0) await new Promise((r) => setTimeout(r, backend.statusDelay))
      return json(backend.status)
    }
    if (path.startsWith('/api/dsh-mcloud/list')) {
      const q = path.includes('?') ? path.slice(path.indexOf('?')) : ''
      const parent = new URLSearchParams(q).get('parentFileId') || '/'
      const kids = backend.children[parent]
      const items = kids != null ? kids : (parent === '/' ? backend.items : [])
      return json({ ok: true, parentFileId: parent, items, nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/transfers')) {
      return json({ ok: true, jobs: [], total: 0, offset: 0, limit: 50, family: '' })
    }
    if (path.startsWith('/api/dsh-mcloud/login/saved')) return json({ ok: true, hasSaved: false })
    return json({ ok: true })
  }

  const doc = {
    createElement: () => ({
      style: {}, dataset: {}, setAttribute() {}, appendChild() {},
      addEventListener() {}, removeEventListener() {}, select() {}, click() {},
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {}, style: {} },
    documentElement: { appendChild() {}, removeChild() {} },
    addEventListener() {}, removeEventListener() {},
    getElementById: () => null, execCommand: () => true,
  }
  const win = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame(fn) { return setTimeout(fn, 0) },
    cancelAnimationFrame() {},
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
    XMLHttpRequest: function () { this.upload = {} },
    localStorage: win.localStorage,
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
    throw new Error('unexpected require: ' + name)
  })
  const slotDefs = []
  mod.apply({
    effect(fn) { fn(); return () => {} },
    logger: { warn() {}, error() {}, info() {} },
    locale: null,
    slots: {
      register(def, component) { slotDefs.push({ def, component }); return () => {} },
      inject(name, fn) { fn(); return () => {} },
    },
  })
  const Panel = slotDefs[0].component

  let tree = null
  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    if (typeof node.type === 'function') return renderNode(node.type(node.props || {}))
    return { type: node.type, props: node.props || {}, children: (node.children || []).map(renderNode) }
  }
  function render() {
    fake.reset()
    tree = renderNode({ type: Panel, props: {}, children: [] })
    return tree
  }
  async function settle(rounds = 12) {
    for (let i = 0; i < rounds; i += 1) {
      if (fake.state.dirty || fake.pendingEffects.length) {
        fake.state.dirty = false
        render()
      }
      fake.runEffects()
      await new Promise((r) => setTimeout(r, 2))
    }
    render()
  }
  function walk(node, visit) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
    visit(node)
    ;(node.children || []).forEach((n) => walk(n, visit))
  }
  function findByClass(cls) {
    const out = []
    walk(tree, (n) => {
      if (String((n.props && n.props.className) || '').split(/\s+/).includes(cls)) out.push(n)
    })
    return out
  }
  function text() {
    const out = []
    const visit = (node) => {
      if (node === null || node === undefined) return
      if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return }
      if (typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(visit); return }
      ;(node.children || []).forEach(visit)
    }
    visit(tree)
    return out.join('\n')
  }
  return {
    backend, calls, render, settle, findByClass, text,
    unmount() { fake.unmount() },
    get tree() { return tree },
  }
}

describe('0.6.7 点击「移动云盘」标签：切回来不再卡「加载中…」', () => {
  test('第二次挂载立刻出资源管理器（不出现「加载中…」），后台仍发 /status 校准', async () => {
    const h = createHarness()
    h.render()
    await h.settle(12)
    assert.match(h.text(), /a\.txt/, '首屏没渲染出文件列表')
    assert.match(h.text(), /A-目录/, '首屏没渲染出左树目录')

    // 卸载 = 切走标签
    h.unmount()
    h.calls.length = 0

    // 第二次挂载：/status 故意慢 800ms，快照应让它立刻渲染、不等这 800ms
    h.backend.statusDelay = 800
    h.render()
    // 第一帧（任何 effect 还没跑完）就应当已经有资源管理器，而不是「加载中…」
    assert.doesNotMatch(h.text(), /加载中/, '第二次点开标签又先显示了「加载中…」：' + h.text().slice(0, 200))
    assert.match(h.text(), /a\.txt/, '第二次挂载第一帧没有立刻渲染文件列表：' + h.text().slice(0, 200))
    await h.settle(4)
    // 已经发了后台 /status 校准
    assert.ok(
      h.calls.some((c) => c.path.startsWith('/api/dsh-mcloud/status')),
      '第二次挂载没有发 /status 后台校准',
    )
    // 校准回来也不应把界面打回加载中
    await h.settle(12)
    assert.doesNotMatch(h.text(), /加载中/, '后台校准期间又出现「加载中…」')
    assert.match(h.text(), /a\.txt/)
  })

  test('第二次挂载目录列表用面板级缓存秒开（不再同步等 /list 返回）', async () => {
    const h = createHarness()
    h.render()
    await h.settle(12)
    h.unmount()
    h.calls.length = 0
    h.render()
    // 刚挂载的第一帧：缓存已经能给出文件行（后台仍会发 /list）
    assert.ok(
      h.findByClass('mc-exRow').length > 0,
      '切回来第一帧没有渲染出缓存的文件行',
    )
    await h.settle(12)
    assert.ok(
      h.calls.some((c) => c.path.startsWith('/api/dsh-mcloud/list')),
      '切回来后没有后台刷新 /list（stale-while-revalidate）',
    )
  })

  test('跨挂载复用左树「有没有下级」结论：已展开过的文件夹不再重发探测请求', async () => {
    const h = createHarness()
    h.render()
    await h.settle(12)
    // 第一次挂载里 A 已经探测过（展开左树前就会探测根下子目录）
    const probeBefore = h.calls.filter((c) => {
      const decoded = decodeURIComponent(c.path)
      return c.path.startsWith('/api/dsh-mcloud/list') && decoded.includes('parentFileId=A&')
    }).length
    assert.ok(probeBefore >= 1, '第一次挂载没有探测 A-目录：' + probeBefore)

    h.unmount()
    h.calls.length = 0
    h.render()
    await h.settle(12)

    const probeAfter = h.calls.filter((c) => {
      const decoded = decodeURIComponent(c.path)
      return c.path.startsWith('/api/dsh-mcloud/list') && decoded.includes('parentFileId=A&')
    }).length
    assert.equal(
      probeAfter,
      0,
      '切回标签后又把 A-目录 重探了一遍（共享探测缓存没生效）：' + probeAfter,
    )
  })

  test('未授权 / 401 时清掉快照：退出后重新打开仍显示登录页', async () => {
    const h = createHarness()
    h.render()
    await h.settle(12)
    h.unmount()

    h.backend.status = { ok: true, authorized: false, accountMasked: '', quota: null }
    h.render()
    await h.settle(12)
    assert.doesNotMatch(h.text(), /a\.txt/, '未授权状态下还显示旧账号的文件列表')
    assert.doesNotMatch(h.text(), /加载中/, '未授权时卡在加载中')
    // 登录/授权表单应该出现（找关键词「授权」或「扫码」）
    assert.match(h.text(), /授权|登录|扫码/, '未授权状态既没有旧列表也没有登录表单')
  })

  test('401（插件令牌轮换）清掉快照，并给出刷新页面提示', async () => {
    const h = createHarness()
    h.render()
    await h.settle(12)
    h.unmount()
    // 宿主重启后所有请求 401
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: false, status: 401,
      text: async () => JSON.stringify({ ok: false, error: 'unauthorized: missing or invalid plugin token' }),
      json: async () => ({ ok: false, error: 'unauthorized: missing or invalid plugin token' }),
    })
    try {
      h.render()
      await h.settle(12)
      assert.match(h.text(), /刷新页面/, '401 后没有刷新页面提示')
      // 后续再挂载也不能还拿旧快照显示文件
      h.unmount()
      h.render()
      await h.settle(8)
      assert.doesNotMatch(h.text(), /a\.txt/, '401 后还拿旧快照显示文件列表')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
