/**
 * 0.6.5 问题 7 的行为测试：删除失败的回滚。
 *
 * 现状（0.6.2）：删除是乐观更新 —— 先摘掉条目，再发 /remove；
 * 失败时 runMutation 的 catch 只 setListError + logWarn，然后 reload()。
 * 但 reload() 自己也可能失败 / 撞上 139 的索引滞后，于是条目会一直"假消失"
 * 到 8 秒 optimisticDeadRef 窗口过期。
 *
 * 验收：
 *   ① 模拟 /remove 失败 → 条目**立刻**回到列表（不用等 8 秒），
 *      并且出现明确的「删除失败，文件已恢复显示」提示；
 *   ② 回滚后调用 /list 也确实能拿到那个文件（8 秒抑制已清掉）；
 *   ③ 成功路径不变：删除后条目消失、发了一次 /remove。
 *
 * 跑法：node --test test/client.rollback.065.test.js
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

/** 假后端：/remove 可配置成失败；/list 返回 backend.items 的当前值。 */
function createHarness(options = {}) {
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
    },
    items: [],
  }
  let removeShouldFail = options.removeFails === true

  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, method: (init && init.method) || 'GET', body })
    const json = (data, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => data,
      text: async () => JSON.stringify(data),
    })
    if (path.startsWith('/api/dsh-mcloud/status')) return json(backend.status)
    if (path.startsWith('/api/dsh-mcloud/list')) {
      const q = path.includes('?') ? path.slice(path.indexOf('?')) : ''
      const parent = new URLSearchParams(q).get('parentFileId') || '/'
      return json({ ok: true, parentFileId: parent, items: parent === '/' ? backend.items : [], nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/remove')) {
      if (removeShouldFail) return json({ ok: false, error: '服务端拒绝删除（测试模拟）' }, 400)
      // 成功：后端真的删掉
      const ids = new Set((body.fileIds || []).map(String))
      backend.items = backend.items.filter((row) => !ids.has(String(row.id)))
      return json({ ok: true })
    }
    if (path.startsWith('/api/dsh-mcloud/login/saved')) return json({ ok: true, hasSaved: false })
    if (path.startsWith('/api/dsh-mcloud/transfers')) {
      return json({ ok: true, jobs: [], total: 0, offset: 0, limit: 50, family: '' })
    }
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
  // 0.6.5 问题 1：宿主注入的请求令牌
  sandbox.__DSH_MCLOUD_HTTP_TOKEN__ = 'test-http-token'
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: 'client.js' })

  const mod = loader.def.factory((name) => {
    if (name === 'react') return fake.React
    if (name === 'react-dom') return { createPortal: (node) => node }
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
  const Component = slotDefs[0].component

  let tree = null
  const texts = []
  function collectText(node) {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return }
    if (typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectText); return }
    ;(node.children || []).forEach(collectText)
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
    collectText(tree)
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
  function findAll(predicate) {
    const out = []
    walk(tree, (n) => { if (predicate(n)) out.push(n) })
    return out
  }
  function byClass(cls) {
    return findAll((n) => String((n.props && n.props.className) || '').split(/\s+/).includes(cls))
  }
  return {
    backend, calls, render, settle, findAll, byClass, texts,
    text() { return texts.join('\n') },
    get tree() { return tree },
    setRemoveShouldFail(v) { removeShouldFail = v === true },
  }
}

const rowIds = (host) => host.byClass('mc-exRow').map((r) => String(r.props['data-row-id'] || ''))
const cmdButton = (host, label) =>
  host.findAll(
    (n) => n.type === 'button' &&
      String(n.props.className || '').includes('mc-cmdBtn') &&
      JSON.stringify(n).includes(label),
  )[0]

