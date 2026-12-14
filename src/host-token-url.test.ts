/*
 * @Description: 宿主登录地址来源测试 —— 兼容 DSH 0.2.x（connection.authenticatedUrl）与 0.3.0+（webserver/entry-url）
 * @Author: YangHeng
 * @Date: 2026-12-13 22:30:00
 * @FilePath: /dsh-workspace/src/host-token-url.test.ts
 */
import { describe, expect, it } from 'vitest'
import { hostTokenUrl } from './index.js'

type Entry = { label?: string; url: string; open?: boolean }
type Listener = (base: string, entries: Entry[]) => void

/** 模拟 cordis ctx：get 取服务，emit(thisArg, name, ...args) 同步派发给监听器。 */
function ctxWith(services: Record<string, unknown>, listeners: Listener[] = []) {
  const calls: unknown[] = []
  return {
    calls,
    get: (name: string) => services[name],
    emit(thisArg: unknown, name: string, base: string, entries: Entry[]) {
      calls.push({ thisArg, name })
      if (name === 'webserver/entry-url') for (const l of listeners) l(base, entries)
    }
  }
}

const BASE = 'http://127.0.0.1:3326/'

describe('hostTokenUrl', () => {
  it('0.2.x：优先 connection.authenticatedUrl', () => {
    const ctx = ctxWith({ connection: { authenticatedUrl: (b: string) => `${b}?token=old` }, webServer: {} })
    expect(hostTokenUrl(ctx, BASE)).toBe(`${BASE}?token=old`)
    expect(ctx.calls).toEqual([])
  })

  it('0.3.0+：经 webserver/entry-url 取同源同路径、带单个 token 的入口', () => {
    const webServer = { port: 3326 }
    const ctx = ctxWith({ connection: {}, webServer }, [
      (_b, entries) => entries.push({ label: 'other', url: 'http://10.0.0.2:3326/?token=x' }),
      (_b, entries) => entries.push({ label: 'dup', url: `${BASE}?token=a&token=b` }),
      (b, entries) => entries.push({ label: 'dsh web', url: `${b}?token=new`, open: true })
    ])
    expect(hostTokenUrl(ctx, BASE)).toBe(`${BASE}?token=new`)
    // 与宿主 dsh-web-app 一致：以 webServer 为 this 派发
    expect(ctx.calls).toEqual([{ thisArg: webServer, name: 'webserver/entry-url' }])
  })

  it('没有 token 入口 / 没有 webServer / 派发抛错：undefined', () => {
    expect(hostTokenUrl(ctxWith({ webServer: {} }, [(b, e) => e.push({ url: b })]), BASE)).toBeUndefined()
    expect(hostTokenUrl(ctxWith({}, [(b, e) => e.push({ url: `${b}?token=t` })]), BASE)).toBeUndefined()
    const boom = {
      get: (n: string) => (n === 'webServer' ? {} : undefined),
      emit() {
        throw new Error('listener failed')
      }
    }
    expect(hostTokenUrl(boom, BASE)).toBeUndefined()
  })

  it('0.3.0 emit 错误隔离：其它监听器抛错（AggregateError）时仍用已收集到的入口', () => {
    const ctx = {
      get: (n: string) => (n === 'webServer' ? {} : undefined),
      emit(_thisArg: unknown, _name: string, base: string, entries: Entry[]) {
        // 模拟 cordis：先跑完全部监听器（其中一个抛错），最后抛 AggregateError
        const errors: unknown[] = []
        for (const l of [
          () => {
            throw new Error('listener failed')
          },
          () => entries.push({ label: 'dsh web', url: `${base}?token=ok` })
        ]) {
          try {
            l()
          } catch (e) {
            errors.push(e)
          }
        }
        if (errors.length > 0) throw new AggregateError(errors)
      }
    }
    expect(hostTokenUrl(ctx, BASE)).toBe(`${BASE}?token=ok`)
  })
})
