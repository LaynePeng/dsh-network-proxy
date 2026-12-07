/**
 * 渲染冒烟测试：不开浏览器，也能抓住「配置页一片空白」这类错误。
 *
 * 宿主里 slot 组件一抛异常，渲染器就把整个条目吞掉——用户看到的就是空白，错误只在
 * 浏览器控制台。所以这里实现一套极小的 React 运行时（useState 会触发重渲染、
 * useEffect 在渲染后执行、useSyncExternalStore 走 getSnapshot），把 `ProxySettings`
 * 真正跑起来，断言**最终**渲染出来的树里有表单。
 *
 * 注意：这不是视觉验证，只回答「渲染会不会抛」「各状态下渲染出什么」。
 *
 *   node --test test/render.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

// 组件会在挂载时探诊断端点；测试里不发真实请求。
globalThis.fetch = async () => { throw new Error('测试环境不发请求') }

// ── 极简 React 运行时 ─────────────────────────────────────────────────────
const runtime = {
  stores: new Map(),
  current: null,
  dirty: false,
  pendingEffects: [],
}

function storeFor(fn) {
  if (!runtime.stores.has(fn)) runtime.stores.set(fn, { values: [], effects: [], cursor: 0 })
  return runtime.stores.get(fn)
}

function h(type, props, ...children) {
  return { type, props: props ?? {}, children }
}

const React = {
  createElement: h,
  useState(initial) {
    const store = runtime.current
    const slot = store.cursor++
    if (!(slot in store.values)) store.values[slot] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      const previous = store.values[slot]
      const value = typeof next === 'function' ? next(previous) : next
      if (!Object.is(value, previous)) {
        store.values[slot] = value
        runtime.dirty = true
      }
    }
    return [store.values[slot], set]
  },
  useEffect(effect) {
    const store = runtime.current
    const slot = store.cursor++
    if (!store.effects[slot]) {
      store.effects[slot] = true
      runtime.pendingEffects.push(effect)
    }
  },
  useCallback(fn) { return fn },
  // 真的调用 subscribe 与 getSnapshot：类实例的表单方法一旦被裸传出去（this 丢失），
  // 这里就会像浏览器里一样抛异常。
  useSyncExternalStore(subscribe, getSnapshot) {
    subscribe(() => {})
    return getSnapshot()
  },
}

/** 把元素树渲染成字符串；函数组件会被真正调用（各自独立的 hook 槽位）。 */
function renderNode(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderNode).join('')
  const { type, props, children } = node
  if (typeof type === 'function') {
    const previous = runtime.current
    runtime.current = storeFor(type)
    runtime.current.cursor = 0
    let output
    try {
      output = type({ ...props, children: props.children ?? (children.length <= 1 ? children[0] : children) })
    } finally {
      runtime.current = previous
    }
    return renderNode(output)
  }
  const attrs = Object.entries(props ?? {})
    .filter(([key]) => ['className', 'role', 'aria-checked', 'aria-label', 'data-on', 'value', 'placeholder', 'type', 'accept'].includes(key)
      || key.startsWith('data-'))
    .map(([key, value]) => `${key === 'className' ? 'class' : key}="${String(value)}"`)
    .join(' ')
  // 受控 textarea 的文本来自 props.value（React 语义），不是 children
  const inner = type === 'textarea' ? String(props.value ?? '') : renderNode(children)
  return `<${type}${attrs ? ` ${attrs}` : ''}>${inner}</${type}>`
}

/** 渲染直到不再有状态更新（最多 8 轮），返回最终 DOM 文本。 */
function renderApp(element) {
  let html = ''
  for (let pass = 0; pass < 8; pass += 1) {
    runtime.dirty = false
    runtime.pendingEffects = []
    runtime.stores.clear()
    html = renderNode(element)
    for (const effect of runtime.pendingEffects) effect()
    if (!runtime.dirty) break
  }
  return html
}

// ── 载入客户端模块 ────────────────────────────────────────────────────────
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '', remove() {} }),
  head: { appendChild: () => {} },
}
globalThis.window = { __ModuleLoader__: { load: (definition) => { globalThis.__definition = definition } } }
await import('../client.js')
const mod = globalThis.__definition.factory(() => React)

