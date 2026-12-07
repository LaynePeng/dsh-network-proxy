/**
 * dsh-network-proxy —— DSH 出网代理（宿主侧）。
 *
 * 能力：给「DSH 里会出网的那几个面」分别选走代理还是直连，并支持
 * `http://user:pass@host:8080` 这种带凭据的写法、例外表、自定义 CA 证书。
 *
 * 为什么要有这个插件：DSH 自带的 `@deepseek-ai/dsh-http-proxy` 是**库**，启动器从
 * 环境变量读一次策略、全进程一刀切——想「模型直连、抓网页走代理」「公司 MITM 根证书
 * 只有代理链路要用」都做不到。本插件把同一套 undici 机制接过来，改成按目标主机分流。
 *
 * 分流口径（页面、工具、日志共用一套，唯一事实源在 lib/policy.js）：
 *   回环永远直连 → 例外表直连 → llm / websearch / mcp / market 各自的域名规则 →
 *   其余落到 webfetch 兜底。命令行子进程不在这个链上，它走环境变量注入。
 *
 * 生效方式：本插件**替换进程级 undici 全局 dispatcher**，所有走 `globalThis.fetch`
 * 的出网面（LLM 适配器、联网搜索、webfetch、HTTP MCP）自动被覆盖；停用即还原启动
 * 器装的那一套。配置改动走 volatile 通道，`loader/volatile-update` 一到就重装，
 * 不需要重启 DSH。
 */

import { createSecureContext } from 'node:tls'
import { buildPolicy, classify, describe, normalizeProxyUrl, SCOPES } from './lib/policy.js'
import {
  applyChildEnv, childEnvFor, createDispatcher, installGlobalDispatcher, loadUndici, undiciState,
} from './lib/engine.js'

/** Cordis 插件名（与 package.json 的 name 一致）。 */
export const name = 'dsh-network-proxy'

/** 本插件在 profile 里的 Loader entry id，也就是设置页的命名空间。 */
export const SETTINGS_NAMESPACE = 'network-proxy'

/** HTTP 端点前缀（必须挂在 /api/ 下，DSH 只把 /api/* 交给插件路由）。 */
const API_ROOT = '/api/dsh-network-proxy'

/** 出网面默认主机：页面表单的初值，取自 lib/policy.js 的唯一事实源。 */
const DEFAULT_HOSTS = Object.fromEntries(SCOPES.map((scope) => [scope.id, scope.defaultHosts ?? []]))

/**
 * 配置 schema。
 *
 * **只有标了 `.volatile()` 的字段才会出现在设置页表单里**（宿主 dsh-settings 只投影
 * volatile 字段），也只有这样改动才能「不重启插件、就地生效」。代价是这些字段只能
 * 通过 `.get()` 读——别把它们当普通值用。
 *
 * 加载失败时 `Config` 为 undefined：插件照常工作，只是设置页没有表单。schemastery 由
 * 宿主提供（package.json 里声明了 peerDependency），不是本包的依赖。
 */
const z = await loadSchema()

/** 一个出网面的字段组。 */
function scopeSchema(id) {
  const meta = SCOPES.find((scope) => scope.id === id)
  const builder = id === 'webfetch' || id === 'shell'
    ? z.object({
        on: z.boolean().default(true).volatile().description(`${meta.label}：打开＝走代理`),
      })
    : z.object({
        on: z.boolean().default(id !== 'mcp').volatile().description(`${meta.label}：打开＝走代理`),
        hosts: z.array(z.string()).default(DEFAULT_HOSTS[id] ?? []).volatile()
          .description(`${meta.label} 匹配的域名（自身与所有子域；可写 host:port 精确到端口）`),
      })
  return builder.description(meta.hint)
}

