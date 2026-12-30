/*
 * @Description: 宿主 workspaceRegistry 适配 —— 抹平 DSH 0.4.0 起工作区不再带 path 的差异
 * @Author: YangHeng
 * @Date: 2026-12-30 11:50:00
 * @FilePath: /dsh-workspace/src/workspace/host-registry.ts
 *
 * DSH 0.4.0（升级指南 v0.4.0-alpha.1/workspace-environment）：Workspace.path 被移除，工作区改为拥有一个环境，
 * 目录要经 registry.environments.mainDirectory(workspace.defaultEnvironmentId) 读取。
 * 0.3.x 及更早仍是 workspace.path。插件其余部分一律只用这里返回的 { id, path, title }，不直接碰宿主实体。
 */

export interface HostWorkspace {
  id: string
  path: string
  title?: string
}

export interface HostWorkspaceRegistry {
  create(path: string, title?: string): Promise<HostWorkspace>
  list(): HostWorkspace[]
  resolveByPath(path: string): Promise<HostWorkspace | undefined>
}

/** 宿主工作区实体：0.3.x 有 path，0.4.0 起是 defaultEnvironmentId。 */
interface RawWorkspace {
  id: string
  title?: string
  path?: string
  defaultEnvironmentId?: string
}

interface RawRegistry {
  create(path: string, title?: string): Promise<RawWorkspace>
  list(): RawWorkspace[]
  resolveByPath(path: string): Promise<RawWorkspace | undefined>
  environments?: { mainDirectory(id: string): string }
}

export function adaptWorkspaceRegistry(source: unknown): HostWorkspaceRegistry {
  const raw = source as RawRegistry
  const view = (ws: RawWorkspace): HostWorkspace => {
    const path = typeof ws.path === 'string' ? ws.path : ws.defaultEnvironmentId !== undefined ? raw.environments?.mainDirectory(ws.defaultEnvironmentId) : undefined
    if (typeof path !== 'string') throw new Error(`cannot read the directory of workspace "${ws.id}" from this DSH version`)
    return { id: ws.id, path, ...(ws.title !== undefined ? { title: ws.title } : {}) }
  }
  return {
    create: async (path, title) => view(await raw.create(path, title)),
    list: () => raw.list().map(view),
    resolveByPath: async (path) => {
      const ws = await raw.resolveByPath(path)
      return ws === undefined ? undefined : view(ws)
    }
  }
}
