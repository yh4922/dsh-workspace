/*
 * @Description: create_workspace / list_workspaces 单测 —— 本机 / 远程创建、幂等、重名报错、主机解析、createDir、openSession、挂载开关
 * @Author: YangHeng
 * @Date: 2026-11-26 16:30:00
 * @FilePath: /dsh-workspace/src/agent/workspace-tool.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  executeCreateWorkspace,
  executeListWorkspaces,
  mountWorkspaceTools,
  resolveHost,
  type BindingLike,
  type HostLike,
  type WorkspaceLike,
  type WorkspaceToolDeps
} from './workspace-tool.js'

let sandbox: string
beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-wstool-'))
})
afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

const hosts: HostLike[] = [
  { id: 'h1', label: 'prod', hostname: '10.0.0.1', port: 22, username: 'root' },
  { id: 'h2', label: 'dev', hostname: '10.0.0.2', port: 2222, username: 'ps' },
  { id: 'h3', label: 'Dev', hostname: '10.0.0.3', port: 22 }
]

/** 内存替身：registry 按路径幂等，远程目录表 + 绑定表。 */
function setup(options: { remoteDirs?: string[]; withSessions?: boolean; sessionFails?: boolean } = {}) {
  const workspaces: WorkspaceLike[] = []
  const bindings: BindingLike[] = []
  const remoteDirs = new Set(options.remoteDirs ?? [])
  let seq = 0
  const created: string[] = []
  const deps: WorkspaceToolDeps = {
    registry: () => ({
      async create(p: string, title?: string) {
        const hit = workspaces.find((w) => w.path === p)
        if (hit !== undefined) return hit
        const ws = { id: `w${++seq}`, path: p, title: title ?? path.basename(p) }
        workspaces.push(ws)
        return ws
      },
      list: () => [...workspaces],
      resolveByPath: async (p: string) => workspaces.find((w) => w.path === p)
    }),
    sessions: () =>
      options.withSessions === true
        ? {
            async create({ workspaceId }: { workspaceId: string }) {
              if (options.sessionFails === true) throw new Error('boom')
              created.push(workspaceId)
              return { sessionId: `s-${workspaceId}` }
            }
          }
        : undefined,
    hosts: () => hosts,
    bindings: () => bindings,
    remoteStat: async (_h, p) => (remoteDirs.has(p) ? 'dir' : p.endsWith('.txt') ? 'file' : undefined),
    remoteMkdirp: vi.fn(async (_h: string, p: string) => {
      remoteDirs.add(p)
    }),
    createRemote: vi.fn(async ({ hostId, remotePath }: { hostId: string; remotePath: string; title: string }) => {
      if (!remoteDirs.has(remotePath)) throw new Error('远程目录不存在')
      const localPath = path.join(sandbox, 'placeholder', hostId, ...remotePath.split('/').filter(Boolean))
      const hit = bindings.find((b) => b.localPath === localPath)
      if (hit === undefined) bindings.push({ localPath, hostId, remotePath })
      return { localPath }
    })
  }
  return { deps, workspaces, bindings, created }
}

describe('resolveHost', () => {
  it('id 精确优先；label / hostname / user@host 不区分大小写', () => {
    expect(resolveHost(hosts, 'h2').id).toBe('h2')
    expect(resolveHost(hosts, 'PROD').id).toBe('h1')
    expect(resolveHost(hosts, '10.0.0.2').id).toBe('h2')
    expect(resolveHost(hosts, 'root@10.0.0.1').id).toBe('h1')
  })
  it('多台匹配列出候选；无匹配列出已保存主机', () => {
    expect(() => resolveHost(hosts, 'dev')).toThrow(/matches 2 saved hosts[\s\S]*id h2[\s\S]*id h3/)
    expect(() => resolveHost(hosts, 'nope')).toThrow(/no saved host matches[\s\S]*prod/)
    expect(() => resolveHost([], 'nope')).toThrow(/no saved hosts/)
  })
})