export const Config = z === null
  ? undefined
  : z.object({
      enabled: z.boolean().default(false).volatile()
        .description('总开关。关＝一句话都不改：启动器按环境变量装的那套代理继续生效'),
      proxyUrl: z.string().default('').volatile()
        .description('代理地址，支持 http://user:pass@host:8080、socks5://user:pass@host:1080；凭据可写未编码字符'),
      noProxy: z.array(z.string()).default(['localhost', '127.0.0.1']).volatile()
        .description('例外表：这些域名/主机永远直连（含所有子域）'),
      caPem: z.string().default('').volatile()
        .description('自定义 CA 证书（PEM 文本）。填了＝代理链路额外信任这张根证书，同时给子进程 NODE_EXTRA_CA_CERTS'),
      insecureTls: z.boolean().default(false).volatile()
        .description('跳过 TLS 校验（仅当代理自己就是 MITM 且没有证书时用；风险自负）'),
      autoEndpoints: z.boolean().default(true).volatile()
        .description('自动把 profile 里已配置的模型网关 / MCP 端点并入对应规则（只影响归类，不改配置）'),
      llm: scopeSchema('llm'),
      websearch: scopeSchema('websearch'),
      mcp: scopeSchema('mcp'),
      market: scopeSchema('market'),
      webfetch: scopeSchema('webfetch'),
      shell: scopeSchema('shell'),
    })

/**
 * 取 schemastery。
 *
 * 形状兼容三种导出（ESM default / 命名 Schema / 命名空间）；拿不到就返回 null，
 * 让插件以「没有设置页表单」的形态继续工作，而不是整插件激活失败。
 * @returns {Promise<any | null>}
 */
async function loadSchema() {
  try {
    const mod = await import('@deepseek-ai/schemastery')
    const candidate = mod?.default ?? mod?.Schema ?? mod
    if (!candidate || typeof candidate.object !== 'function') return null
    return candidate
  } catch {
    return null
  }
}

/** 未安装时的兜底策略（页面/工具在插件刚启用、首次 install 之前也能读到东西）。 */
const emptyPolicy = buildPolicy({})

/** 运行期状态：最近一次装配的结果，页面与工具都读它。 */
const runtime = {
  policy: emptyPolicy,
  appliedAt: '',
  applyError: '',
  autoHosts: { llm: [], websearch: [], mcp: [], market: [] },
  notes: [],
  /** 装配队列尾；所有重装都排在这条链上（见 applyPolicy）。 */
  tail: Promise.resolve(),
  /** apply 时记下的本轮 ctx（诊断探针要读 settings 服务）。 */
  ctx: null,
}

/**
 * Volatile 引用的跨包标记（cosmokit 用共享 Symbol 实现协议，ESM/CJS 两份拷贝也认）。
 * 判定不能只看 `typeof get === 'function'`：普通对象也可能带 get。
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * 把 Volatile 引用与普通值统一成普通数据。
 * @param {unknown} value 配置节点
 * @returns {any}
 */
function plain(value) {
  if (value && typeof value === 'object' && VOLATILE_WRITE in value) return plain(value.get())
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plain(child)]))
  }
  return value
}

/**
 * 从配置对象里扫出所有 http(s) URL 的 hostname（自动识别端点用）。
 * @param {unknown} node 任意配置节点
 * @param {string[]} out 收集器
 * @returns {string[]}
 */
function urlsIn(node, out = []) {
  if (typeof node === 'string') {
    if (/^https?:\/\//i.test(node.trim())) {
      try {
        out.push(new URL(node.trim()).hostname)
      } catch {
        /* 不是合法 URL 就当没看见 */
      }
    }
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) urlsIn(child, out)
    return out
  }
  if (node && typeof node === 'object') {
    for (const child of Object.values(node)) urlsIn(child, out)
  }
  return out
}

