window.__ModuleLoader__.load({
  // 必须是 package.json 的 name：DSH 的 client-modules 用它当模块 id。
  id: 'dsh-network-proxy',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    /** 设置页命名空间＝profile 里这个插件的 Loader entry id（见 cordis.patch.yml）。 */
    const NS = 'network-proxy'

    /** 没有表单时 useSyncExternalStore 的常量快照（对象必须稳定，否则每次渲染都被当成新值）。 */
    const EMPTY_SNAPSHOT = { status: 'loading', value: undefined, base: undefined, user: undefined, revision: -1, writable: false }

    /** 空订阅：没有表单时也要给 useSyncExternalStore 一个稳定的函数。 */
    function noopSubscribe() { return () => {} }
    /** 宿主侧诊断端点（lib 在 index.js 注册，必须挂在 /api/ 下）。 */
    const API = '/api/dsh-network-proxy'

    /**
     * 出网面清单（与宿主 lib/policy.js 的 SCOPES 对齐）。
     * 客户端只用来排版顺序和显示开关，不做任何匹配判断——真值永远在宿主。
     */
    const SCOPES = [
      { id: 'llm', kind: 'host' },
      { id: 'websearch', kind: 'host' },
      { id: 'mcp', kind: 'host' },
      { id: 'market', kind: 'host' },
      { id: 'webfetch', kind: 'catch-all' },
      { id: 'shell', kind: 'env' },
    ]

    const zh = {
      nav: '网络代理',
      title: '网络代理',
      subtitle: '让 DSH 的出网按服务分流：哪些走代理，哪些必须直连。',
      loading: '正在读取宿主配置…',
      loadingSlow: '还没读到。通常意味着：这份配置没有注册成表单（插件未激活，或 Config 里没有 volatile 字段）。可以点「刷新」重读；仍然如此就到「插件」页确认 network-proxy 这一行是启用状态。',
      unavailable: '宿主没有提供这份配置（插件可能未启用，或本机 dsh-settings 未挂载）。',
      enable: '启用代理',
      enableHint: '关＝本插件完全不动：DSH 仍按启动环境的 HTTPS_PROXY 决定。打开后由下面规则接管全部出网。',
      endpoint: '代理服务器',
      endpointPlaceholder: 'http://user:pass@10.0.0.8:8080',
      endpointHint: '支持 http://user:pass@host:8080、https://…、socks5://user:pass@host:1080；密码里的 # @ : 等字符可直接写，保存时会正确编码。',
      endpointBad: '地址看起来不完整：需要 host:port（例如 10.0.0.8:8080）。',
      rules: '分流规则',
      rulesHint: '命中域名的请求按开关决定；都没命中的落到「网页抓取」兜底。本机地址（localhost / 127.0.0.1）永远直连，改不了。',
      bypass: '例外表',
      bypassHint: '每行一个域名，命中即直连（含所有子域）。可写 host:port 精确到端口；`*` 表示全部直连。',
      cert: '证书与 TLS',
      ca: '自定义 CA 证书（PEM）',
      caHint: '企业 MITM 代理的根证书。填了＝代理链路额外信任这张证书，同时落盘给子进程的 NODE_EXTRA_CA_CERTS。',
      caImport: '从文件导入',
      caClear: '清除',
      caLoaded: '已填入证书',
      insecure: '跳过 TLS 校验',
      insecureHint: '危险：所有 https 都不再校验证书。只在代理自身是 MITM、又拿不到证书时临时用。',
      auto: '自动识别已配置的端点',
      autoHint: '从 profile 里已配置的模型网关、MCP 地址中提取域名并入上面的规则。只影响归类，不改写配置。',
      diagnostics: '诊断',
      diagHint: '「测一测」会真的发一个请求：验证能不能到达，以及这次走的是代理还是直连。',
      test: '测试',
      testPlaceholder: 'https://api.deepseek.com',
      testing: '测试中…',
      refresh: '刷新',
      save: '保存',
      discard: '放弃修改',
      saving: '保存中…',
      saved: '已保存',
      saveFailed: '保存失败：宿主拒绝了这次修改（可能有更上层配置覆盖了这些字段）',
      dirty: '有未保存的修改',
      statusOn: '已接管出网',
      statusOff: '未启用',
      statusError: '配置有问题',
      appliedAt: '生效时间',
      engine: '接管组件',
      childEnv: '子进程环境变量',
      childEnvOn: '已注入 HTTP(S)_PROXY / NO_PROXY',
      childEnvOff: '未注入',
      autoHosts: '自动识别到的端点',
      notes: '提示',
      hostEnvNote: '启动环境里已存在代理变量：子进程那一路以启动器解析的值为准，本插件不覆盖。',
      directAlways: '始终直连',
      envScope: '环境变量',
      hostList: '匹配域名（每行一个）',
      noEngine: '未接管（undici 不可用）',
      proxyRule: '走代理',
      directRule: '直连',
      scopeLlm: 'LLM 模型调用',
      scopeLlmHint: '模型的 API 地址。自建网关/中转站请把域名加进来，否则会落到「网页抓取」兜底。',
      scopeSearch: '联网搜索',
      scopeSearchHint: 'web_search 调用的搜索 API。',
      scopeMcp: 'MCP 服务器（HTTP）',
      scopeMcpHint: 'HTTP/SSE 型 MCP 服务器。stdio 型跟随「命令行子进程」。',
      scopeMarket: '插件市场 / 包下载',
      scopeMarketHint: 'npm registry、GitHub 下载、市场索引。',
      scopeFetch: '网页抓取及其它未分类请求',
      scopeFetchHint: '上面规则都没命中的请求（webfetch 抓的是任意站点，只能兜底）。',
      scopeShell: '命令行子进程（环境变量）',
      scopeShellHint: '给 bash 工具、stdio MCP、node/npm/curl 注入 HTTP(S)_PROXY + NO_PROXY。',
    }

    const en = {
      nav: 'Network proxy',
      title: 'Network proxy',
      subtitle: 'Choose, per DSH network surface, what goes through a proxy and what stays direct.',
      loading: 'Reading the Host configuration…',
      loadingSlow: 'Nothing arrived yet. Usually this means the configuration is not registered as a form (the plugin is inactive, or its Config has no volatile fields). Try Refresh; if it persists, check that the network-proxy row is enabled on the Plugins page.',
      unavailable: 'This configuration is not served by the Host (the plugin may be inactive).',
      enable: 'Enable proxy',
      enableHint: 'Off leaves DSH untouched: it keeps whatever HTTPS_PROXY the launch environment set. On lets the rules below take over every outbound request.',
      endpoint: 'Proxy server',
      endpointPlaceholder: 'http://user:pass@10.0.0.8:8080',
      endpointHint: 'http://user:pass@host:8080, https://…, socks5://user:pass@host:1080. Credentials may contain #, @ or : literally; they are encoded on save.',
      endpointBad: 'Looks incomplete: host:port is required (for example 10.0.0.8:8080).',
      rules: 'Routing rules',
      rulesHint: 'A request whose host matches a rule follows its switch; anything else falls through to Web fetch. Loopback (localhost / 127.0.0.1) is always direct.',
      bypass: 'Bypass list',
      bypassHint: 'One host per line; a match (including subdomains) stays direct. host:port is allowed; `*` bypasses everything.',
      cert: 'Certificates and TLS',
      ca: 'Custom CA certificate (PEM)',
      caHint: 'A corporate MITM root certificate. It is trusted on the proxy route and written out for child processes via NODE_EXTRA_CA_CERTS.',
      caImport: 'Import file',
      caClear: 'Clear',
      caLoaded: 'Certificate loaded',
      insecure: 'Skip TLS verification',
      insecureHint: 'Dangerous: every https connection loses verification. Use only when the proxy intercepts TLS and no certificate can be exported.',
      auto: 'Discover configured endpoints',
      autoHint: 'Extract hosts from the model gateways and MCP endpoints already configured in this profile. Classification only; nothing is written back.',
      diagnostics: 'Diagnostics',
      diagHint: '"Test" sends a real request: it checks reachability and which route this request takes.',
      test: 'Test',
      testPlaceholder: 'https://api.deepseek.com',
      testing: 'Testing…',
      refresh: 'Refresh',
      save: 'Save',
      discard: 'Discard',
      saving: 'Saving…',
      saved: 'Saved',
      saveFailed: 'Save refused by the Host (a higher configuration layer may override these fields)',
      dirty: 'Unsaved changes',
      statusOn: 'Proxying',
      statusOff: 'Disabled',
      statusError: 'Configuration problem',
      appliedAt: 'Applied at',
      engine: 'Engine',
      childEnv: 'Child processes',
      childEnvOn: 'HTTP(S)_PROXY / NO_PROXY injected',
      childEnvOff: 'Not injected',
      autoHosts: 'Discovered endpoints',
      notes: 'Notes',
      hostEnvNote: 'The launch environment already carries proxy variables: child processes follow the launcher’s resolved values instead.',
      directAlways: 'always direct',
      envScope: 'env vars',
      hostList: 'Hosts (one per line)',
      noEngine: 'not proxied (undici unavailable)',
      proxyRule: 'proxy',
      directRule: 'direct',
      scopeLlm: 'LLM API calls',
      scopeLlmHint: 'The model API endpoint. Add your own gateway here, or it falls through to Web fetch.',
      scopeSearch: 'Web search',
      scopeSearchHint: 'The search API used by web_search.',
      scopeMcp: 'MCP servers (HTTP)',
      scopeMcpHint: 'HTTP/SSE MCP servers. stdio servers follow the child-process scope.',
      scopeMarket: 'Plugin market / downloads',
      scopeMarketHint: 'npm registries, GitHub downloads, the market index.',
      scopeFetch: 'Web fetch and everything else',
      scopeFetchHint: 'Requests that match no other rule (the fetch tool reaches arbitrary sites, so it is the fallback).',
      scopeShell: 'Child processes (env vars)',
      scopeShellHint: 'Injects HTTP(S)_PROXY + NO_PROXY into the bash tool, stdio MCP servers, node/npm/curl.',
    }

    const SCOPE_TEXT = {
      llm: ['scopeLlm', 'scopeLlmHint'],
      websearch: ['scopeSearch', 'scopeSearchHint'],
      mcp: ['scopeMcp', 'scopeMcpHint'],
      market: ['scopeMarket', 'scopeMarketHint'],
      webfetch: ['scopeFetch', 'scopeFetchHint'],
      shell: ['scopeShell', 'scopeShellHint'],
    }

    const CSS = `
.np-page{display:flex;flex-direction:column;gap:16px;padding:0 0 32px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;}
.np-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;}
.np-head-main{flex:1;min-width:0;}
.np-title{margin:0;font-size:17px;font-weight:600;}
.np-subtitle{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12.5px;}
.np-actions{display:flex;align-items:center;gap:8px;flex:none;}
.np-btn{border:0.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;padding:5px 12px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;}
.np-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}
.np-btn:disabled{opacity:.5;cursor:default;}
.np-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);}
.np-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}
.np-card{border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));padding:16px 18px;display:flex;flex-direction:column;gap:14px;}
.np-card-title{margin:0;font-size:13.5px;font-weight:600;}
.np-card-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;}
.np-row{display:flex;align-items:flex-start;gap:12px;}
.np-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;}
.np-row-label{font-weight:500;}
.np-row-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;}
.np-input,.np-textarea{width:100%;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;padding:6px 10px;outline:none;}
.np-input:focus-visible,.np-textarea:focus-visible{border-color:var(--dsw-alias-state-business-primary);}
.np-textarea{resize:vertical;font-family:inherit;line-height:1.5;}
.np-mono{font-family:var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,monospace);}
.np-switch{flex:none;position:relative;width:34px;height:20px;border-radius:999px;border:0.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);cursor:pointer;padding:0;margin-top:1px;}
.np-switch[data-on="true"]{background:var(--dsw-alias-state-business-primary);border-color:transparent;}
.np-switch::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground);transition:transform var(--ds-transition-duration-fast,.1s) ease;}
.np-switch[data-on="true"]::after{transform:translateX(14px);}
.np-switch:disabled{opacity:.5;cursor:default;}
.np-scope{display:grid;grid-template-columns:1fr auto;gap:10px 16px;align-items:start;padding:12px 0;border-top:0.5px solid var(--dsw-alias-border-l1);}
.np-scope:first-of-type{border-top:none;padding-top:0;}
.np-scope-head{display:flex;align-items:flex-start;gap:10px;}
.np-scope-name{font-weight:500;}
.np-scope-tag{font-size:11px;color:var(--dsw-alias-label-tertiary);border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 6px;margin-left:6px;vertical-align:1px;}
.np-scope-hosts{grid-column:1 / -1;}
.np-pill{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;border-radius:999px;padding:2px 9px;border:0.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);}
.np-pill[data-tone="on"]{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}
.np-pill[data-tone="error"]{color:var(--dsw-alias-state-error-primary);border-color:currentColor;}
.np-status{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:var(--dsw-alias-label-secondary);}
.np-status b{font-weight:500;color:var(--dsw-alias-label-primary);}
.np-dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;font-size:12px;}
.np-dt{color:var(--dsw-alias-label-tertiary);white-space:nowrap;}
.np-dd{margin:0;color:var(--dsw-alias-label-primary);word-break:break-word;}
.np-note{font-size:12px;color:var(--dsw-alias-state-warn-primary);}
.np-error{font-size:12px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;}
.np-ok{font-size:12px;color:var(--dsw-alias-state-success-primary);}
.np-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.np-file{display:none;}
.np-testbox{display:flex;gap:8px;}
.np-testbox .np-input{flex:1;}
`

    function ensureStyle() {
      const existing = document.getElementById('dsh-network-proxy-style')
      if (existing) return () => {}
      const el = document.createElement('style')
      el.id = 'dsh-network-proxy-style'
      el.textContent = CSS
      document.head.appendChild(el)
      return () => el.remove()
    }

    /** 只处理本页用得到的数据形状：普通对象 / 数组 / 标量。 */
    function isPlainObject(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    function deepEqual(a, b) {
      if (a === b) return true
      if (typeof a !== typeof b) return false
      return JSON.stringify(a) === JSON.stringify(b)
    }

    /** 不可变地按路径写值（草稿编辑用）。 */
    function setPath(node, path, value) {
      if (path.length === 0) return value
      const [head, ...rest] = path
      if (Array.isArray(node)) {
        const copy = node.slice()
        copy[Number(head)] = setPath(copy[Number(head)], rest, value)
        return copy
      }
      const base = isPlainObject(node) ? node : {}
      return { ...base, [head]: setPath(base[head], rest, value) }
    }

    /** 草稿与已保存值的差异 → 设置页接受的 path 操作序列。 */
    function diffOps(base, draft, path = [], ops = []) {
      if (isPlainObject(base) && isPlainObject(draft)) {
        for (const key of Object.keys(draft)) diffOps(base[key], draft[key], [...path, key], ops)
        for (const key of Object.keys(base)) {
          if (!Object.prototype.hasOwnProperty.call(draft, key)) ops.push({ op: 'unset', path: [...path, key] })
        }
        return ops
      }
      if (!deepEqual(base, draft)) ops.push({ op: 'set', path, value: draft })
      return ops
    }

    function linesToArray(text) {
      return String(text ?? '')
        .split(/[\n,]+/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }

    function arrayToLines(value) {
      return Array.isArray(value) ? value.join('\n') : ''
    }

    /** 只在明显不完整时提示；真正的解析在宿主，页面不自建第二套规则。 */
    function looksLikeProxyUrl(value) {
      const text = String(value ?? '').trim()
      if (!text) return true
      if (/^(https?|socks[45]h?):\/\//i.test(text)) return /.+/.test(text.slice(text.indexOf('://') + 3))
      return /^[^\s/@]+:?.*@?[\w.\-[\]:]+:\d+\/?$/ .test(text) || /[\w.\-[\]:]+:\d+$/.test(text)
    }

    function Switch(props) {
      return h('button', {
        type: 'button',
        className: 'np-switch',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label,
        'data-on': props.checked ? 'true' : 'false',
        disabled: props.disabled,
        onClick: () => { if (!props.disabled) props.onChange(!props.checked) },
      })
    }

    function Row(props) {
      return h('div', { className: 'np-row' },
        h('div', { className: 'np-row-main' },
          h('span', { className: 'np-row-label' }, props.label),
          props.hint ? h('span', { className: 'np-row-hint' }, props.hint) : null,
          props.children),
        props.control ?? null)
    }

    function ProxySettings(props) {
      // 表单与文案都是宿主经 slot 传进来的。**任何一个缺失都只降级、不抛**：slot 组件一抛
      // 异常，渲染器就把整块内容吞掉——用户看到的就是「一片空白」，而且日志在浏览器控制台里，
      // 现场根本拿不到。所以这里所有外部输入先过一遍形状检查。
      const form = props.form
      const translate = typeof props.t === 'function'
        ? props.t
        : typeof props.translate === 'function' ? props.translate : null
      const t = translate ?? ((key) => key)
      const usableForm = Boolean(form) && typeof form.subscribe === 'function' && typeof form.getSnapshot === 'function'

      const [draft, setDraft] = React.useState(null)
      const [syncedRevision, setSyncedRevision] = React.useState(-1)
      const [saveState, setSaveState] = React.useState('idle')
      const [diag, setDiag] = React.useState(null)
      const [diagError, setDiagError] = React.useState('')
      const [diagLoading, setDiagLoading] = React.useState(false)
      const [testUrl, setTestUrl] = React.useState('https://api.deepseek.com')
      const [testResult, setTestResult] = React.useState(null)
      const [testBusy, setTestBusy] = React.useState(false)
      const [waited, setWaited] = React.useState(false)

      // hooks 顺序必须恒定：即便没有表单也照常调用，只把订阅读成空实现。
      // **必须包一层再交给 useSyncExternalStore**：ConfigForm 是类实例，`form.subscribe`
      // 里的 `this.store` 依赖调用时的 this；把方法裸传出去会被 React 直接调用，
      // this 变成 undefined → 组件抛错 → 渲染器吞掉整块 → 页面一片空白。
      const subscribe = React.useCallback((listener) => (usableForm ? form.subscribe(listener) : () => {}), [form])
      const getSnapshot = React.useCallback(() => (usableForm ? form.getSnapshot() : EMPTY_SNAPSHOT), [form])
      const snap = React.useSyncExternalStore(subscribe, getSnapshot)

      // Host 的 revision 变了（自己保存后，或别的窗口改了）就丢掉本地草稿，以 Host 为准
      React.useEffect(() => {
        if (snap.status === 'ready' && snap.revision !== syncedRevision) {
          setDraft(null)
          setSyncedRevision(snap.revision)
          setSaveState('idle')
        }
      }, [snap.status, snap.revision])

      // 镜像迟迟不来时给一句人话，而不是让用户盯着「读取中…」以为页面坏了
      React.useEffect(() => {
        if (snap.status === 'ready') return undefined
        const timer = setTimeout(() => setWaited(true), 2500)
        return () => clearTimeout(timer)
      }, [snap.status])

      const loadDiag = React.useCallback(async () => {
        setDiagLoading(true)
        try {
          const response = await fetch(`${API}/state`, { headers: { accept: 'application/json' } })
          const payload = await response.json()
          setDiag(payload)
          setDiagError('')
        } catch (error) {
          setDiag(null)
          setDiagError(`诊断端点不可用：${error?.message ?? error}`)
        } finally {
          setDiagLoading(false)
        }
      }, [])

      React.useEffect(() => { void loadDiag() }, [loadDiag])

      // draft === null 表示「没有本地改动，跟着 Host 走」；有改动时 draft 才是权威值。
      const hostValue = isPlainObject(snap.value) ? snap.value : null
      const value = isPlainObject(draft) ? draft : hostValue
      const dirty = isPlainObject(draft) && hostValue !== null && !deepEqual(hostValue, draft)
      const disabled = snap.writable === false || saveState === 'saving' || value === null
      const edit = (path, next) => {
        setDraft((current) => setPath(isPlainObject(current) ? current : hostValue ?? {}, path, next))
        setSaveState('idle')
      }
      const scopeValue = (id) => (isPlainObject(value) && isPlainObject(value[id]) ? value[id] : {})

      const save = async () => {
        if (!usableForm || value === null) return
        const ops = diffOps(hostValue ?? {}, value, [])
        if (ops.length === 0) { setSaveState('idle'); return }
        setSaveState('saving')
        let accepted = false
        try {
          accepted = await form.mutate(ops)
        } catch {
          accepted = false
        }
        setSaveState(accepted ? 'saved' : 'error')
        if (accepted) {
          setDraft(null)
          void loadDiag()
        }
      }

      const runTest = async () => {
        const url = String(testUrl ?? '').trim()
        if (!url) return
        setTestBusy(true)
        setTestResult(null)
        try {
          const response = await fetch(`${API}/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url }),
          })
          setTestResult(await response.json())
        } catch (error) {
          setTestResult({ ok: false, error: `${error?.message ?? error}` })
        } finally {
          setTestBusy(false)
        }
      }

      const statusPill = (() => {
        if (!diag) return null
        if (diag.applyError) return h('span', { className: 'np-pill', 'data-tone': 'error' }, t('statusError'))
        if (!diag.policy?.enabled) return h('span', { className: 'np-pill' }, t('statusOff'))
        return h('span', { className: 'np-pill', 'data-tone': 'on' }, t('statusOn'))
      })()

      const saveButtonLabel = saveState === 'saving' ? t('saving') : t('save')

      // 页头在任何状态下都渲染：即使表单没来，用户也能看到标题和一句诊断，
      // 而不是一片空白。
      const header = h('div', { className: 'np-head' },
        h('div', { className: 'np-head-main' },
          h('h2', { className: 'np-title' }, t('title')),
          h('p', { className: 'np-subtitle' }, t('subtitle'))),
        h('div', { className: 'np-actions' },
          statusPill,
          dirty ? h('span', { className: 'np-row-hint' }, t('dirty')) : null,
          h('button', {
            type: 'button', className: 'np-btn', disabled: !dirty || disabled,
            onClick: () => { setDraft(null); setSaveState('idle') },
          }, t('discard')),
          h('button', {
            type: 'button', className: 'np-btn np-btn-primary', disabled: !dirty || disabled, onClick: save,
          }, saveButtonLabel)))

      if (value === null) {
        // 表单没到 / 形状不对：把「为什么」和「还能做什么」摆出来。
        const reason = !usableForm
          ? t('unavailable')
          : snap.status === 'unavailable'
            ? t('unavailable')
            : t('loading')
        return h('div', { className: 'np-page' },
          header,
          h('section', { className: 'np-card' },
            h('h3', { className: 'np-card-title' }, t('diagnostics')),
            h('p', { className: 'np-card-hint' }, reason),
            waited ? h('p', { className: 'np-note' }, t('loadingSlow')) : null,
            diag?.applyError ? h('p', { className: 'np-error' }, diag.applyError) : null,
            diag?.undici?.ok
              ? h('p', { className: 'np-card-hint' }, `undici ${diag.undici.version || ''}（${diag.undici.source || '-'}）`)
              : null,
            diagError ? h('p', { className: 'np-error' }, diagError) : null,
            h('div', { className: 'np-inline' },
              h('button', { type: 'button', className: 'np-btn', onClick: () => void loadDiag() },
                diagLoading ? t('loading') : t('refresh')))))
      }

      return h('div', { className: 'np-page' },
        header,

        saveState === 'saved' ? h('div', { className: 'np-ok' }, t('saved')) : null,
        saveState === 'error' ? h('div', { className: 'np-error' }, t('saveFailed')) : null,

        // ── 开关 + 代理地址
        h('section', { className: 'np-card' },
          h(Row, {
            label: t('enable'),
            hint: t('enableHint'),
            control: h(Switch, {
              checked: value.enabled === true,
              disabled,
              label: t('enable'),
              onChange: (next) => edit(['enabled'], next),
            }),
          }),
          h('label', { className: 'np-row-main' },
            h('span', { className: 'np-row-label' }, t('endpoint')),
            h('input', {
              className: 'np-input np-mono',
              type: 'text',
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('endpointPlaceholder'),
              value: String(value.proxyUrl ?? ''),
              disabled,
              onChange: (event) => edit(['proxyUrl'], event.target.value),
            }),
            h('span', { className: 'np-row-hint' }, t('endpointHint')),
            value.proxyUrl && !looksLikeProxyUrl(value.proxyUrl)
              ? h('span', { className: 'np-note' }, t('endpointBad'))
              : null)),

        // ── 分流规则
        h('section', { className: 'np-card' },
          h('div', null,
            h('h3', { className: 'np-card-title' }, t('rules')),
            h('p', { className: 'np-card-hint' }, t('rulesHint'))),
          SCOPES.map((scope) => {
            const [labelKey, hintKey] = SCOPE_TEXT[scope.id]
            const current = scopeValue(scope.id)
            const isEnv = scope.kind === 'env'
            return h('div', { className: 'np-scope', key: scope.id },
              h('div', { className: 'np-scope-head' },
                h(Switch, {
                  checked: current.on === true,
                  disabled,
                  label: t(labelKey),
                  onChange: (next) => edit([scope.id, 'on'], next),
                }),
                h('div', null,
                  h('span', { className: 'np-scope-name' }, t(labelKey)),
                  h('span', { className: 'np-scope-tag' }, isEnv ? t('envScope') : (current.on ? t('proxyRule') : t('directRule'))),
                  h('div', { className: 'np-row-hint' }, t(hintKey)))),
              h('div', { className: 'np-row-hint', style: { textAlign: 'right' } },
                isEnv ? t('childEnv') : (scope.kind === 'catch-all' ? t('directRule') : t('hostList'))),
              scope.kind === 'host'
                ? h('label', { className: 'np-scope-hosts np-row-main' },
                    h('textarea', {
                      className: 'np-textarea np-mono',
                      rows: Math.min(6, Math.max(2, (current.hosts ?? []).length)),
                      spellCheck: false,
                      value: arrayToLines(current.hosts),
                      disabled,
                      onChange: (event) => edit([scope.id, 'hosts'], linesToArray(event.target.value)),
                    }))
                : null)
          })),

        // ── 例外 / 证书
        h('section', { className: 'np-card' },
          h('h3', { className: 'np-card-title' }, t('bypass')),
          h('label', { className: 'np-row-main' },
            h('textarea', {
              className: 'np-textarea np-mono',
              rows: Math.min(8, Math.max(3, (value.noProxy ?? []).length + 1)),
              spellCheck: false,
              value: arrayToLines(value.noProxy),
              disabled,
              onChange: (event) => edit(['noProxy'], linesToArray(event.target.value)),
            }),
            h('span', { className: 'np-row-hint' }, t('bypassHint'))),
          h('div', { className: 'np-row', style: { marginTop: '4px' } },
            h('div', { className: 'np-row-main' },
              h('span', { className: 'np-row-label' }, t('auto')),
              h('span', { className: 'np-row-hint' }, t('autoHint'))),
            h(Switch, {
              checked: value.autoEndpoints !== false,
              disabled,
              label: t('auto'),
              onChange: (next) => edit(['autoEndpoints'], next),
            }))),

        h('section', { className: 'np-card' },
          h('div', null,
            h('h3', { className: 'np-card-title' }, t('cert')),
            h('p', { className: 'np-card-hint' }, t('caHint'))),
          h('label', { className: 'np-row-main' },
            h('span', { className: 'np-row-label' }, t('ca')),
            h('textarea', {
              className: 'np-textarea np-mono',
              rows: 4,
              spellCheck: false,
              placeholder: '-----BEGIN CERTIFICATE-----',
              value: String(value.caPem ?? ''),
              disabled,
              onChange: (event) => edit(['caPem'], event.target.value),
            }),
            h('div', { className: 'np-inline' },
              h('label', { className: 'np-btn' },
                t('caImport'),
                h('input', {
                  className: 'np-file',
                  type: 'file',
                  accept: '.pem,.crt,.cer,.txt',
                  onChange: (event) => {
                    const file = event.target.files && event.target.files[0]
                    if (!file) return
                    const reader = new FileReader()
                    reader.onload = () => { edit(['caPem'], String(reader.result ?? '').trim()) }
                    reader.readAsText(file)
                    event.target.value = ''
                  },
                })),
              value.caPem
                ? h('button', { type: 'button', className: 'np-btn', disabled, onClick: () => edit(['caPem'], '') }, t('caClear'))
                : null,
              value.caPem ? h('span', { className: 'np-ok' }, t('caLoaded')) : null)),
          h(Row, {
            label: t('insecure'),
            hint: t('insecureHint'),
            control: h(Switch, {
              checked: value.insecureTls === true,
              disabled,
              label: t('insecure'),
              onChange: (next) => edit(['insecureTls'], next),
            }),
          })),

        // ── 诊断
        h('section', { className: 'np-card' },
          h('div', { className: 'np-inline', style: { justifyContent: 'space-between' } },
            h('div', null,
              h('h3', { className: 'np-card-title' }, t('diagnostics')),
              h('p', { className: 'np-card-hint' }, t('diagHint'))),
            h('button', { type: 'button', className: 'np-btn', onClick: () => void loadDiag() },
              diagLoading ? t('loading') : t('refresh'))),

          diagError ? h('div', { className: 'np-error' }, diagError) : null,
          diag
            ? h('div', { className: 'np-dl' },
                h('span', { className: 'np-dt' }, t('engine')),
                h('span', { className: 'np-dd' },
                  diag.undici?.installed
                    ? `undici ${diag.undici.version || ''}（${diag.undici.source || '-'}）`
                    : (diag.undici?.ok ? t('statusOff') : t('noEngine'))),
                h('span', { className: 'np-dt' }, t('endpoint')),
                h('span', { className: 'np-dd np-mono' },
                  diag.policy?.proxy?.endpoint ?? '—'),
                h('span', { className: 'np-dt' }, t('appliedAt')),
                h('span', { className: 'np-dd' }, diag.appliedAt || '—'),
                h('span', { className: 'np-dt' }, t('childEnv')),
                h('span', { className: 'np-dd' },
                  diag.undici?.childEnv ? t('childEnvOn') : t('childEnvOff')),
                diag.autoHosts && Object.values(diag.autoHosts).some((list) => list.length)
                  ? h('span', { className: 'np-dt' }, t('autoHosts'))
                  : null,
                diag.autoHosts && Object.values(diag.autoHosts).some((list) => list.length)
                  ? h('span', { className: 'np-dd np-mono' }, Object.entries(diag.autoHosts)
                      .filter(([, list]) => list.length)
                      .map(([id, list]) => `${id}: ${list.join(', ')}`)
                      .join(' · '))
                  : null,
                diag.applyError ? h('span', { className: 'np-dt' }, t('statusError')) : null,
                diag.applyError ? h('span', { className: 'np-dd np-error' }, diag.applyError) : null,
                diag.hostEnvProxy ? h('span', { className: 'np-dt' }, t('notes')) : null,
                diag.hostEnvProxy ? h('span', { className: 'np-dd np-note' }, t('hostEnvNote')) : null,
                Array.isArray(diag.notes) && diag.notes.length
                  ? h('span', { className: 'np-dt' }, t('notes'))
                  : null,
                Array.isArray(diag.notes) && diag.notes.length
                  ? h('span', { className: 'np-dd np-note' }, diag.notes.join('；'))
                  : null)
            : null,

          h('div', { className: 'np-testbox' },
            h('input', {
              className: 'np-input np-mono',
              type: 'text',
              spellCheck: false,
              placeholder: t('testPlaceholder'),
              value: testUrl,
              onChange: (event) => setTestUrl(event.target.value),
            }),
            h('button', {
              type: 'button', className: 'np-btn', disabled: testBusy, onClick: () => void runTest(),
            }, testBusy ? t('testing') : t('test'))),
          testResult
            ? h('div', { className: testResult.ok ? 'np-ok' : 'np-error' },
                testResult.ok
                  ? `HTTP ${testResult.status} · ${testResult.elapsedMs}ms · ${testResult.proxied ? t('proxyRule') : t('directRule')} · ${testResult.scope}`
                  : `${testResult.error ?? 'failed'}${testResult.scope ? ` · ${testResult.proxied ? t('proxyRule') : t('directRule')} · ${testResult.scope}` : ''}`)
            : null))
    }

    function SectionIcon(props) {
      const size = props.size || 16
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('circle', { cx: 12, cy: 12, r: 9 }),
      h('path', { d: 'M3.2 9.5h17.6M3.2 14.5h17.6' }),
      h('path', { d: 'M12 3c2.6 2.6 4 5.7 4 9s-1.4 6.4-4 9c-2.6-2.6-4-5.7-4-9s1.4-6.4 4-9z' }))
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'network-proxy: dictionaries')
      ctx.effect(() => ensureStyle(), 'network-proxy: styles')

      // 设置页导航图标（与 section 同 id 才渲染）
      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'network-proxy',
      }, SectionIcon)), 'network-proxy: nav icon')

      // 宿主真的 serve 了这个命名空间（插件已激活、Config 有 volatile 字段）才挂页面，
      // 否则用户会看到一个永远「不可用」的空页面。
      const form = ctx.configForms.get(NS)
      ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'network-proxy',
        order: 45,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ form, translate: t }),
      }, ProxySettings))), 'network-proxy: settings section')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
