/*
 * @Description: dsh-workspace 宿主入口
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/index.ts
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { WebSocketServer } from 'ws'
import type { Duplex } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSsh2Available, ssh2LoadFailure } from './ssh/lazy.js'
import { ensurePluginRoot } from './vault/store.js'
import { WorkspaceGateway } from './gateway.js'
import { HOST_MANIFEST } from './wire/manifest.js'
import { TERMINAL_WS_PATH } from './wire/contract.js'
import { createRuntime, type SessionPersistenceLike, type SessionsLike, type WorkspaceRuntime } from './runtime.js'
import type { PluginManagerLike } from './update/updater.js'
import { UPDATE_HTTP_PREFIX, createUpdateHttpHandler } from './update/http.js'
import path from 'node:path'
import { pluginRoot } from './paths.js'
import { isLocalId } from './local/local-fs.js'
import { bindHostEntry, isTrustedRequest } from './terminal/trust-fence.js'
import { attachSocket, terminalIdFromUrl, type SocketLike } from './terminal/socket.js'
import { SFTP_HTTP_PREFIX, createSftpHttpHandler } from './sftp/http.js'
import { ASSETS_PREFIX, createAssetsHandler } from './assets-route.js'
import { PREVIEW_PREFIX, createPreviewHandler } from './preview-route.js'
import { createPreviewInterceptor } from './preview-intercept.js'
import { MOBILE_PREFIX, createMobileHandler } from './mobile-route.js'
import { MOBILE_FWD_PREFIX, createForwardHandler } from './mobile-fwd-route.js'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentTools, remotePromptText } from './agent/register.js'
import { mountWorkspaceTools, type RegistryLike, type SessionControllerLike } from './agent/workspace-tool.js'
import { createHostInternal, type ProbeContext } from './host-internal/index.js'
import { mountMemoryEvents, mountMemoryPrompt } from './memory/mount.js'
import { LanService, type SettingsFace } from './lan/service.js'
import { LanStore } from './lan/store.js'
import { createWhoamiHandler } from './lan/local-route.js'
import { LAN_WHOAMI_PATH } from './wire/lan.js'
import { InstructionsMirror, mountInstructionsMirror } from './workspace/instructions-mirror.js'
import { adaptWorkspaceRegistry } from './workspace/host-registry.js'
import { privateEnvPromptText, resolvePrivateEnv } from './secrets/private-env.js'
import { LocalEnvCarrier, type ShellEnvLike } from './secrets/local-env.js'

export const name = 'dsh-workspace'

// 供构建后验证脚本（scripts/verify-monaco-browser.mjs）直接测试发布产物里的资源路由。
export { ASSETS_PREFIX, createAssetsHandler } from './assets-route.js'

/**
 * 只硬依赖 typert（浏览器 ↔ 宿主的远程调用通道），它属于宿主核心组合，总是存在。
 *
 * webServer（终端 WebSocket / 文件传输等 HTTP 路由）放在 ctx.inject 子作用域里按需启用：
 * 缺席时只是终端不可用，主机管理照常工作。tools / systemPrompt 留到 P1。
 */
export const inject = ['typert']

export const Config = z.object({
  /** 文件传输并发度。终端与文件分池，所以这里只影响 SFTP 批量传输。 */
  transferConcurrency: z.natural().min(1).max(32).default(8),
  /** 远端命令默认超时（毫秒）。长命令应转后台而不是调高这个值。 */
  commandTimeoutMs: z.natural().min(1000).default(120_000),
  /** SSH 握手超时（毫秒）。 */
  connectTimeoutMs: z.natural().min(1000).default(20_000),
  /** 断线后的最大重连尝试次数。 */
  maxReconnectAttempts: z.natural().min(1).max(20).default(5),
  /** 终端 scrollback 行数上限。 */
  scrollbackLines: z.natural().min(200).max(100_000).default(5000),
  /** 单文件读取上限（字节）。超过会炸 Agent 上下文，应先搜索再读片段。 */
  maxReadBytes: z.natural().min(1024).default(1024 * 1024),
  /** 连接日志保留条数。 */
  logCapacity: z.natural().min(50).max(5000).default(500),
  /** 无人查看的终端多久后自动回收（分钟）；0 = 永不回收。标记「后台保留」的终端不受影响。 */
  terminalDetachedTtlMinutes: z.natural().max(7 * 24 * 60).default(30),
  /** 单次上传文件大小上限（MB）。 */
  maxUploadMegabytes: z.natural().min(1).max(64 * 1024).default(2048)
})