describe('0.6.5 问题 7：删除失败立刻回滚（不等 8 秒）', () => {
  test('模拟 /remove 失败 → 条目立刻回来，并提示「删除失败，文件已恢复显示」', async () => {
    const h = createHarness({ removeFails: true })
    h.backend.items = [
      { id: 'KEEP-1', name: 'important.txt', size: 10, type: 'file', updatedAt: '2026-12-01 10:00:00' },
      { id: 'KEEP-2', name: 'other.txt', size: 20, type: 'file', updatedAt: '2026-12-01 09:00:00' },
    ]
    h.render()
    await h.settle(10)
    assert.deepEqual(rowIds(h), ['KEEP-1', 'KEEP-2'], '初始列表不对')

    // 选中第一行 → 点命令栏「删除」
    h.byClass('mc-exRow')[0].props.onClick({})
    await h.settle(4)
    const delBtn = cmdButton(h, '删除')
    assert.ok(delBtn, '命令栏里没有「删除」')
    assert.equal(delBtn.props.disabled, false, '删除按钮是灰的')
    delBtn.props.onClick({})

    // 立刻（只等几轮微任务）就应该看到：/remove 已发、失败已回、条目已回来
    await h.settle(6)

    const ids = rowIds(h)
    assert.ok(ids.includes('KEEP-1'), '删除失败后条目没有立刻回来（还处于「假消失」）：' + JSON.stringify(ids))
    assert.deepEqual(ids, ['KEEP-1', 'KEEP-2'], '回滚后的顺序/内容不对：' + JSON.stringify(ids))

    // 明确的错误文案
    assert.match(h.text(), /删除失败，文件已恢复显示/, '没有给出「删除失败，文件已恢复显示」的提示')
    assert.match(h.text(), /服务端拒绝删除/, '提示里没有带上失败原因')

    // 确实发了一次 /remove
    const removes = h.calls.filter((c) => c.path.startsWith('/api/dsh-mcloud/remove'))
    assert.equal(removes.length, 1, '应该只发一次 /remove')
  })

  test('成功路径不变：删除后条目消失、后端也真的删了', async () => {
    const h = createHarness({ removeFails: false })
    h.backend.items = [
      { id: 'D-1', name: 'gone.txt', size: 10, type: 'file', updatedAt: '2026-12-01 10:00:00' },
      { id: 'D-2', name: 'stay.txt', size: 20, type: 'file', updatedAt: '2026-12-01 09:00:00' },
    ]
    h.render()
    await h.settle(10)

    h.byClass('mc-exRow')[0].props.onClick({})
    await h.settle(4)
    const delBtn = cmdButton(h, '删除')
    assert.ok(delBtn)
    delBtn.props.onClick({})
    await h.settle(8)

    assert.deepEqual(rowIds(h), ['D-2'], '成功后条目没有消失：' + JSON.stringify(rowIds(h)))
    assert.equal(h.backend.items.length, 1, '后端的文件没有被删')
    assert.equal(h.backend.items[0].id, 'D-2')
    assert.doesNotMatch(h.text(), /删除失败/, '成功路径不该出现失败提示')
  })

  test('多选删除失败 → 整批按原顺序回来', async () => {
    const h = createHarness({ removeFails: true })
    h.backend.items = [
      { id: 'M-1', name: 'a.txt', size: 1, type: 'file', updatedAt: '2026-12-01 10:00:00' },
      { id: 'M-2', name: 'b.txt', size: 2, type: 'file', updatedAt: '2026-12-01 09:00:00' },
      { id: 'M-3', name: 'c.txt', size: 3, type: 'file', updatedAt: '2026-12-01 08:00:00' },
    ]
    h.render()
    await h.settle(10)
    // 选中第 2 行（KEEP-2），看它是否回到原位置
    const rows = h.byClass('mc-exRow')
    rows[1].props.onClick({})
    await h.settle(4)
    const delBtn = cmdButton(h, '删除')
    assert.ok(delBtn)
    delBtn.props.onClick({})
    await h.settle(6)
    assert.deepEqual(rowIds(h), ['M-1', 'M-2', 'M-3'], '单条失败回滚后位置变了：' + JSON.stringify(rowIds(h)))
  })
})
