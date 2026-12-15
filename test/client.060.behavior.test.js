/**
 * 0.6.0 行为测试（真渲染，不是源码级）：
 *   · 命令栏按钮真的能点、点了真的发对请求；
 *   · 剪贴板：复制 → 粘贴，POST /copy 带对 fileIds 与 toParentFileId；
 *   · 分享：点「分享」→ 弹层 → 创建 → 显示链接 + 提取码；
 *   · 没选中时相关按钮置灰。
 *
 * 跑法：node test/client.060.behavior.test.js
 */

import { strict as assert } from 'node:assert'
import { test, describe } from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// ---------------------------------------------------------------- 假 React
function createFakeReact() {
  const slots = []
  let index = 0
  const pendingEffects = []

  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity),
    }),
    useState(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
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
  return { React, pendingEffects, state, reset() { index = 0 } }
}

// ---------------------------------------------------------------- 脚手架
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
      defaultDownloadDir: 'D:\\Downloads\\dsh-mcloud',
    },
    items: [],
    children: null,
    jobs: [],
  }

  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, body })
    const json = (data) => ({
      ok: true,
      status: 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
    })
    if (path.startsWith('/api/dsh-mcloud/status')) return json(backend.status)
    if (path.startsWith('/api/dsh-mcloud/list')) {
      const q = path.includes('?') ? path.slice(path.indexOf('?')) : ''
      const parent = new URLSearchParams(q).get('parentFileId') || '/'
      // ⚠️ backend.children 默认是 null（表示「没按目录配」），
      // 所以判据必须是 `!= null`，不能只判 `!== undefined` ——
      // 否则 null 会被当成「这个目录配了、内容就是 null」，列表永远是空的。
      const kids = backend.children && backend.children[parent]
      const items = kids != null ? kids : (parent === '/' ? backend.items : [])
      return json({ ok: true, parentFileId: parent, items, nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/share')) {
      return json({
        ok: true,
        url: 'https://yun.139.com/shareweb/#/w/i/TESTLINK',
        code: 'ab12',
        withPassword: body.withPassword !== false,
        periodDays: Number(body.periodDays) || 0,
      })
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
      addEventListener() {}, removeEventListener() {}, select() {},
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {}, style: {} },
    documentElement: { appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    execCommand: () => true,
  }

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) { return setTimeout(fn, 0) },
    cancelAnimationFrame() {},
    localStorage: {
      store: new Map(),
      getItem(k) { return this.store.has(k) ? this.store.get(k) : null },
      setItem(k, v) { this.store.set(k, String(v)) },
      removeItem(k) { this.store.delete(k) },
    },
    document: doc,
    open() { return null },
    confirm() { return true },
    prompt: undefined,
  }

  const loader = { def: null, load(def) { this.def = def } }
  Object.defineProperty(win, '__ModuleLoader__', { get: () => loader })

  const sandbox = {
    window: win,
    document: doc,
    navigator: { clipboard: null },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    XMLHttpRequest: function () { this.upload = {} },
    localStorage: win.localStorage,
    Math, Date, JSON, Object, Array, String, Number, Boolean, Promise, Error, RegExp,
    isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    fetch: (...args) => globalThis.fetch(...args),
    AbortController,
    URL,
    undefined,
  }
  sandbox.globalThis = sandbox
  // 0.6.5 问题 1：宿主注入的请求令牌（测试用固定值）
  sandbox.__DSH_MCLOUD_HTTP_TOKEN__ = 'test-http-token'
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: 'client.js' })

  assert.ok(loader.def, 'client.js 没有调用 __ModuleLoader__.load')
  const mod = loader.def.factory((name) => {
    if (name === 'react') return fake.React
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error('unexpected require: ' + name)
  })

  // apply() 会把组件注册到 conversation.view 槽位里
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
  assert.ok(slotDefs.length > 0, 'apply 没有注册 view 组件')
  const Component = slotDefs[0].component

  let tree = null

  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    const { type, props, children } = node
    /**
     * 函数组件要**真的调用**它，再递归渲染它返回的那棵树。
     *
     * ⚠️ 只能单次递归下降：同一个函数组件不能在别处再渲染一遍，
     * 否则 useState 的槽位会错位（hook 是按调用顺序分配的）。
     */
    if (typeof type === 'function') {
      return renderNode(type(props || {}))
    }
    return {
      type,
      props: props || {},
      children: (children || []).map(renderNode),
    }
  }

  function render() {
    fake.reset()
    tree = renderNode({ type: Component, props: {}, children: [] })
    return tree
  }

  async function settle(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      if (fake.state.dirty || fake.pendingEffects.length) {
        fake.state.dirty = false
        render()
      }
      while (fake.pendingEffects.length) {
        const fn = fake.pendingEffects.shift()
        try { fn() } catch (error) { throw error }
      }
      await new Promise((r) => setTimeout(r, 4))
    }
    render()
  }

  function walk(node, visit) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
    visit(node)
    ;(node.children || []).forEach((n) => walk(n, visit))
  }

  function byClass(cls) {
    const out = []
    walk(tree, (n) => {
      const names = String((n.props && n.props.className) || '').split(/\s+/)
      if (names.includes(cls)) out.push(n)
    })
    return out
  }

  function findAll(predicate) {
    const out = []
    walk(tree, (n) => { if (predicate(n)) out.push(n) })
    return out
  }

  return {
    backend,
    calls,
    render,
    settle,
    byClass,
    findAll,
    get tree() { return tree },
  }
}