export type PluginConfig = ReturnType<typeof Config>

interface TypertHost {
  register(manifest: unknown): () => void
}

interface UpgradeRequest {
  url?: string
  headers: Record<string, string | string[] | undefined>
}

/**
 * 路由鉴权策略（DSH 0.3.0 dsh-host-webserver 的 WebAuthPolicy；也可是按请求选择的函数，本插件不用）。
 * 0.3.0 未声明时默认 'required'：请求必须先过宿主围栏（Host / Origin / 跨站）并带有效的宿主登录 cookie。
 * 0.2.x 的 register 只按 kind / path 存路由对象，多出的字段被忽略。
 */
type WebAuthPolicy = 'anonymous' | 'required' | 'deny'

interface WebServerFace {
  registerUpgrade(route: {
    path: string
    handler: (req: UpgradeRequest, socket: unknown, head: Uint8Array) => void
    auth?: WebAuthPolicy
  }): () => void
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    auth?: WebAuthPolicy
  }): () => void
  /** 绑定地址（0.3.0 起为具体 IP 字面量）；宿主围栏把它与回环同等放行，见 fenceHostsOf。 */
  host?: string
}

interface WebRuntimeFace {
  trustedHosts: readonly string[]
}

/**
 * 宿主的信任列表（非回环的可信地址）。DSH 0.1.x 在 webRuntime 服务上；0.2.1 起没有 webRuntime，
 * 由 connection 服务（HostConnectionService）持有。都取不到时返回空表 = 只放行本机回环，不放宽。
 * 每次调用现取：部署方改了信任列表无需重启插件。
 */
export function trustedHostsOf(ctx: unknown): readonly string[] {
  const get = (name: string): unknown => {
    try {
      return (ctx as { get(n: string): unknown }).get(name)
    } catch {
      return undefined
    }
  }
  for (const name of ['webRuntime', 'connection']) {
    const list = (get(name) as Partial<WebRuntimeFace> | undefined)?.trustedHosts
    if (Array.isArray(list)) return list.filter((s): s is string => typeof s === 'string')
  }
  return []
}

/**
 * 插件路由信任围栏实际使用的主机表：宿主信任列表 + webServer 绑定地址（不带端口）。
 * 与 DSH 0.3.0 宿主围栏一致：它在回环与 trustedHosts 之外放行监听器自己的绑定 IP
 * （dsh-client-connection api-request-trust.ts 的 isBindAddressAuthority，取 webServer.host）。
 * DSH 绑在局域网 IP 又没配 trustedHosts 时，原先终端 / SFTP / 预览会被插件自己 403。
 * 取不到 webServer 或其 host 不是 IP 字面量（0.2.x 可能没有该字段）时退回 trustedHostsOf，不放宽。
 */
export function fenceHostsOf(ctx: unknown): readonly string[] {
  const list = trustedHostsOf(ctx)
  const bind = bindHostEntry((getService(ctx, 'webServer') as { host?: unknown } | undefined)?.host)
  return bind === undefined ? list : [...list, bind]
}

/** 宿主 webserver/entry-url 事件收集的入口项（dsh-host-webserver 的 WebEntryUrl）。 */
interface WebEntryUrl {
  label?: string
  url: string
  open?: boolean
}

/**
 * 取带启动 token 的宿主登录地址（局域网访问代理用它换宿主登录 cookie）。
 * DSH 0.2.x 由 connection.authenticatedUrl() 直接给出；0.3.0 起该方法收进 host-authentication-token
 * 插件内部，只经同步事件 webserver/entry-url 对外发布 —— 与宿主 remote-connection 的 tokenLoginUrl 同一取法：
 * 只认与 base 同源、同路径且恰好带一个非空 token 参数的那一项。都取不到时返回 undefined。
 */
