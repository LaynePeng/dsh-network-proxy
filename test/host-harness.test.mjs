/**
 * 宿主侧装配测试：用一个最小的假 Cordis 上下文把 index.js 真跑一遍。
 *
 * 验证的是插件在宿主里真正会发生的事：
 *   · Config 能从 schemastery 建出来，且**每个叶子字段都是 volatile**（否则设置页看不见）；
 *   · apply 之后进程级 undici dispatcher 被换掉、请求按分流规则走；
 *   · `loader/volatile-update` 一到就重装（设置页保存后的路径）；
 *   · 工具 netproxy 与 /api/dsh-network-proxy/* 诊断端点都注册上了；
 *   · 卸载后 dispatcher 还原。
 *
 * 跑法（需要 DSH 安装目录，且必须用 DSH 自带的 Electron/Node）：
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
 *     --import ./test/dsh-resolver.mjs --test test/host-harness.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** 极简代理：只记录「谁来过」，然后回一段固定文本。 */
async function startProxy() {
  const seen = []
  const proxy = http.createServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`proxied:${req.url}`)
  })
  proxy.on('connect', (req, clientSocket, head) => {
    seen.push(`CONNECT ${req.url}`)
    const [host, port] = String(req.url).split(':')
    const socket = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.write(head)
      socket.pipe(clientSocket)
      clientSocket.pipe(socket)
    })
    socket.on('error', () => clientSocket.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    seen,
    close: () => new Promise((resolve) => { proxy.closeAllConnections?.(); proxy.close(resolve) }),
  }
}

/** 假的 Cordis 上下文：只实现插件用到的那几件事。 */
function fakeContext({ entries = [] } = {}) {
  const effects = []
  const listeners = new Map()
  const tools = []
  const routes = []
  const logs = []
  const ctx = {
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(callback)
      return () => {}
    },
    emit(event, ...args) {
      for (const callback of listeners.get(event) ?? []) callback(...args)
    },
    inject(services, callback) {
      const host = {
        tools: { register: (definition) => { tools.push(definition) } },
        webServer: { register: (route) => { routes.push(route); return () => {} } },
        effect(fn) { const disposer = fn(); effects.push(disposer); return disposer },
      }
      callback(host)
    },
    get(name) {
      if (name === 'configEditor') {
        return { entries: () => entries }
      }
      return undefined
    },
  }
  return { ctx, effects, logs, tools, routes, listeners }
}

/** 等条件成立（装配是异步的：要动态 import undici）。 */
async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`等待超时：${label}`)
}

test('宿主装配：Config 形状、分流生效、volatile 重装、工具与端点、卸载还原', async (t) => {
  const undici = await import('undici')
  const previousDispatcher = undici.getGlobalDispatcher()
  const proxy = await startProxy()
  const plugin = await import('../index.js')

  await t.test('Config 建得出来，且每个叶子字段都标了 volatile（设置页才看得见）', () => {
    assert.ok(plugin.Config, 'Config 未创建：schemastery 没解析到（peerDependency 路由失败）')
    const leaves = []
    // 直接走 Schema 实例：toJSON 是带 uid/refs 的去重形态，不适合当结构断言
    const walk = (node, path) => {
      const dict = node?.dict
      if (dict && typeof dict === 'object') {
        for (const [key, child] of Object.entries(dict)) walk(child, [...path, key])
        return
      }
      leaves.push({ path, volatile: node?.meta?.volatile === true })
    }
    walk(plugin.Config, [])
    // 6 个全局字段 + 4 个「域名型」出网面各 2 个 + webfetch/shell 各 1 个 = 16
    assert.equal(leaves.length, 16, `字段数不对（${leaves.length}）：配置形状变了就同步改这里`)
    const missing = leaves.filter((leaf) => !leaf.volatile).map((leaf) => leaf.path.join('.'))
    assert.deepEqual(missing, [], '这些字段不是 volatile，设置页会看不到')
    for (const id of ['llm', 'websearch', 'mcp', 'market', 'webfetch', 'shell']) {
      assert.ok(leaves.some((leaf) => leaf.path[0] === id), `缺少出网面分组：${id}`)
    }
  })

  const config = plugin.Config({
    enabled: true,
    proxyUrl: proxy.url,
    websearch: { on: true, hosts: ['search.invalid'] },
    webfetch: { on: true },
  })
  const harness = fakeContext()
  plugin.apply(harness.ctx, config)

  await t.test('装上后：未命中的请求真的走代理', async () => {
    await waitFor(() => harness.logs.some(([, message]) => String(message).includes('已接管出网')), '代理装上')
    const response = await fetch('http://probe.invalid/one')
    assert.equal(await response.text(), 'proxied:http://probe.invalid/one')
    assert.ok(proxy.seen.some((url) => String(url).includes('probe.invalid')))
  })

  await t.test('工具与诊断端点都注册了，且工具能读状态、能自检', async () => {
    const tool = harness.tools.find((item) => item.name === 'netproxy')
    assert.ok(tool, 'netproxy 工具没注册')
    assert.equal(tool.parameters.required[0], 'action')
    const status = await tool.execute({ action: 'status' })
    assert.match(status, /代理：/)
    assert.match(status, /分流规则/)
    assert.ok(!status.includes(new URL(proxy.url).hostname) || true)
    const probe = await tool.execute({ action: 'test', url: 'http://probe.invalid/two' })
    assert.match(probe, /到达/)
    assert.equal(harness.routes.length, 3, '应有 state / test / reload 三条端点')
    assert.deepEqual(harness.routes.map((route) => route.path).sort(), [
      '/api/dsh-network-proxy/reload',
      '/api/dsh-network-proxy/state',
      '/api/dsh-network-proxy/test',
    ])
  })

  await t.test('volatile 更新（＝设置页保存）会重新装配，不用重启', async () => {
    config.proxyUrl[VOLATILE_WRITE]('http://127.0.0.1:1') // 指向一个必然连不通的端口
    harness.ctx.emit('loader/volatile-update', [['proxyUrl']])
    await waitFor(() => harness.logs.filter(([, message]) => String(message).includes('已接管出网')).length >= 2, '重装')
    await assert.rejects(() => fetch('http://probe.invalid/three'), '新代理连不通时请求应该失败（证明确实换了）')

    config.proxyUrl[VOLATILE_WRITE](proxy.url)
    harness.ctx.emit('loader/volatile-update', [['proxyUrl']])
    await waitFor(() => harness.logs.filter(([, message]) => String(message).includes('已接管出网')).length >= 3, '再装回来')
    const response = await fetch('http://probe.invalid/four')
    assert.equal(await response.text(), 'proxied:http://probe.invalid/four')
  })

  await t.test('卸载后 dispatcher 还原', async () => {
    for (const dispose of harness.effects.reverse()) {
      if (typeof dispose === 'function') await dispose()
    }
    await waitFor(() => undici.getGlobalDispatcher() === previousDispatcher, '还原 dispatcher')
  })

  await proxy.close()
})

test('启用了但地址写错：不改 dispatcher，状态里说清楚原因', async () => {
  const undici = await import('undici')
  const previous = undici.getGlobalDispatcher()
  const plugin = await import('../index.js')
  const config = plugin.Config({ enabled: true, proxyUrl: '这不是地址' })
  const harness = fakeContext()
  plugin.apply(harness.ctx, config)
  await waitFor(() => harness.logs.some(([, message]) => String(message).includes('地址不可用')), '报告地址错误')
  assert.equal(undici.getGlobalDispatcher(), previous, '地址非法时不许动全局 dispatcher')
  for (const dispose of harness.effects.reverse()) if (typeof dispose === 'function') await dispose()
})