const textOf = (node) => JSON.stringify(node)
const cmdButton = (host, label) =>
  host.findAll(
    (n) => n.type === 'button' &&
      String(n.props.className || '').includes('mc-cmdBtn') &&
      textOf(n).includes(label),
  )[0]

// ================================================================
describe('0.6.0 命令栏（真点按钮）', () => {
  test('选中一行 → 复制 → 粘贴：POST /copy 带对 fileIds / 目标目录', async () => {
    const h = createHarness()
    h.backend.items = [
      { id: 'A', name: 'a.txt', size: 1, type: 'file', updatedAt: '2026-11-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)

    const row = h.byClass('mc-exRow')[0]
    assert.ok(row, '没有文件行')
    row.props.onClick({})
    await h.settle(8)

    const copyBtn = cmdButton(h, '复制')
    assert.ok(copyBtn, '命令栏里没有「复制」按钮')
    assert.equal(copyBtn.props.disabled, false, '选中一项后「复制」应该可点')
    copyBtn.props.onClick({})
    await h.settle(8)

    const pasteBtn = cmdButton(h, '粘贴')
    assert.ok(pasteBtn, '命令栏里没有「粘贴」按钮')
    assert.equal(pasteBtn.props.disabled, false, '剪贴板有内容时「粘贴」应该可点')

    h.calls.length = 0
    pasteBtn.props.onClick({})
    await h.settle(14)

    const copyCall = h.calls.find((c) => c.path.includes('/copy'))
    assert.ok(copyCall, '点粘贴没有发 POST /copy：' + JSON.stringify(h.calls.map((c) => c.path)))
    assert.deepEqual(copyCall.body.fileIds, ['A'], 'fileIds 不对：' + JSON.stringify(copyCall.body))
    assert.equal(copyCall.body.toParentFileId, '/', '目标目录不对：' + JSON.stringify(copyCall.body))
  })

  test('没选中任何项时，剪切 / 复制 / 重命名 / 分享 / 删除都置灰', async () => {
    const h = createHarness()
    h.backend.items = []
    h.render()
    await h.settle(12)
    for (const label of ['剪切', '复制', '重命名', '分享', '删除']) {
      const btn = cmdButton(h, label)
      assert.ok(btn, '命令栏里没有「' + label + '」')
      assert.equal(btn.props.disabled, true, label + ' 在没有选中时应该置灰')
    }
    // 新建 / 粘贴 / 授权 / 记录 不该灰（它们不依赖选中）
    // ⚠️ 0.6.1 第 5 条把「退出」挪到了账号行（有效期后面），所以这里不再包含它。
    for (const label of ['新建文件夹', '授权', '传输记录']) {
      const btn = cmdButton(h, label)
      assert.ok(btn, '命令栏里没有「' + label + '」')
      assert.equal(btn.props.disabled, false, label + ' 不该依赖选中状态')
    }
    // 「退出」应该出现在账号行里，紧跟在有效期后面
    assert.equal(cmdButton(h, '退出'), undefined, '「退出」不该还在命令栏里')
  })
})

// ================================================================
describe('0.6.0 分享（真点按钮）', () => {
  test('选中一项 → 分享 → 创建 → 结果里有链接和提取码', async () => {
    const h = createHarness()
    h.backend.items = [
      { id: 'F', name: 'folder', size: 0, type: 'folder', updatedAt: '2026-11-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)

    const row = h.byClass('mc-exRow')[0]
    assert.ok(row, '没有文件夹行')
    row.props.onClick({})
    await h.settle(8)

    const shareBtn = cmdButton(h, '分享')
    assert.ok(shareBtn, '命令栏里没有「分享」')
    assert.equal(shareBtn.props.disabled, false, '选中一项后分享应该可点')

    h.calls.length = 0
    shareBtn.props.onClick({})
    await h.settle(10)

    const createBtn = h.findAll(
      (n) => n.type === 'button' &&
        String(n.props.className || '').includes('mc-btnPrimary') &&
        textOf(n).includes('创建分享链接'),
    )[0]
    assert.ok(createBtn, '分享弹层没有「创建分享链接」按钮')
    assert.equal(createBtn.props.disabled, false, '「创建分享链接」不该置灰')

    createBtn.props.onClick({})
    await h.settle(14)

    const shareCall = h.calls.find((c) => c.path.includes('/share'))
    assert.ok(shareCall, '没有发 POST /share')
    assert.equal(shareCall.body.fileId, 'F')
    assert.equal(shareCall.body.type, 'folder')

    const all = JSON.stringify(h.tree)
    assert.match(all, /shareweb/, '结果里没有分享链接')
    assert.match(all, /ab12/, '结果里没有提取码')
  })
})