export function hostTokenUrl(ctx: unknown, base: string): string | undefined {
  const connection = getService(ctx, 'connection') as { authenticatedUrl?: (base: string) => string } | undefined
  if (typeof connection?.authenticatedUrl === 'function') return connection.authenticatedUrl(base)
  const webServer = getService(ctx, 'webServer')
  const emit = (ctx as { emit?: (thisArg: unknown, name: string, ...args: unknown[]) => unknown }).emit
  if (webServer === undefined || typeof emit !== 'function') return undefined
  const entries: WebEntryUrl[] = []
  try {
    emit.call(ctx, webServer, 'webserver/entry-url', base, entries)
  } catch {
    // 0.3.0 的 ctx.emit 在某个监听器同步抛错时仍会跑完其余监听器，最后抛 AggregateError：
    // 已收集进 entries 的入口仍然有效，不能因别的监听器出错就整体放弃，继续按下面的规则筛选。
  }
  const root = new URL(base)
  const entry = entries.find((candidate) => {
    try {
      const url = new URL(candidate.url)
      const tokens = url.searchParams.getAll('token')
      return url.origin === root.origin && url.pathname === root.pathname && tokens.length === 1 && tokens[0] !== ''
    } catch {
      return false
    }
  })
  return entry?.url
}

/** 现取宿主服务；服务不存在时 cordis 可能抛错，统一当作缺席。 */
function getService(ctx: unknown, name: string): unknown {
  try {
    return (ctx as { get(n: string): unknown }).get(name)
  } catch {
    return undefined
  }
}

