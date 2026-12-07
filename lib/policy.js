/**
 * 分流策略（**纯函数，不碰网络**）。
 *
 * 这一层只回答三个问题，其余模块不得自行解析 URL：
 *   ① 用户填的那串代理地址到底是什么（http://user:pass@host:8080、socks5://…、
 *      甚至把凭据写在协议前面）；
 *   ② 一个 URL 属于 DSH 的哪个出网面（LLM / 搜索 / MCP / 市场 / 抓取兜底）；
 *   ③ 这个 URL 最终走不走代理（回环与例外优先）。
 *
 * 与 lite-work 的 litework/core/proxy.py 同源：那边的 scope 是 Python 调用点传入的，
 * 这边 Node 只有一个进程级 undici dispatcher，没法知道「谁发起的」，所以改成
 * **按目标主机归类**——各 scope 声明自己的主机规则，没命中的落到 webfetch 兜底。
 *
 * 口径要点（踩过的坑都写在这里，别改回去）：
 *   · 凭据必须 percent-encode：# 是 URL fragment 分隔符，不编码会让 httpx/undici
 *     把 password 截断成 host/port，直接认证失败；再编码要幂等（先 unquote 再 quote），
 *     否则归一化被调用两次就把 %23 变成 %2523。
 *   · 回环永远直连：DSH 的 Web UI、Connection、本地 MCP、测试服务器都在 127.0.0.1，
 *     交给代理会直接成环（浏览器打不开界面）。
 *   · 例外表（bypass）匹配「主机及其所有子域」，条目可带 :port，`*` 匹配全部。
 */

/** 回环/本机地址：这些永不进代理，哪怕用户把 `*` 填进例外表也无所谓。 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '[::1]'])

/** 一个 IPv4 段，避免把 127.999.1.1 当回环。 */
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)

/**
 * undici 真正能跑的协议子集。undici 8 自带 Socks5ProxyAgent，所以 socks5 是真能用，
 * 不是画饼；socks4 只有 socks5 的实现，归类时明确降级为「直连 + 说明」。
 */
const UNDICI_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks:', 'socks5h:'])

const SCHEME_RE = /^(https?|socks[45]h?):\/\//i
const HOST_PORT_RE = /^[\w.\-[\]:]+:\d+$/

/**
 * 是否本机地址。
 * @param {string} hostname URL.hostname 或用户手写的域名（可能带方括号）
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host) return false
  if (LOOPBACK_HOSTNAMES.has(host) || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '::') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (mapped) return LOOPBACK_IPV4.test(mapped[1])
  return LOOPBACK_IPV4.test(host)
}

/**
 * 凭据段安全编码（幂等）：先 unquote 再 quote。
 * 用户填原始字符（`p#ss`）→ 编成 `p%23ss`；已编过的（`p%23ss`）→ 还原再编，结果不变。
 * 冒号是 user/password 的分隔位，只保留第一个。
 * @param {string} credential 原始 userinfo
 * @returns {string}
 */
function encodeCredential(credential) {
  const encodeOne = (segment) => {
    let plain = segment
    try {
      plain = decodeURIComponent(segment)
    } catch {
      /* 非法转义序列就按原样编码，别把用户输入吞掉 */
    }
    return encodeURIComponent(plain).replace(/%(2E|2D|5F|7E|21|24|26|27|28|29|2A|2B|2C|3B|3D)/gi, (all) => String.fromCharCode(parseInt(all.slice(1), 16)))
  }
  const index = credential.indexOf(':')
  if (index < 0) return encodeOne(credential)
  return `${encodeOne(credential.slice(0, index))}:${encodeOne(credential.slice(index + 1))}`
}

function normalizeScheme(scheme) {
  const value = scheme.toLowerCase()
  return value === 'socks5h' ? 'socks5' : value
}

/**
 * 任意常见写法 → 标准代理 URL。
 *
 * 支持（顺序即识别顺序）：
 *   http://user:pass@host:8080   https://user:pass@host:8443
 *   socks5://user:pass@host:1080
 *   user:pass@https://host:8443   ← 凭据在前、协议在后（手写习惯）
 *   user:pass@host:8080            ← 无协议，按 http
 *   host:8080 / http://host:8080   ← 无凭据
 *
 * @param {string} raw 用户输入
 * @returns {null | {url: string, scheme: string, host: string, port: string, username: string, password: string, hasAuth: boolean, supported: boolean}}
 */