/**
 * 自动识别「profile 里已经配好的端点」，并归到对应出网面。
 *
 * 为什么需要：`llm` / `web` 服务只暴露 provider 的 id 和名字，**不暴露 baseURL**
 * （见 dsh-llm/src/types.ts 的 LlmProviderInfo）。用户自建网关、中转站、火山方舟
 * 这类地址只出现在各插件自己的配置里，所以只能扫配置入口。
 *
 * 只读、只在内存里合并，不写回用户配置；扫不到就返回空，不影响手填的规则。
 *
 * @param {object} ctx Cordis 上下文
 * @returns {{hosts: Record<string, string[]>, notes: string[]}}
 */
function autoDerivedHosts(ctx) {
  const hosts = { llm: [], websearch: [], mcp: [], market: [] }
  const notes = []
  const push = (bucket, hostname) => {
    if (!hostname) return
    const host = hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return
    if (!hosts[bucket].includes(host)) hosts[bucket].push(host)
  }
  const bucketOf = (id) => {
    if (/mcp/i.test(id)) return 'mcp'
    if (/(web|search)/i.test(id)) return 'websearch'
    if (/(market|plugin|registry|npm)/i.test(id)) return 'market'
    if (/(llm|model|provider|pi-ai|deepseek|agent|openai|anthropic)/i.test(id)) return 'llm'
    return null
  }
  try {
    const editor = ctx.get('configEditor')
    for (const entry of editor?.entries?.() ?? []) {
      const id = String(entry?.options?.id ?? '')
      const bucket = bucketOf(id)
      if (bucket === null) continue
      for (const hostname of urlsIn(entry?.options?.config)) push(bucket, hostname)
    }
  } catch (error) {
    notes.push(`扫描配置端点失败：${error?.message ?? error}`)
  }
  try {
    // MCP 服务管理器把 streamable-http 的 URL 放在 public config 上，比扫配置准
    const manager = ctx.get('mcpManager')
    const servers = manager?.config?.servers
    const value = typeof servers?.get === 'function' ? servers.get() : servers
    for (const entry of Object.values(plain(value) ?? {})) {
      if (entry && typeof entry.url === 'string' && entry.url) {
        for (const hostname of urlsIn(entry.url)) push('mcp', hostname)
      }
    }
  } catch {
    /* 没装 MCP 管理器就是没有，不算错误 */
  }
  return { hosts, notes }
}

/**
 * 重装代理（串行排队）。
 *
 * 装配本身是异步的（要动态 import undici），而触发点有三个：插件启用、volatile 更新、
 * 工具/端点手动重载。它们必须**串行**执行——否则两次装配交错，先撤后装就可能把新装的
 * 那套又撤掉，留下「插件说已接管、实际走直连」的假象。
 *
 * @param {object} ctx
 * @param {object} config 生效中的配置（含 Volatile 引用）
 * @param {string} reason 触发原因（写进日志/状态，便于事后判断「谁改的」）
 * @returns {Promise<void>} 排到队尾并完成后结算
 */
function applyPolicy(ctx, config, reason) {
  runtime.tail = runtime.tail
    .then(() => applyPolicyNow(ctx, config, reason))
    .catch((error) => {
      runtime.applyError = `${error?.message ?? error}`
      ctx.logger?.error?.(`[network-proxy] 重装失败：${runtime.applyError}`)
    })
  return runtime.tail
}

/**
 * 真正做装配的那一步。
 *
 * 顺序有意义：先撤旧的（还原 dispatcher + 环境变量），再装新的。中途失败要保证
 * 「至少回到直连/启动器策略」，绝不能留下半套。
 *
 * @param {object} ctx
 * @param {object} config 生效中的配置（含 Volatile 引用）
 * @param {string} reason 触发原因
 * @returns {Promise<void>}
 */