export function apply(ctx: Context, config: PluginConfig): void {
  ensurePluginRoot()
  const runtime = createRuntime(config)
  const { log, vault } = runtime

  // 启动时探测一次 ssh2 可用性，把结论写进日志。
  // 这样用户点「连接」之前就能在日志面板看到环境问题，而不是等到失败才知道。
  if (!isSsh2Available()) {
    log.error(
      '',
      'startup',
      'ssh2 不可用：SSH 相关功能将无法使用（主机管理页面仍可正常浏览与编辑）。',
      ssh2LoadFailure()
    )
  } else {
    log.info('', 'startup', 'ssh2 加载成功。')
  }

  // 保险箱只读取结构，不解锁 —— 懒解锁，首次需要凭据时才要求主密码。
  try {
    vault.load()
    log.info('', 'startup', `保险箱已就绪，共 ${vault.listHosts().length} 台主机。`)
  } catch (cause) {
    log.error('', 'startup', '保险箱加载失败。', cause)
  }

  // 局域网访问（远程访问）：读取配置，上次开着就自动拉起（上游地址等宿主 webServer 就绪后补上）。
  const lan = new LanService({
    store: new LanStore(),
    dir: pluginRoot,
    log: (level, message) => log[level]('', 'lan', message)
  })
  runtime.lan = lan
  lan.settings = () => getService(ctx, 'settings') as SettingsFace | undefined
  lan.tokenUrl = (base) => hostTokenUrl(ctx, base)
  ctx.effect(() => () => void lan.dispose(), 'dsh-workspace: lan access')

  // 构造即注册 cordis 服务 `dshWorkspace`；清单让 API 网关能分发浏览器的调用。
  const gateway = new WorkspaceGateway(ctx, runtime)
  const typert = (ctx as unknown as { typert: TypertHost }).typert
  ctx.effect(() => typert.register(HOST_MANIFEST), 'dsh-workspace: typert manifest')

  // 编辑器资源目录：构建产物 lib/assets/，与本文件（lib/index.js）同级。
  // 放在 web 子作用域之外：编辑器资源走远程调用下发，不依赖宿主 HTTP 服务。
  try {
    runtime.web.assetsDir = fileURLToPath(new URL('./assets/', import.meta.url))
  } catch (cause) {
    log.error('', 'startup', '无法定位编辑器资源目录，文件编辑器将不可用。', cause)
  }

  // 终端 WebSocket 与文件传输：只等 webServer 就绪就挂载。
  // 信任列表 trustedHosts 每次请求现取（见 trustedHostsOf）：DSH 0.2.1 起已没有 webRuntime 服务，
  // 改由 connection 服务持有 —— 原先硬依赖 webRuntime，新内核下整组路由不挂载，上传 / 下载 / 终端全部 405。
  const has = (name: string): boolean => {
    try {
      return (ctx as unknown as { get(n: string): unknown }).get(name) !== undefined
    } catch {
      return false
    }
  }
  log.info(
    '',
    'startup',
    `等待宿主 Web 服务：webServer=${has('webServer') ? '已就绪' : '未就绪'}，信任列表来源=${has('webRuntime') ? 'webRuntime' : has('connection') ? 'connection' : '未就绪（仅放行本机回环）'}。`
  )
  const inject = (ctx as unknown as {
    inject(deps: string[], callback: (sub: Context) => void): unknown
  }).inject.bind(ctx)
  inject(['webServer'], (sub) => mountTerminalSocket(sub, runtime))

  // 宿主可选服务：插件管理器（自更新）与会话（本地文件管理按会话取工作区根目录）。
  // 放进 inject 子作用域：服务不存在时对应功能提示不可用，不影响其余部分。
  inject(['pluginManager'], (sub) => {
    sub.effect(() => {
      runtime.host.pluginManager = (sub as unknown as { pluginManager: PluginManagerLike }).pluginManager
      return () => {
        runtime.host.pluginManager = undefined
      }
    }, 'dsh-workspace: plugin manager')
  })
  inject(['sessions'], (sub) => {
    sub.effect(() => {
      runtime.host.sessions = (sub as unknown as { sessions: SessionsLike }).sessions
      return () => {
        runtime.host.sessions = undefined
      }
    }, 'dsh-workspace: sessions')
  })
  inject(['sessionPersistence'], (sub) => {
    sub.effect(() => {
      runtime.host.sessionPersistence = (sub as unknown as { sessionPersistence: SessionPersistenceLike }).sessionPersistence
      return () => {
        runtime.host.sessionPersistence = undefined
      }
    }, 'dsh-workspace: session persistence')
  })

  // 任务页（方案 3.7）的宿主内部对象适配层：只做结构探测，构造或监听失败都不影响插件其余部分。
  ctx.effect(() => {
    try {
      const internal = createHostInternal(ctx as unknown as ProbeContext)
      runtime.host.internal = internal
      return () => {
        runtime.host.internal = undefined
        internal.dispose()
      }
    } catch (cause) {
      log.warn('', 'startup', `任务页宿主适配层初始化失败，任务页数据将不可用：${cause instanceof Error ? cause.message : String(cause)}`)
      return () => undefined
    }
  }, 'dsh-workspace: host internal')

  // P1：远程会话的 Agent 工具。只在会话 cwd 属于远程工作区时接管内置工具，本地会话零影响；
  // 例外是 open_in_sidebar（本机 / 远程都注册，受「侧边栏」偏好 openInSidebar 控制，切换即时生效）。
  // 主机配置「远程会话保留本机 shell」：getHost 读明文字段，保险箱上锁时也能读到。
  const keepLocalShell = (hostId: string): boolean => runtime.vault.getHost(hostId)?.allowLocalShell === true
  // 主机配置「远程会话可用内置文件工具读写本机文件」：同样读明文字段。文件工具每次调用现读（即时生效）。
  const keepLocalFiles = (hostId: string): boolean => runtime.vault.getHost(hostId)?.allowLocalFiles === true
  /** 当前实际保留着本机 shell 的 Agent：提示词据此说明（随主机配置变化即时增删）。 */
  const localShellAgents = new WeakSet<object>()
  /** 本地会话注入私有环境变量用的载体：宿主 shellEnv 就绪后才注入。 */
  const localEnv = new LocalEnvCarrier()
  inject(['shellEnv'], (sub) => {
    sub.effect(
      () =>
        localEnv.mount((sub as unknown as { shellEnv: ShellEnvLike }).shellEnv, runtime.vault, (error) =>
          log.error('', 'agent', '私有环境变量：登记到宿主 shellEnv 失败，本地会话不会注入', error)
        ),
      'dsh-workspace: private env'
    )
  })
  ctx.effect(
    () =>
      mountAgentTools(ctx, {
        rt: runtime,
        bindings: runtime.bindings,
        preimages: runtime.preimages,
        defineTool: defineTool as (d: unknown) => unknown,
        openInSidebar: {
          enabled: () => runtime.prefs.get().sidebar.openInSidebar,
          subscribe: (listener) => runtime.prefs.subscribe(() => listener())
        },
        keepLocalShell,
        keepLocalFiles,
        // 保存主机后已打开的远程会话即时同步（打开 / 关闭都不用重建会话）。
        subscribeHosts: (listener) => runtime.vault.subscribe(listener),
        localShellAgents,
        localEnv
      }),
    'dsh-workspace: agent tools'
  )
  inject(['systemPrompt'], (sub) => mountRemotePrompt(sub, runtime, localShellAgents))
  inject(['systemPrompt'], (sub) => mountPrivateEnvPrompt(sub, runtime, localEnv))
  // issue #16：宿主指令加载器只读本机文件，远程会话的项目 AGENTS.md 先镜像进占位目录再交给它读。
  ctx.effect(() => {
    const mirror = new InstructionsMirror({ source: runtime.files, log: (hostId, message) => runtime.log.warn(hostId, 'instructions', message) })
    return mountInstructionsMirror(ctx, { mirror, resolveBinding: (cwd) => runtime.bindings.resolve(cwd) })
  }, 'dsh-workspace: remote instructions mirror')

  // 作用域记忆：可选宿主服务逐个注入（headless 环境可能没有 workspaceRegistry / sessionTitle）。
  const memory = runtime.memory
  for (const name of ['workspaceRegistry', 'llm', 'sessionTitle', 'sessionQuery', 'agentDefaultModel'] as const) {
    inject([name], (sub) => {
      sub.effect(() => {
        const service = (sub as unknown as Record<string, unknown>)[name]
        // DSH 0.4.0 起工作区实体没有 path：统一经适配层读取（见 workspace/host-registry.ts）。
        ;(memory.refs as Record<string, unknown>)[name] = name === 'workspaceRegistry' ? adaptWorkspaceRegistry(service) : service
        return () => {
          delete (memory.refs as Record<string, unknown>)[name]
        }
      }, `dsh-workspace: memory ${name}`)
    })
  }
  inject(['systemPrompt'], (sub) => mountMemoryPrompt(sub, memory))

  // Agent 工具 create_workspace / list_workspaces（本机 / 远程会话都注册，受偏好 workspaceTools 控制）。
  // workspaceRegistry 复用上面记忆模块注入的引用；sessionController 只有 openSession 用到，同样按可选服务注入。
  const hostRefs: { sessionController?: SessionControllerLike } = {}
  inject(['sessionController'], (sub) => {
    sub.effect(() => {
      hostRefs.sessionController = (sub as unknown as { sessionController: SessionControllerLike }).sessionController
      return () => {
        hostRefs.sessionController = undefined
      }
    }, 'dsh-workspace: session controller')
  })
  ctx.effect(
    () =>
      mountWorkspaceTools(ctx, {
        deps: {
          registry: () => (memory.refs as { workspaceRegistry?: unknown }).workspaceRegistry as RegistryLike | undefined,
          sessions: () => hostRefs.sessionController,
          hosts: () => runtime.vault.listHosts(),
          bindings: () => runtime.bindings.list(),
          // 路径可能是 SSH 视角（SFTP 根不同的主机，issue #17）：先按 SFTP 视角查，再查原样路径。
          remoteStat: async (hostId, p) => {
            const view = await runtime.paths.view(hostId)
            for (const candidate of [...new Set([view.toSftp(p) ?? p, p])]) {
              const info = await runtime.files.statPath(hostId, candidate)
              if (info !== undefined) return info.type === 'dir' ? 'dir' : info.type === 'file' ? 'file' : 'other'
            }
            return undefined
          },
          remoteMkdirp: async (hostId, p) => {
            const view = await runtime.paths.view(hostId)
            await runtime.files.mkdirp(hostId, view.toSftp(p) ?? p)
            runtime.log.info(hostId, 'workspace', `Agent 创建工作区时新建了远程目录 ${p}`)
          },
          createRemote: (input) => gateway.createRemoteWorkspace(input)
        },
        defineTool: defineTool as (d: unknown) => unknown,
        enabled: () => runtime.prefs.get().sidebar.workspaceTools,
        subscribe: (listener) => runtime.prefs.subscribe(() => listener()),
        log: (message, error) => log.error('', 'agent', message, error)
      }),
    'dsh-workspace: workspace tools'
  )
  ctx.effect(() => mountMemoryEvents(ctx, memory, defineTool as (d: unknown) => unknown), 'dsh-workspace: memory events')

  // 所有副作用都挂在 fiber 上，卸载/重载时自动回收。
  // 连接池尤其重要：不回收会留下常驻 SSH 连接与 keepalive 定时器。
  ctx.effect(() => () => runtime.dispose(), 'dsh-workspace.teardown')
}

