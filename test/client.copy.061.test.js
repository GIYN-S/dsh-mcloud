/**
 * 0.6.1 问题 1 / 2 的行为测试（真渲染 + 假后端，不联网）。
 *
 * 问题 1：复制粘贴的乐观预置复用了源文件 id，8 秒内对「副本」操作会动到原文件。
 *   验收：粘贴后目标目录那一行的 id **不是**源 id；对它点删除 / 重命名不发请求；
 *         服务端列表回来后，那行的 id 等于服务端副本的 id；同目录复制也能显示副本。
 *
 * 问题 2：复制轮询 15 秒超时后客户端仍报「粘贴成功」。
 *   验收：/copy 回 { settled:false } 时界面显示「仍在复制中」而不是「已粘贴」；
 *         服务端任务最终 Failed 时明确报错并撤掉占位行；Succeed 才显示「已粘贴」。
 *
 * 跑法：node --test test/client.copy.061.test.js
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
/**
 * @param {object} options
 *   copyResponse  → POST /copy 的返回（默认 { ok:true, taskId:'T1', settled:true }）
 *   copyStatuses  → POST /copy/status 依次返回的 status 列表（用完后重复最后一个）
 *   afterCopy     → 复制「落地」时怎么改后端数据（模拟服务端生成新 id）
 */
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
      defaultDownloadDir: 'D:/Downloads/dsh-mcloud',
    },
    items: [],
    children: null,
    jobs: [],
  }

  let copyStatusIndex = 0
  const copyStatuses = Array.isArray(options.copyStatuses) ? options.copyStatuses : []
  const copyResponse = options.copyResponse || { ok: true, taskId: 'T1', settled: true }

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
      const kids = backend.children && backend.children[parent]
      const items = kids != null ? kids : (parent === '/' ? backend.items : [])
      return json({ ok: true, parentFileId: parent, items, nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/copy/status')) {
      const status = copyStatuses.length
        ? copyStatuses[Math.min(copyStatusIndex, copyStatuses.length - 1)]
        : 'Succeed'
      copyStatusIndex += 1
      if (status === 'Succeed' && typeof options.afterCopy === 'function') options.afterCopy(backend)
      if (status === 'Failed') {
        return json({ ok: true, taskId: body.taskId, status, message: '服务端复制失败（测试）', settled: true })
      }
      return json({ ok: true, taskId: body.taskId, status, message: '', settled: status === 'Succeed' })
    }
    if (path.startsWith('/api/dsh-mcloud/copy')) {
      // settled:true 表示宿主已经等到 Succeed：这时副本已经在服务端了
      if (copyResponse.settled !== false && typeof options.afterCopy === 'function') {
        options.afterCopy(backend)
      }
      return json(copyResponse)
    }
    if (path.startsWith('/api/dsh-mcloud/remove')) return json({ ok: true })
    if (path.startsWith('/api/dsh-mcloud/rename')) return json({ ok: true })
    if (path.startsWith('/api/dsh-mcloud/move')) return json({ ok: true })
    if (path.startsWith('/api/dsh-mcloud/share')) return json({ ok: true, url: 'https://x/1', code: 'a' })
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

  /**
   * 把长定时器压到 ~2ms：复制状态轮询默认 3 秒一轮，真等会把测试拖到分钟级。
   * 只压「20ms ~ 5s」这一段：
   *   · 短定时器（进度、提示刷新）保持原样；
   *   · **5000ms 的提示自身存活时间不能压** —— 压成 2ms 时，「已粘贴」这条提示会在
   *     两次渲染之间（每次渲染间隔 ~4ms）就消失，`collectNotices` 采样不到，
   *     于是「轮询到 Succeed 才显示已粘贴」这条用例随机变红（实测 10 次里挂 3~4 次）。
   *     这是测试脚手架的采样问题，不是产品行为。
   */
  const fastTimeout = (fn, ms) => setTimeout(fn, ms >= 20 && ms < 5000 ? 2 : ms)

  const sandbox = {
    window: win,
    document: doc,
    navigator: { clipboard: null },
    console,
    setTimeout: fastTimeout,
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
  /**
   * 每次渲染时把「文件区横幅」的文字记一份。
   *
   * 为什么需要：showNotice 的提示 5 秒后自己消失，而测试要断言的是
   * 「它到底出现过没有」。只看最终快照会漏掉中途出现过的提示。
   */
  const notices = []

  function collectNotices(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectNotices); return }
    const cls = String((node.props && node.props.className) || '')
    if (/\bmc-exBanner\b/.test(cls)) {
      const text = JSON.stringify(node.children || [])
      if (text && !notices.includes(text)) notices.push(text)
    }
    ;(node.children || []).forEach(collectNotices)
  }

  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    const { type, props, children } = node
    if (typeof type === 'function') return renderNode(type(props || {}))
    return {
      type,
      props: props || {},
      children: (children || []).map(renderNode),
    }
  }

  function render() {
    fake.reset()
    tree = renderNode({ type: Component, props: {}, children: [] })
    collectNotices(tree)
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
    notices,
    /** 全程出现过的提示 + 当前快照，用来断言「说没说过那句话」。 */
    text() { return notices.join('\n') + '\n' + JSON.stringify(tree) },
    get tree() { return tree },
  }
}