describe('create_workspace local', () => {
  it('已存在目录：创建并默认取目录名；再次调用 created:false 且不改名', async () => {
    const s = setup()
    const dir = path.join(sandbox, 'proj')
    mkdirSync(dir)
    const v = await executeCreateWorkspace(s.deps, { type: 'local', path: dir })
    expect(v).toMatchObject({ type: 'local', name: 'proj', path: dir, created: true })
    const again = await executeCreateWorkspace(s.deps, { type: 'local', path: dir, name: 'other' })
    expect(again).toMatchObject({ workspaceId: v.workspaceId, name: 'proj', created: false })
  })

  it('目录不存在：默认报错；createDir 递归创建', async () => {
    const s = setup()
    const dir = path.join(sandbox, 'a', 'b')
    await expect(executeCreateWorkspace(s.deps, { type: 'local', path: dir })).rejects.toThrow(/createDir: true/)
    expect(existsSync(dir)).toBe(false)
    const v = await executeCreateWorkspace(s.deps, { type: 'local', path: dir, name: ' 我的项目 ', createDir: true })
    expect(existsSync(dir)).toBe(true)
    expect(v).toMatchObject({ name: '我的项目', created: true })
  })

  it('拒绝相对路径与文件', async () => {
    const s = setup()
    await expect(executeCreateWorkspace(s.deps, { type: 'local', path: 'rel/dir' })).rejects.toThrow(/absolute path/)
    const file = path.join(sandbox, 'f.txt')
    writeFileSync(file, 'x')
    await expect(executeCreateWorkspace(s.deps, { type: 'local', path: file })).rejects.toThrow(/is a file/)
  })

  it('重名：报错并列出同名工作区，且不建目录', async () => {
    const s = setup()
    const a = path.join(sandbox, 'x', 'app')
    mkdirSync(a, { recursive: true })
    await executeCreateWorkspace(s.deps, { type: 'local', path: a })
    const b = path.join(sandbox, 'y', 'app')
    const err = await executeCreateWorkspace(s.deps, { type: 'local', path: b, createDir: true }).catch((e: Error) => e)
    expect(String(err)).toMatch(/named "app" already exists[\s\S]*w1[\s\S]*let them choose/)
    expect(existsSync(b)).toBe(false)
  })
})

describe('create_workspace remote', () => {
  it('按主机名称创建，默认名称「主机:目录名」，结果带远程信息', async () => {
    const s = setup({ remoteDirs: ['/srv/app'] })
    const v = await executeCreateWorkspace(s.deps, { type: 'remote', host: 'prod', path: '/srv/app/' })
    expect(v).toMatchObject({ type: 'remote', name: 'prod:app', remotePath: '/srv/app', host: 'prod', hostId: 'h1', created: true })
    expect(s.deps.createRemote).toHaveBeenCalledWith({ hostId: 'h1', remotePath: '/srv/app', title: 'prod:app' })
  })

  it('同主机同路径已登记：created:false，不再调用网关', async () => {
    const s = setup({ remoteDirs: ['/srv/app'] })
    const first = await executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/srv/app', name: 'A' })
    const again = await executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/srv/app', name: 'B' })
    expect(again).toMatchObject({ workspaceId: first.workspaceId, name: 'A', created: false })
    expect(s.deps.createRemote).toHaveBeenCalledTimes(1)
  })

  it('远程目录不存在：默认报错；createDir 先 mkdirp 再创建；路径是文件报错', async () => {
    const s = setup()
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/new/dir' })).rejects.toThrow(/createDir: true/)
    expect(s.deps.remoteMkdirp).not.toHaveBeenCalled()
    const v = await executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/new/dir', createDir: true })
    expect(s.deps.remoteMkdirp).toHaveBeenCalledWith('h1', '/new/dir')
    expect(v.created).toBe(true)
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/a.txt' })).rejects.toThrow(/not a directory/)
  })

  it('缺 host / 非 / 开头路径 / 主机歧义 报错', async () => {
    const s = setup({ remoteDirs: ['/srv'] })
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', path: '/srv' })).rejects.toThrow(/host is required/)
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: 'srv' })).rejects.toThrow(/starting with "\/"/)
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', host: 'dev', path: '/srv' })).rejects.toThrow(/matches 2/)
  })

  it('与本机工作区重名也报错，列表里标明类型', async () => {
    const s = setup({ remoteDirs: ['/srv/app'] })
    const dir = path.join(sandbox, 'app')
    mkdirSync(dir)
    await executeCreateWorkspace(s.deps, { type: 'local', path: dir, name: 'app' })
    await expect(executeCreateWorkspace(s.deps, { type: 'remote', host: 'h1', path: '/srv/app', name: 'app' })).rejects.toThrow(/already exists[\s\S]*local/)
    expect(s.deps.createRemote).not.toHaveBeenCalled()
  })
})

