/*
 * @Description: Agent 工具 create_workspace / list_workspaces —— 让模型创建本机或远程工作区、列出已有工作区与保险箱主机
 * @Author: YangHeng
 * @Date: 2026-11-26 16:00:00
 * @FilePath: /dsh-workspace/src/agent/workspace-tool.ts
 *
 * 设计（2026-11-26 与用户确认，见 .docs/远程工作区/创建工作区工具.md）：
 * - 本机工作区：path 一律指 DSH 所在本机（远程会话里也是），直接交给宿主 workspaceRegistry.create(path, name)。
 * - 远程工作区：主机只能引用保险箱里已保存的（不接受临时凭据，凭据不经过模型）；
 *   复用网关 createRemoteWorkspace（远程目录校验 + 占位目录 + 绑定登记），再把占位目录登记为 DSH 工作区。
 * - 不弹确认；目录不存在默认报错，createDir=true 才创建（本机 mkdir -p / 远程 SFTP 逐级创建）。
 * - 路径已登记 → 原样返回（created:false），不改名；名称与其他工作区重名 → 报错并列出同名工作区，
 *   由 Agent 交给用户选「换名重试 / 使用已有」，不提供强制创建（与宿主 workspace/rename 的唯一性一致）。
 * - openSession 只在后台新建绑定该工作区的会话并返回 sessionId：宿主端没有让 GUI 跳转的通道，也不发首条消息。
 */
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { normalizeRemotePath } from '../sftp/remote-fs.js'
import { pathKey } from '../workspace/bindings.js'

export const CREATE_WORKSPACE_TOOL = 'create_workspace'
export const LIST_WORKSPACES_TOOL = 'list_workspaces'
/** 名称长度上限（与网关 createRemoteWorkspace 的 title 校验一致）。 */
const NAME_MAX = 120

/** 宿主 workspaceRegistry 的结构化接口（只用到的部分）。 */
export interface RegistryLike {
  create(path: string, title?: string): Promise<WorkspaceLike>
  list(): WorkspaceLike[]
  resolveByPath(path: string): Promise<WorkspaceLike | undefined>
}

export interface WorkspaceLike {
  id: string
  path: string
  title?: string
}

/** 宿主 sessionController（只用到 create）。 */
export interface SessionControllerLike {
  create(request: { workspaceId: string }): Promise<{ sessionId: string }>
}

export interface HostLike {
  id: string
  label: string
  hostname: string
  port: number
  username?: string
}

export interface BindingLike {
  localPath: string
  hostId: string
  remotePath: string
  execPath?: string
}

export interface WorkspaceToolDeps {
  /** 宿主工作区服务；不可用（如 headless）时工具报错。 */
  registry(): RegistryLike | undefined
  /** 宿主会话服务；只有 openSession 用到。 */
  sessions(): SessionControllerLike | undefined
  /** 保险箱主机（明文字段，上锁时也可读）。 */
  hosts(): HostLike[]
  /** 远程工作区绑定。 */
  bindings(): BindingLike[]
  /** 远程路径类型（路径可以是 SFTP 或 SSH 视角）；不存在返回 undefined。 */
  remoteStat(hostId: string, remotePath: string): Promise<'dir' | 'file' | 'other' | undefined>
  /** 远程逐级建目录。 */
  remoteMkdirp(hostId: string, remotePath: string): Promise<void>
  /** 网关 createRemoteWorkspace：校验远程目录、建占位目录并登记绑定，返回占位目录。 */
  createRemote(input: { hostId: string; remotePath: string; title: string }): Promise<{ localPath: string }>
  /** 本机替身（测试用）。 */
  localStat?: (p: string) => Promise<{ isDirectory(): boolean }>
  localMkdirp?: (p: string) => Promise<unknown>
}

export interface CreateWorkspaceArgs {
  type: 'local' | 'remote'
  path: string
  name?: string
  host?: string
  createDir?: boolean
  openSession?: boolean
}

export interface WorkspaceEntry {
  workspaceId: string
  name: string
  type: 'local' | 'remote'
  path: string
  remotePath?: string
  host?: string
  hostId?: string
}

export interface CreateWorkspaceValue extends WorkspaceEntry {
  created: boolean
  sessionId?: string
  note?: string
}

export interface ListWorkspacesValue {
  workspaces: WorkspaceEntry[]
  hosts: Array<{ id: string; label: string; hostname: string; port: number; username?: string }>
}

function baseNameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

