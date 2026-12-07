/**
 * 客户端模块的装配测试：不开浏览器也能验的部分。
 *
 * 验的是「注册对了没」——模块 id、导出的 apply/inject、槽位注册参数、字典键齐不齐、
 * 以及 apply 会不会抛。真正的渲染（React、样式、主题）只能在装了插件的页面里看，
 * 这里不做假渲染来冒充视觉验证。
 *
 *   node --test test/client.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/** 极简 React 替身：工厂里只用到 createElement 和 hooks 的引用，不会真的渲染。 */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

/** 极简 document 替身：只够样式注入那一段用，顺便能断言样式真的加进去了。 */
const styleElements = []
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '', remove() {} }),
  head: { appendChild: (element) => { styleElements.push(element) } },
}

/** 载入 client.js 并返回它注册到 window.__ModuleLoader__ 的定义。 */
function loadClientModule() {
  let definition
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { definition = value },
    },
  }
  // 绕过 ESM 缓存：测试里只加载一次，但显式带查询串更容易排查
  return import(`../client.js?test=${Date.now()}`).then(() => definition)
}

test('client.js：模块 id 与 package.json 的 name 一致', async () => {
  const definition = await loadClientModule()
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(definition.id, manifest.name, 'ModuleLoader 的 id 必须是 npm 包名，否则宿主找不到工厂')
})

test('client.js：导出 apply/inject，且 inject 声明了用到的服务', async () => {
  const definition = await loadClientModule()
  const mod = definition.factory((specifier) => {
    if (specifier === 'react') return reactStub
    throw new Error(`未预期的模块请求：${specifier}`)
  })
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'configForms'])
})

test('client.js：apply 只注册设置页那一节，参数正确，字典键齐', async () => {
  const definition = await loadClientModule()
  const mod = definition.factory(() => reactStub)

  const registrations = []
  const dictionaries = []
  const whileServedCalls = []
  const effects = []
  const locale = {
    bind: () => (key) => `t:${key}`,
    register: (namespace, dicts) => { dictionaries.push({ namespace, dicts }) },
  }
  const slots = {
    inject: (name, callback) => { callback(); return () => {} },
    register: (options, Component) => {
      registrations.push({ name: options.name, options, Component })
      return () => {}
    },
  }
  const formStub = { getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, mutate: async () => true }
  const configForms = {
    get: (namespace) => { assert.equal(namespace, 'network-proxy'); return formStub },
    whileServed: (namespaces, register) => {
      whileServedCalls.push([...namespaces])
      return register(new Set(namespaces))
    },
  }
  const ctx = {
    locale,
    slots,
    configForms,
    effect: (fn) => { const disposer = fn(); effects.push(disposer); return disposer },
  }

  mod.apply(ctx)

  assert.deepEqual(whileServedCalls, [['network-proxy']], '页面必须挂在「宿主有这份配置」之后')

  const section = registrations.find((item) => item.name === 'settings.section')
  assert.ok(section, '没有注册 settings.section')
  assert.equal(section.options.id, 'network-proxy', 'section id 要与命名空间同名（导航、图标按 id 对齐）')
  assert.equal(section.options.order, 45)
  assert.equal(typeof section.options.label, 'function')
  assert.equal(section.options.label(), 't:nav')
  assert.equal(section.options.locale, 'network-proxy')
  const face = section.options.inject()
  assert.equal(face.form, formStub, '页面必须拿到 configForms 的表单')
  assert.equal(typeof face.translate, 'function', '文案座位用 translate 传入，避免和渲染器合成的 t 撞名')
  assert.equal(face.translate('nav'), 't:nav')
  assert.equal(typeof section.Component, 'function')

  const icon = registrations.find((item) => item.name === 'settings.section.icon')
  assert.ok(icon, '没有注册导航图标（会退回默认图标，但这里明确要自己的）')
  assert.equal(icon.options.id, 'network-proxy')

  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].namespace, 'network-proxy')
  const { zh, en } = dictionaries[0].dicts
  assert.ok(zh && en, 'locale.register 必须同时提供 zh 与 en')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), '中英文字典的键必须一一对应（漏一个就是页面上出现 key）')
  for (const [key, value] of Object.entries(zh)) {
    assert.equal(typeof value, 'string', `字典项 ${key} 必须是字符串`)
    assert.ok(value.length > 0, `字典项 ${key} 不能为空`)
  }
  assert.ok(effects.length >= 3, '字典/样式/图标/页面都该挂在 effect 里，卸载时才收得干净')

  const style = styleElements.find((element) => element.id === 'dsh-network-proxy-style')
  assert.ok(style, '没有注入样式表')
  assert.match(style.textContent, /--dsw-alias-label-primary/, '样式必须走宿主主题变量，不能写死颜色')
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(style.textContent.replace(/rgba?\([^)]*\)/g, '')), '样式里不应出现写死的十六进制颜色')
})
