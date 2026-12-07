# dsh-network-proxy

给 DeepSeek Harness（DSH）出网做**按服务分流**的插件：LLM 模型调用、联网搜索、MCP 服务器、
插件市场/包下载、网页抓取、命令行子进程，各自选「走代理」还是「直连」。

DSH 自带的 `@deepseek-ai/dsh-http-proxy` 是库不是插件：启动器从环境变量读一次策略，
全进程一刀切。想「模型直连、抓网页走代理」「公司 MITM 根证书只给代理链路用」，
就得换成本插件。

## 装了什么

- **设置页**：设置 → 网络代理（`settings.section`，id 与这里的 Loader entry 同名）。
- **工具** `netproxy`：`status` 看当前策略与每个出网面的走向、`test` 真发一个请求验证
  到达与路由、`reload` 按当前配置重装（配置本来就会自动生效，这个用于排查）。
- **诊断端点**：`/api/dsh-network-proxy/{state,test,reload}`，设置页的「状态/测一测」
  用的就是它们，与工具同一套实现。

## 分流口径（唯一事实源：`lib/policy.js`）

```
本机地址（localhost / 127.0.0.0/8 / ::1 / 0.0.0.0）  → 永远直连
命中例外表（noProxy）                                 → 直连
命中 llm / websearch / mcp / market 的域名规则         → 按该面的开关
其余                                                  → webfetch 兜底（按开关）
命令行子进程                                          → 不在链上，走环境变量注入
```

DSH 只有一个进程级 undici dispatcher，所以「哪个服务发起的」拿不到——按**目标主机**
归类是能做到「细化选择」的唯一稳妥办法。各面的默认域名见 `lib/policy.js` 的 `SCOPES`，
页面里可逐条改。

自建网关/中转站（vLLM、方舟、各类 one-api）不用手填：`自动识别已配置的端点` 会扫 profile
里已配置的 `baseURL`、MCP 的 `url`，把域名并进对应规则（只影响归类，不写回配置）。

## 代理地址写法

```
http://user:pass@10.0.0.8:8080      ← 标准写法（推荐）
https://user:pass@proxy.corp:8443
socks5://user:pass@127.0.0.1:1080   ← undici 自带 SOCKS5 支持
user:pass@http://proxy.corp:3128    ← 凭据在前、协议在后
proxy.corp:3128                     ← 无协议按 http
```

密码里的 `#` `@` `:` 等字符可以直接写，保存时按 URL 规范 percent-encode（幂等，
不会二次编码）。socks4 不受支持：界面上会提示「该协议将直连」，而不是静默假装成功。

## 自定义 CA（企业 MITM 代理）

把根证书 PEM 粘进设置页，或点「从文件导入」选 `.pem/.crt`。它的两条去向：

1. **本进程**：undici `ProxyAgent` 的 `requestTls.ca`——即 CONNECT 隧道之后与目标站点
   握手时信任这张证书（代理要 MITM 就靠这一层）。
2. **子进程**：落到 `~/.dsh/network-proxy/ca.pem`，通过 `NODE_EXTRA_CA_CERTS` 给
   bash 工具、stdio MCP、node/npm 这些子进程。

证书先校验再落盘：`NODE_EXTRA_CA_CERTS` 指向非法内容会让 Node 子进程**启动失败**，
那会把 bash 工具一起弄坏，所以校验失败时只是不使用这张证书，并在页面/工具里说明原因。

「跳过 TLS 校验」是给「代理自己就是 MITM 又导不出证书」的临时手段，默认关闭。

## 边界与已知限制

- **只覆盖走 Node `fetch` 的出网面**（LLM、联网搜索、webfetch、HTTP MCP、市场索引）。
  遥测走 `node:http`，不在覆盖范围内（DSH 自己的代理包也把它排除在外）。
- **子进程那一路可能被启动环境覆盖**：如果启动 DSH 前就设了 `HTTPS_PROXY`，DSH 的
  `proxyEnvironmentForChild()` 会用启动器解析的值覆盖本插件注入的值。设置页诊断区会
  明确提示 `启动环境里已存在代理变量`。
- **工作线程 / 模型自写脚本**（workflow、ptc-runtime）有各自的 `globalThis`，不受本插件
  影响；这是有意的：代理 URL 里可能有密码，不该交给模型生成的代码。
- **配置存在 profile 的 `cordis.patch.yml`**（明文，含代理凭据）。介意的话把密码放到
  启动环境或凭据管理里，本插件的地址栏留空即可（总开关关闭时它完全不干预）。
- 设置页需要 `dsh-settings` 提供 `configForms`；`/api/*` 路由依赖 `webServer` 服务。
  两者缺失时插件只会少一个页面/端点，工具与分流照常工作。

## 开发

```sh
node --test test/policy.test.mjs test/client.test.mjs

# 端到端（真起本地代理 + 真 TLS 握手；必须用 DSH 自带的 Electron/Node 才能读 asar 里的 undici）
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/engine.e2e.mjs

# 宿主装配（假 Cordis 上下文把 index.js 跑一遍；靠 test/dsh-resolver.mjs 路由 @deepseek-ai/*）
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  --import ./test/dsh-resolver.mjs --test test/host-harness.test.mjs
```

结构：

| 文件 | 职责 |
| --- | --- |
| `index.js` | 插件入口：Config（volatile 字段＝设置页表单）、装配、volatile 重装、工具与端点 |
| `lib/policy.js` | 纯函数：地址归一化、例外表、出网面归类（宿主与页面共用口径） |
| `lib/engine.js` | undici 解析与安装、子进程环境变量、CA 落盘与校验 |
| `client.js` | 设置页（手写模块工厂，不依赖构建工具） |
| `test/` | 单测 + 端到端 + 宿主装配测试 |

`@deepseek-ai/schemastery` 与 `undici` 是 **peerDependency**：DSH 的 linked-plugin
解析器会把这类裸包路由到宿主安装目录，所以本包不打包它们，也不写死路径。

## License

Apache-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

NOTICE 里写清了两处来源：出网面划分、代理地址归一化（含凭据编码的幂等性）、子进程
环境变量注入的口径与用例来自 [lite-work](https://github.com/LaynePeng/lite-work) 的
`litework/core/proxy.py`；「装一个进程级 undici dispatcher、在 per-origin factory 里
分流」这套机制沿用 `@deepseek-ai/dsh-http-proxy`（MIT）的思路（未拷贝代码）。
