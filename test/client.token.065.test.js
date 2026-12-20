/**
 * 0.6.5 问题 1 的客户端一半：每个请求都要带 `x-dsh-mcloud-token`。
 *
 * 宿主那边（routes.test.js）测了「不带/带错令牌被拒、注入的令牌能调通」；
 * 这里测前端：
 *   ① GET / POST 都带令牌头，且带的正是注入到 globalThis 的那个值；
 *   ② 上传 XHR（/upload-body）也带令牌头；
 *   ③ 没注入令牌时不发请求，直接给「刷新页面 / 重启宿主」的明确提示
 *      （而不是一个莫名的 HTTP 401，也不把令牌塞进 URL / localStorage）。
 *
 * 跑法：node --test test/client.token.065.test.js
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

/**
 * `token: null` 表示「宿主没注入令牌」—— 不能用 `undefined`，
 * 那会命中解构默认值（= 照常注入）。
 */
function mount({ token = 'injected-token-abc', xhrs = [], authorized = true, fetchHook = null } = {}) {
  const fake = createFakeReact()
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} })
    if (typeof fetchHook === 'function') {
      var hooked = fetchHook(String(url), init || {})
      if (hooked) return hooked
    }
    const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    if (path.startsWith('/api/dsh-mcloud/status')) {
      return json({
        ok: true,
        authorized,
        accountMasked: '138******00',
        expiresAt: Date.now() + 20 * 864e5,
        quota: null,
      })
    }
    if (path.startsWith('/api/dsh-mcloud/login/saved')) return json({ ok: true, hasSaved: false })
    if (path.startsWith('/api/dsh-mcloud/list')) {
      return json({
        ok: true,
        parentFileId: '/',
        items: [{ id: 'F1', name: 'a.txt', size: 1, type: 'file', updatedAt: '2026-12-01 10:00:00' }],
        nextCursor: null,
      })
    }
    if (path.startsWith('/api/dsh-mcloud/transfers')) return json({ ok: true, jobs: [], total: 0, offset: 0, limit: 50, family: '' })
    return json({ ok: true })
  }
  /** document.body.appendChild 追加进来的元素（文件选择框是动态建的）。 */
  const appended = []
  const doc = {
    createElement: () => ({
      style: {}, dataset: {}, setAttribute() {}, appendChild() {},
      addEventListener() {}, removeEventListener() {}, select() {}, click() {},
    }),
    querySelector: () => null, querySelectorAll: () => [], head: { appendChild() {} },
    body: {
      appendChild(node) { appended.push(node); return node },
      removeChild() {},
      style: {},
    },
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
  /** 假 XHR：记录 setRequestHeader / send，按需自动成功。 */
  function FakeXHR() {
    this.headers = {}
    this.upload = {}
    this.open = (method, url) => { this.method = method; this.url = url }
    this.setRequestHeader = (k, v) => { this.headers[String(k).toLowerCase()] = v }
    this.send = (file) => {
      xhrs.push({ method: this.method, url: this.url, headers: this.headers, file })
      if (typeof this.onload === 'function') {
        this.status = 200
        this.responseText = JSON.stringify({ ok: true, jobId: 'job-1', name: file && file.name })
        this.onload()
      }
    }
    this.abort = () => {}
  }
  const loader = { def: null, load(def) { this.def = def } }
  Object.defineProperty(win, '__ModuleLoader__', { get: () => loader })
  const sandbox = {
    window: win, document: doc, navigator: { clipboard: null }, console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    XMLHttpRequest: FakeXHR, localStorage: win.localStorage,
    Math, Date, JSON, Object, Array, String, Number, Boolean, Promise, Error, RegExp,
    isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    fetch: (...a) => globalThis.fetch(...a), AbortController, URL, undefined,
  }
  sandbox.globalThis = sandbox
  if (token !== null) sandbox.__DSH_MCLOUD_HTTP_TOKEN__ = token
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: 'client.js' })
  const mod = loader.def.factory((name) => {
    if (name === 'react') return fake.React
    if (name === 'react-dom') return { createPortal: (n) => n }
    throw new Error('unexpected ' + name)
  })
  const slotDefs = []
  mod.apply({
    effect(fn) { fn(); return () => {} }, logger: { warn() {}, error() {}, info() {} }, locale: null,
    slots: { register(def, component) { slotDefs.push({ def, component }); return () => {} }, inject(n, fn) { fn(); return () => {} } },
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
  function render() { fake.reset(); tree = renderNode({ type: Component, props: {}, children: [] }); return tree }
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
  return {
    calls, xhrs, appended, render, settle, findAll,
    text() {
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
    },
    get tree() { return tree },
  }
}

describe('0.6.5 问题 1：客户端请求带令牌', () => {
  test('GET 与 POST 都带 x-dsh-mcloud-token，值就是注入的那个', async () => {
    const h = mount({ token: 'tok-12345' })
    h.render()
    await h.settle(10)

    const statusCall = h.calls.find((c) => c.url.startsWith('/api/dsh-mcloud/status'))
    assert.ok(statusCall, '没有发 /status')
    assert.equal(statusCall.init.headers['x-dsh-mcloud-token'], 'tok-12345', 'GET 没带令牌')

    // 触发一次写请求：选中那行 → 命令栏「删除」（会发 POST /remove）
    const rows = h.findAll((n) => String((n.props && n.props.className) || '').split(/\s+/).includes('mc-exRow'))
    assert.ok(rows.length > 0, '列表里没有文件行')
    rows[0].props.onClick({})
    await h.settle(4)
    const delBtn = h.findAll(
      (n) => n.type === 'button' &&
        String(n.props.className || '').includes('mc-cmdBtn') &&
        JSON.stringify(n).includes('删除'),
    )[0]
    assert.ok(delBtn, '命令栏里没有「删除」')
    delBtn.props.onClick({})
    await h.settle(6)

    const postCall = h.calls.find((c) => c.url.startsWith('/api/dsh-mcloud/remove'))
    assert.ok(postCall, '没有发 /remove')
    assert.equal(postCall.init.headers['x-dsh-mcloud-token'], 'tok-12345', 'POST 没带令牌')
    assert.equal(postCall.init.headers['x-dsh-mcloud'], '1', 'POST 丢了 x-dsh-mcloud: 1')
  })

  test('XHR 上传（/upload-body）也带令牌头', async () => {
    const h = mount({ token: 'tok-xhr' })
    h.render()
    await h.settle(10)
    // 拖一个文件进文件区（和「选文件」走同一条 /upload-body + XHR）
    const main = h.findAll((n) => String((n.props && n.props.className) || '').split(/\s+/).includes('mc-exMain'))[0]
    assert.ok(main, '找不到文件区')
    main.props.onDrop({
      preventDefault() {}, stopPropagation() {},
      dataTransfer: {
        items: [{
          kind: 'file',
          webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name: 'drop.txt', file: (cb) => cb({ name: 'drop.txt', size: 5 }), createReader: () => ({ readEntries: (cb) => cb([]) }) }),
          getAsFile: () => ({ name: 'drop.txt', size: 5 }),
        }],
        files: [],
      },
    })
    await h.settle(10)
    assert.ok(h.xhrs.length >= 1, '没有发 XHR 上传')
    assert.equal(h.xhrs[0].headers['x-dsh-mcloud-token'], 'tok-xhr', 'XHR 上传没带令牌')
  })

  test('没注入令牌时不发请求，给出可执行的提示', async () => {
    const h = mount({ token: null, authorized: false })
    h.render()
    await h.settle(10)
    /**
     * ⚠️ 同一个进程里前面几个 harness 的组件还挂着定时器，它们会通过
     * `globalThis.fetch` 打到**这个** calls 数组里（跨用例污染）。
     * 所以这里只数「没有带令牌头的请求」——这一轮不该有任何一条。
     */
    const untokened = h.calls.filter((c) => !c.init.headers || !c.init.headers['x-dsh-mcloud-token'])
    assert.equal(untokened.length, 0, '没有令牌却仍然发了请求：' + untokened.map((c) => c.url).join(', '))
    assert.match(h.text(), /令牌/, '没有任何关于令牌缺失的提示；实际文本：' + h.text().slice(0, 400))
  })
})

