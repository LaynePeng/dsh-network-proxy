/**
 * 分流策略的单元测试（纯函数，无网络、无宿主依赖）。
 *
 *   node --test test/
 *
 * 这里固定的是「归一化 → 归类 → 走不走代理」这条链的口径。它同时被宿主（真正建
 * dispatcher）和设置页（展示/自检）依赖，改错一个用例就是线上「配了没生效」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPolicy, bypassMatches, classify, describe, hostMatches, isLoopbackHost,
  normalizeProxyUrl, parseBypass, proxyFor,
} from '../lib/policy.js'

test('normalizeProxyUrl：http + 凭据（用户最常写的那种）', () => {
  const proxy = normalizeProxyUrl('http://alice:s3cr3t@10.0.0.8:8080')
  assert.equal(proxy.url, 'http://alice:s3cr3t@10.0.0.8:8080')
  assert.equal(proxy.host, '10.0.0.8')
  assert.equal(proxy.port, '8080')
  assert.equal(proxy.hasAuth, true)
  assert.equal(proxy.username, 'alice')
  assert.equal(proxy.password, 's3cr3t')
  assert.equal(proxy.supported, true)
})

test('normalizeProxyUrl：密码里的 # 必须编码，否则会被当成 fragment 截断', () => {
  const proxy = normalizeProxyUrl('http://user:pa#ss@proxy.example.com:8080')
  assert.equal(proxy.url, 'http://user:pa%23ss@proxy.example.com:8080')
  assert.equal(proxy.password, 'pa#ss')
})

test('normalizeProxyUrl：编码幂等（归一化被调用两次也只有一个 %23）', () => {
  const once = normalizeProxyUrl('http://user:p%23ss@proxy.example.com:8080').url
  const twice = normalizeProxyUrl(once).url
  assert.equal(once, 'http://user:p%23ss@proxy.example.com:8080')
  assert.equal(twice, once)
})

test('normalizeProxyUrl：凭据在前、协议在后', () => {
  const proxy = normalizeProxyUrl('bob:pw@http://proxy.corp:3128')
  assert.equal(proxy.url, 'http://bob:pw@proxy.corp:3128')
  assert.equal(proxy.host, 'proxy.corp')
})

test('normalizeProxyUrl：无协议写法与纯 host:port', () => {
  assert.equal(normalizeProxyUrl('bob:pw@proxy.corp:3128').url, 'http://bob:pw@proxy.corp:3128')
  assert.equal(normalizeProxyUrl('proxy.corp:3128').url, 'http://proxy.corp:3128')
  assert.equal(normalizeProxyUrl('  proxy.corp:3128  ').url, 'http://proxy.corp:3128')
})

test('normalizeProxyUrl：https 与 socks5；socks4 明确标记为不受支持', () => {
  const https = normalizeProxyUrl('https://secure-proxy.example.com:8443')
  assert.equal(https.scheme, 'https:')
  assert.equal(https.supported, true)
  const socks = normalizeProxyUrl('socks5h://user:pass@127.0.0.1:1080')
  assert.equal(socks.scheme, 'socks5:')
  assert.equal(socks.supported, true)
  assert.equal(normalizeProxyUrl('socks4://127.0.0.1:1080').supported, false)
})

test('normalizeProxyUrl：垃圾输入返回 null 而不是抛', () => {
  for (const bad of ['', '   ', 'not a url', 'http://', '://host:1', null, undefined]) {
    assert.equal(normalizeProxyUrl(bad), null, `应拒绝：${String(bad)}`)
  }
})

test('isLoopbackHost：整个 127/8 与 IPv6 回环都算本机', () => {
  for (const host of ['localhost', 'api.localhost', '127.0.0.1', '127.8.9.10', '[::1]', '::1', '0.0.0.0', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackHost(host), true, host)
  }
  for (const host of ['example.com', '10.0.0.8', '127.0.0.999', 'notlocalhost.com']) {
    assert.equal(isLoopbackHost(host), false, host)
  }
})

test('parseBypass：字符串/数组都吃，去重去协议去通配前缀', () => {
  assert.deepEqual(parseBypass('a.com, .b.com\n*.c.com  a.com'), ['a.com', 'b.com', 'c.com'])
  assert.deepEqual(parseBypass(['https://d.com/path', 'E.com:8080']), ['d.com', 'e.com:8080'])
  assert.deepEqual(parseBypass(undefined), [])
})

test('bypassMatches：子域命中、端口精确、* 全放行', () => {
  const url = (value) => new URL(value)
  assert.equal(bypassMatches(['example.com'], url('https://api.example.com/x')), true)
  assert.equal(bypassMatches(['example.com'], url('https://example.com/x')), true)
  assert.equal(bypassMatches(['example.com'], url('https://badexample.com/x')), false)
  assert.equal(bypassMatches(['example.com:8080'], url('https://example.com/x')), false)
  assert.equal(bypassMatches(['example.com:8080'], url('http://example.com:8080/x')), true)
  assert.equal(bypassMatches(['*'], url('https://anything.test/x')), true)
})

test('hostMatches：规则为空＝不命中', () => {
  assert.equal(hostMatches([], new URL('https://api.openai.com/v1')), false)
  assert.equal(hostMatches(['openai.com'], new URL('https://api.openai.com/v1')), true)
})

test('buildPolicy：默认值来自 SCOPE 唯一事实源', () => {
  const policy = buildPolicy({ proxyUrl: 'http://proxy:8080' })
  assert.equal(policy.enabled, false)
  assert.equal(policy.proxy.host, 'proxy')
  assert.equal(policy.scopes.llm.on, true)
  assert.equal(policy.scopes.webfetch.on, true)
  assert.equal(policy.scopes.mcp.on, false)
  assert.equal(policy.scopes.shell.on, true, '子进程默认也走代理（与 Config schema 一致）')
  assert.ok(policy.scopes.llm.hosts.includes('api.deepseek.com'))
  assert.equal(policy.proxyError, '')
})

test('buildPolicy：启用了但地址不合法 / 协议不支持时要说清楚', () => {
  const empty = buildPolicy({ enabled: true, proxyUrl: '' })
  assert.equal(empty.proxy, null)
  assert.equal(empty.proxyError, '代理地址为空或无法解析')

  const socks4 = buildPolicy({ enabled: true, proxyUrl: 'socks4://127.0.0.1:1080' })
  assert.equal(socks4.proxy.supported, false)
  assert.match(socks4.proxyError, /不受支持/)
})

test('classify：顺序是 回环 → 例外表 → 规则 → webfetch 兜底', () => {
  const policy = buildPolicy({
    enabled: true,
    proxyUrl: 'http://proxy:8080',
    noProxy: ['internal.example.com'],
    llm: { on: false, hosts: ['api.deepseek.com'] },
    websearch: { on: true, hosts: ['search.example.com'] },
    webfetch: { on: true },
  })
  assert.equal(classify(policy, new URL('http://127.0.0.1:53155/api')).scope, 'loopback')
  assert.equal(classify(policy, new URL('https://internal.example.com/x')).scope, 'bypass')
  const llm = classify(policy, new URL('https://api.deepseek.com/anthropic'))
  assert.deepEqual([llm.scope, llm.proxied], ['llm', false])
  const other = classify(policy, new URL('https://example.org/page'))
  assert.deepEqual([other.scope, other.proxied], ['webfetch', true])
})

test('classify：规则命中但该面设为直连时，不落到兜底', () => {
  const policy = buildPolicy({
    enabled: true,
    proxyUrl: 'http://proxy:8080',
    llm: { on: false, hosts: ['api.openai.com'] },
    webfetch: { on: true },
  })
  const decision = classify(policy, new URL('https://api.openai.com/v1/chat'))
  assert.equal(decision.scope, 'llm')
  assert.equal(decision.proxied, false)
})

test('classify：未启用时任何请求都不代理（含兜底）', () => {
  const policy = buildPolicy({ enabled: false, proxyUrl: 'http://proxy:8080' })
  assert.equal(classify(policy, new URL('https://example.org')).proxied, false)
  assert.equal(proxyFor(policy, new URL('https://example.org')), null)
})

test('classify：地址不可用时不假装「走了代理」', () => {
  const policy = buildPolicy({ enabled: true, proxyUrl: 'nonsense' })
  const decision = classify(policy, new URL('https://example.org'))
  assert.equal(decision.proxied, false)
  assert.match(decision.reason, /代理地址不可用/)
})

test('proxyFor：只对 http(s) 返回代理，回环永远 null', () => {
  const policy = buildPolicy({ enabled: true, proxyUrl: 'http://user:pass@proxy:8080', webfetch: { on: true } })
  assert.equal(proxyFor(policy, new URL('https://example.org')), 'http://user:pass@proxy:8080')
  assert.equal(proxyFor(policy, new URL('http://127.0.0.1:53155/')), null)
  assert.equal(proxyFor(policy, new URL('ws://example.org')), null)
})

test('describe：凭据不外泄，只露 scheme://host:port', () => {
  const described = describe(buildPolicy({ enabled: true, proxyUrl: 'http://alice:s3cr3t@proxy:8080' }))
  const json = JSON.stringify(described)
  assert.equal(described.proxy.endpoint, 'http://proxy:8080')
  assert.equal(described.proxy.hasAuth, true)
  assert.ok(!json.includes('s3cr3t'), 'describe 结果里不能出现密码')
  assert.ok(!json.includes('alice'), 'describe 结果里不能出现用户名')
})

test('autoEndpoints 合并：运行期补充的域名参与匹配，但不改写用户配置', () => {
  const config = { enabled: true, proxyUrl: 'http://proxy:8080', llm: { on: false, hosts: [] } }
  const policy = buildPolicy(config, { extraHosts: { llm: ['gateway.corp.example'] } })
  assert.deepEqual(policy.scopes.llm.hosts, ['gateway.corp.example'])
  assert.deepEqual(config.llm.hosts, [], '不许改动传入的配置对象')
  assert.equal(classify(policy, new URL('https://gateway.corp.example/v1/chat')).scope, 'llm')
})
