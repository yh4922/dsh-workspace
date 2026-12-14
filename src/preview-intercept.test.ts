/*
 * @Description: 预览请求截获测试 —— 模拟 DSH 0.3.0 webServer：webserver/request 先于宿主围栏与 cookie 鉴权
 * @Author: YangHeng
 * @Date: 2026-12-14 12:20:00
 * @FilePath: /dsh-workspace/src/preview-intercept.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { PreviewGrants, createPreviewHandler, previewUrl } from './preview-route.js'
import { createPreviewInterceptor, isPreviewRequest } from './preview-intercept.js'

const files: Record<string, string> = {
  '/home/ps/app/index.html': '<link rel="stylesheet" href="./style.css">',
  '/home/ps/app/style.css': 'body{color:red}'
}

/**
 * 假宿主（行为取自 dsh-host-webserver 0.3.0）：先走 webserver/request 瀑布，最内层才是路由匹配 + 鉴权。
 * 鉴权：跨站 / Origin: null → 403；没有宿主 cookie → 401；都过了才到命名路由。
 */
function fakeHost(listeners: ((req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>)[], hits: string[]) {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers.origin === 'null') {
      res.writeHead(403).end('forbidden')
      return
    }
    if (!String(req.headers.cookie ?? '').includes('dsh-auth-x=1')) {
      res.writeHead(401).end('unauthorized')
      return
    }
    hits.push(req.url ?? '')
    res.writeHead(200).end('route')
  }
  return (req: IncomingMessage, res: ServerResponse): void => {
    let i = 0
    const dispatch = (): Promise<void> => {
      const l = listeners[i++]
      return l === undefined ? handle(req, res) : l(req, res, dispatch)
    }
    void dispatch()
  }
}

describe('预览请求截获（DSH 0.3.0 webserver/request）', () => {
  let server: Server
  let port: number
  const grants = new PreviewGrants()
  let token: string
  const routeHits: string[] = []

  beforeAll(async () => {
    token = grants.grant('h1', '/home/ps/app')
    const handler = createPreviewHandler({
      grants,
      trustedHosts: () => ['192.168.3.112'],
      open: async (hostId, p) => {
        if (hostId !== 'h1' || files[p] === undefined) throw new Error('missing')
        const body = Buffer.from(files[p] as string)
        return { stream: Readable.from([body]), size: body.length }
      }
    })
    server = createServer(fakeHost([createPreviewInterceptor(handler)], routeHits))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => server.close())

  const get = (p: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      })
      req.on('error', reject)
      req.end()
    })

  /** 沙箱 iframe（不透明源）里发出的子资源请求：不带 cookie、跨站、Origin: null。 */
  const sandboxed = { 'Sec-Fetch-Site': 'cross-site', Origin: 'null' }

  it('有效令牌：无 cookie + 跨站 / Origin: null 也能取到页面与样式（宿主鉴权之前接管）', async () => {
    const page = await get(previewUrl(token, '/home/ps/app/index.html'), sandboxed)
    expect(page.status).toBe(200)
    expect(String(page.headers['content-security-policy'])).toContain('sandbox allow-scripts')
    const css = await get(previewUrl(token, '/home/ps/app/style.css'), sandboxed)
    expect(css.status).toBe(200)
    expect(css.body).toBe('body{color:red}')
    expect(routeHits).toEqual([])
  })

  it('经绑定地址 / 信任列表里的主机名访问也可取（Host 校验用同一张表）', async () => {
    expect((await get(previewUrl(token, '/home/ps/app/style.css'), { ...sandboxed, Host: '192.168.3.112:3326' })).status).toBe(200)
  })

  it('【安全】无效令牌 404、根目录之外 404、外部 Host（DNS 重绑定）403 —— 截获不放宽插件自己的校验', async () => {
    expect((await get(previewUrl('bogus', '/home/ps/app/index.html'), sandboxed)).status).toBe(404)
    expect((await get(`/dsh-workspace/preview/${token}/home/ps/app/../../../etc/passwd`, sandboxed)).status).toBe(404)
    expect((await get(previewUrl(token, '/home/ps/app/index.html'), { ...sandboxed, Host: 'evil.example' })).status).toBe(403)
    expect((await get(previewUrl(token, '/home/ps/app/index.html'), { Host: 'evil.example', Cookie: 'dsh-auth-x=1' })).status).toBe(403)
    expect(routeHits).toEqual([])
  })

  it('非预览路径不截获：照常走宿主鉴权（无 cookie 401、跨站 403、带 cookie 到达路由）', async () => {
    expect((await get('/dsh-workspace/assets/monaco.js')).status).toBe(401)
    expect((await get('/dsh-workspace/assets/monaco.js', sandboxed)).status).toBe(403)
    expect((await get('/dsh-workspace/previewx/a', { Cookie: 'dsh-auth-x=1' })).status).toBe(200)
    expect(routeHits).toEqual(['/dsh-workspace/previewx/a'])
  })

  it('前缀判断与宿主路由匹配一致', () => {
    expect(isPreviewRequest('/dsh-workspace/preview')).toBe(true)
    expect(isPreviewRequest('/dsh-workspace/preview/t/a.html?probe=1')).toBe(true)
    expect(isPreviewRequest('/dsh-workspace/previewx')).toBe(false)
    expect(isPreviewRequest('/api/dsh-workspace/preview/t/a')).toBe(false)
    // 点段折叠后再判断（宿主按折叠后的路径匹配路由）
    expect(isPreviewRequest('/dsh-workspace/preview/../assets/monaco.js')).toBe(false)
    expect(isPreviewRequest('/x/../dsh-workspace/preview/t/a')).toBe(true)
    expect(isPreviewRequest(undefined)).toBe(false)
  })
})