async function applyPolicyNow(ctx, config, reason) {
  const started = Date.now()
  const plainConfig = plain(config)
  const derived = plainConfig.autoEndpoints === false
    ? { hosts: { llm: [], websearch: [], mcp: [], market: [] }, notes: [] }
    : autoDerivedHosts(ctx)
  runtime.autoHosts = derived.hosts
  runtime.notes = derived.notes

  const policy = buildPolicy(plainConfig, { extraHosts: derived.hosts })
  runtime.policy = policy

  // 先撤旧装配
  if (typeof runtime.dispose === 'function') {
    try {
      await runtime.dispose()
    } catch (error) {
      ctx.logger?.warn?.(`[network-proxy] 撤销上一次装配失败：${error?.message ?? error}`)
    }
    runtime.dispose = undefined
  }

  if (!policy.enabled) {
    runtime.appliedAt = new Date().toISOString()
    runtime.applyError = ''
    ctx.logger?.info?.(`[network-proxy] 未启用（${reason}）：不动进程级代理，也不改子进程环境`)
    return
  }
  if (!policy.proxy) {
    runtime.applyError = policy.proxyError || '代理地址为空或无法解析'
    runtime.appliedAt = new Date().toISOString()
    ctx.logger?.warn?.(`[network-proxy] 已启用但代理地址不可用：${runtime.applyError}`)
    return
  }

  const undici = await loadUndici()
  if (undici === null) {
    runtime.applyError = undiciState.error || 'undici 不可用'
    runtime.appliedAt = new Date().toISOString()
    ctx.logger?.error?.(`[network-proxy] 无法接管出网：${runtime.applyError}`)
    return
  }

  // CA 放在这里校验一次：配置里写错证书时，要在这里就把话说清楚，而不是等某次 TLS 握手
  // 失败去猜。校验失败＝不带这张证书，其余照常（不因为证书坏了就整个代理不可用）。
  let ca = ''
  let caNote = ''
  if (policy.caPem) {
    try {
      createSecureContext({ ca: policy.caPem })
      ca = policy.caPem
    } catch (error) {
      caNote = `CA 证书无效，已忽略：${error?.message ?? error}`
      ctx.logger?.warn?.(`[network-proxy] ${caNote}`)
    }
  }
  runtime.notes = [...derived.notes, ...(caNote ? [caNote] : [])]

  const disposers = []
  try {
    const dispatcher = createDispatcher(undici, policy, {
      ca,
      rejectUnauthorized: policy.insecureTls ? false : undefined,
    })
    disposers.push(installGlobalDispatcher(undici, dispatcher))

    const { env } = childEnvFor(policy)
    if (Object.keys(env).length > 0) disposers.push(applyChildEnv(env))

    const disposeNow = async () => {
      for (const dispose of disposers.reverse()) {
        try {
          await dispose()
        } catch {
          /* 逐项撤，一项失败不影响其余 */
        }
      }
    }
    runtime.dispose = disposeNow
    // 卸载发生在装配完成之前（插件的 effect 已经清掉）时，装完立刻撤，别留一个没人管的
    // dispatcher——那会让用户「停用插件后仍在走代理」。
    if (runtime.unloaded) {
      runtime.dispose = undefined
      await disposeNow()
      return
    }
    runtime.applyError = ''
    runtime.appliedAt = new Date().toISOString()
    const summary = SCOPES
      .filter((scope) => scope.kind !== 'env' && policy.scopes[scope.id].on)
      .map((scope) => scope.label)
      .join('、')
    ctx.logger?.info?.(`[network-proxy] 已接管出网（${reason}，${Date.now() - started}ms）：`
      + `${policy.proxy.scheme}//${policy.proxy.host}:${policy.proxy.port}；走代理：${summary || '无'}`
      + `；例外 ${policy.bypass.length} 条${ca ? '；自定义 CA 已加载' : ''}${policy.scopes.shell.on ? '；子进程环境变量已注入' : ''}`)
  } catch (error) {
    runtime.applyError = `装配失败：${error?.message ?? error}`
    runtime.appliedAt = new Date().toISOString()
    for (const dispose of disposers.reverse()) {
      try {
        await dispose()
      } catch {
        /* 清理失败不再抛 */
      }
    }
    ctx.logger?.error?.(`[network-proxy] ${runtime.applyError}`)
  }
}

