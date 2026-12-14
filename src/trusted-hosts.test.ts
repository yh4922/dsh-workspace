/*
 * @Description: 信任列表来源测试 —— 兼容 DSH 0.1.x（webRuntime）与 0.2.1+（connection）
 * @Author: YangHeng
 * @Date: 2026-10-19 11:55:00
 * @FilePath: /dsh-workspace/src/trusted-hosts.test.ts
 */
import { describe, expect, it } from 'vitest'
import { fenceHostsOf, trustedHostsOf } from './index.js'

const ctxWith = (services: Record<string, unknown>) => ({ get: (name: string) => services[name] })

describe('trustedHostsOf', () => {
  it('优先 webRuntime（旧内核），其次 connection（0.2.1+）', () => {
    expect(trustedHostsOf(ctxWith({ webRuntime: { trustedHosts: ['a:1'] }, connection: { trustedHosts: ['b'] } }))).toEqual(['a:1'])
    expect(trustedHostsOf(ctxWith({ connection: { trustedHosts: ['b', 3] } }))).toEqual(['b'])
  })

  it('都没有 / get 抛错：空表（只放行本机回环）', () => {
    expect(trustedHostsOf(ctxWith({}))).toEqual([])
    expect(
      trustedHostsOf({
        get() {
          throw new Error('cannot get property without inject')
        }
      })
    ).toEqual([])
  })
})

describe('fenceHostsOf（信任列表 + webServer 绑定地址，对齐 DSH 0.3.0 宿主围栏）', () => {
  it('追加 webServer.host（IP 字面量，不带端口）', () => {
    expect(fenceHostsOf(ctxWith({ connection: { trustedHosts: ['b'] }, webServer: { host: '192.168.3.112' } }))).toEqual(['b', '192.168.3.112'])
    expect(fenceHostsOf(ctxWith({ webServer: { host: '::1' } }))).toEqual(['[::1]'])
  })

  it('没有 webServer / 没有 host（0.2.x）/ 非 IP 字面量：只用信任列表', () => {
    expect(fenceHostsOf(ctxWith({ connection: { trustedHosts: ['b'] } }))).toEqual(['b'])
    expect(fenceHostsOf(ctxWith({ webServer: { port: 3326 } }))).toEqual([])
    expect(fenceHostsOf(ctxWith({ webServer: { host: 'evil.example' } }))).toEqual([])
  })
})
