/*
 * @Description: 宿主 workspaceRegistry 适配测试 —— 0.3.x 的 path 与 0.4.0 的环境两种实体
 * @Author: YangHeng
 * @Date: 2026-12-30 11:50:00
 * @FilePath: /dsh-workspace/src/workspace/host-registry.test.ts
 */
import { describe, expect, it } from 'vitest'
import { adaptWorkspaceRegistry } from './host-registry.js'

/** 模拟 0.4.0：实体是带 getter 的类，方法依赖 this。 */
class Entity {
  constructor(private readonly record: { id: string; title: string; env: string }) {}
  get id() {
    return this.record.id
  }
  get title() {
    return this.record.title
  }
  get defaultEnvironmentId() {
    return this.record.env
  }
}

class Registry040 {
  private readonly items = [new Entity({ id: 'w1', title: 'repo', env: 'e1' })]
  private readonly dirs = new Map([['e1', '/srv/repo']])
  readonly environments = {
    mainDirectory: (id: string): string => {
      const dir = this.dirs.get(id)
      if (dir === undefined) throw new Error(`unknown environment ${id}`)
      return dir
    }
  }
  list() {
    return [...this.items]
  }
  async resolveByPath(p: string) {
    return this.items.find((w) => this.environments.mainDirectory(w.defaultEnvironmentId) === p)
  }
  async create(p: string, title?: string) {
    const env = `e${this.items.length + 1}`
    this.dirs.set(env, p)
    const ws = new Entity({ id: `w${this.items.length + 1}`, title: title ?? p, env })
    this.items.unshift(ws)
    return ws
  }
}

describe('adaptWorkspaceRegistry', () => {
  it('0.4.0：目录取自默认环境的主目录', async () => {
    const registry = adaptWorkspaceRegistry(new Registry040())
    expect(registry.list()).toEqual([{ id: 'w1', path: '/srv/repo', title: 'repo' }])
    await expect(registry.resolveByPath('/srv/repo')).resolves.toEqual({ id: 'w1', path: '/srv/repo', title: 'repo' })
    await expect(registry.resolveByPath('/none')).resolves.toBeUndefined()
    await expect(registry.create('/srv/new', '新')).resolves.toEqual({ id: 'w2', path: '/srv/new', title: '新' })
    expect(registry.list().map((w) => w.path)).toEqual(['/srv/new', '/srv/repo'])
  })

  it('0.3.x：直接用 workspace.path', async () => {
    const ws = { id: 'w', path: 'C:\\a', title: 'a' }
    const registry = adaptWorkspaceRegistry({ list: () => [ws], resolveByPath: async () => ws, create: async () => ws })
    expect(registry.list()).toEqual([ws])
    await expect(registry.resolveByPath('C:\\a')).resolves.toEqual(ws)
  })

  it('两种形状都不是：报出明确错误，而不是把 undefined 当路径往下传', () => {
    const registry = adaptWorkspaceRegistry({ list: () => [{ id: 'w' }] })
    expect(() => registry.list()).toThrow(/cannot read the directory/)
  })
})