const textOf = (node) => JSON.stringify(node)
/** 每一行的真实 id（渲染时落在 data-row-id 上）。 */
const rowIds = (host) => host.byClass('mc-exRow').map((r) => String(r.props['data-row-id'] || ''))
const cmdButton = (host, label) =>
  host.findAll(
    (n) => n.type === 'button' &&
      String(n.props.className || '').includes('mc-cmdBtn') &&
      textOf(n).includes(label),
  )[0]

/** 选中第 i 行 → 点「复制」→ 点「粘贴」。 */
async function copyThenPaste(host, rowIndex = 0) {
  const row = host.byClass('mc-exRow')[rowIndex]
  assert.ok(row, '没有文件行')
  row.props.onClick({})
  await host.settle(8)

  const copyBtn = cmdButton(host, '复制')
  assert.ok(copyBtn, '命令栏里没有「复制」')
  copyBtn.props.onClick({})
  await host.settle(8)

  const pasteBtn = cmdButton(host, '粘贴')
  assert.ok(pasteBtn, '命令栏里没有「粘贴」')
  host.calls.length = 0
  pasteBtn.props.onClick({})
  await host.settle(10)
}

// ================================================================
// 问题 1：预置行不能复用源文件 id
// ================================================================
describe('0.6.1 问题 1：复制预置行用占位 id', () => {
  test('粘贴后目标目录那一行不是源 id（占位 copy-pending-）', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running'],
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)

    await copyThenPaste(h)

    const ids = rowIds(h)
    // 源行 + 占位行
    assert.equal(ids.length, 2, '目标目录里应该有源行 + 一行占位副本：' + JSON.stringify(ids))
    assert.ok(ids.includes('SRC-A'), '源行不见了：' + JSON.stringify(ids))
    const pending = ids.filter((id) => id.startsWith('copy-pending-'))
    assert.equal(pending.length, 1, '没有占位行，或占位行 id 不是 copy-pending-：' + JSON.stringify(ids))
    assert.equal(
      ids.filter((id) => id === 'SRC-A').length,
      1,
      '占位行复用了源 id —— 这正是 0.6.0 那个「操作副本动到原文件」的 bug',
    )
  })

  test('同目录复制也能显示出副本（没被按 id 去重）', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running'],
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)
    assert.equal(h.byClass('mc-exRow').length, 2, '同目录复制没显示出副本（被按 id 去重了）')
  })

  test('对占位行点删除 / 重命名 / 分享：不发任何写请求', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running'],
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)

    // 占位行被插在列表最前面（renderExMain 用 unshift），所以不能按固定下标取
    const pendingRow = h.byClass('mc-exRow').find((r) =>
      String(r.props['data-row-id'] || '').startsWith('copy-pending-'))
    assert.ok(pendingRow, '找不到占位行：' + JSON.stringify(rowIds(h)))
    const pendingId = String(pendingRow.props['data-row-id'] || '')

    // 选中占位行 → 命令栏的删除 / 重命名 / 分享都该被守卫拦下
    h.calls.length = 0
    pendingRow.props.onClick({})
    await h.settle(8)

    for (const label of ['删除', '重命名', '分享']) {
      const btn = cmdButton(h, label)
      if (btn && btn.props.disabled !== true) btn.props.onClick({})
      await h.settle(4)
    }
    const writes = h.calls.filter((c) =>
      /\/remove|\/rename|\/share|\/move/.test(c.path) && !c.path.includes('/copy'),
    )
    assert.deepEqual(
      writes.map((c) => c.path),
      [],
      '对占位行发了写请求 —— 会动到原文件：' + JSON.stringify(writes.map((c) => c.path)),
    )

    // 右键菜单里也不该有删除 / 重命名这类操作项
    const rowForMenu = h.byClass('mc-exRow').find((r) =>
      String(r.props['data-row-id'] || '').startsWith('copy-pending-'))
    rowForMenu.props.onContextMenu({ clientX: 10, clientY: 10, preventDefault() {} })
    await h.settle(6)
    const menu = h.byClass('mc-menu')[0]
    assert.ok(menu, '右键没有出菜单')
    const menuText = textOf(menu)
    assert.match(menuText, /还在复制中/, '右键菜单没有给出「还在复制中」的说明')
    assert.doesNotMatch(menuText, /删除/, '右键菜单里还留着「删除」')
  })

  test('服务端 Succeed、列表出现副本行之后，占位行换成真实 id', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: true },
      afterCopy: (backend) => {
        // 服务端生成的副本行：新 id
        backend.items = backend.items.concat([
          { id: 'COPY-1', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:05:00' },
        ])
      },
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)
    await h.settle(24)

    const ids = rowIds(h)
    assert.deepEqual(
      ids.filter((id) => id.startsWith('copy-pending-')),
      [],
      '复制成功后占位行还留在列表里：' + JSON.stringify(ids),
    )
    assert.ok(ids.includes('COPY-1'), '目标目录里没有服务端返回的副本 id：' + JSON.stringify(ids))
  })

  /**
   * 索引滞后：复制 Succeed 了，但 /list 一开始还没返回副本行。
   * 这时占位行必须**留着**（标成「同步中」），不能先摘掉 ——
   * 摘掉的话用户会觉得「粘贴的东西消失了」，而且再也不会被换成真实 id。
   */
  test('索引滞后时占位行先标「同步中」，等列表出现副本行再替换', async () => {
    let listRounds = 0
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: true },
      // 第 3 次 /list 之后副本才出现在列表里（模拟 139 的索引滞后）
      afterCopy: () => { /* 先什么都不加，后面按轮次加 */ },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const path = String(url).replace(/^https?:\/\/[^/]+/, '')
      if (path.startsWith('/api/dsh-mcloud/list')) {
        listRounds += 1
        if (listRounds >= 3 && !h.backend.items.some((r) => r && r.id === 'COPY-LATE')) {
          h.backend.items = h.backend.items.concat([
            { id: 'COPY-LATE', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:09:00' },
          ])
        }
      }
      return originalFetch(url, init)
    }

    try {
      h.backend.items = [
        { id: 'SRC-A', name: 'a.txt', size: 3, type: 'file', updatedAt: '2026-12-01 10:00:00' },
      ]
      h.render()
      await h.settle(12)
      await copyThenPaste(h)
      await h.settle(40)

      const ids = rowIds(h)
      assert.ok(ids.includes('COPY-LATE'), '索引跟上之后没有换成真实副本 id：' + JSON.stringify(ids))
      assert.deepEqual(
        ids.filter((id) => id.startsWith('copy-pending-')),
        [],
        '换成真实 id 之后占位行还没摘掉：' + JSON.stringify(ids),
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

// ================================================================
// 问题 2：超时不能报「已粘贴」
// ================================================================
describe('0.6.1 问题 2：超时 / 失败都不能说「已粘贴」', () => {
  test('settled:false → 显示「仍在复制中」，不显示「已粘贴」', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running', 'Running', 'Running'],
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'big', size: 9, type: 'folder', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)
    await h.settle(12)

    const all = h.text()
    assert.match(all, /仍在复制中/, '超时后没有提示「仍在复制中」')
    assert.doesNotMatch(all, /已粘贴/, '超时后仍显示「已粘贴」—— 用户会以为复制完了')
  })

  test('服务端任务最终 Failed → 明确报错，并撤掉占位行', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running', 'Failed'],
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'big', size: 9, type: 'folder', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)
    await h.settle(30)

    const all = h.text()
    assert.match(all, /复制失败/, '服务端任务 Failed 时界面没有报错')
    assert.doesNotMatch(all, /已粘贴/, '失败时还显示「已粘贴」')
    const ids = rowIds(h)
    assert.deepEqual(
      ids.filter((id) => id.startsWith('copy-pending-')),
      [],
      '复制失败后占位行没有撤掉：' + JSON.stringify(ids),
    )
  })

  test('轮询到 Succeed 才显示「已粘贴」', async () => {
    const h = createHarness({
      copyResponse: { ok: true, taskId: 'T1', settled: false },
      copyStatuses: ['Running', 'Succeed'],
      afterCopy: (backend) => {
        backend.items = backend.items.concat([
          { id: 'COPY-9', name: 'big', size: 9, type: 'folder', updatedAt: '2026-12-01 10:06:00' },
        ])
      },
    })
    h.backend.items = [
      { id: 'SRC-A', name: 'big', size: 9, type: 'folder', updatedAt: '2026-12-01 10:00:00' },
    ]
    h.render()
    await h.settle(12)
    await copyThenPaste(h)
    await h.settle(90)

    const all = h.text()
    assert.match(all, /已粘贴/, '复制真的完成后没有提示「已粘贴」')
    const ids = rowIds(h)
    assert.ok(ids.includes('COPY-9'), '完成后列表里没有服务端副本 id：' + JSON.stringify(ids))
  })
})