function requireRegistry(deps: WorkspaceToolDeps): RegistryLike {
  const registry = deps.registry()
  if (registry === undefined) throw new Error('the DSH workspace service is not available in this environment')
  return registry
}

/** 主机的展示名：label，缺省时 user@host。 */
function hostName(host: HostLike): string {
  return host.label.trim() !== '' ? host.label : `${host.username !== undefined ? `${host.username}@` : ''}${host.hostname}`
}

/**
 * 按 id / label / hostname / user@hostname 解析保险箱主机。
 * id 精确命中优先；其余不区分大小写，命中多台时报错并列出候选，让模型（用户）指明。
 */
export function resolveHost(hosts: HostLike[], query: string): HostLike {
  const q = query.trim()
  if (q === '') throw new Error('host is required for a remote workspace; call list_workspaces to see saved hosts')
  const byId = hosts.find((h) => h.id === q)
  if (byId !== undefined) return byId
  const lower = q.toLowerCase()
  const matches = hosts.filter((h) => {
    const userAt = h.username !== undefined ? `${h.username}@${h.hostname}` : undefined
    return [h.label, h.hostname, userAt].some((v) => v !== undefined && v.toLowerCase() === lower)
  })
  const describe = (h: HostLike): string => `- ${hostName(h)} (id ${h.id}, ${h.username !== undefined ? `${h.username}@` : ''}${h.hostname}:${h.port})`
  if (matches.length === 1) return matches[0] as HostLike
  if (matches.length > 1) {
    throw new Error(`host "${q}" matches ${matches.length} saved hosts; pass the id of one of them:\n${matches.map(describe).join('\n')}`)
  }
  const known = hosts.slice(0, 20).map(describe).join('\n')
  throw new Error(
    `no saved host matches "${q}". Remote workspaces can only use hosts saved in the dsh-workspace vault (ask the user to add the host first).` +
      (known !== '' ? `\nSaved hosts:\n${known}` : ' There are no saved hosts.')
  )
}

/** 列出工作区，远程的带上主机与远程路径。 */
export function listEntries(deps: WorkspaceToolDeps): WorkspaceEntry[] {
  const registry = requireRegistry(deps)
  const bindings = deps.bindings()
  const hosts = deps.hosts()
  return registry.list().map((ws) => entryOf(ws, bindings, hosts))
}

function entryOf(ws: WorkspaceLike, bindings: BindingLike[], hosts: HostLike[]): WorkspaceEntry {
  const name = ws.title ?? baseNameOf(ws.path)
  const binding = bindings.find((b) => pathKey(b.localPath) === pathKey(ws.path))
  if (binding === undefined) return { workspaceId: ws.id, name, type: 'local', path: ws.path }
  const host = hosts.find((h) => h.id === binding.hostId)
  return {
    workspaceId: ws.id,
    name,
    type: 'remote',
    path: ws.path,
    remotePath: binding.execPath ?? binding.remotePath,
    hostId: binding.hostId,
    ...(host !== undefined ? { host: hostName(host) } : {})
  }
}

/**
 * 名称冲突：与「其他」工作区重名即报错并列出同名工作区。
 * 错误信息明确要求模型把列表交给用户选择，而不是自己换名或改用已有工作区。
 */
function assertNameFree(deps: WorkspaceToolDeps, name: string): void {
  const same = listEntries(deps).filter((e) => e.name.trim() === name)
  if (same.length === 0) return
  const lines = same.map(
    (e) =>
      `- ${e.name} (workspaceId ${e.workspaceId}, ${e.type}${e.type === 'remote' ? `, host ${e.host ?? e.hostId ?? '?'}, remote path ${e.remotePath ?? '?'}` : ''}, path ${e.path})`
  )
  throw new Error(
    `a workspace named "${name}" already exists:\n${lines.join('\n')}\n` +
      'Show this list to the user and let them choose: retry with a different name, or use the existing workspace. Do not pick for them.'
  )
}

function normalizeName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const name = raw.trim()
  if (name === '') return undefined
  if (name.length > NAME_MAX) throw new Error(`name must be at most ${NAME_MAX} characters`)
  return name
}