describe('openSession', () => {
  it('新建会话并返回 sessionId', async () => {
    const s = setup({ withSessions: true })
    const dir = path.join(sandbox, 'p')
    mkdirSync(dir)
    const v = await executeCreateWorkspace(s.deps, { type: 'local', path: dir, openSession: true })
    expect(v.sessionId).toBe(`s-${v.workspaceId}`)
  })
  it('会话服务缺失 / 失败：工作区照常返回，带 note', async () => {
    const dir = path.join(sandbox, 'p')
    mkdirSync(dir)
    const none = await executeCreateWorkspace(setup().deps, { type: 'local', path: dir, openSession: true })
    expect(none.sessionId).toBeUndefined()
    expect(none.note).toMatch(/not available/)
    const fails = await executeCreateWorkspace(setup({ withSessions: true, sessionFails: true }).deps, { type: 'local', path: dir, openSession: true })
    expect(fails.note).toMatch(/boom/)
  })
})

describe('list_workspaces', () => {
  it('区分本机 / 远程，主机列表不含凭据字段', async () => {
    const s = setup({ remoteDirs: ['/srv/app'] })
    const dir = path.join(sandbox, 'loc')
    mkdirSync(dir)
    await executeCreateWorkspace(s.deps, { type: 'local', path: dir })
    await executeCreateWorkspace(s.deps, { type: 'remote', host: 'h2', path: '/srv/app' })
    const v = executeListWorkspaces(s.deps)
    expect(v.workspaces.map((w) => [w.type, w.name])).toEqual([
      ['local', 'loc'],
      ['remote', 'dev:app']
    ])
    expect(v.hosts[0]).toEqual({ id: 'h1', label: 'prod', hostname: '10.0.0.1', port: 22, username: 'root' })
  })
  it('宿主工作区服务不可用时报错', () => {
    const s = setup()
    expect(() => executeListWorkspaces({ ...s.deps, registry: () => undefined })).toThrow(/not available/)
  })
})

describe('mountWorkspaceTools', () => {
  it('按开关注册 / 撤下，补扫已存在 Agent，Agent 释放时清理', () => {
    const listeners = new Map<string, (payload: unknown) => void>()
    const prefListeners: Array<() => void> = []
    let on = true
    const makeAgent = () => {
      const registered: string[] = []
      const disposed = { count: 0 }
      return {
        registered,
        disposed,
        ctx: {
          inject: (_deps: string[], fn: (scoped: { tools: { register(def: unknown): () => void } }) => void) => {
            fn({ tools: { register: (def: unknown) => (registered.push((def as { name: string }).name), () => undefined) } })
            return { dispose: () => void disposed.count++ }
          }
        }
      }
    }
    const existing = makeAgent()
    const ctx = {
      on: (name: string, fn: (payload: unknown) => void) => (listeners.set(name, fn), () => listeners.delete(name)),
      get: (name: string) => (name === 'agents' ? { list: () => [existing] } : undefined)
    }
    const off = mountWorkspaceTools(ctx, {
      deps: setup().deps,
      defineTool: (d) => d,
      enabled: () => on,
      subscribe: (fn) => (prefListeners.push(fn), () => undefined),
      log: () => undefined
    })
    expect(existing.registered).toEqual(['create_workspace', 'list_workspaces'])

    const fresh = makeAgent()
    listeners.get('agent/created')?.({ agent: fresh })
    expect(fresh.registered).toHaveLength(2)

    on = false
    prefListeners.forEach((fn) => fn())
    expect([existing.disposed.count, fresh.disposed.count]).toEqual([1, 1])

    on = true
    prefListeners.forEach((fn) => fn())
    expect(fresh.registered).toHaveLength(4)
    listeners.get('agent/disposed')?.({ agent: fresh })
    expect(fresh.disposed.count).toBe(2)

    off()
    expect(existing.disposed.count).toBe(2)
    expect(listeners.size).toBe(0)
  })
})