/**
 * 系统提示词：告诉远程会话的模型「工具作用于哪台主机、用什么路径」。
 * 本地会话返回空串 —— 提示词不能对本地会话生效（dsh-remote issue #13）。
 */
function mountRemotePrompt(ctx: Context, runtime: WorkspaceRuntime, localShellAgents: WeakSet<object>): void {
  const prompt = (ctx as unknown as {
    systemPrompt: {
      section(section: { name: string; order: number; text: (input: { scope?: unknown }) => string }): unknown
      getSectionOrder(name: string): number
    }
  }).systemPrompt
  let order = 1000
  try {
    order = prompt.getSectionOrder('WEB_SURFACE')
  } catch {
    /* 宿主未定义该锚点：用默认顺序 */
  }
  const disposer = prompt.section({
    name: 'dsh-workspace:remote',
    order,
    text: ({ scope }) => {
      const cwd = (scope as { session?: { header?: { cwd?: string } } } | undefined)?.session?.header?.cwd
      const binding = runtime.bindings.resolve(cwd)
      if (binding === undefined) return ''
      const host = runtime.vault.listHosts().find((h) => h.id === binding.hostId)
      const label = host === undefined ? binding.hostId : `${host.label} (${host.username}@${host.hostname}:${host.port})`
      // 以会话实际状态为准（随配置即时同步）；拿不到会话对象时退回主机配置，提示词用「如果有」措辞兜底。
      const keep = (typeof scope === 'object' && scope !== null && localShellAgents.has(scope)) || host?.allowLocalShell === true
      // 文件读写无会话级状态机（每次调用现读开关），提示词直接按主机配置判断。
      return remotePromptText(binding, label, keep, host?.allowLocalFiles === true)
    }
  })
  if (typeof disposer === 'function') ctx.effect(() => disposer as () => void, 'dsh-workspace: remote prompt')
}