let ProxySettings
mod.apply({
  locale: { bind: () => (key) => key, register: () => () => {} },
  slots: {
    inject: (_name, callback) => { callback(); return () => {} },
    register: (options, Component) => { if (options.name === 'settings.section') ProxySettings = Component; return () => {} },
  },
  configForms: {
    get: () => ({ getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, mutate: async () => true }),
    whileServed: (namespaces, register) => register(new Set(namespaces)),
  },
  effect: (fn) => fn(),
})

const t = (key) => `[${key}]`

function formWith(status, value, extra = {}) {
  return {
    getSnapshot: () => ({ status, value, revision: 1, writable: true, base: undefined, user: undefined }),
    subscribe: () => () => {},
    mutate: async () => true,
    ...extra,
  }
}

const READY_VALUE = {
  enabled: true,
  proxyUrl: 'http://user:pass@10.0.0.8:8080',
  noProxy: ['localhost', 'corp.local'],
  caPem: '-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----',
  insecureTls: false,
  autoEndpoints: true,
  llm: { on: true, hosts: ['api.deepseek.com'] },
  websearch: { on: true, hosts: [] },
  mcp: { on: false, hosts: [] },
  market: { on: true, hosts: ['registry.npmjs.org'] },
  webfetch: { on: true },
  shell: { on: true },
}

test('就绪快照：最终渲染出完整表单（不是空白）', () => {
  const html = renderApp(h(ProxySettings, { form: formWith('ready', READY_VALUE), t, close: () => {} }))
  assert.ok(html.includes('<textarea'), '没有多行输入框')
  assert.ok(html.includes('10.0.0.8:8080'), '代理地址没显示出来')
  assert.ok(html.includes('corp.local'), '例外表没显示出来')
  for (const key of ['enable', 'endpoint', 'rules', 'bypass', 'cert', 'ca', 'diagnostics', 'test']) {
    assert.ok(html.includes(`[${key}]`), `缺少 ${key} 的文案`)
  }
  for (const label of ['scopeLlm', 'scopeSearch', 'scopeMcp', 'scopeMarket', 'scopeFetch', 'scopeShell']) {
    assert.ok(html.includes(`[${label}]`), `缺少出网面 ${label}`)
  }
  // 6 个出网面 + 总开关 + 跳过 TLS 校验 + 自动识别端点 = 9
  assert.equal((html.match(/role="switch"/g) ?? []).length, 9, '开关数量不对')
})

test('读取中：渲染标题 + 读取提示，而不是空白', () => {
  const html = renderApp(h(ProxySettings, { form: formWith('loading', undefined), t }))
  assert.ok(html.includes('[title]'), '缺少标题')
  assert.ok(html.includes('[loading]'), '缺少读取提示')
})

test('不可用：渲染标题 + 解释 + 刷新按钮', () => {
  const html = renderApp(h(ProxySettings, { form: formWith('unavailable', undefined), t }))
  assert.ok(html.includes('[unavailable]'))
  assert.ok(html.includes('[refresh]'))
})

test('没有表单 / 表单形状不对：降级成说明，不让整块崩掉', () => {
  for (const bad of [undefined, null, {}, { subscribe: 'x' }]) {
    const html = renderApp(h(ProxySettings, { form: bad, t }))
    assert.ok(html.includes('[title]'), `form=${JSON.stringify(bad)} 时缺标题`)
    assert.ok(html.includes('[unavailable]'), `form=${JSON.stringify(bad)} 时缺解释`)
  }
})

test('类实例表单（方法依赖 this）也能渲染：裸传方法会导致整页空白', () => {
  /** 与 ConfigFormController 同形状：方法内部用 this。 */
  class ClassForm {
    constructor(value) { this.value = value }
    getSnapshot() { return { status: 'ready', value: this.value, revision: 7, writable: true } }
    subscribe() { return () => {} }
    async mutate() { return true }
  }
  const form = new ClassForm(READY_VALUE)
  const html = renderApp(h(ProxySettings, { form, t }))
  assert.ok(html.includes('<textarea'), 'this 丢失时组件会抛错，页面就是空白')
  assert.ok(html.includes('10.0.0.8:8080'))
})

test('文案座位缺失时退回 key，也不崩', () => {
  const html = renderApp(h(ProxySettings, { form: formWith('ready', READY_VALUE) }))
  assert.ok(html.includes('enable'), '没有文案座位时应渲染 key')
})