describe('0.6.7 回归 3：宿主重启后令牌轮换（旧页面 401）', () => {
  test('本地有令牌但宿主回 401 → 明确提示刷新页面，而不是裸 unauthorized', async () => {
    // 模拟：DSH 重启后宿主换了令牌，页面里的全局令牌还是旧的。
    const h = mount({
      token: 'stale-old-token',
      authorized: false,
      fetchHook(url) {
        if (!url.includes('/status')) return null
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ ok: false, error: 'unauthorized: missing or invalid plugin token' }),
          json: async () => ({ ok: false, error: 'unauthorized: missing or invalid plugin token' }),
        }
      },
    })
    h.render()
    await h.settle(12)
    const text = h.text()
    assert.match(text, /插件令牌已更新/, '没有提示令牌已更新：' + text.slice(0, 500))
    assert.match(text, /刷新页面/, '没有告诉用户刷新页面：' + text.slice(0, 500))
    assert.doesNotMatch(text, /unauthorized/, '界面仍把裸 unauthorized 甩给用户')
  })

  test('401 文案来自宿主新版本（含刷新提示）时也能原样/归一化成刷新提示', async () => {
    const h = mount({
      token: 'stale-old-token',
      authorized: false,
      fetchHook(url) {
        if (!url.includes('/status')) return null
        // 宿主新版 401：error 里自带「刷新页面」，响应体是 JSON
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({
            ok: false,
            error: '插件令牌已更新（宿主可能重启过），请刷新页面后重试。',
            code: 'PLUGIN_TOKEN_ROTATED',
            shouldRefresh: true,
          }),
          json: async () => ({ ok: false }),
        }
      },
    })
    h.render()
    await h.settle(12)
    assert.match(h.text(), /刷新页面/, '没有刷新提示：' + h.text().slice(0, 500))
  })

  test('401 但响应体不是 JSON（反代/默认处理器）→ 仍然是刷新提示', async () => {
    const h = mount({
      token: 'stale-old-token',
      authorized: false,
      fetchHook(url) {
        if (!url.includes('/status')) return null
        return { ok: false, status: 401, text: async () => 'Unauthorized', json: async () => null }
      },
    })
    h.render()
    await h.settle(12)
    assert.match(h.text(), /刷新页面/, '非 JSON 401 没有刷新提示：' + h.text().slice(0, 500))
  })

  test('云盘授权失败（非插件令牌）不能被误说成刷新页面', async () => {
    const h = mount({
      token: 'valid-token',
      authorized: false,
      fetchHook(url) {
        if (!url.includes('/status')) return null
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, authorized: false, accountMasked: '', quota: null }),
          json: async () => ({ ok: true, authorized: false }),
        }
      },
    })
    h.render()
    await h.settle(10)
    assert.doesNotMatch(h.text(), /插件令牌已更新/, '正常未授权被误报成插件令牌轮换')
  })
})