/**
 * 探一下「宿主到底有没有把这份配置暴露成设置页表单」。
 *
 * 这是排查「设置页一片空白」最快的一条线：表单来自 dsh-settings 的 describe，
 * 只有**启用中的 entry + Config 里存在 volatile 字段**才会出现在里面。
 * 页面拿到的快照状态（loading/unavailable/ready）完全是它的函数，所以这里把它摊开。
 *
 * @returns {object} 只含命名空间与字段名，不含任何值
 */
function probeSettings() {
  try {
    const settings = runtime.ctx?.get?.('settings')
    if (settings === undefined) return { error: '宿主没有 settings 服务（dsh-settings 未挂载）' }
    const list = typeof settings.describe === 'function' ? settings.describe({ redactSecrets: true }) : []
    const own = list.find((item) => item.ns === SETTINGS_NAMESPACE)
    return {
      served: own !== undefined,
      namespaces: list.map((item) => item.ns).slice(0, 60),
      descriptor: own === undefined
        ? null
        : {
            revision: own.revision,
            autoGenerate: own.autoGenerate,
            valueKeys: Object.keys(own.value ?? {}),
            scopeKeys: Object.keys(own.value?.llm ?? {}),
          },
    }
  } catch (error) {
    return { error: `${error?.message ?? error}` }
  }
}

/**
 * 当前状态快照（页面/工具共用；**绝不含凭据**）。
 * @returns {object}
 */
function snapshot() {
  const described = describe(runtime.policy)
  return {
    ok: undiciState.ok && !runtime.applyError,
    appliedAt: runtime.appliedAt,
    applyError: runtime.applyError,
    undici: {
      ok: undiciState.ok,
      version: undiciState.version,
      source: undiciState.source,
      error: undiciState.error,
      installed: undiciState.installed,
      installedAt: undiciState.installedAt,
      childEnv: undiciState.publishedEnv,
    },
    policy: described,
    /** 自动识别到的端点（只影响归类，不写回配置） */
    autoHosts: runtime.autoHosts,
    /** 设置页表单在宿主侧的实际情况（排查「页面空白」用） */
    settings: probeSettings(),
    notes: runtime.notes,
    /** 启动环境里已经有代理变量时，子进程会以启动器策略为准——页面上要说清楚。 */
    hostEnvProxy: Boolean(
      process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY
      || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy,
    ),
  }
}

/**
 * 判一个 URL 在**当前策略**下的走向（页面「测一测」+ 工具共用）。
 * @param {URL} url
 * @returns {{scope: string, proxied: boolean, reason: string}}
 */
function decide(url) {
  try {
    return classify(runtime.policy, url)
  } catch (error) {
    return { scope: 'invalid', proxied: false, reason: `无法解析：${error?.message ?? error}` }
  }
}

/**
 * 真发一个请求，验证「到得了 + 走的是哪条路」。
 *
 * 走 `globalThis.fetch`：如果 dispatcher 生效，它自然被代理接管；所以这个测试验证的是
 * 真实链路，而不是另建一套判断。
 *
 * @param {string} rawUrl
 * @returns {Promise<object>}
 */
async function testRequest(rawUrl) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, error: '不是合法 URL（需要 http:// 或 https:// 开头）' }
  }
  const decision = decide(url)
  const started = Date.now()
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
      headers: { 'user-agent': 'dsh-network-proxy/test' },
    })
    return {
      ok: true,
      status: response.status,
      elapsedMs: Date.now() - started,
      proxied: decision.proxied,
      scope: decision.scope,
      reason: decision.reason,
    }
  } catch (error) {
    return {
      ok: false,
      error: `${error?.name ?? 'Error'}: ${error?.cause?.code ?? error?.message ?? error}`,
      elapsedMs: Date.now() - started,
      proxied: decision.proxied,
      scope: decision.scope,
      reason: decision.reason,
    }
  }
}

