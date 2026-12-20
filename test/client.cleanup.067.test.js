/**
 * 0.6.7 回归 2：残留清理被跳过时，前端必须说清「没删掉几个 / 为什么 / 大概在哪」。
 *
 * 现状（0.6.6）：下载到自选目录（下载目录之外）后中止，点「删除」—— 宿主按
 * 安全限制跳过并回 skipped，但 cleanupUrlItem 只处理 removed，界面落到
 * 「没有可删除的未完成文件」，那一行还留着，用户以为按钮没反应。
 *
 * 验收：
 *   ① 宿主回 skipped>0 → 界面出现明确提示：N 个残留不在下载目录内、未删除、
 *      并带出目录名，让用户能手动处理；
 *   ② 部分删除（removed>0 且 skipped>0）也要同时说清删了几个、剩几个；
 *   ③ 全删完（skipped=0）走原来的「已删除 N 个」提示并移除该行，不误报。
 *
 * 跑法：node --test test/client.cleanup.067.test.js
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

/** 假后端：/download 起一个任务；/transfer/cleanup 按 options.cleanup 回。 */
function createHarness(options = {}) {
  const fake = createFakeReact()
  const calls = []
  let cleanupStep = 0
  const cleanupResponses = Array.isArray(options.cleanup) ? options.cleanup.slice() : null
  const backend = {
    items: [{ id: 'd1', name: 'big.bin', size: 2000000, type: 'file', updatedAt: '2026-12-01 10:00:00' }],
    jobs: [],
    status: {
      ok: true, authorized: true, accountMasked: '138******00',
      expiresAt: Date.now() + 20 * 864e5, quota: null,
      hasDefaultDownloadDir: true, defaultDownloadDirName: 'dsh-mcloud',
    },
  }

  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    const body = init && init.body ? JSON.parse(init.body) : {}
    calls.push({ path, method: init.method || 'GET', body })
    const json = (data, status = 200) => ({
      ok: status >= 200 && status < 300, status,
      json: async () => data, text: async () => JSON.stringify(data),
    })
    if (path.startsWith('/api/dsh-mcloud/status')) return json(backend.status)
    if (path.startsWith('/api/dsh-mcloud/list')) {
      return json({ ok: true, parentFileId: '/', items: backend.items, nextCursor: null })
    }
    if (path.startsWith('/api/dsh-mcloud/download')) {
      // 先挂一个「进行中」的任务：客户端绑定 jobId 后会立刻轮询一次，
      // 看到 running 才会把 1s 的传输轮询表拉起来（后面测试才能把状态改成 cancelled）。
      backend.jobs = [{
        id: 'job-1', kind: 'download', label: 'big.bin', phase: 'download',
        done: 0, total: 2000000, state: 'running', error: null,
        startedAt: Date.now(), finishedAt: null,
        canCancel: true, canCleanup: false,
      }]
      return json({ ok: true, jobId: 'job-1' })
    }
    if (path.startsWith('/api/dsh-mcloud/transfer/cleanup-remote')) {
      return json({ ok: true, removed: 0, reason: '' })
    }
    if (path.startsWith('/api/dsh-mcloud/transfer/cleanup')) {
      if (cleanupResponses && cleanupStep < cleanupResponses.length) {
        return json(cleanupResponses[cleanupStep++])
      }
      return json({ ok: true, removed: 0, skipped: 0, removedDir: false, reason: '' })
    }
    if (path.startsWith('/api/dsh-mcloud/transfers')) {
      return json({ ok: true, jobs: backend.jobs, total: backend.jobs.length, offset: 0, limit: 50, family: '' })
    }
    if (path.startsWith('/api/dsh-mcloud/login/saved')) return json({ ok: true, hasSaved: false })
    return json({ ok: true })
  }

  const doc = {
    createElement: () => ({
      style: {}, dataset: {}, setAttribute() {}, appendChild() {},
      addEventListener() {}, removeEventListener() {}, select() {},
    }),
    querySelector: () => null, querySelectorAll: () => [], head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {}, style: {} },
    documentElement: { appendChild() {}, removeChild() {} },
    addEventListener() {}, removeEventListener() {}, getElementById: () => null, execCommand: () => true,
  }
  const win = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1, addEventListener() {}, removeEventListener() {},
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
    XMLHttpRequest: function () { this.upload = {} },
    localStorage: win.localStorage,
    Math, Date, JSON, Object, Array, String, Number, Boolean, Promise, Error, RegExp,
    isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    fetch: (...a) => globalThis.fetch(...a),
    AbortController, URL, undefined,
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
  const Component = slotDefs[0].component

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
    tree = renderNode({ type: Component, props: {}, children: [] })
    return tree
  }
  async function settle(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      if (fake.state.dirty || fake.pendingEffects.length) { fake.state.dirty = false; render() }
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
    visit(node); (node.children || []).forEach((n) => walk(n, visit))
  }
  function findAll(predicate) {
    const out = []
    walk(tree, (n) => { if (predicate(n)) out.push(n) })
    return out
  }
  function byClass(cls) {
    return findAll((n) => String((n.props && n.props.className) || '').split(/\s+/).includes(cls))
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
    backend, calls, render, settle, findAll, byClass, text,
    get tree() { return tree },
  }
}

