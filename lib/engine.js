/**
 * 代理安装层：真正把策略接进 Node 的出网路径。
 *
 * 为什么是「替换 undici 全局 dispatcher」而不是逐处改调用点：DSH 的 LLM 适配器、
 * 联网搜索、webfetch、HTTP MCP 全都走 `globalThis.fetch`，而 Node 自带 fetch 只认
 * undici 的全局 dispatcher（其实是 `Symbol.for('undici.globalDispatcher.1')` 那个槽）。
 * 官方 `@deepseek-ai/dsh-http-proxy` 也是这套办法，只是它从环境变量读一次策略、
 * 全进程一刀切；本插件要按出网面分流，所以自己建 Agent，在 `factory(origin)` 里
 * 按主机决定这个 origin 用 ProxyAgent 还是直连 Pool。
 *
 * 三条硬约束（改之前先看理由）：
 *   ① **一个进程只有一个 dispatcher**：安装要保存旧的、卸载要还原，否则用户停用插件
 *      后宿主仍被代理，或者启动器按环境变量装的那套被永久顶掉。
 *   ② **回环绝不能进代理**：Web UI、Connection、本地 MCP 都在 127.0.0.1，代理转发回
 *      本机会成环；policy.classify 已把 loopback 排除，这里再兜一层。
 *   ③ **自定义 CA 走 requestTls**：企业 MITM 代理的证书只有在 CONNECT 隧道之后的
 *      TLS 握手里才验证得到，`requestTls.ca` 是这个位置唯一的入口；进程级
 *      NODE_EXTRA_CA_CERTS 只影响「之后启动的子进程」，对当前进程无效。
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSecureContext } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { classify, isLoopbackHost } from './policy.js'

/** 装了哪个 undici、从哪儿来的（诊断用；页面与工具都会展示）。 */
export const undiciState = {
  ok: false,
  version: '',
  source: '',
  error: '',
  installed: false,
  installedAt: '',
  publishedEnv: false,
  caFile: '',
}

/**
 * 找 undici。
 *
 * 正常路径是 peerDependency：DSH 的 linked-plugin 解析器会把插件 package.json 里
 * 声明为 peer 的裸包路由到宿主安装目录（本包 package.json 已声明 undici）。
 * 兜底路径才是自己按 DSH_INSTALL_DIR / Desktop 资源目录解析——宿主升级、被复制到
 * 别处时都还能用，但正常情况轮不到它。
 */
export async function loadUndici() {
  const attempts = []
  try {
    const mod = await import('undici')
    return finish(mod, 'peer')
  } catch (error) {
    attempts.push(`peer: ${error?.code ?? error?.message}`)
  }
  for (const anchor of installAnchors()) {
    try {
      const resolver = createRequire(join(anchor, 'package.json'))
      const resolved = resolver.resolve('undici')
      const mod = await import(pathToFileURL(resolved).href)
      return finish(mod, `install:${anchor}`)
    } catch (error) {
      attempts.push(`${anchor}: ${error?.code ?? error?.message}`)
    }
  }
  undiciState.ok = false
  undiciState.error = `找不到 undici（${attempts.join(' / ')}）`
  return null
}

function finish(mod, source) {
  const undici = mod?.default ?? mod
  if (typeof undici?.Agent !== 'function' || typeof undici?.setGlobalDispatcher !== 'function') {
    undiciState.ok = false
    undiciState.error = 'undici 导出形状不符合预期（缺 Agent/setGlobalDispatcher）'
    return null
  }
  undiciState.ok = true
  undiciState.source = source
  undiciState.version = String(undici.version ?? readVersion(mod) ?? '')
  undiciState.error = ''
  return undici
}

function readVersion(mod) {
  const raw = mod?.default?.version ?? mod?.version
  return typeof raw === 'string' ? raw : ''
}

/** DSH 安装目录候选（真实启动一般第一项就够）。 */
function installAnchors() {
  const anchors = new Set()
  if (process.env.DSH_INSTALL_DIR) anchors.add(process.env.DSH_INSTALL_DIR)
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources) {
    anchors.add(join(resources, 'app.asar', 'dsh'))
    anchors.add(join(resources, 'dsh'))
  }
  try {
    anchors.add(join(dirname(process.execPath), '..', 'Resources', 'app.asar', 'dsh'))
  } catch {
    /* execPath 不可用时忽略 */
  }
  return [...anchors].filter((anchor) => {
    try {
      return existsSync(join(anchor, 'package.json'))
    } catch {
      return false
    }
  })
}

/**
 * 给一个 host 建 dispatcher：命中代理就 ProxyAgent，否则直连 Pool。
 * @param {object} undici undici 模块
 * @param {object} policy 归一化策略
 * @param {object} [tls] { ca?: string, rejectUnauthorized?: boolean }
 * @returns {import('undici').Dispatcher}
 */