// ================================================================
// 源码级：宿主侧必须真的能查任务状态
// ================================================================
describe('0.6.1 宿主侧：复制任务状态路由', () => {
  const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

  test('有 /copy/status 路由，且走 /task/get 读 taskInfo.status', () => {
    assert.match(INDEX_SRC, /path: `\$\{base\}\/copy\/status`/, '宿主没有 /copy/status 路由')
    const at = INDEX_SRC.indexOf('async function copyTaskStatus')
    assert.ok(at > 0, '找不到 copyTaskStatus')
    const body = INDEX_SRC.slice(at, at + 900)
    assert.match(body, /taskInfo/, 'copyTaskStatus 没读 taskInfo')
    assert.match(body, /Succeed/, 'copyTaskStatus 没判 Succeed')
    assert.match(body, /Failed/, 'copyTaskStatus 没判 Failed')
  })

  test('copyNodes 超时会回 settled:false + taskId（让前端接着轮询）', () => {
    const at = INDEX_SRC.indexOf('async function copyNodes')
    const body = INDEX_SRC.slice(at, at + 2400)
    assert.match(body, /settled: false/, 'copyNodes 超时没有回 settled:false')
    assert.match(body, /taskId, settled: false/, '超时没把 taskId 交回前端')
  })
})

// ================================================================
// 源码级：扫码 dispose / 未知状态码
// ================================================================
describe('0.6.1 问题 3/4：扫码会话', () => {
  const QR_SRC = readFileSync(new URL('../lib/qr-login.js', import.meta.url), 'utf8')
  const INDEX_SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

  test('dispose() 真的把 skey / aesKey 置空', () => {
    const at = QR_SRC.indexOf('dispose() {')
    assert.ok(at > 0, '找不到 dispose()')
    const body = QR_SRC.slice(at, at + 400)
    assert.match(body, /skey = ''/, 'dispose 没清 skey')
    assert.match(body, /aesKey = ''/, 'dispose 没清 aesKey')
  })

  test('disposeScanSession 调完 qr.dispose() 会把 session.qr 置 null', () => {
    const at = INDEX_SRC.indexOf('function disposeScanSession')
    assert.ok(at > 0, '找不到 disposeScanSession')
    const body = INDEX_SRC.slice(at, at + 700)
    assert.match(body, /session\.qr = null/, 'disposeScanSession 没把 session.qr 丢掉')
  })

  test('stateFromCode 支持「连续未知码 → error」', () => {
    const at = QR_SRC.indexOf('export function stateFromCode')
    assert.ok(at > 0, '找不到 stateFromCode')
    const body = QR_SRC.slice(at, at + 1400)
    assert.match(body, /unknownStreak/, 'stateFromCode 没有累计未知码')
    assert.match(body, /UNKNOWN_CODE_LIMIT/, 'stateFromCode 没有用连续次数阈值')
  })
})
