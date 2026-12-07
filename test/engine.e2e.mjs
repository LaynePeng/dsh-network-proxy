/**
 * 代理安装层的端到端测试：真的起一个本地 HTTP 代理（CONNECT + absolute-URI），
 * 真的发请求，验证「按主机分流」「自定义 CA」「卸载还原」这三件事。
 *
 * 跑法（必须在 DSH 自带的 Electron/Node 下跑，因为 asar 里的 undici 只有它能读）：
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" node --test test/engine.e2e.mjs
 *
 * 为什么不用 127.0.0.1 当「该走代理」的目标：本插件的策略把回环钉死为直连
 * （否则 DSH 自己的 Web UI 会绕进代理成环），所以测试目标用本机的非回环 IPv4。
 * 拿不到这样的地址时，依赖它的用例会被跳过，而不是假装通过。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildPolicy } from '../lib/policy.js'
import {
  applyChildEnv, childEnvFor, createDispatcher, installGlobalDispatcher, loadUndici, undiciState, validateCaPem,
} from '../lib/engine.js'

/** 本机的非回环 IPv4（用 0.0.0.0 绑定的服务可从它访问）。 */
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) return item.address
    }
  }
  return ''
}

const LAN = lanAddress()

/** 生成一次性 CA + 服务器证书（SAN 里带上本机 LAN IP）。 */
function makeCertificates() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-netproxy-cert-'))
  const run = (args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=DSH Network Proxy Test CA'])
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=origin.test'])
  const sans = ['DNS:localhost', 'IP:127.0.0.1', ...(LAN ? [`IP:${LAN}`] : [])].join(',')
  writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=${sans}\n`)
  run(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'srv.crt', '-days', '2', '-sha256', '-extfile', 'ext.cnf'])
  return {
    dir,
    ca: readFileSync(join(dir, 'ca.crt'), 'utf8'),
    key: readFileSync(join(dir, 'srv.key'), 'utf8'),
    cert: readFileSync(join(dir, 'srv.crt'), 'utf8'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** 极简 HTTP 代理：absolute-URI 直接应，CONNECT 打隧道；记录它看见的每一个请求。 */
async function startProxy() {
  const seen = []
  const proxy = http.createServer((req, res) => {
    seen.push({ kind: 'http', url: req.url })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`proxied:${req.url}`)
  })
  proxy.on('connect', (req, clientSocket, head) => {
    seen.push({ kind: 'connect', url: req.url })
    const [host, port] = String(req.url).split(':')
    const serverSocket = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      serverSocket.write(head)
      serverSocket.pipe(clientSocket)
      clientSocket.pipe(serverSocket)
    })
    serverSocket.on('error', () => clientSocket.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    seen,
    close: () => new Promise((resolve) => { proxy.closeAllConnections?.(); proxy.close(resolve) }),
  }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve))
  return server.address().port
}

test('端到端：按主机分流、CA 生效、卸载还原', async (t) => {
  const undici = await loadUndici()
  assert.ok(undici, `undici 不可用：${undiciState.error}`)

  const proxy = await startProxy()
  const plain = http.createServer((req, res) => { res.end(`origin:${req.url}`) })
  const plainPort = await listen(plain)

  const certs = makeCertificates()
  let tlsPort = 0
  let httpsServer = null
  try {
    // 用 SAN 里的 LAN IP 生成证书：Loopback 在策略里永远直连，测不了「代理 + 自定义 CA」
    httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => { res.end('tls-origin') })
    tlsPort = await listen(httpsServer)
  } catch {
    httpsServer = null
  }

  const previous = undici.getGlobalDispatcher()
  let dispose = null
  // 与插件同样的装配顺序：先撤旧的再装新的（进程只有一个全局 dispatcher）
  const install = async (config, tls = {}) => {
    if (dispose) { await dispose(); dispose = null }
    const policy = buildPolicy(config)
    const dispatcher = createDispatcher(undici, policy, tls)
    dispose = installGlobalDispatcher(undici, dispatcher)
    return policy
  }

  await t.test('代理生效时，未命中的请求走代理', async () => {
    await install({ enabled: true, proxyUrl: proxy.url, webfetch: { on: true } })
    const response = await fetch('http://example.invalid/probe')
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'proxied:http://example.invalid/probe')
    assert.ok(proxy.seen.some((entry) => entry.kind === 'http' && entry.url.includes('example.invalid')))
  })

  await t.test('回环永远直连（不打代理）', async () => {
    const before = proxy.seen.length
    const response = await fetch(`http://127.0.0.1:${plainPort}/local`)
    assert.equal(await response.text(), 'origin:/local')
    assert.equal(proxy.seen.length, before, '回环请求不应该出现在代理日志里')
  })

  await t.test('例外表命中即直连', async (t2) => {
    if (!LAN) return t2.skip('拿不到本机非回环 IPv4')
    const policy = await install({ enabled: true, proxyUrl: proxy.url, noProxy: [LAN], webfetch: { on: true } })
    assert.equal(policy.bypass[0], LAN)
    const before = proxy.seen.length
    const response = await fetch(`http://${LAN}:${plainPort}/bypass`)
    assert.equal(await response.text(), 'origin:/bypass')
    assert.equal(proxy.seen.length, before)
  })

  await t.test('某个面设为直连时不落到兜底（llm 直连、webfetch 走代理）', async (t2) => {
    if (!LAN) return t2.skip('拿不到本机非回环 IPv4')
    await install({
      enabled: true,
      proxyUrl: proxy.url,
      llm: { on: false, hosts: [LAN] },
      webfetch: { on: true },
    })
    const before = proxy.seen.length
    const direct = await fetch(`http://${LAN}:${plainPort}/llm-direct`)
    assert.equal(await direct.text(), 'origin:/llm-direct')
    assert.equal(proxy.seen.length, before, 'llm 面设为直连后不应再走代理')
    const viaProxy = await fetch('http://another.invalid/x')
    assert.equal(await viaProxy.text(), 'proxied:http://another.invalid/x')
  })

  await t.test('https 走 CONNECT 隧道；不带 CA 会失败，带 CA 才通', async (t2) => {
    if (!httpsServer || !LAN) return t2.skip('拿不到本机非回环 IPv4 或 TLS 服务器起不来')
    await install({ enabled: true, proxyUrl: proxy.url, webfetch: { on: true } })
    await assert.rejects(
      () => fetch(`https://${LAN}:${tlsPort}/secure`),
      (error) => /UNABLE_TO_VERIFY|self.signed|certificate/i.test(`${error?.cause?.code ?? ''}${error?.message ?? ''}`),
      '不带自定义 CA 时不应该验证通过',
    )
    await install({ enabled: true, proxyUrl: proxy.url, webfetch: { on: true } }, { ca: certs.ca })
    const response = await fetch(`https://${LAN}:${tlsPort}/secure`)
    assert.equal(await response.text(), 'tls-origin')
    assert.ok(proxy.seen.some((entry) => entry.kind === 'connect'), '应走 CONNECT 隧道')
  })

  await t.test('卸载后还原成原来的 dispatcher', async () => {
    await dispose()
    dispose = null
    assert.equal(undici.getGlobalDispatcher(), previous)
  })

  await t.test('子进程环境变量：只在该面开启时注入，卸载后还原', async (t2) => {
    const before = process.env.HTTPS_PROXY
    const policy = buildPolicy({ enabled: true, proxyUrl: 'http://u:p@proxy.local:8080', shell: { on: true }, noProxy: ['corp.local'] })
    const { env, caFile } = childEnvFor(policy)
    assert.equal(env.HTTPS_PROXY, 'http://u:p@proxy.local:8080')
    assert.equal(env.NO_PROXY, 'corp.local,localhost,127.0.0.1,::1,[::1]')
    assert.equal(env.NODE_USE_ENV_PROXY, '1')
    assert.equal(caFile, '')
    const restore = applyChildEnv(env)
    assert.equal(process.env.HTTPS_PROXY, 'http://u:p@proxy.local:8080')
    restore()
    assert.equal(process.env.HTTPS_PROXY, before)
    const off = childEnvFor(buildPolicy({ enabled: true, proxyUrl: 'http://p:1', shell: { on: false } }))
    assert.deepEqual(off.env, {}, '子进程面关掉时不得注入任何变量')
  })

  await t.test('CA 文本校验：垃圾内容不放行（否则子进程会启动失败）', () => {
    assert.equal(validateCaPem('').ok, false)
    assert.equal(validateCaPem('not a certificate').ok, false)
    assert.equal(validateCaPem(certs.ca).ok, true)
  })

  await proxy.close()
  await new Promise((resolve) => plain.close(resolve))
  if (httpsServer) await new Promise((resolve) => httpsServer.close(resolve))
  certs.cleanup()
})