export function createDispatcher(undici, policy, tls = {}) {
  const { Agent, Pool, ProxyAgent } = undici
  const connectTls = {}
  if (tls.ca) connectTls.ca = tls.ca
  if (tls.rejectUnauthorized === false) connectTls.rejectUnauthorized = false

  return new Agent({
    factory(origin, passedOptions) {
      const originUrl = new URL(origin.toString())
      // 回环和不可解析的 origin 直接直连：宁可少代理一条，也不要让界面打不开。
      const decision = isLoopbackHost(originUrl.hostname)
        ? { proxied: false }
        : classify(policy, originUrl)
      const proxy = decision.proxied && policy.proxy && policy.proxy.supported ? policy.proxy.url : null
      if (proxy === null) {
        return new Pool(originUrl, { ...passedOptions, ...(Object.keys(connectTls).length ? { connect: connectTls } : {}) })
      }
      return new ProxyAgent({
        ...passedOptions,
        uri: proxy,
        // 隧道之后与 origin 的握手（企业 MITM 证书在这一层验证）
        ...(Object.keys(connectTls).length ? { requestTls: connectTls } : {}),
        // 与代理本身握手（https:// 代理 / socks over TLS）
        ...(Object.keys(connectTls).length ? { proxyTls: connectTls } : {}),
      })
    },
  })
}

/**
 * 装上全局 dispatcher。
 * @param {object} undici
 * @param {object} dispatcher
 * @returns {() => Promise<void>} 还原函数（幂等）
 */
export function installGlobalDispatcher(undici, dispatcher) {
  const previous = undici.getGlobalDispatcher()
  undici.setGlobalDispatcher(dispatcher)
  undiciState.installed = true
  undiciState.installedAt = new Date().toISOString()
  let restored = false
  return async () => {
    if (restored) return
    restored = true
    undici.setGlobalDispatcher(previous)
    undiciState.installed = false
    try {
      await dispatcher.close()
    } catch {
      /* 关不掉也不该让插件卸载失败 */
    }
  }
}

/**
 * 给**子进程**准备环境变量（bash 工具、stdio MCP、node/npm/curl 全都认这些）。
 *
 * 只影响之后启动的子进程；当前进程的出网由 dispatcher 管。这是与「分流规则」里
 * 「命令行子进程」开关对应的那一半。
 *
 * @param {object} policy
 * @returns {{env: Record<string, string>, caFile: string}} env 为待写入的值（不含未变项）
 */
export function childEnvFor(policy) {
  if (!policy.enabled || !policy.scopes.shell.on || !policy.proxy || !policy.proxy.supported) return { env: {}, caFile: '' }
  const proxyUrl = policy.proxy.url
  const noProxy = [...new Set([...policy.bypass, 'localhost', '127.0.0.1', '::1', '[::1]'])].join(',')
  const env = {
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    no_proxy: noProxy,
    NO_PROXY: noProxy,
  }
  // NODE_USE_ENV_PROXY：Node 24+ 子进程才认 http_proxy/https_proxy；socks 会让子进程
  // 启动即退出，所以只在 http(s) 代理时打开。
  if (policy.proxy.scheme === 'http:' || policy.proxy.scheme === 'https:') env.NODE_USE_ENV_PROXY = '1'
  const caFile = caFileFor(policy)
  if (caFile) env.NODE_EXTRA_CA_CERTS = caFile
  return { env, caFile }
}

/**
 * 校验一段 CA PEM。
 *
 * 放在「写文件」之前：`NODE_EXTRA_CA_CERTS` 指向的内容不合法时，Node 子进程会
 * **启动失败**——那会把 bash 工具一起弄坏。宁可少认一张证书，也不能让用户敲不了命令。
 *
 * @param {string} pem
 * @returns {{ok: boolean, error: string}}
 */
export function validateCaPem(pem) {
  const text = String(pem ?? '').trim()
  if (!text) return { ok: false, error: '未填写' }
  if (!/-----BEGIN CERTIFICATE-----/.test(text)) return { ok: false, error: '不是 PEM 证书（缺少 BEGIN CERTIFICATE）' }
  try {
    createSecureContext({ ca: text })
    return { ok: true, error: '' }
  } catch (error) {
    return { ok: false, error: `${error?.message ?? error}` }
  }
}

/**
 * 把 CA 证书落到文件，供子进程的 NODE_EXTRA_CA_CERTS 使用。
 * @param {object} policy
 * @returns {string} 文件路径；不需要/不可用时为空串
 */
function caFileFor(policy) {
  if (!policy.caPem) return ''
  if (!validateCaPem(policy.caPem).ok) return ''
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const dir = join(home, 'network-proxy')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'ca.pem')
    writeFileSync(file, policy.caPem.endsWith('\n') ? policy.caPem : `${policy.caPem}\n`, { mode: 0o600 })
    undiciState.caFile = file
    return file
  } catch {
    return ''
  }
}

/**
 * 写入/还原子进程环境变量。
 * @param {Record<string, string>} env 要写入的键值（空对象＝不写）
 * @returns {() => void} 还原函数
 */
export function applyChildEnv(env) {
  const keys = Object.keys(env)
  if (keys.length === 0) return () => {}
  const previous = new Map()
  for (const key of keys) previous.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined)
  for (const key of keys) process.env[key] = env[key]
  undiciState.publishedEnv = true
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    undiciState.publishedEnv = false
  }
}