/**
 * 工具/页面共用的可读状态。
 * @returns {string}
 */
function statusText() {
  const state = snapshot()
  const lines = []
  if (!state.policy.enabled) {
    lines.push('代理：未启用')
    lines.push('说明：本插件不动进程级代理，也不改子进程环境；若启动环境里设了 HTTPS_PROXY，DSH 仍按启动器策略走。')
  } else if (!state.policy.proxy) {
    lines.push(`代理：已启用但地址不可用 —— ${state.policy.proxyError || '未填写'}`)
  } else {
    const endpoint = state.policy.proxy.endpoint
    lines.push(`代理：${endpoint}${state.policy.proxy.hasAuth ? '（含凭据）' : ''}${state.policy.proxy.supported ? '' : ' —— 该协议不受支持，会直连'}`)
    lines.push(`已接管出网：${state.undici.installed ? '是' : '否'}${state.undici.installed ? `（${undiciState.version || 'undici'} · ${undiciState.source}）` : ''}`)
    if (state.applyError) lines.push(`装配错误：${state.applyError}`)
  }
  lines.push('')
  lines.push('分流规则：')
  for (const scope of state.policy.scopes) {
    const mark = scope.kind === 'env'
      ? (scope.on ? '注入环境变量' : '不干预子进程')
      : (scope.on ? '走代理' : '直连')
    lines.push(`  · ${scope.label}：${mark}${scope.hosts.length ? `（${scope.hosts.slice(0, 6).join('、')}${scope.hosts.length > 6 ? '…' : ''}）` : ''}`)
  }
  if (state.policy.bypass.length) lines.push(`例外表：${state.policy.bypass.join('、')}`)
  lines.push(`自定义 CA：${state.policy.ca.configured ? `已配置（${state.policy.ca.pemBytes} 字节）` : '未配置'}；跳过 TLS 校验：${state.policy.insecureTls ? '是' : '否'}`)
  lines.push(`子进程环境变量：${state.undici.childEnv ? '已注入 HTTP(S)_PROXY / NO_PROXY' : '未注入'}${state.undici.caFile ? '，CA 已落盘' : ''}`)
  if (state.hostEnvProxy) lines.push('注意：启动环境里已有代理变量；子进程那一路会以启动器解析出的值为准（本插件不覆盖它）。')
  for (const note of state.notes) lines.push(`提示：${note}`)
  const form = state.settings
  if (form?.error) lines.push(`设置页表单：${form.error}`)
  else if (form) {
    lines.push(`设置页表单：${form.served ? '已注册' : '未注册（页面会显示「宿主没有提供这份配置」）'}`
      + `${form.descriptor ? `（revision ${form.descriptor.revision}，字段 ${form.descriptor.valueKeys.join('/')}）` : ''}`)
  }
  if (state.undici.error) lines.push(`undici：${state.undici.error}`)
  return lines.join('\n')
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} config 生效配置（Volatile 引用）
 */
