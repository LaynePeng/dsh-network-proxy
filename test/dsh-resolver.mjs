/**
 * 让测试进程能像宿主一样解析 @deepseek-ai/* 与 undici。
 *
 * 宿主里这套路由由 profile-resolution-bootstrap 按「插件 package.json 的
 * peerDependencies」完成；测试进程没有那一层，所以这里用 Node 的模块钩子做同样的事：
 * 把裸包名映射到 DSH 安装目录里的实体。**只用于测试**，插件代码本身不依赖它。
 *
 * 注意：路径必须在注册钩子**之前**算好并缓存。在 resolve 钩子里再调 require.resolve
 * 会再次进入钩子，形成无限递归（表现为测试进程挂住、一行输出都没有）。
 */

import { registerHooks, createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) throw new Error('测试需要 DSH_INSTALL_DIR（在 dsh 的会话里它总是可用）')
const resolver = createRequire(join(installDir, 'package.json'))

/** 预先把要映射的包解析成绝对 URL（此时钩子还没注册，不会递归）。 */
const targets = new Map()
for (const name of ['@deepseek-ai/schemastery', '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', 'undici']) {
  try {
    targets.set(name, pathToFileURL(resolver.resolve(name)).href)
  } catch {
    /* 宿主没提供的包就不映射，让用例按真实错误失败 */
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = targets.get(specifier)
    if (target !== undefined) return { url: target, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
