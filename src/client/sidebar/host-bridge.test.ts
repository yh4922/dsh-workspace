/*
 * @Description: 宿主能力桥测试 —— open-in-app 探测必须按 cordis 服务名直取，且永不同步抛错
 * @Author: YangHeng
 * @Date: 2026-10-10 15:10:00
 * @FilePath: /dsh-workspace/src/client/sidebar/host-bridge.test.ts
 *
 * 回归：0.12.3-dev 里经 ctx.get('remote').session 取会话远程接口，cordis 追踪代理同步抛
 * 「cannot get property "remote.session" without inject」；它发生在文件树的 useEffect 里，
 * 宿主插槽错误边界吞掉后「文件管理」「Git 仓库」整个标签空白（本机会话）。
 * DSH 0.3 把接口迁到 remote.desktopFiles 的 canOpen / open，0.2.x 只有 remote.session 旧方法：两条路径都要测。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { openInApp, openInAppAvailable, setSidebarHost } from './host-bridge.js'

/** 模拟 cordis：remote 服务的 .session 属性访问在未 inject 时同步抛错，ctx.get('remote.session') 正常。 */
function cordisLike(session: unknown, desktopFiles?: unknown) {
  const remote = {
    get session(): never {
      throw new Error('cannot get property "remote.session" without inject')
    },
    get desktopFiles(): never {
      throw new Error('cannot get property "remote.desktopFiles" without inject')
    }
  }
  const services: Record<string, unknown> = { remote, 'remote.session': session, 'remote.desktopFiles': desktopFiles }
  return { get: (name: string) => services[name] }
}

afterEach(() => setSidebarHost(undefined))

describe('openInAppAvailable', () => {
  it('0.4+：关联服务键名用冒号（remote:desktopFiles）', async () => {
    const calls: unknown[] = []
    const desktopFiles = {
      canOpen: async () => ({ ok: true, value: true }),
      open: async (req: unknown) => (calls.push(req), { ok: true })
    }
    setSidebarHost({ get: (name: string) => (name === 'remote:desktopFiles' ? desktopFiles : undefined) })
    await expect(openInAppAvailable()).resolves.toBe(true)
    await expect(openInApp('C:\\a.txt')).resolves.toBe(true)
    expect(calls).toEqual([{ path: 'C:\\a.txt' }])
  })

  it('0.3+：优先 remote.desktopFiles 的 canOpen / open，不碰旧的 session 方法', async () => {
    const calls: unknown[] = []
    const legacy: unknown[] = []
    setSidebarHost(
      cordisLike(
        {
          canOpenWorkspacePath: async () => (legacy.push('can'), { ok: true, value: false }),
          openWorkspacePath: async (req: unknown) => (legacy.push(req), { ok: false })
        },
        {
          canOpen: async () => ({ ok: true, value: true }),
          open: async (req: unknown) => (calls.push(req), { ok: true, value: { opened: true } })
        }
      )
    )
    await expect(openInAppAvailable()).resolves.toBe(true)
    await expect(openInApp('C:\\a.txt', true)).resolves.toBe(true)
    await expect(openInApp('C:\\b.txt')).resolves.toBe(true)
    expect(calls).toEqual([{ path: 'C:\\a.txt', action: 'reveal' }, { path: 'C:\\b.txt' }])
    expect(legacy).toEqual([])
  })

  it('0.3+：desktopFiles 返回 ok:false / 抛错时降级为失败', async () => {
    setSidebarHost(
      cordisLike(undefined, {
        canOpen: async () => ({ ok: false }),
        open: async () => {
          throw new Error('gateway/bad-request')
        }
      })
    )
    await expect(openInAppAvailable()).resolves.toBe(false)
    await expect(openInApp('C:\\a.txt')).resolves.toBe(false)
  })

  it('0.2.x：没有 desktopFiles 时回退 remote.session 旧方法（按服务名直取，不经 remote 的属性访问）', async () => {
    const calls: unknown[] = []
    setSidebarHost(
      cordisLike({
        canOpenWorkspacePath: async () => ({ ok: true, value: true }),
        openWorkspacePath: async (req: unknown) => (calls.push(req), { ok: true })
      })
    )
    await expect(openInAppAvailable()).resolves.toBe(true)
    await expect(openInApp('C:\\a.txt', true)).resolves.toBe(true)
    expect(calls).toEqual([{ path: 'C:\\a.txt', action: 'reveal' }])
  })

  it('宿主接口缺失 / ctx.get 抛错 / 探测同步抛错：都只降级为不可用，绝不同步抛出', async () => {
    setSidebarHost(cordisLike(undefined))
    await expect(openInAppAvailable()).resolves.toBe(false)
    setSidebarHost({
      get: () => {
        throw new Error('boom')
      }
    })
    expect(() => openInAppAvailable()).not.toThrow()
    await expect(openInAppAvailable()).resolves.toBe(false)
    setSidebarHost(
      cordisLike({
        canOpenWorkspacePath: () => {
          throw new Error('sync')
        },
        openWorkspacePath: async () => ({ ok: true })
      })
    )
    expect(() => openInAppAvailable()).not.toThrow()
    await expect(openInAppAvailable()).resolves.toBe(false)
  })
})
