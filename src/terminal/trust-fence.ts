/*
 * @Description: 浏览器信任围栏 —— 与宿主 /api 网关行为一致的 DNS 重绑定 / 跨站防护
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/terminal/trust-fence.ts
 *
 * 逻辑与 dsh-better-sidebar 的 src/trust-fence.ts 相同，后者注明其源自
 * @deepseek-ai/dsh-client-connection（src/api-request-trust.ts + loopback-hostname.ts，
 * BSD-3-Clause）。宿主包未导出这些辅助函数，插件不应依赖其内部实现，故在此复刻。
 *
 * 注意：这是 DNS 重绑定 / 跨站防护，不是身份认证。DSH 的安全模型是
 * 「只有本机回环或显式信任的主机能访问服务端」，终端 socket 必须处在同一道围栏之后 ——
 * 一个没有围栏的终端 WebSocket 等于把远端 shell 交给任何能访问该端口的人。
 */
import { isIP } from 'node:net'

interface TrustRequest {
  headers: Record<string, string | string[] | undefined>
}

function header(headers: TrustRequest['headers'], name: string): string | undefined {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

function parseAuthority(authority: string): URL | undefined {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

/** 主机名是否指向本机回环。 */
export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

function canonicalAuthority(entry: string, entryUrl: URL): string {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[]): boolean {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/**
 * 宿主 webServer 绑定地址 → 可并入信任列表的「不带端口」条目；不是具体 IP 字面量时返回 undefined。
 *
 * 为什么要放行绑定地址：DSH 0.3.0 的宿主围栏（dsh-client-connection 的 api-request-trust.ts，
 * isBindAddressAuthority）在回环与 trustedHosts 之外还放行「监听器自己的绑定 IP」，按主机名比较、忽略端口与 %zone。
 * DSH 绑在局域网 IP、又没配 trustedHosts 时，宿主页面能打开，插件自己的路由却按旧规则 403 —— 这里与宿主对齐。
 * 安全上不扩大暴露面：IP 字面量不是 DNS 重绑定的攻击目标（恶意页面只能让浏览器带上它自己的域名作 Host），
 * 而且绑定地址本来就是部署方选定、对外提供服务的地址；Origin / 跨站检查照常生效。
 * 条目不带端口 = 匹配该主机名的任意端口，与宿主「忽略端口」一致。
 * 只认具体 IP 字面量（与宿主 webServer 的配置约束一致）：主机名可能被解析到别处，通配地址（0.0.0.0 / ::）不是可拨的来源，都不放行。
 */
export function bindHostEntry(bindHost: unknown): string | undefined {
  if (typeof bindHost !== 'string') return undefined
  const zoneAt = bindHost.indexOf('%')
  const address = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  const family = isIP(address)
  if (family === 0) return undefined
  const entry = family === 6 ? `[${address}]` : address
  const parsed = parseAuthority(entry)
  if (parsed === undefined) return undefined
  if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]' || parsed.hostname === '[::ffff:0:0]') return undefined
  return parsed.hostname
}

/**
 * 判断一个请求能否进入插件路由。
 * @param trustedHosts 本部署服务的非回环地址（宿主信任列表 + webServer 绑定地址，见 index.ts 的 fenceHostsOf，每次请求现读）。
 */
export function isTrustedRequest(request: TrustRequest, trustedHosts: readonly string[]): boolean {
  const host = header(request.headers, 'host')
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  // 浏览器带了 Origin 就必须与 Host 同一主机名。比较 hostname 而非 host：
  // 部分 Chromium 版本对非默认端口的回环页面序列化 Origin 时不带端口；桌面版页面与宿主服务也可能端口不同。
  // 回环名视为同一族（localhost / 127.x / [::1]）：桌面版页面可能用 localhost、宿主服务地址用 127.0.0.1，
  // 两者都只能来自本机，放行不扩大暴露面（原本 127.0.0.1 任意端口的页面就能通过）。
  // 字面量 "null"（沙箱 iframe、file: 页面）是不透明来源，拒绝。
  const origin = header(request.headers, 'origin')
  let originHost: string | undefined
  if (origin !== undefined) {
    try {
      originHost = new URL(origin).hostname
    } catch {
      return false
    }
    if (originHost === '') return false
  }
  const loopbackPair = originHost !== undefined && isLoopbackHostname(originHost) && isLoopbackHostname(hostUrl.hostname)
  // localhost → 127.0.0.1 在浏览器看来是 cross-site；只对「双方都是回环」的情况放行。
  if (header(request.headers, 'sec-fetch-site') === 'cross-site' && !loopbackPair) return false
  if (originHost === undefined) return true
  return loopbackPair || originHost === hostUrl.hostname
}
