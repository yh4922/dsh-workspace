/*
 * @Description: 信任围栏放行 webServer 绑定地址 —— 与 DSH 0.3.0 宿主围栏（isBindAddressAuthority）一致
 * @Author: YangHeng
 * @Date: 2026-12-14 12:30:00
 * @FilePath: /dsh-workspace/src/terminal/trust-fence.test.ts
 */
import { describe, expect, it } from 'vitest'
import { bindHostEntry, isTrustedRequest } from './trust-fence.js'

const req = (headers: Record<string, string>) => ({ headers })

describe('bindHostEntry', () => {
  it('IPv4 / IPv6 字面量 → 不带端口的条目（IPv6 加方括号、去掉 %zone）', () => {
    expect(bindHostEntry('192.168.3.112')).toBe('192.168.3.112')
    expect(bindHostEntry('fe80::1%eth0')).toBe('[fe80::1]')
    expect(bindHostEntry('127.0.0.1')).toBe('127.0.0.1')
  })

  it('不是具体 IP 字面量、通配地址、缺省：不放行', () => {
    for (const v of [undefined, null, 3326, '', 'localhost', 'evil.example', '0.0.0.0', '::', '::ffff:0.0.0.0']) {
      expect(bindHostEntry(v), String(v)).toBeUndefined()
    }
  })
})

describe('isTrustedRequest + 绑定地址', () => {
  const list = [bindHostEntry('192.168.3.112') as string]

  it('绑定在局域网 IP、未配 trustedHosts：经该 IP 任意端口访问放行（宿主同样忽略端口）', () => {
    expect(isTrustedRequest(req({ host: '192.168.3.112:3326' }), [])).toBe(false)
    expect(isTrustedRequest(req({ host: '192.168.3.112:3326' }), list)).toBe(true)
    expect(isTrustedRequest(req({ host: '192.168.3.112:9999', origin: 'http://192.168.3.112:3326', 'sec-fetch-site': 'same-origin' }), list)).toBe(true)
  })

  it('【安全】其它主机名、跨站、Origin 不符仍然拒绝', () => {
    expect(isTrustedRequest(req({ host: '192.168.3.113:3326' }), list)).toBe(false)
    expect(isTrustedRequest(req({ host: 'evil.example:3326' }), list)).toBe(false)
    expect(isTrustedRequest(req({ host: '192.168.3.112:3326', 'sec-fetch-site': 'cross-site' }), list)).toBe(false)
    expect(isTrustedRequest(req({ host: '192.168.3.112:3326', origin: 'null' }), list)).toBe(false)
    expect(isTrustedRequest(req({ host: '192.168.3.112:3326', origin: 'http://evil.example' }), list)).toBe(false)
  })

  it('IPv6 绑定地址', () => {
    expect(isTrustedRequest(req({ host: '[fe80::1]:3326' }), [bindHostEntry('fe80::1%eth0') as string])).toBe(true)
  })
})