async function localKind(deps: WorkspaceToolDeps, p: string): Promise<'dir' | 'file' | undefined> {
  try {
    return (await (deps.localStat ?? stat)(p)).isDirectory() ? 'dir' : 'file'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

/** 创建本机工作区。 */
async function createLocal(deps: WorkspaceToolDeps, args: CreateWorkspaceArgs): Promise<CreateWorkspaceValue> {
  const registry = requireRegistry(deps)
  const raw = args.path.trim()
  // 相对路径在远程会话里含义不明（本机？远程？），一律要求绝对路径。
  if (!path.isAbsolute(raw)) throw new Error(`path must be an absolute path on this computer (the one running DSH), got "${args.path}"`)
  const target = path.resolve(raw)

  const kind = await localKind(deps, target)
  if (kind === 'file') throw new Error(`"${target}" is a file, not a directory`)
  if (kind === 'dir') {
    const existing = await registry.resolveByPath(target)
    if (existing !== undefined) return { ...entryOf(existing, deps.bindings(), deps.hosts()), created: false }
  }

  const name = normalizeName(args.name) ?? (baseNameOf(target) || target)
  // 先查重名再建目录：报错时不在磁盘上留下空目录。
  assertNameFree(deps, name)
  if (kind === undefined) {
    if (args.createDir !== true) throw new Error(`directory "${target}" does not exist; pass createDir: true to create it`)
    await (deps.localMkdirp ?? ((p: string) => mkdir(p, { recursive: true })))(target)
  }
  const ws = await registry.create(target, name)
  return { ...entryOf(ws, deps.bindings(), deps.hosts()), created: true }
}

/** 创建远程工作区。 */
async function createRemoteWorkspace(deps: WorkspaceToolDeps, args: CreateWorkspaceArgs): Promise<CreateWorkspaceValue> {
  const registry = requireRegistry(deps)
  const host = resolveHost(deps.hosts(), args.host ?? '')
  const raw = args.path.trim()
  if (!raw.startsWith('/')) throw new Error(`path must be an absolute remote path starting with "/", got "${args.path}"`)
  const remotePath = normalizeRemotePath(raw)

  // 同主机同路径（SFTP 或 SSH 视角）已有绑定且已登记为工作区 → 原样返回，不改名。
  const bound = deps.bindings().find((b) => b.hostId === host.id && (b.remotePath === remotePath || b.execPath === remotePath))
  if (bound !== undefined) {
    const existing = await registry.resolveByPath(bound.localPath)
    if (existing !== undefined) return { ...entryOf(existing, deps.bindings(), deps.hosts()), created: false }
  }

  const name = normalizeName(args.name) ?? `${hostName(host)}:${baseNameOf(remotePath) || '/'}`
  assertNameFree(deps, name)

  const kind = await deps.remoteStat(host.id, remotePath)
  if (kind !== undefined && kind !== 'dir') throw new Error(`"${remotePath}" on ${hostName(host)} is not a directory`)
  if (kind === undefined) {
    if (args.createDir !== true) throw new Error(`remote directory "${remotePath}" does not exist on ${hostName(host)}; pass createDir: true to create it`)
    await deps.remoteMkdirp(host.id, remotePath)
  }

  const { localPath } = await deps.createRemote({ hostId: host.id, remotePath, title: name })
  // 占位目录可能已被登记过（绑定存在但工作区曾被删除后重建等）：registry.create 同路径幂等，不改名。
  const before = await registry.resolveByPath(localPath)
  const ws = before ?? (await registry.create(localPath, name))
  return { ...entryOf(ws, deps.bindings(), deps.hosts()), created: before === undefined }
}

/** 执行 create_workspace。 */
export async function executeCreateWorkspace(deps: WorkspaceToolDeps, args: CreateWorkspaceArgs, signal?: AbortSignal): Promise<CreateWorkspaceValue> {
  signal?.throwIfAborted()
  if (args.type !== 'local' && args.type !== 'remote') throw new Error('type must be "local" or "remote"')
  if (typeof args.path !== 'string' || args.path.trim() === '') throw new Error('path is required')
  const value = args.type === 'local' ? await createLocal(deps, args) : await createRemoteWorkspace(deps, args)
  if (args.openSession !== true) return value
  // 会话创建失败不回滚工作区（工作区已可用），用 note 告诉模型。
  const sessions = deps.sessions()
  if (sessions === undefined) return { ...value, note: 'workspace is ready, but the DSH session service is not available, so no session was opened' }
  try {
    const { sessionId } = await sessions.create({ workspaceId: value.workspaceId })
    return { ...value, sessionId }
  } catch (error) {
    return { ...value, note: `workspace is ready, but creating a session failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 执行 list_workspaces。 */
export function executeListWorkspaces(deps: WorkspaceToolDeps): ListWorkspacesValue {
  return {
    workspaces: listEntries(deps),
    hosts: deps.hosts().map((h) => ({ id: h.id, label: hostName(h), hostname: h.hostname, port: h.port, ...(h.username !== undefined ? { username: h.username } : {}) }))
  }
}

export function formatCreateResult(v: CreateWorkspaceValue): string {
  const where = v.type === 'remote' ? `${v.host ?? v.hostId ?? '?'}:${v.remotePath ?? '?'}（本地占位 ${v.path}）` : v.path
  const lines = [`${v.created ? '已创建' : '已存在'}${v.type === 'remote' ? '远程' : '本机'}工作区「${v.name}」→ ${where}`]
  if (v.sessionId !== undefined) lines.push(`已新建会话 ${v.sessionId}（可在侧边栏该工作区下打开）`)
  if (v.note !== undefined) lines.push(v.note)
  return lines.join('\n')
}

export function formatListResult(v: ListWorkspacesValue): string {
  const ws = v.workspaces.map((e) => `- ${e.name}（${e.type === 'remote' ? `远程 ${e.host ?? e.hostId}:${e.remotePath}` : `本机 ${e.path}`}）`)
  const hosts = v.hosts.map((h) => `- ${h.label}（${h.username !== undefined ? `${h.username}@` : ''}${h.hostname}:${h.port}）`)
  return [`工作区 ${v.workspaces.length} 个`, ...ws, `保险箱主机 ${v.hosts.length} 台`, ...hosts].join('\n')
}

const entryProperties = {
  workspaceId: { type: 'string', required: true, description: 'DSH workspace id.' },
  name: { type: 'string', required: true, description: 'Workspace name shown in the sidebar.' },
  type: { type: 'string', required: true, enum: ['local', 'remote'], description: 'local | remote.' },
  path: { type: 'string', required: true, description: 'Local directory (for remote workspaces: the local placeholder directory).' },
  remotePath: { type: 'string', description: 'Remote directory (remote workspaces only).' },
  host: { type: 'string', description: 'Remote host name (remote workspaces only).' },
  hostId: { type: 'string', description: 'Remote host id (remote workspaces only).' }
}

interface ExecLike {
  signal?: AbortSignal
}

/** create_workspace 工具定义（交给宿主 defineTool）。 */
export function createWorkspaceToolDefinition(deps: WorkspaceToolDeps): unknown {
  return {
    name: CREATE_WORKSPACE_TOOL,
    description:
      'Create a DSH workspace so the user can start conversations in it. ' +
      'type=local: path is an absolute directory on THIS computer (the one running DSH), even when the current session is in a remote workspace. ' +
      'type=remote: path is an absolute directory on a remote SSH host that is already saved in the dsh-workspace vault; pass host as its id, name, or hostname (call list_workspaces to see saved hosts). Credentials cannot be passed here. ' +
      'A missing directory is an error unless createDir is true. If the directory is already a workspace, the existing one is returned (created=false) without renaming it. ' +
      'If another workspace already has the same name the call fails and lists them: show that list to the user and let them choose a different name or the existing workspace. ' +
      'openSession=true also creates a new session bound to the workspace in the background and returns its id (it does not switch the UI and sends no message). ' +
      'Only create workspaces when the user asks for it.',
    parameters: {
      type: { type: 'string', required: true, enum: ['local', 'remote'], description: 'local (this computer) or remote (saved SSH host).' },
      path: { type: 'string', required: true, description: 'Absolute directory: a local path for type=local, a remote path starting with / for type=remote.' },
      name: { type: 'string', description: 'Workspace name. Defaults to the directory name (remote: "<host>:<directory name>").' },
      host: { type: 'string', description: 'Required for type=remote: saved host id, name, hostname, or user@hostname.' },
      createDir: { type: 'boolean', description: 'Create the directory (recursively) when it does not exist. Defaults to false.' },
      openSession: { type: 'boolean', description: 'Also create a new session in the workspace and return its id. Defaults to false.' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ...entryProperties,
          created: { type: 'boolean', required: true, description: 'false when the directory was already a workspace.' },
          sessionId: { type: 'string', description: 'Id of the new session (openSession=true).' },
          note: { type: 'string', description: 'Extra information, e.g. why no session was opened.' }
        }
      },
      render: (_args: unknown, value: CreateWorkspaceValue) => [{ type: 'text', text: formatCreateResult(value) }]
    },
    async execute(args: unknown, exec: unknown) {
      return await executeCreateWorkspace(deps, args as CreateWorkspaceArgs, (exec as ExecLike | undefined)?.signal)
    }
  }
}

/** list_workspaces 工具定义。 */
export function listWorkspacesToolDefinition(deps: WorkspaceToolDeps): unknown {
  return {
    name: LIST_WORKSPACES_TOOL,
    description:
      'List DSH workspaces (local and remote) and the SSH hosts saved in the dsh-workspace vault. ' +
      'Use it before create_workspace to check existing names and to pick a host for a remote workspace.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaces: {
            type: 'array',
            required: true,
            description: 'Registered workspaces in sidebar order.',
            items: { type: 'object', additionalProperties: false, properties: entryProperties }
          },
          hosts: {
            type: 'array',
            required: true,
            description: 'Saved SSH hosts usable for remote workspaces (no credentials).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                label: { type: 'string', required: true },
                hostname: { type: 'string', required: true },
                port: { type: 'number', required: true },
                username: { type: 'string' }
              }
            }
          }
        }
      },
      render: (_args: unknown, value: ListWorkspacesValue) => [{ type: 'text', text: formatListResult(value) }]
    },
    async execute() {
      return executeListWorkspaces(deps)
    }
  }
}

// ---------------------------------------------------------------- 挂载

interface AgentLike {
  ctx: { inject(deps: string[], fn: (scoped: { tools: { register(def: unknown): () => void } }) => void): { dispose(): unknown } }
}

interface OnContext {
  on(name: string, listener: (...args: unknown[]) => unknown): () => void
  get(name: string): unknown
}

export interface WorkspaceToolsMount {
  deps: WorkspaceToolDeps
  defineTool: (definition: unknown) => unknown
  /** 偏好开关 sidebar.workspaceTools 与变化订阅（切换即时生效）。 */
  enabled(): boolean
  subscribe(listener: () => void): () => void
  log(message: string, error: unknown): void
}

/**
 * 在每个 Agent 作用域注册两个工具（本机 / 远程会话、子代理都注册），偏好切换即时注册 / 撤下。
 * 与 register.ts 一样补扫已存在的 Agent：插件重载时它们的 agent/created 早已触发过。
 * 返回清理函数。
 */
export function mountWorkspaceTools(ctx: unknown, m: WorkspaceToolsMount): () => void {
  const c = ctx as OnContext
  const agents = new Set<AgentLike>()
  const fibers = new Map<AgentLike, { dispose(): unknown }>()

  const sync = (agent: AgentLike): void => {
    const want = m.enabled()
    const fiber = fibers.get(agent)
    if (want && fiber === undefined) {
      try {
        fibers.set(
          agent,
          agent.ctx.inject(['tools'], (scoped) => {
            scoped.tools.register(m.defineTool(createWorkspaceToolDefinition(m.deps)))
            scoped.tools.register(m.defineTool(listWorkspacesToolDefinition(m.deps)))
          })
        )
      } catch (error) {
        // 注册失败不影响对话
        m.log(`注册 ${CREATE_WORKSPACE_TOOL} 失败`, error)
      }
    } else if (!want && fiber !== undefined) {
      fibers.delete(agent)
      void fiber.dispose()
    }
  }

  const attach = (agent: AgentLike | undefined): void => {
    if (agent === undefined || typeof agent.ctx?.inject !== 'function') return
    agents.add(agent)
    sync(agent)
  }

  const offCreated = c.on('agent/created', (payload: unknown) => attach((payload as { agent?: AgentLike } | undefined)?.agent))
  const offDisposed = c.on('agent/disposed', (payload: unknown) => {
    const agent = (payload as { agent?: AgentLike } | undefined)?.agent
    if (agent === undefined) return
    agents.delete(agent)
    const fiber = fibers.get(agent)
    fibers.delete(agent)
    if (fiber !== undefined) void fiber.dispose()
  })
  const offPrefs = m.subscribe(() => {
    for (const agent of agents) sync(agent)
  })

  try {
    const registry = c.get('agents') as { list?: () => unknown[] } | undefined
    for (const agent of typeof registry?.list === 'function' ? registry.list() : []) attach(agent as AgentLike)
  } catch (error) {
    m.log('扫描已存在的 Agent 失败', error)
  }

  return () => {
    offCreated()
    offDisposed()
    offPrefs()
    for (const fiber of fibers.values()) void fiber.dispose()
    fibers.clear()
    agents.clear()
  }
}