export function normalizeProxyUrl(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null

  const build = (scheme, credential, hostPort) => {
    const schemeName = normalizeScheme(scheme)
    const parsed = new URL(`${schemeName}://${hostPort}`)
    if (!parsed.hostname) return null
    const netloc = parsed.host
    const userinfo = credential ? `${encodeCredential(credential)}@` : ''
    const url = `${schemeName}://${userinfo}${netloc}`
    const hasAuth = Boolean(credential)
    const [username, password] = hasAuth ? decodeCredential(credential) : ['', '']
    return {
      url,
      scheme: `${schemeName}:`,
      host: parsed.hostname,
      port: parsed.port || (schemeName === 'https:' ? '443' : schemeName.startsWith('socks') ? '1080' : '80'),
      username,
      password,
      hasAuth,
      supported: UNDICI_SCHEMES.has(`${schemeName}:`),
    }
  }

  if (SCHEME_RE.test(text)) {
    const scheme = text.slice(0, text.indexOf('://'))
    const afterScheme = text.slice(text.indexOf('://') + 3)
    if (afterScheme.includes('@')) {
      // 最后一个 @ 才是凭据与主机的边界（密码里裸写 @ 虽不合规范，但 rpartition 至少让主机解析正确）
      const cut = afterScheme.lastIndexOf('@')
      const credential = afterScheme.slice(0, cut)
      const hostPart = afterScheme.slice(cut + 1)
      const hostOnly = hostPart.split(/[/?#]/)[0]
      if (!credential || !hostOnly) return null
      return build(scheme, credential, hostOnly)
    }
    const hostOnly = afterScheme.split(/[/?#]/)[0]
    if (!hostOnly) return null
    try {
      return build(scheme, '', hostOnly)
    } catch {
      return null
    }
  }

  if (text.includes('@')) {
    const cut = text.lastIndexOf('@')
    const credential = text.slice(0, cut).trim()
    const rest = text.slice(cut + 1).trim()
    if (!credential || !rest) return null
    const schemeMatch = SCHEME_RE.exec(rest)
    if (schemeMatch) {
      // 凭据在前、协议在后：协议后面的路径要剥掉，但**剥之前**得先认出协议，
      // 否则 `http://host:port` 会被当成 `http:` + path 处理而解析失败。
      const scheme = schemeMatch[1]
      const hostPart = rest.slice(scheme.length + 3).split(/[/?#]/)[0]
      if (!hostPart) return null
      return build(scheme, credential, hostPart)
    }
    if (!HOST_PORT_RE.test(rest)) return null
    return build('http', credential, rest)
  }

  if (!HOST_PORT_RE.test(text)) return null
  try {
    return build('http', '', text)
  } catch {
    return null
  }
}

/** 解码凭据（只用于展示/统计，不回写）。 */
function decodeCredential(credential) {
  const index = credential.indexOf(':')
  const rawUser = index < 0 ? credential : credential.slice(0, index)
  const rawPass = index < 0 ? '' : credential.slice(index + 1)
  const decode = (value) => {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return [decode(rawUser), decode(rawPass)]
}

/**
 * 归一化例外表：接受字符串（逗号/空白/换行分隔）或数组。
 * @param {string | string[] | undefined} value
 * @returns {string[]}
 */
export function parseBypass(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,\s]+/)
  const seen = new Set()
  const result = []
  for (const entry of raw) {
    const host = String(entry ?? '').trim().replace(/^\*?\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
    if (!host || seen.has(host)) continue
    seen.add(host)
    result.push(host)
  }
  return result
}

/** 条目拆主机与可选端口；IPv6 只认方括号写法，裸 ::1 不当「主机:端口 1」。 */
function splitHostPort(entry) {
  const text = entry.trim()
  if (text.startsWith('[')) {
    const close = text.indexOf(']')
    if (close < 0) return { host: text }
    const rest = text.slice(close + 1)
    return rest.startsWith(':') ? { host: text.slice(1, close), port: rest.slice(1) } : { host: text.slice(1, close) }
  }
  const first = text.indexOf(':')
  if (first >= 0 && text.indexOf(':', first + 1) < 0) return { host: text.slice(0, first), port: text.slice(first + 1) }
  return { host: text }
}

/**
 * 例外表是否豁免这个 URL。
 * @param {string[]} bypass 已归一化的例外表
 * @param {URL} url
 * @returns {boolean}
 */
export function bypassMatches(bypass, url) {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  for (const entry of bypass) {
    if (entry === '*') return true
    const { host: entryHost, port: entryPort } = splitHostPort(entry)
    if (entryPort !== undefined && entryPort !== port) continue
    const candidate = entryHost.replace(/^\[|\]$/g, '').toLowerCase()
    if (!candidate) continue
    if (host === candidate || host.endsWith(`.${candidate}`)) return true
  }
  return false
}

/**
 * 主机规则是否命中（`example.com` 命中自身与所有子域，`host:port` 精确到端口）。
 * @param {string[]} patterns 已归一化的主机规则
 * @param {URL} url
 * @returns {boolean}
 */
export function hostMatches(patterns, url) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  return bypassMatches(patterns, url)
}

/**
 * 一个 URL 归到哪个出网面，以及是否走代理。
 *
 * 顺序固定：回环 → 例外表 → 各 scope 的主机规则（llm/websearch/mcp/market）→ webfetch 兜底。
 * 顺序有意义：例外表优先于规则，规则优先于兜底。改顺序＝改语义。
 *
 * @param {object} policy 见 {@link buildPolicy}
 * @param {URL} url
 * @returns {{scope: string, proxied: boolean, reason: string}}
 */
export function classify(policy, url) {
  if (isLoopbackHost(url.hostname)) return { scope: 'loopback', proxied: false, reason: '本机地址始终直连' }
  if (bypassMatches(policy.bypass, url)) return { scope: 'bypass', proxied: false, reason: '命中例外表' }
  if (!policy.enabled) return { scope: 'off', proxied: false, reason: '代理未启用' }
  /** 代理地址不可用时不假装代理成功：这一条决定页面/工具里说的是「已走代理」还是「配置有错」。 */
  const usable = policy.proxy !== null && policy.proxy.supported
  const settle = (scope, wanted, reason) => (wanted && !usable
    ? { scope, proxied: false, reason: policy.proxy === null ? `代理地址不可用：${policy.proxyError || '未填写'}` : policy.proxyError }
    : { scope, proxied: wanted, reason })
  for (const id of SCOPE_ORDER) {
    const scope = policy.scopes[id]
    if (scope && hostMatches(scope.hosts, url)) {
      return settle(id, Boolean(scope.on), scope.on ? `${SCOPE_LABELS[id]}走代理` : `${SCOPE_LABELS[id]}设为直连`)
    }
  }
  const fallback = policy.scopes.webfetch
  const proxied = Boolean(fallback && fallback.on)
  return settle('webfetch', proxied, proxied ? '未匹配其它规则，落到「网页抓取」兜底' : '「网页抓取」兜底设为直连')
}

/**
 * 这个 URL 该用的代理 URL；不代理返回 null。
 * @param {object} policy
 * @param {URL} url
 * @returns {string | null}
 */
export function proxyFor(policy, url) {
  if (!policy.enabled) return null
  if (!UNDICI_SCHEMES.has(url.protocol)) return null
  const decision = classify(policy, url)
  return decision.proxied ? policy.proxy.url : null
}

/** 出网面顺序：越靠前优先级越高，webfetch 是兜底不放进来。 */
export const SCOPE_ORDER = ['llm', 'websearch', 'mcp', 'market']

/**
 * 全部出网面（Host 与 Client 共用的唯一事实源）。
 * `kind`：`host`＝按目标主机匹配；`env`＝给子进程注入环境变量；`catch-all`＝兜底。
 */
export const SCOPES = [
  {
    id: 'llm',
    kind: 'host',
    label: 'LLM 模型调用',
    hint: '模型的 API 地址。自建网关/中转站请把域名加进来，否则会落到下面的「网页抓取」兜底',
    defaultHosts: ['api.deepseek.com', 'api.openai.com', 'api.anthropic.com', 'openrouter.ai', 'generativelanguage.googleapis.com'],
  },
  {
    id: 'websearch',
    kind: 'host',
    label: '联网搜索',
    hint: 'web_search 调用的搜索 API',
    defaultHosts: ['api.deepseek.com', 'api.tavily.com', 'api.bing.microsoft.com', 'api.search.brave.com'],
  },
  {
    id: 'mcp',
    kind: 'host',
    label: 'MCP 服务器（HTTP）',
    hint: 'HTTP/SSE 型 MCP 服务器；stdio 型服务器跟随「命令行子进程」的环境变量',
    defaultHosts: [],
  },
  {
    id: 'market',
    kind: 'host',
    label: '插件市场 / 包下载',
    hint: 'npm registry、GitHub 下载、市场索引',
    defaultHosts: ['registry.npmjs.org', 'registry.npmmirror.com', 'registry.yarnpkg.com', 'github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com'],
  },
  {
    id: 'webfetch',
    kind: 'catch-all',
    label: '网页抓取及其它未分类请求',
    hint: '上面所有规则都没命中的请求（webfetch 工具抓的是任意站点，只能兜底）',
    defaultHosts: [],
  },
  {
    id: 'shell',
    kind: 'env',
    label: '命令行子进程（环境变量）',
    hint: '给 bash 工具、stdio MCP、node/npm/curl 注入 HTTP(S)_PROXY + NO_PROXY；关掉则子进程完全不受本插件影响',
    defaultHosts: [],
  },
]

/**
 * scope id → 中文标签（日志与工具输出用）。
 */
export const SCOPE_LABELS = Object.fromEntries(SCOPES.map((scope) => [scope.id, scope.label]))

/**
 * 归一化后的策略对象。policy 是**纯数据**，可以在 Host 内自由传递。
 * @param {object} config 插件配置（已解析的普通值）
 * @param {{extraHosts?: Record<string, string[]>}} [options] 运行期补充（自动识别的端点）
 * @returns {object}
 */
export function buildPolicy(config, options = {}) {
  const proxy = normalizeProxyUrl(config?.proxyUrl)
  const scopes = {}
  const extra = options.extraHosts || {}
  for (const scope of SCOPES) {
    const fromConfig = config?.[scope.id] ?? {}
    // 只有「用户没写过 hosts」才用默认值；写成空数组＝用户故意清空，别偷偷补回来。
    const configuredHosts = fromConfig.hosts
    const baseHosts = configuredHosts === undefined ? (scope.defaultHosts ?? []) : configuredHosts
    const hosts = scope.kind === 'host'
      ? parseBypass([...baseHosts, ...(extra[scope.id] ?? [])])
      : []
    scopes[scope.id] = {
      on: fromConfig.on !== undefined ? Boolean(fromConfig.on) : defaultOn(scope.id),
      hosts,
    }
  }
  return {
    enabled: config?.enabled === true,
    proxy,
    /** 代理地址不合法或协议不支持时的原因（enabled 为真但 proxy 为空＝配置有错）。 */
    proxyError: config?.enabled === true && proxy === null
      ? '代理地址为空或无法解析'
      : config?.enabled === true && proxy && !proxy.supported
        ? `${proxy.scheme}// 代理不受支持，该协议将直连（仅支持 http/https/socks5）`
        : '',
    bypass: parseBypass(config?.noProxy),
    scopes,
    caPem: String(config?.caPem ?? '').trim(),
    insecureTls: config?.insecureTls === true,
    shell: { on: scopes.shell.on },
    autoEndpoints: config?.autoEndpoints !== false,
  }
}

/**
 * 某个出网面的默认开关。
 *
 * 只有 MCP 默认直连：MCP 服务器多是用户自己起的（常在内网/本机），默认走代理十有八九
 * 是错的。其余（含子进程）默认走代理——打开总开关的人通常就是要「都走代理」。
 * 这里的默认值必须与 index.js 的 Config schema 保持一致，否则「没配置」和「配置了
 * 默认值」会给出两个答案。
 */
function defaultOn(id) {
  return id !== 'mcp'
}

/**
 * 策略的可读摘要（工具输出、诊断端点、页面状态共用）。
 * @param {object} policy
 * @returns {object}
 */
export function describe(policy) {
  return {
    enabled: policy.enabled,
    proxy: policy.proxy
      ? {
          /** 只露 scheme://host:port，凭据永远不出现在输出里。 */
          endpoint: `${policy.proxy.scheme}//${policy.proxy.host}:${policy.proxy.port}`,
          scheme: policy.proxy.scheme,
          hasAuth: policy.proxy.hasAuth,
          supported: policy.proxy.supported,
        }
      : null,
    proxyError: policy.proxyError,
    bypass: policy.bypass,
    ca: { configured: policy.caPem.length > 0, pemBytes: policy.caPem.length },
    insecureTls: policy.insecureTls,
    autoEndpoints: policy.autoEndpoints,
    scopes: SCOPES.map((scope) => ({
      id: scope.id,
      label: scope.label,
      kind: scope.kind,
      on: policy.scopes[scope.id].on,
      hosts: policy.scopes[scope.id].hosts,
    })),
  }
}