/** 起一个下载 → 变成 cancelled + 有残留 → 返回「删除」按钮节点。 */
async function armCleanup(h) {
  h.render()
  await h.settle(10)
  h.byClass('mc-exRow')[0].props.onDoubleClick()
  await h.settle(6)
  h.backend.jobs = [{
    id: 'job-1', kind: 'download', label: 'big.bin', phase: 'download',
    done: 500000, total: 2000000, state: 'cancelled', error: '已取消',
    startedAt: Date.now() - 5000, finishedAt: Date.now(),
    canCancel: false, canCleanup: true, partialCount: 2,
  }]
  await new Promise((r) => setTimeout(r, 1150))
  await h.settle(20)
  const delBtn = h.byClass('mc-urlLineBtnDanger')[0]
  assert.ok(delBtn, '没有出现「删除」按钮：' + h.text().slice(0, 400))
  return delBtn
}

describe('0.6.7 回归 2：残留被跳过时前端要明确提示', () => {
  test('skipped>0：说明 N 个残留不在下载目录内、未删除，并带出目录名', async () => {
    const h = createHarness({
      cleanup: [{ ok: true, removed: 0, skipped: 2, removedDir: false, skippedDirs: ['自选下载目录'], reason: '' }],
    })
    const delBtn = await armCleanup(h)
    delBtn.props.onClick({ stopPropagation() {} })
    await h.settle(12)

    const body = h.text()
    assert.match(body, /还有 2 个残留未删除/, '没有说清有几个没删：' + body.slice(0, 600))
    assert.match(body, /不在下载目录内/, '没有说清为什么没删：' + body.slice(0, 600))
    assert.match(body, /自选下载目录/, '没有给出残留大概在哪个目录：' + body.slice(0, 600))
    assert.match(body, /手动清理/, '没有告诉用户可以手动处理')
    assert.doesNotMatch(body, /没有可删除的未完成文件/, '仍落在「没有可删除」的旧提示上')
  })

  test('removed>0 且 skipped>0：删了几个、剩几个都要说清', async () => {
    const h = createHarness({
      cleanup: [{ ok: true, removed: 1, skipped: 1, removedDir: false, skippedDirs: ['D盘自选目录'], reason: '' }],
    })
    const delBtn = await armCleanup(h)
    delBtn.props.onClick({ stopPropagation() {} })
    await h.settle(12)
    const body = h.text()
    assert.match(body, /已删除 1 个/, '没有说删了几个：' + body.slice(0, 600))
    assert.match(body, /还有 1 个残留未删除/, '没有说还剩几个：' + body.slice(0, 600))
    assert.match(body, /D盘自选目录/, '没有带出目录名：' + body.slice(0, 600))
  })

  test('skipped>0 且没有 skippedDirs：也给出明确提示（不静默）', async () => {
    const h = createHarness({
      cleanup: [{ ok: true, removed: 0, skipped: 3, removedDir: false, reason: '' }],
    })
    const delBtn = await armCleanup(h)
    delBtn.props.onClick({ stopPropagation() {} })
    await h.settle(12)
    const body = h.text()
    assert.match(body, /还有 3 个残留未删除/, '没有说清有几个没删：' + body.slice(0, 600))
    assert.match(body, /不在下载目录内/, '没有说清原因：' + body.slice(0, 600))
  })

  test('全删完（skipped=0）走原来的「已删除」提示并移除该行', async () => {
    const h = createHarness({
      cleanup: [{ ok: true, removed: 1, skipped: 0, removedDir: false, reason: '' }],
    })
    const delBtn = await armCleanup(h)
    delBtn.props.onClick({ stopPropagation() {} })
    await h.settle(12)
    const body = h.text()
    assert.match(body, /已删除 1 个未完成的文件/, '正常删除没有走原提示：' + body.slice(0, 600))
    assert.doesNotMatch(body, /残留未删除/, '正常删除不该出现跳过提示')
  })
})