export function apply(ctx, config) {
  // HMR/重启用会复用同一个模块实例：上一轮卸载标记必须清掉，否则新装的会被立刻撤掉。
  runtime.unloaded = false
  runtime.ctx = ctx

  // 配置改动走 volatile 通道：值已就地提交，重新装配即可，别重挂插件。
  // 60ms 去抖：设置页一次保存会连发多条 mutate，逐条重装会白折腾（每次都换一次 dispatcher）。
  ctx.effect(() => {
    let timer
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { void applyPolicy(ctx, config, '配置更新') }, 60)
    }
    const off = ctx.on('loader/volatile-update', schedule)
    return () => {
      clearTimeout(timer)
      off?.()
    }
  }, 'network-proxy: volatile config')

  // 首次装配 + 卸载时还原
  ctx.effect(() => {
    void applyPolicy(ctx, config, '插件启用').catch((error) => {
      runtime.applyError = `${error?.message ?? error}`
      ctx.logger?.error?.(`[network-proxy] 首次装配失败：${runtime.applyError}`)
    })
    return () => {
      runtime.unloaded = true
      const dispose = runtime.dispose
      runtime.dispose = undefined
      if (typeof dispose === 'function') void dispose()
    }
  }, 'network-proxy: install')

  // 诊断端点：页面「状态 / 测一测」用的就是这两个，与工具同一套实现
  ctx.inject?.(['webServer'], (host) => {
    const server = host?.webServer
    if (!server || typeof server.register !== 'function') return
    const mount = (path, handler, label) => {
      try {
        host.effect(() => server.register({ kind: 'exact', path, handler }), `network-proxy: ${label}`)
      } catch (error) {
        ctx.logger?.warn?.(`[network-proxy] ${label} 注册失败：${error?.message ?? error}`)
      }
    }
    const json = (res, status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    mount(`${API_ROOT}/state`, (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: 'GET only' })
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      json(res, 200, snapshot())
    }, 'state route')
    mount(`${API_ROOT}/test`, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
      let body = null
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { ok: false, error: `${error?.message ?? error}` })
      }
      const url = typeof body?.url === 'string' ? body.url.trim() : ''
      if (!url) return json(res, 400, { ok: false, error: '缺少 url' })
      try {
        json(res, 200, await testRequest(url))
      } catch (error) {
        json(res, 500, { ok: false, error: `${error?.message ?? error}` })
      }
    }, 'test route')
    mount(`${API_ROOT}/reload`, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
      await applyPolicy(ctx, config, '手动重载')
      json(res, 200, snapshot())
    }, 'reload route')
  })

  // 代理状态/自检也开放给模型：用户问「代理生效了吗/这个地址能不能到」时不必翻日志
  ctx.inject?.(['tools'], (host) => {
    if (!host?.tools || typeof host.tools.register !== 'function') return
    host.effect(() => host.tools.register({
      name: 'netproxy',
      description: 'DSH 出网代理的状态与自检（本插件只改出网路由，不接触账号密码）。'
        + 'action=status 看当前策略与每个出网面的走向；action=test 真发一个请求验证能不能到、走的是代理还是直连；'
        + 'action=reload 按当前配置重装（配置本来就会自动生效，这个用于排查）。'
        + '不能通过本工具修改配置：代理地址、例外表、分流规则都在「设置 → 网络代理」里改。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'test', 'reload'],
            description: 'status 看状态（默认）/ test 测一个 URL / reload 重装',
          },
          url: {
            type: 'string',
            description: 'action=test 时要访问的 URL（http/https）',
          },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args) {
        const action = String(args?.action ?? 'status').trim().toLowerCase()
        if (action === 'reload') {
          await applyPolicy(ctx, config, '工具触发重载')
          return `已按当前配置重装。\n\n${statusText()}`
        }
        if (action === 'test') {
          const url = String(args?.url ?? '').trim()
          if (!url) return 'action=test 需要提供 url'
          const result = await testRequest(url)
          const lines = [
            `${result.ok ? '到达' : '失败'}：${url}`,
            `归类：${result.scope}（${result.reason}）`,
            `走代理：${result.proxied ? '是' : '否'}`,
            result.ok ? `HTTP ${result.status}，${result.elapsedMs}ms` : `错误：${result.error}`,
          ]
          return lines.join('\n')
        }
        return statusText()
      },
    }), 'network-proxy: netproxy tool')
  })
}

/**
 * 读一个小的 JSON 请求体（有上限，别把内存打爆）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/** 供测试/排查用：让外部看到归一化结果而不必自己再造一套。 */
export const __internals = { normalizeProxyUrl, decide, testRequest, snapshot, autoDerivedHosts }