/** 系统提示词：告诉模型当前工作区有哪些私有环境变量（只有名称与备注）。没有生效变量时返回空串。 */
function mountPrivateEnvPrompt(ctx: Context, runtime: WorkspaceRuntime, localEnv: LocalEnvCarrier): void {
  const prompt = (ctx as unknown as {
    systemPrompt: { section(section: { name: string; order: number; text: (input: { scope?: unknown }) => string }): unknown }
  }).systemPrompt
  const disposer = prompt.section({
    name: 'dsh-workspace:private-env',
    order: 1001,
    text: ({ scope }) => {
      const cwd = (scope as { session?: { header?: { cwd?: string } } } | undefined)?.session?.header?.cwd
      if (cwd === undefined) return ''
      const binding = runtime.bindings.resolve(cwd)
      // 本地会话注入不了（宿主没有 shellEnv）时不声明，免得模型引用不存在的变量。
      if (binding === undefined && !localEnv.ready) return ''
      return privateEnvPromptText(resolvePrivateEnv(runtime.vault, binding?.localPath ?? cwd), binding !== undefined)
    }
  })
  if (typeof disposer === 'function') ctx.effect(() => disposer as () => void, 'dsh-workspace: private env prompt')
}

/** 注册终端 WebSocket 升级路由，并在前面挡一道与 /api 网关一致的信任围栏。 */
function mountTerminalSocket(ctx: Context, runtime: WorkspaceRuntime): void {
  const face = ctx as unknown as { webServer: WebServerFace & { port?: number } }
  // 每次请求现取：信任列表 + 绑定地址（见 fenceHostsOf）。
  const trustedHosts = (): readonly string[] => fenceHostsOf(ctx)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })
  runtime.log.info('', 'startup', `宿主 Web 服务已就绪（端口 ${face.webServer.port ?? '未知'}），开始挂载终端与文件传输路由。`)

  // 挂载状态随本作用域的生命周期：服务撤下时自动回到「未挂载」，界面据此提示。
  ctx.effect(() => {
    runtime.web.mounted = true
    return () => {
      runtime.web.mounted = false
      runtime.log.warn('', 'startup', '宿主 Web 服务已撤下，终端与文件传输路由随之卸载。')
    }
  }, 'dsh-workspace: web mounted flag')

  ctx.effect(
    () =>
      face.webServer.registerUpgrade({
        path: TERMINAL_WS_PATH,
        // 0.3.0：先过宿主围栏 + 宿主登录 cookie（同源页面发起的 WebSocket 带 cookie），handler 内再过插件围栏。
        auth: 'required',
        handler: (req, socket, head) => {
          // 每次请求现读 trustedHosts：部署方更新信任列表后无需重启插件即生效。
          if (!isTrustedRequest(req, trustedHosts())) {
            // 带上 Origin：页面来源与宿主地址不一致（如桌面版自定义页面来源）时，靠它判断是哪一种被拒。
            runtime.log.warn(
              '',
              'terminal',
              '拒绝了一次不受信任的终端连接请求。',
              `host=${String(req.headers.host ?? '')} origin=${String(req.headers.origin ?? '')} sec-fetch-site=${String(req.headers['sec-fetch-site'] ?? '')}`
            )
            ;(socket as Duplex).destroy()
            return
          }
          const terminalId = terminalIdFromUrl(req.url)
          if (terminalId === undefined) {
            ;(socket as Duplex).destroy()
            return
          }
          wss.handleUpgrade(req as unknown as IncomingMessage, socket as Duplex, Buffer.from(head), (ws) => {
            attachSocket(runtime.terminals, ws as unknown as SocketLike, terminalId)
          })
        }
      }),
    'dsh-workspace: terminal WebSocket'
  )

  ctx.effect(
    () => () => {
      for (const client of wss.clients) client.terminate()
      wss.close()
    },
    'dsh-workspace: terminal WebSocket server'
  )

  // 文件上传 / 下载：流式对接 SFTP，挡在同一道信任围栏之后（围栏在 handler 内部）。
  ctx.effect(
    () =>
      face.webServer.register({
        kind: 'prefix',
        path: SFTP_HTTP_PREFIX,
        auth: 'required',
        handler: createSftpHttpHandler({
          rt: runtime,
          fs: runtime.files,
          localFs: runtime.localFiles,
          trustedHosts: trustedHosts,
          maxUploadBytes: runtime.config.maxUploadMegabytes * 1024 * 1024
        })
      }),
    'dsh-workspace: sftp HTTP routes'
  )

  // 离线安装包上传（只检查不安装，确认后经 updateInstall 安装）。
  ctx.effect(
    () =>
      face.webServer.register({
        kind: 'prefix',
        path: UPDATE_HTTP_PREFIX,
        auth: 'required',
        handler: createUpdateHttpHandler({
          updater: runtime.updater,
          dir: path.join(pluginRoot(), 'updates'),
          log: runtime.log,
          trustedHosts: trustedHosts
        })
      }),
    'dsh-workspace: update upload route'
  )

  // 编辑器资源的 HTTP 入口（网页版可用；前端默认走远程调用，这里仅作补充）。
  // 加载方都在 DSH 页面同源上下文（主框架 import()、主框架创建的 Worker），带宿主 cookie，0.3.0 下 'required' 可用。
  const assetsDir = runtime.web.assetsDir
  if (assetsDir !== undefined) {
    ctx.effect(
      () =>
        face.webServer.register({
          kind: 'prefix',
          path: ASSETS_PREFIX,
          auth: 'required',
          handler: createAssetsHandler(assetsDir, trustedHosts)
        }),
      'dsh-workspace: static assets'
    )
  }
  // 远程 HTML 预览：令牌鉴权（见 preview-route.ts），经 SFTP 读取。
  const previewHandler = createPreviewHandler({
    grants: runtime.previews,
    trustedHosts: trustedHosts,
    open: async (hostId, remotePath) => {
      const d = await (isLocalId(hostId) ? runtime.localFiles : runtime.files).openDownload(hostId, remotePath)
      return { stream: d.stream, size: d.size }
    }
  })
  // DSH 0.2.x：命名路由，宿主不做 cookie 鉴权，凭路径令牌访问。
  // 0.3.0 上这条路由到不了（下面的截获先接管），声明 'required' 只是兜底：万一截获失效也不会变成匿名可访问。
  ctx.effect(
    () => face.webServer.register({ kind: 'prefix', path: PREVIEW_PREFIX, auth: 'required', handler: previewHandler }),
    'dsh-workspace: html preview route'
  )
  // DSH 0.3.0：宿主会以「无 cookie / 跨站 / Origin: null」拒掉沙箱 iframe 发出的子资源请求，
  // 所以在宿主鉴权之前的 webserver/request 里截获预览前缀，仍由同一个处理函数校验令牌与 Host（见 preview-intercept.ts）。
  // 监听器挂在本 webServer 子作用域上（ctx.on 随作用域回收）；0.2.x 没有该事件，监听器不会被调用。
  ;(ctx as unknown as {
    on(name: string, listener: (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>): () => void
  }).on('webserver/request', createPreviewInterceptor(previewHandler))
  // 移动端 H5 独立页面：只对局域网反代提供（门禁在 handler 内部），资源目录 lib/mobile/ 与本文件同级。
  let mobileDir: string | undefined
  try {
    mobileDir = fileURLToPath(new URL('./mobile/', import.meta.url))
  } catch (cause) {
    runtime.log.error('', 'startup', '无法定位移动端页面资源目录，H5 页面将不可用。', cause)
  }
  if (mobileDir !== undefined) {
    const dir = mobileDir
    ctx.effect(
      () => face.webServer.register({ kind: 'prefix', path: MOBILE_PREFIX, auth: 'required', handler: createMobileHandler(dir, trustedHosts) }),
      'dsh-workspace: mobile h5 route'
    )
  }
  // H5 浏览器面板的本机端口转发（仅反代可用；拒绝 DSH 自身端口与反代端口，见 mobile-fwd-route.ts）。
  ctx.effect(
    () =>
      face.webServer.register({
        kind: 'prefix',
        path: MOBILE_FWD_PREFIX,
        // 只经局域网反代访问：反代改写成回环同源请求并注入宿主 cookie，所以 'required' 可用。
        auth: 'required',
        handler: createForwardHandler({
          trustedHosts,
          deniedPorts: () => [face.webServer.port, runtime.lan?.status(false).config.port].filter((p): p is number => typeof p === 'number')
        })
      }),
    'dsh-workspace: mobile h5 port forward'
  )
  // 局域网访问：代理的上游 = 本机 webServer；whoami 路由给本机页面下发修改配置用的本机凭证。
  const lan = runtime.lan
  if (lan !== undefined) {
    const server = face.webServer as WebServerFace & { port?: number; protocol?: string }
    ctx.effect(() => {
      lan.upstream = typeof server.port === 'number' ? { protocol: server.protocol === 'https:' ? 'https:' : 'http:', port: server.port } : undefined
      lan.onUpstreamChange()
      return () => {
        lan.upstream = undefined
        lan.onUpstreamChange()
      }
    }, 'dsh-workspace: lan upstream')
    ctx.effect(
      () => face.webServer.register({ kind: 'exact', path: LAN_WHOAMI_PATH, auth: 'required', handler: createWhoamiHandler(() => lan.localKey) }),
      'dsh-workspace: lan whoami route'
    )
  }
  runtime.log.info('', 'startup', '终端与文件传输路由挂载完成。')
}
