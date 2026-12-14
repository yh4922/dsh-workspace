/*
 * @Description: 远程 HTML 预览请求截获 —— DSH 0.3.0 起在宿主鉴权之前接管 /dsh-workspace/preview
 * @Author: YangHeng
 * @Date: 2026-12-14 12:10:00
 * @FilePath: /dsh-workspace/src/preview-intercept.ts
 *
 * 为什么要截获：0.3.0 的 webServer 给每条命名路由先走宿主围栏与 webserver/authorize —— 路由默认 auth 'required'
 * 要求宿主登录 cookie；即便声明 'anonymous'，宿主围栏也对 `Sec-Fetch-Site: cross-site` 与 `Origin: null` 一律 403。
 * 预览页跑在沙箱 iframe（不透明源）里，它发出的 css / js / 图片请求恰好就是这两种，全被宿主拒掉，页面没有样式。
 * 宿主在路由匹配与鉴权之前派发 waterfall 事件 webserver/request(req, res, next)（dsh-host-webserver 的
 * listener → ctx.waterfall），这里只认预览前缀，直接交给预览处理函数，其余请求原样 next() 交回宿主。
 *
 * 安全边界（与 0.2.x 完全相同，见 preview-route.ts 文件头）：
 * - 唯一凭证是路径里的预览令牌：由已认证的远程调用签发、只绑定一台主机 + 一个工作区根目录，外部网页猜不到；
 * - 处理函数仍校验 Host（回环 / 信任列表 / 绑定地址，防 DNS 重绑定），并把路径限制在令牌的根目录内；
 * - 所有响应带 CSP sandbox（信任令牌除外），页面碰不到 DSH 界面与接口。
 * 被截获的只有预览前缀；宿主 cookie 鉴权对插件其它路由与宿主 /api 照常生效。
 *
 * 0.2.x 宿主没有该事件：监听器永远不会被调用，请求照旧走 register 的预览路由；
 * 0.3.0 上监听器接管后不调用 next()，请求到不了路由 —— 同一请求只会被处理一次。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PREVIEW_PREFIX } from './preview-route.js'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/**
 * 请求是否落在预览前缀下。取路径的方式与宿主路由匹配一致（new URL(req.url, 'http://x').pathname，
 * 点段已折叠），前缀规则同宿主 prefix 路由：等于前缀或以「前缀/」开头。解析失败按不截获处理，交回宿主。
 */
export function isPreviewRequest(url: string | undefined): boolean {
  let pathname: string
  try {
    pathname = new URL(url ?? '/', 'http://x').pathname
  } catch {
    return false
  }
  return pathname === PREVIEW_PREFIX || pathname.startsWith(`${PREVIEW_PREFIX}/`)
}

/** 生成 webserver/request 监听器：预览请求交给 handler（自带令牌与 Host 校验），其余 next()。 */
export function createPreviewInterceptor(handler: Handler) {
  return (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>): Promise<void> =>
    isPreviewRequest(req.url) ? handler(req, res) : next()
}
