/*
 * @Description: 为远程会话的 Agent 注册同名工具（遮蔽内置实现），本地会话只多一个 open_in_sidebar
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/register.ts
 *
 * 机制（已用真实 ToolRuntime 验证，见 shadow.test.ts）：
 *   agent/created → 会话 cwd 反查绑定 → 是远程工作区才在该 Agent 的作用域注册同名工具。
 *   挂载时另补扫一轮已存在的 Agent（宿主 agents.list()）：插件重载后已打开的会话不能丢接管（issue #11）。
 *   注册的定义 = 内置定义（参数、输出 schema、render、界面卡片原样保留）+ 替换后的 execute。
 *   本地会话默认不接管任何内置工具 → 内置工具的清单与行为与未安装本插件时完全相同。
 *   例外 1：open_in_sidebar（方案 3.6）本机 / 远程会话都注册（偏好可关），并遮蔽 BS 的 sidebar_open。
 *   例外 2：保险箱里配置了私有环境变量时，本地会话的 shell（注入 + 输出打码）与读文件类工具（只打码）
 *           被透传式接管 —— 执行的仍是内置实现（见 mountLocalSecrets）。
 *
 * 不用全局「当前主机」路由：dsh-remote 曾因此把 A 会话的命令打到 B 会话的机器上（其 issue #25）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceRuntime } from '../runtime.js'
import type { BindingStore, RemoteBinding } from '../workspace/bindings.js'
import { execRootOf, isLocalHostPath, pathKey } from '../workspace/bindings.js'
import { ensureExecRoot } from '../ssh/path-view.js'
import { SshAgentBackend, type AgentBackend } from './backend.js'
import type { PreimageStore } from './preimages.js'
import {
  remoteBash,
  remoteEdit,
  remoteGlob,
  remoteGrep,
  remoteRead,
  remoteWrite,
  renderBash,
  type BashValue,
  type ReadCaps,
  type RemoteToolEnv,
  type ToolExec
} from './remote-tools.js'
import { UPLOAD_TOOL_NAME, uploadToolDefinition, type UploadDeps } from './upload-tool.js'
import type { AttachmentService } from './upload-source.js'
import { createRemotePresent, turnBoundarySourceOf, type PresentExec } from './present-tool.js'
import { openToolDefinition, type OpenToolDeps } from './open-tool.js'
import { BS_OPEN_TOOL_NAME, OPEN_TOOL_NAME } from '../wire/open-in-sidebar.js'
import { createMasker, resolvePrivateEnv, withNotInjectedHint } from '../secrets/private-env.js'
import { posixRename, pwshRename, type LocalEnvCarrier } from '../secrets/local-env.js'

interface ToolDefinitionLike {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
  [key: string]: unknown
}

interface ScopedTools {
  get(name: string, scope?: unknown): ToolDefinitionLike | undefined
  register(definition: unknown): () => void
  restrict(filter: { deny?: string[]; allow?: string[] }): () => void
}

interface AgentLike {
  ctx: {
    inject(
      deps: string[],
      callback: (c: { tools: ScopedTools; on?: (event: string, listener: (...args: never[]) => unknown) => () => void }) => void
    ): { dispose(): unknown }
  }
  session: { id?: string; header: { cwd?: string } }
}

/**
 * 本地 shell 工具：远程会话里默认隐藏，否则模型可能在本机执行命令。
 * 主机配置 allowLocalShell 打开时保留它们 —— 此时命令确实跑在本机（主机表单有警示、日志留痕、提示词说明）。
 */
const LOCAL_SHELLS = ['pwsh', 'powershell', 'cmd']

/**
 * 远程会话里一律屏蔽的内置工具：只在本机执行（声明 host: 'bound'，宿主按本机处理），插件又没有远程实现，
 * 放着不管模型调用时会读写本机占位目录。
 * - apply_patch：DSH 0.3.0 起随 edit 默认开启（升级指南 v0.2.3-alpha.2/apply-patch-default-on）。
 * - read_image：有附件存储时注册。不并入 allowLocalFiles 的按路径分发 —— 远程路径没有可用实现，直接屏蔽最稳妥。
 */
const LOCAL_ONLY_TOOLS = ['apply_patch', 'read_image']

/**
 * 拿不到内置定义、无法包装接管时（PTC 根 / 根注册表不可用）必须屏蔽的本机文件与 shell 工具，
 * 名字与正常路径里接管 / 隐藏的工具一致。
 */
const LOCAL_FILE_AND_SHELL_TOOLS = ['read', 'write', 'edit', 'glob', 'grep', 'bash', ...LOCAL_SHELLS, ...LOCAL_ONLY_TOOLS]

/** PTC 根注册表唯一的直接调用入口（@deepseek-ai/dsh-tools 的 RUN_CODE_NAME；旧宿主没有该导出，这里写死）。 */
const RUN_CODE_TOOL = 'run_code'

/**
 * 本地会话里注入私有环境变量的 shell 工具 → 各自的改名前缀写法（前缀里没有值，见 secrets/local-env.ts）。
 * cmd 不在其中：set 语句遇到值里的引号 / 百分号不可靠，宁可不注入。
 */
const LOCAL_SECRET_SHELLS: Record<string, (names: string[]) => string> = {
  bash: posixRename,
  pwsh: pwshRename,
  powershell: pwshRename
}

/**
 * 本地会话里只打码、不注入的工具：都是「把本机内容读进模型上下文」的出口
 *（cmd 的输出、文件读取与搜索、后台任务的输出）。宿主没有的工具跳过。
 */
const LOCAL_SECRET_MASK_ONLY = ['cmd', 'read', 'grep', 'job_output']

export interface AgentToolsDeps {
  rt: WorkspaceRuntime
  bindings: BindingStore
  preimages: PreimageStore
  /** 测试替身：自定义后端（默认 SSH）。 */
  backendFor?: (binding: RemoteBinding) => AgentBackend
  /**
   * 工作区在 exec 视角下的根目录（issue #17）。默认：经路径映射推算 + exec 自检，旧绑定顺带补写 execPath；
   * 传了 backendFor（测试替身）而没传本项时，直接用绑定登记的 exec 根。
   */
  execRootFor?: (binding: RemoteBinding) => Promise<string>
  /** 本机没有内置 bash 时用来定义远程 bash（运行时从宿主取 @deepseek-ai/dsh-tools 的 defineTool）。 */
  defineTool?: (definition: unknown) => unknown
  /**
   * open_in_sidebar 的开关（偏好 sidebar.openInSidebar）与变化订阅。不传（或没有 defineTool）则不注册，
   * 此时本地会话仍保持「不注册任何东西」。
   */
  openInSidebar?: { enabled(): boolean; subscribe(listener: () => void): () => void }
  /**
   * 该主机的远程会话是否保留本机 shell（主机配置 allowLocalShell）。不传 = 一律隐藏。
   * 挂载时读一次，之后每次 subscribeHosts 通知再读，已打开的会话从下一轮对话起按新配置生效。
   */
  keepLocalShell?: (hostId: string) => boolean
  /**
   * 该主机的远程会话是否允许内置文件工具读写本机文件（主机配置 allowLocalFiles）。
   * 与 keepLocalShell 不同，这里不做「挂载时读一次」：五工具按路径分发，每次调用现读（即时生效）。
   */
  keepLocalFiles?: (hostId: string) => boolean
  /** 主机配置变化订阅（保险箱写盘后通知）。不传 = 只在挂载时读一次。 */
  subscribeHosts?: (listener: () => void) => () => void
  /**
   * 当前实际保留着本机 shell 的 Agent（系统提示词据此说明 pwsh 跑在本机），随配置变化即时增删。
   * 提示词以它为准而不是只看主机配置：两者在同步完成前的瞬间可能不一致。
   */
  localShellAgents?: WeakSet<object>
  /** 本地会话注入私有环境变量的载体（宿主 shellEnv）。不传或未就绪 = 本地只打码、不注入。 */
  localEnv?: LocalEnvCarrier
}

/**
 * 从内置 read 的参数说明里取默认行数（render 依赖它，两边必须一致）。
 *
 * 不能对整个 parameters 取「第一个 Defaults to N.」：内置 read 的 offset 说明是
 * 「1-based first line to return. Defaults to 1.」，且 offset 排在 limit 之前，
 * 于是抓到的是 1 —— 远程 read 每次只返回一行，且 limit 参数一律被拒
 * （limit must be less than or equal to 1）。所以只读 limit 属性自己的说明；
 * 取不到（没有 limit，或说明里没写默认值）就用 2000，绝不回退到整段文本，
 * 否则又会抓到别的属性的数字。
 */
export function readLimitOf(builtin: ToolDefinitionLike | undefined): number {
  const params = (builtin?.parameters ?? {}) as { limit?: { description?: unknown }; properties?: { limit?: { description?: unknown } } }
  // 兼容扁平形状（dsh-tool-fs 当前写法）与 JSON Schema 的 properties 包裹
  const limit = params.properties?.limit ?? params.limit
  const match = /Defaults to (\d+)\./.exec(String(limit?.description ?? ''))
  const n = match === null ? NaN : Number(match[1])
  return Number.isInteger(n) && n > 0 ? n : 2000
}

interface SchemaNode {
  oneOf?: unknown
  additionalProperties?: unknown
  properties?: Record<string, { const?: unknown } | undefined>
}

/**
 * 宿主内置 bash 的前台结果是否接受 cwd 字段（issue #14）。
 *
 * - DSH 0.2.1-rc.2 起：output.schema 顶层 oneOf（background / promoted / foreground），foreground 分支 cwd 必填；
 *   不带 cwd 三个分支全不匹配 → 「matched 0」，命令实际执行了但结果被丢弃。
 * - DSH 0.2.0 及更早：foreground 结构 additionalProperties: false 且没有 cwd，带上反而校验失败。
 * 所以不能无条件加或不加，只能读宿主声明的 schema 决定。找不到 schema（宿主不校验）时保留：多余字段无害，
 * 内置 render 的 presentationMeta 还会读它；找到了却认不出 foreground 分支时不加，退回旧行为。
 */
export function bashOutputAcceptsCwd(builtin: ToolDefinitionLike | undefined): boolean {
  const schema = (builtin?.output as { schema?: SchemaNode } | undefined)?.schema
  if (schema === undefined || schema === null || typeof schema !== 'object') return true
  const branches = (Array.isArray(schema.oneOf) ? schema.oneOf : [schema]) as SchemaNode[]
  const foreground = branches.find((b) => b?.properties?.kind?.const === 'foreground')
  if (foreground === undefined) return false
  return foreground.properties?.cwd !== undefined || foreground.additionalProperties !== false
}

/** 按宿主 schema 裁剪远程 bash 的前台结果：宿主不接受 cwd 时去掉它（其余字段两代宿主一致）。 */
export function adaptBashValue(value: BashValue, keepCwd: boolean): BashValue {
  if (keepCwd) return value
  const { cwd: _cwd, ...rest } = value
  return rest
}

/**
 * 内置定义换掉 execute 得到接管副本（参数、输出 schema、render、界面卡片原样保留）。
 * DSH 0.3.0 起定义带 host（'bound' = 按 exec.host 在调用目标主机上执行）以及执行主机注册表设置的 origin / resolveHost，
 * 这些描述的都是内置 execute；契约要求「替换 execute 的副本声明自己 body 的模式」（dsh-tools contracts.ts ToolDefinition.host）。
 * 副本自己按绑定找远程主机、不读 exec.host，所以声明 'independent' 并去掉 origin / resolveHost，
 * 否则宿主仍会按 bound 为它解析目标主机。旧宿主（0.2.x）的定义没有 host 字段：不多加字段，只换 execute。
 */
function withExecute(builtin: ToolDefinitionLike, execute: (args: unknown, exec: unknown) => Promise<unknown>): ToolDefinitionLike {
  const { origin: _origin, resolveHost: _resolveHost, ...rest } = builtin
  return 'host' in builtin ? { ...rest, host: 'independent', execute } : { ...rest, execute }
}

/**
 * 挂载 Agent 工具。返回清理函数（插件卸载时释放所有作用域注册）。
 */
export function mountAgentTools(ctx: Context, deps: AgentToolsDeps): () => void {
  const c = ctx as unknown as {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void
    emit(event: string, ...args: unknown[]): void
    waterfall?: (event: string, ...args: unknown[]) => Promise<unknown>
    get(name: string): unknown
  }
  const scopes = new Map<AgentLike, { dispose(): unknown }>()
  const backends = new Map<string, AgentBackend>()
  const backendFor =
    deps.backendFor ??
    ((binding: RemoteBinding): AgentBackend => {
      // 每台主机一个后端实例：远端能力探测（rg / GNU find）按主机缓存一次。
      let backend = backends.get(binding.hostId)
      if (backend === undefined) {
        backend = new SshAgentBackend(deps.rt, binding.hostId)
        backends.set(binding.hostId, backend)
      }
      return backend
    })

  const execRootFor =
    deps.execRootFor ??
    (deps.backendFor !== undefined
      ? async (binding: RemoteBinding): Promise<string> => execRootOf(binding)
      : async (binding: RemoteBinding): Promise<string> => {
          const paths = deps.rt.paths
          const result = await ensureExecRoot(binding, {
            view: await paths.view(binding.hostId),
            probeExecDir: (p) => paths.probeDir(binding.hostId, p),
            persist: (execPath) => {
              deps.bindings.setExecPath(binding.localPath, execPath)
              deps.rt.log.info(binding.hostId, 'agent', `远程工作区 ${binding.remotePath} 的 SSH 命令路径登记为 ${execPath}`)
            }
          })
          if (!result.ok) {
            // 自检失败不阻断会话：read / write 走 SFTP 仍可用，bash / glob / grep 报错时附带说明（workdirMissingHint）。
            deps.rt.log.warn(
              binding.hostId,
              'agent',
              `自检：远程工作区 ${binding.remotePath} 在 SSH 命令通道里不存在（${result.execPath}）。该主机的 SFTP 根可能与 SSH 根不同，bash / glob / grep / git 将无法在工作区内执行。`
            )
          }
          return result.execPath
        })

  /** 远程路径换回 SFTP 视角（交给侧栏打开的路径；侧栏文件浏览走 SFTP）。 */
  const clientPath =
    deps.backendFor !== undefined
      ? undefined
      : async (binding: RemoteBinding, execPath: string): Promise<string> => (await deps.rt.paths.view(binding.hostId)).toSftp(execPath) ?? execPath

  const sandboxMode = async (exec: ToolExec): Promise<string | undefined> => {
    const policy = c.get('sandboxPolicy') as { resolve(input: object): unknown } | undefined
    if (policy === undefined || exec.agent === undefined) return undefined
    const resolved = (await policy.resolve({ session: exec.agent.session })) as { mode?: string } | undefined
    return resolved?.mode
  }

  /**
   * 对工具返回值里的私有环境变量值打码（[REDACTED:名称]）。每次现取：保存 / 删除变量、解锁保险箱后下一次调用即生效。
   * 没有变量或保险箱上锁时原样返回（上锁时本来也没有注入）。绝不抛错 —— 打码失败不能让命令结果丢掉。
   */
  const mask = <T,>(value: T): T => {
    try {
      const masker = createMasker(deps.rt.vault)
      return masker === undefined ? value : masker(value)
    } catch {
      return value
    }
  }

  /** 执行工具并对结果打码；抛出的错误同样会进模型上下文，消息也要打码。 */
  const masked = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return mask(await run())
    } catch (error) {
      if (error instanceof Error) {
        const message = mask(error.message)
        // 原地改消息：保留错误的类型与 code，宿主据此分类。
        if (message !== error.message) {
          try {
            error.message = message
          } catch {
            throw new Error(message)
          }
        }
      }
      throw error
    }
  }

  const envFor = (binding: RemoteBinding, caps: ReadCaps): RemoteToolEnv => ({
    binding,
    backend: backendFor(binding),
    preimages: deps.preimages,
    caps,
    sandboxMode,
    // 生效范围按占位目录（绑定的本机路径）匹配，与本地工作区用同一种写法。
    privateEnv: () => resolvePrivateEnv(deps.rt.vault, binding.localPath),
    observe: (target, observation, exec) => c.emit('fs/observed', target, observation, exec),
    intent: async (event, target, exec) =>
      typeof c.waterfall === 'function' ? await c.waterfall(event, target, exec, () => Promise.resolve(undefined)) : undefined
  })

  /** 执行时再核对一次：会话若已不在这个远程工作区（极端情况），拒绝而不是操作错的机器。 */
  const guard = (binding: RemoteBinding, exec: ToolExec): void => {
    const now = deps.bindings.resolve(exec.agent?.session.header.cwd)
    if (now === undefined || pathKey(now.localPath) !== pathKey(binding.localPath)) {
      throw new Error('this session is no longer bound to the remote workspace; start a new session in the workspace')
    }
  }

  // ---------------------------------------------------------------- open_in_sidebar（本机与远程会话都注册）
  const openSwitch = deps.defineTool !== undefined ? deps.openInSidebar : undefined
  /** 每个 Agent 的 open_in_sidebar 清理函数（撤销偏好订阅与注册）。 */
  const openOffs = new Map<AgentLike, () => void>()
  const openDeps: OpenToolDeps = {
    // 模型给的路径是 exec 视角：相对路径按 exec 根解析，交给侧栏前再换回 SFTP 视角。
    resolveBinding: (cwd) => {
      const b = deps.bindings.resolve(cwd)
      return b === undefined ? undefined : { ...b, remotePath: execRootOf(b) }
    },
    remoteStat: (binding, p) => backendFor(binding).stat(p),
    ...(clientPath !== undefined ? { clientPath } : {})
  }

  /**
   * 在 Agent 作用域注册 open_in_sidebar，并遮蔽 BS 的 sidebar_open（存在时）：
   * 优先 restrict 从清单里去掉（模型只看到一个打开工具）；restrict 不可用 / 抛错时用同一实现同名注册遮蔽，
   * 这样无论哪种情况都不会让 BS 的实现执行（它只会把请求排进 BS 自己的侧栏队列）。
   * BS 不存在时什么也不做 —— restrict 未知工具名会抛错，所以先 get 再处理。
   * 偏好 sidebar.openInSidebar 变化时即时注册 / 撤销（不用重开会话）。
   */
  const mountOpen = (agent: AgentLike, tools: ScopedTools): void => {
    // inject 回调可能因 tools 服务重建而重跑：先清掉上一轮的订阅。
    openOffs.get(agent)?.()
    const define = deps.defineTool as (definition: unknown) => unknown
    const register = (): (() => void) => {
      const offs: Array<() => void> = [tools.register(define(openToolDefinition(openDeps)))]
      if (tools.get(BS_OPEN_TOOL_NAME, agent) !== undefined) {
        try {
          offs.push(tools.restrict({ deny: [BS_OPEN_TOOL_NAME] }))
        } catch {
          try {
            offs.push(tools.register(define(openToolDefinition(openDeps, BS_OPEN_TOOL_NAME))))
          } catch (error) {
            deps.rt.log.error('', 'agent', `遮蔽 ${BS_OPEN_TOOL_NAME} 失败`, error)
          }
        }
      }
      return () => {
        for (const off of offs.reverse()) {
          try {
            off()
          } catch {
            /* 作用域已随 Agent 释放：注册已被一并撤下 */
          }
        }
      }
    }
    let off: (() => void) | undefined
    const sync = (): void => {
      const on = openSwitch?.enabled() === true
      if (on && off === undefined) {
        try {
          off = register()
        } catch (error) {
          deps.rt.log.error('', 'agent', `注册 ${OPEN_TOOL_NAME} 失败`, error)
        }
      } else if (!on && off !== undefined) {
        off()
        off = undefined
      }
    }
    sync()
    const unsubscribe = openSwitch?.subscribe(sync) ?? (() => undefined)
    openOffs.set(agent, () => {
      unsubscribe()
      off?.()
      off = undefined
      openOffs.delete(agent)
    })
  }

  // ---------------------------------------------------------------- 本机 shell（远程会话，按主机配置即时同步）
  /** 每个远程 Agent 的本机 shell 清理函数（撤销主机配置订阅与隐藏）。 */
  const shellOffs = new Map<AgentLike, () => void>()

  /**
   * 远程会话里的本机 shell（pwsh / powershell / cmd）：主机配置 allowLocalShell 关闭时隐藏，打开时保留
   * （命令真的在本机执行）。主机配置变化即时同步：已打开的会话不用重建，下一轮对话起按新配置生效 ——
   * 关闭尤其要即时，用户关开关就是在收回权限。
   * 隐藏优先 restrict 从清单里去掉；去不掉就用同名的拒绝版本遮蔽，绝不让它在本机执行。
   * @returns 首次同步隐藏了的工具（接管日志用）与隐藏失败的工具
   */
  const mountLocalShells = (
    agent: AgentLike,
    binding: RemoteBinding,
    tools: ScopedTools,
    builtins: Array<[string, ToolDefinitionLike]>
  ): { hidden: string[]; failed: string[] } => {
    // inject 回调可能因 tools 服务重建而重跑：先清掉上一轮的订阅。
    shellOffs.get(agent)?.()
    const result = { hidden: [] as string[], failed: [] as string[] }
    if (builtins.length === 0) return result
    const names = builtins.map(([name]) => name).join(', ')
    const session = agent.session.id ?? '?'

    const hideAll = (): (() => void) => {
      const offs: Array<() => void> = []
      for (const [name, builtin] of builtins) {
        try {
          try {
            offs.push(tools.restrict({ deny: [name] }))
          } catch {
            offs.push(
              tools.register(
                withExecute(builtin, async () => {
                  throw new Error(`${name} is not available in a remote workspace (it would run on the local computer); use bash, which runs on the remote host`)
                })
              )
            )
          }
          result.hidden.push(name)
        } catch (error) {
          result.failed.push(`hide ${name}`)
          deps.rt.log.error(binding.hostId, 'agent', `隐藏本机 shell ${name} 失败`, error)
        }
      }
      return () => {
        for (const off of offs.reverse()) {
          try {
            off()
          } catch {
            /* 作用域已随 Agent 释放：注册已被一并撤下 */
          }
        }
      }
    }

    let state: 'hidden' | 'kept' | undefined
    let unhide: (() => void) | undefined
    const sync = (initial: boolean): void => {
      const next = safeKeepLocalShell(deps, binding.hostId) ? 'kept' : 'hidden'
      if (next === state) return
      if (next === 'hidden') {
        unhide = hideAll()
        deps.localShellAgents?.delete(agent)
        if (!initial) deps.rt.log.warn(binding.hostId, 'agent', `主机配置已关闭本机 shell：此远程会话里的 ${names} 已隐藏，下一轮对话起不可用（${session}）。`)
      } else {
        unhide?.()
        unhide = undefined
        deps.localShellAgents?.add(agent)
        deps.rt.log.warn(
          binding.hostId,
          'agent',
          initial
            ? `该主机配置了保留本机 shell：${names} 在此远程会话里可用，命令将在本机执行（${session}）。`
            : `主机配置已打开本机 shell：此远程会话里的 ${names} 下一轮对话起可用，命令将在本机执行（${session}）。`
        )
      }
      state = next
    }
    sync(true)
    const unsubscribe = deps.subscribeHosts?.(() => sync(false)) ?? (() => undefined)
    shellOffs.set(agent, () => {
      unsubscribe()
      unhide?.()
      unhide = undefined
      deps.localShellAgents?.delete(agent)
      shellOffs.delete(agent)
    })
    return result
  }

  // ---------------------------------------------------------------- 私有环境变量（本地会话）
  /** 每个本地 Agent 的私有环境变量清理函数（撤销保险箱订阅与工具接管）。 */
  const secretOffs = new Map<AgentLike, () => void>()

  /**
   * 本地会话：接管内置 shell（注入私有环境变量 + 输出打码）与读文件类工具（只打码）。
   *
   * 接管副本 = 内置定义原样 + 换掉的 execute，execute 里仍然调内置实现 —— 所以执行模式（host / origin / resolveHost）
   * 保持内置的声明不动（与远程接管不同：那边换成了自己的实现，要声明 independent）。
   *
   * 只在保险箱里确实配置了私有环境变量时才接管，随保险箱写盘即时注册 / 撤销：
   * 没配置变量的用户，本地会话的内置工具与未安装本插件时完全相同。
   */
  const mountLocalSecrets = (agent: AgentLike, tools: ScopedTools): void => {
    // inject 回调可能因 tools 服务重建而重跑：先清掉上一轮的订阅。
    secretOffs.get(agent)?.()
    const session = agent.session.id ?? '?'

    const register = (): (() => void) => {
      const offs: Array<() => void> = []
      const taken: string[] = []
      for (const name of [...Object.keys(LOCAL_SECRET_SHELLS), ...LOCAL_SECRET_MASK_ONLY]) {
        try {
          const builtin = tools.get(name, agent)
          if (builtin === undefined) continue
          const prefixOf = LOCAL_SECRET_SHELLS[name]
          offs.push(
            tools.register({
              ...builtin,
              execute: (args: unknown, exec: unknown) =>
                masked(async () => {
                  const command = (args as { command?: unknown } | null)?.command
                  // exec.host 有值 = 宿主自己的执行主机功能把命令派到了别的机器：shellEnv 只管本机，不注入。
                  const away = (exec as { host?: unknown }).host !== undefined
                  if (prefixOf === undefined || typeof command !== 'string' || command.trim() === '' || away) return await builtin.execute(args, exec)
                  // 每次调用现取：按会话当前 cwd 匹配生效范围，保存 / 解锁后下一条命令即生效。
                  const privateEnv = resolvePrivateEnv(deps.rt.vault, (exec as ToolExec).agent?.session.header.cwd ?? agent.session.header.cwd)
                  const names = deps.localEnv?.prepare(exec as object, privateEnv.env) ?? []
                  try {
                    // 改名语句单独成行：命令报错时 PowerShell 会回显出错的那一行，不该带上这段前缀。
                    const value = await builtin.execute(names.length === 0 ? args : { ...(args as object), command: `${prefixOf(names)}\n${command}` }, exec)
                    return privateEnv.locked ? withNotInjectedHint(value) : value
                  } finally {
                    deps.localEnv?.release(exec as object)
                  }
                })
            })
          )
          taken.push(name)
        } catch (error) {
          deps.rt.log.error('', 'agent', `私有环境变量：接管本地工具 ${name} 失败`, error)
        }
      }
      // 一个 shell 也没接管到（如 PTC 根下拿不到内置定义）：变量不会注入，留一条日志便于排查。
      if (!taken.some((name) => LOCAL_SECRET_SHELLS[name] !== undefined)) {
        deps.rt.log.warn('', 'agent', `私有环境变量：本地会话里没有可接管的 shell 工具，变量不会注入（${session}）。`)
      } else {
        deps.rt.log.info('', 'agent', `私有环境变量：本地会话已接管 ${taken.join(', ')}（注入 / 输出打码，${session}）。`)
      }
      return () => {
        for (const off of offs.reverse()) {
          try {
            off()
          } catch {
            /* 作用域已随 Agent 释放：注册已被一并撤下 */
          }
        }
      }
    }

    let off: (() => void) | undefined
    const sync = (): void => {
      let on = false
      try {
        on = deps.rt.vault.hasSecrets()
      } catch {
        /* 保险箱读不了：按没有变量处理，不接管 */
      }
      if (on && off === undefined) off = register()
      else if (!on && off !== undefined) {
        off()
        off = undefined
      }
    }
    sync()
    const unsubscribe = deps.subscribeHosts?.(sync) ?? (() => undefined)
    secretOffs.set(agent, () => {
      unsubscribe()
      off?.()
      off = undefined
      secretOffs.delete(agent)
    })
  }

  const attach = (agent: AgentLike): void => {
    if (scopes.has(agent)) return
    const binding = deps.bindings.resolve(agent.session?.header?.cwd)

    const fiber = agent.ctx.inject(['tools'], (scoped) => {
      if (openSwitch !== undefined) {
        // 单独 try：这里抛错会让 cordis 回滚本回调里的全部注册（含远程工具接管）。
        try {
          mountOpen(agent, scoped.tools)
        } catch (error) {
          deps.rt.log.error(binding?.hostId ?? '', 'agent', `注册 ${OPEN_TOOL_NAME} 失败`, error)
        }
      }
      if (binding === undefined) {
        // 本机会话：除 open_in_sidebar 外，只在配置了私有环境变量时接管 shell / 读文件工具（见 mountLocalSecrets）。
        // 单独 try：这里抛错会让 cordis 回滚本回调里的全部注册。
        try {
          mountLocalSecrets(agent, scoped.tools)
        } catch (error) {
          deps.rt.log.error('', 'agent', '私有环境变量：挂载本地会话接管失败', error)
        }
        return
      }
      const tools = scoped.tools
      /**
       * 必须按「该 Agent 的视图」查内置工具：DSH 0.1.7 起内置工具注册在 preset 作用域（Agent 的祖先），
       * 不在全局层，tools.get(name) 不带作用域查不到 —— 曾因此一个工具也没接管，Agent 的 write 写到了本机。
       * 会抛错（如 0.3.0 根注册表不可用时的 TOOL_REGISTRY_UNAVAILABLE），只在 step 里用：失败照常记入接管日志。
       */
      const builtinOf = (name: string): ToolDefinitionLike | undefined => tools.get(name, agent)
      /** tools.get 的首个异常；有值即无法按内置定义接管（见下方 unwrappable）。 */
      let registryError: unknown
      /** 不抛错的 builtinOf：用在 step 之外，抛在 inject 回调里会让 cordis 回滚本回调里的全部注册。 */
      const probe = (name: string): ToolDefinitionLike | undefined => {
        try {
          return builtinOf(name)
        } catch (error) {
          registryError ??= error
          return undefined
        }
      }
      // 根不可用时取不到内置 read 的默认行数：readLimitOf(undefined) 退回默认 2000。
      const caps: ReadCaps = { limit: readLimitOf(probe('read')), maxLineLength: 2000, maxBytes: 50 * 1024 }
      /**
       * 工具看到的绑定是 exec 视角（issue #17）：模型、bash、glob / grep 只用一种写法，
       * 文件读写由后端换回 SFTP 视角。exec 根要连上主机才能确定（inject 回调必须同步），
       * 所以先用登记值，探测完成后原地更新 —— env 与 present 持有的是同一个对象。
       */
      const view: RemoteBinding = { ...binding, remotePath: execRootOf(binding) }
      const env = envFor(view, caps)
      let rooting: Promise<void> | undefined
      /** 每次工具执行前等 exec 根确定；失败（主机离线等）不阻断，下次调用再试。 */
      const ensureRoot = (): Promise<void> => {
        rooting ??= execRootFor(binding).then(
          (root) => {
            view.remotePath = root
          },
          (error: unknown) => {
            rooting = undefined
            deps.rt.log.warn(binding.hostId, 'agent', `确定远程工作区的 SSH 命令路径失败，暂按登记路径执行：${error instanceof Error ? error.message : String(error)}`)
          }
        )
        return rooting
      }
      void ensureRoot()
      const taken: string[] = []
      const failed: string[] = []
      // 每一步单独 try：inject 回调里任何一处抛错，cordis 会回滚本回调里已做的全部注册。
      const step = (name: string, fn: () => boolean): void => {
        try {
          if (fn()) taken.push(name)
        } catch (error) {
          failed.push(name)
          deps.rt.log.error(binding.hostId, 'agent', `接管工具 ${name} 失败`, error)
        }
      }
      const wrap = (name: string, run: (args: never, exec: ToolExec) => Promise<unknown>): boolean => {
        const builtin = builtinOf(name)
        if (builtin === undefined) return false
        tools.register(
          withExecute(builtin, async (args: unknown, exec: unknown) => {
            guard(binding, exec as ToolExec)
            await ensureRoot()
            // 远程工具的返回值就是模型看到的内容来源：统一在这里对私有环境变量的值打码。
            return await masked(() => run(args as never, exec as ToolExec))
          })
        )
        return true
      }
      /**
       * 内置文件工具按路径分发（主机配置 allowLocalFiles）：
       * 路径指向本机（Windows 盘符 / UNC 且不在占位目录内）且开关打开 → 交还宿主内置实现（本机文件系统）；
       * 其余一律走远程管线 —— 默认（开关关闭）行为与旧版完全一致，本机路径照旧被 toRemotePath 拒绝。
       * 每次调用现读开关：保存主机后已打开的会话下一轮对话即按新配置生效，无需重建。
       */
      const wrapWithLocalFiles = (
        name: string,
        localPathOf: (args: never) => string | undefined,
        run: (args: never, exec: ToolExec) => Promise<unknown>
      ): boolean => {
        const builtin = builtinOf(name)
        if (builtin === undefined) return false
        tools.register(
          withExecute(builtin, async (args: unknown, exec: unknown) => {
            // 与 wrap 同一条硬校验：会话已不再绑定这个远程工作区时一律拒绝——本机分支也不放行，
            // 否则「远程会话被改绑 / 工作区被移走」后，本机分支仍能读写这台电脑上的文件。
            guard(binding, exec as ToolExec)
            const p = localPathOf(args as never)
            if (p !== undefined && isLocalHostPath(binding, p) && safeKeepLocalFiles(deps, binding.hostId)) {
              // 本机分支留痕：开关打开后每次本机读写都记一条，事后能查「谁在什么时候碰了本机文件」。
              deps.rt.log.info(binding.hostId, 'agent', `本机文件分支（allowLocalFiles）：${name} ${p}（${agent.session.id ?? '?'}）`)
              return await masked(() => builtin.execute(args, exec))
            }
            await ensureRoot()
            return await masked(() => run(args as never, exec as ToolExec))
          })
        )
        return true
      }
      /**
       * 屏蔽一个本机执行、又没有远程实现的内置工具（在本 inject 作用域内，Agent 释放时随 fiber 一并撤下）。
       * 先 restrict：DSH 0.3.0 起接受尚无来源提供的名字，宿主稍后才注册（如附件存储晚到时的 read_image）也照样屏蔽；
       * 旧宿主对未知名字会抛错 —— 此时内置定义存在就用同名拒绝版本遮蔽，不存在则无需处理。
       * @returns 屏蔽前内置定义确实可见（记入接管日志）
       */
      const hideBuiltin = (name: string, reason: string): boolean => {
        // 查不到（含查询抛错）也照样 restrict：屏蔽不依赖内置定义
        const builtin = probe(name)
        try {
          tools.restrict({ deny: [name] })
        } catch {
          if (builtin === undefined) return false
          tools.register(
            withExecute(builtin, async () => {
              throw new Error(reason)
            })
          )
        }
        return builtin !== undefined
      }
      const registerRemoteBash = (): boolean => {
        if (deps.defineTool === undefined) return false
        const definition = remoteBashDefinition(binding, env, (b, e) => {
          guard(b, e)
          return ensureRoot()
        })
        // 自带定义的远程 bash 同样打码（与包装内置定义的那条路径一致）。
        tools.register(deps.defineTool({ ...definition, execute: (args: unknown, exec: unknown) => masked(() => definition.execute(args, exec)) }))
        return true
      }
      /**
       * DSH 0.3.0 的 PTC（代码执行）根下 tools.get 只返回 run_code，内置工具全是 undefined：照常包装会静默一个也接管不了，
       * 模型在 run_code 程序里调 read / bash 全落到本机。根注册表不可用（tools.get 抛错）时同样拿不到内置定义。
       * 两种情况都退而屏蔽本机文件与 shell 工具（作用域自己的注册不受 restrict 影响，所以插件自带的远程 bash 照常可用）。
       */
      const unwrappable =
        probe('read') === undefined && probe('bash') === undefined && (registryError !== undefined || probe(RUN_CODE_TOOL) !== undefined)
      const filePathOf = (args: { file_path?: string }): string | undefined => args.file_path
      const searchPathOf = (args: { path?: string }): string | undefined => args.path
      if (unwrappable) {
        // 一次 restrict 屏蔽全部：这里拿不到内置定义，没有「同名拒绝版本」可退，也无从按主机配置保留本机 shell。
        step(`deny ${LOCAL_FILE_AND_SHELL_TOOLS.join('/')}`, () => {
          tools.restrict({ deny: LOCAL_FILE_AND_SHELL_TOOLS })
          return true
        })
        step('bash', registerRemoteBash)
        deps.rt.log.warn(
          binding.hostId,
          'agent',
          `${registryError !== undefined ? '工具根注册表不可用，远程工具接管不可用' : 'PTC 模式下远程工具接管不可用'}：拿不到内置工具定义，已屏蔽本机文件与 shell 工具（${LOCAL_FILE_AND_SHELL_TOOLS.join(', ')}），只保留插件自带的远程 bash 等工具（${agent.session.id ?? '?'}）。`
        )
      } else {
        step('read', () => wrapWithLocalFiles('read', filePathOf, (args, exec) => remoteRead(env, args, exec)))
        step('write', () => wrapWithLocalFiles('write', filePathOf, (args, exec) => remoteWrite(env, args, exec)))
        step('edit', () => wrapWithLocalFiles('edit', filePathOf, (args, exec) => remoteEdit(env, args, exec)))
        step('glob', () => wrapWithLocalFiles('glob', searchPathOf, (args, exec) => remoteGlob(env, args, exec)))
        step('grep', () => wrapWithLocalFiles('grep', searchPathOf, (args, exec) => remoteGrep(env, args, exec)))
        step('bash', () => {
          // 包装内置定义 = 沿用宿主的 output schema 校验结果，前台结果是否带 cwd 必须跟随宿主版本（issue #14）。
          const keepCwd = bashOutputAcceptsCwd(builtinOf('bash'))
          if (wrap('bash', async (args, exec) => adaptBashValue(await remoteBash(env, args, exec), keepCwd))) return true
          return registerRemoteBash()
        })
        // 本机 shell：按主机配置隐藏 / 保留，配置变化即时同步（见 mountLocalShells）。
        // 内置定义先取好：隐藏后再查可能查不到 / 查到遮蔽版本，恢复时要用原定义。
        try {
          const builtins = LOCAL_SHELLS.flatMap((n): Array<[string, ToolDefinitionLike]> => {
            const builtin = builtinOf(n)
            return builtin === undefined ? [] : [[n, builtin]]
          })
          const shells = mountLocalShells(agent, binding, tools, builtins)
          taken.push(...shells.hidden.map((n) => `hide ${n}`))
          failed.push(...shells.failed)
        } catch (error) {
          failed.push('local shells')
          deps.rt.log.error(binding.hostId, 'agent', '处理本机 shell 失败', error)
        }
        // 本机执行、没有远程实现的工具：一律屏蔽（见 LOCAL_ONLY_TOOLS）。
        step('hide apply_patch', () =>
          hideBuiltin('apply_patch', 'apply_patch is not available in a remote workspace (it would modify files on the local computer); use edit or write, which operate on the remote host')
        )
        step('hide read_image', () => hideBuiltin('read_image', 'read_image is not available in a remote workspace (it reads files on the local computer)'))
      }
      // 附件上传：宿主没有附件服务（旧版）或拿不到 defineTool 时不注册，不暴露一个必然失败的工具。
      step(UPLOAD_TOOL_NAME, () => {
        if (deps.defineTool === undefined || c.get('attachments') === undefined) return false
        const uploadDeps: UploadDeps = {
          attachments: () => c.get('attachments') as AttachmentService | undefined,
          audit: (level, message) => deps.rt.log[level](binding.hostId, 'agent', message)
        }
        tools.register(
          deps.defineTool(
            uploadToolDefinition(env, uploadDeps, (exec) => {
              guard(binding, exec)
              return ensureRoot()
            })
          )
        )
        return true
      })
      // present：远程路径在宿主那里按本机文件系统校验必然失败。包装宿主定义（描述、render、卡片不变），
      // 取不到轮次边界（agents.turnBoundaryOf 与旧的 sessionProjections 都没有）或作用域不能挂监听时不接管，宿主原实现照常工作。
      step('present', () => {
        const builtin = builtinOf('present')
        const turnBoundary = turnBoundarySourceOf(c.get('agents'), c.get('sessionProjections'))
        if (builtin === undefined || turnBoundary === undefined || typeof scoped.on !== 'function') return false
        const present = createRemotePresent({
          binding: view,
          backend: env.backend,
          turnBoundary,
          builtinExecute: (args, exec) => builtin.execute(args, exec)
        })
        // tools/result 按 Agent 作用域分发（ToolRuntime.notifyResult 的 scopeTarget），宿主 present 也在这一层监听；
        // 挂在本 inject 作用域上，Agent 释放时随 fiber 一并撤下。
        scoped.on('tools/result', (exec: unknown, result: unknown) => {
          present.onResult(exec as PresentExec, result as { isError?: boolean } | undefined)
        })
        tools.register(
          withExecute(builtin, async (args: unknown, exec: unknown) => {
            guard(binding, exec as ToolExec)
            await ensureRoot()
            return await present.execute(args, exec as PresentExec)
          })
        )
        return true
      })
      deps.rt.log.info(
        binding.hostId,
        'agent',
        `远程会话已接管 Agent 工具：${taken.join(', ') || '无'}${failed.length > 0 ? `；失败：${failed.join(', ')}` : ''}（${binding.remotePath}，${agent.session.id ?? '?'}）`
      )
    })
    scopes.set(agent, fiber)
  }

  const detach = (agent: AgentLike): void => {
    const fiber = scopes.get(agent)
    if (fiber === undefined) return
    scopes.delete(agent)
    shellOffs.get(agent)?.()
    deps.localShellAgents?.delete(agent)
    openOffs.get(agent)?.()
    secretOffs.get(agent)?.()
    void fiber.dispose()
  }

  // 事件参数是 { agent, source }（dsh-agent 约定）；子代理与恢复的会话同样触发。
  const offCreated = c.on('agent/created', (payload: unknown) => {
    const agent = (payload as { agent?: AgentLike } | undefined)?.agent
    if (agent === undefined) return
    try {
      attach(agent)
    } catch (error) {
      deps.rt.log.error('', 'agent', '为远程会话注册 Agent 工具失败', error)
    }
  })
  const offDisposed = c.on('agent/disposed', (payload: unknown) => {
    const agent = (payload as { agent?: AgentLike } | undefined)?.agent
    if (agent !== undefined) detach(agent)
  })

  /**
   * 补扫已存在的 Agent：插件重载（remove+add、升级、热重载）时它们的 agent/created 早已触发过，
   * 不补扫的话重载前已打开的远程会话会静默退回本机文件工具（issue #11：read /root/x 落到 C:\root\x）。
   * 与 agent/created 共用 attach（scopes 去重，二者交错也不会重复挂）。
   */
  try {
    const registry = c.get('agents') as { list?: () => unknown[] } | undefined
    const existing = typeof registry?.list === 'function' ? registry.list() : []
    for (const agent of existing) {
      try {
        attach(agent as AgentLike)
      } catch (error) {
        deps.rt.log.error('', 'agent', '为已存在的远程会话补注册 Agent 工具失败', error)
      }
    }
  } catch (error) {
    deps.rt.log.error('', 'agent', '扫描已存在的 Agent 失败', error)
  }

  return () => {
    offCreated()
    offDisposed()
    for (const agent of [...scopes.keys()]) detach(agent)
  }
}

/** 读主机配置「保留本机 shell」；读取失败按默认（隐藏）处理 —— 这里绝不抛错，否则 cordis 会回滚本次 inject 里的全部注册。 */
function safeKeepLocalShell(deps: AgentToolsDeps, hostId: string): boolean {
  try {
    return deps.keepLocalShell?.(hostId) === true
  } catch (error) {
    deps.rt.log.error(hostId, 'agent', '读取主机配置 allowLocalShell 失败，按默认隐藏本机 shell', error)
    return false
  }
}

/** 读主机配置「允许本机文件读写」；读取失败按默认（关闭 → 走远程管线）处理，绝不抛错。 */
function safeKeepLocalFiles(deps: AgentToolsDeps, hostId: string): boolean {
  try {
    return deps.keepLocalFiles?.(hostId) === true
  } catch (error) {
    deps.rt.log.error(hostId, 'agent', '读取主机配置 allowLocalFiles 失败，按默认拒绝本机路径', error)
    return false
  }
}

/**
 * 系统提示词：只对远程会话输出内容，本地会话返回空串（dsh-remote issue #13 的教训）。
 * @param keepLocalShell 该主机配置了保留本机 shell：必须告诉模型 pwsh 等跑在本机，否则它会把本机结果当成服务器结果。
 * @param keepLocalFiles 该主机配置了允许本机文件读写：read 等内置文件工具的本机绝对路径（Windows 盘符 / UNC）直接作用于本机。
 */
export function remotePromptText(binding: RemoteBinding | undefined, hostLabel: string, keepLocalShell = false, keepLocalFiles = false): string {
  if (binding === undefined) return ''
  // 模型只用 exec 视角的写法（bash 与文件工具一致，issue #17）；旧绑定首次接管前尚未补写时退回 remotePath。
  const root = execRootOf(binding)
  const localShell = keepLocalShell
    ? [
        // 写成「如果有」：调用方在拿不到会话实际状态时按主机配置判断，此时本机可能根本没有这些 shell（如 macOS / Linux）。
        `If pwsh / powershell / cmd tools are available in this session, they run on THIS computer, not on ${hostLabel}; their default working directory is the local placeholder ${binding.localPath}.`,
        'Use bash for anything about the remote workspace. Only use the local shells when the user explicitly needs this computer (comparing environments, local tools reaching services on the remote host, local files). They cannot see remote files; never treat their output as describing the remote host.'
      ]
    : []
  // 文件工具的路径口径随 allowLocalFiles 变化：关 = 一律远程；开 = 本机绝对路径（Windows 盘符 / UNC）走本机。
  // bash 两态都只在远程执行，必须点明，否则模型容易把它也当成「本机口径」。
  const fileTools = keepLocalFiles
    ? 'The read, write, edit, glob and grep tools operate on that remote host by default: use POSIX paths (absolute or relative to the workspace root). A Windows absolute path such as C:\\... or \\\\server\\share points to THIS computer and is read / written locally — use it only when the user explicitly asks about files on this computer, and never mix local and remote paths in one call. bash always runs on that remote host; it is unaffected by this rule.'
    : 'The read, write, edit, glob, grep and bash tools operate on that remote host, not on this computer.'
  return [
    `This session's workspace is a remote SSH workspace on ${hostLabel}, rooted at ${root}.`,
    fileTools,
    // 与 LOCAL_ONLY_TOOLS 的屏蔽一致：告诉模型改文件用 edit / write，别去找 apply_patch。
    'apply_patch and read_image are not available in this remote workspace (they would act on this computer); use edit or write to change remote files.',
    `Use POSIX paths: absolute (e.g. ${root.replace(/\/+$/, '')}/src/main.ts) or relative to the workspace root.`,
    `The local directory ${binding.localPath} is only a placeholder that binds this session to the remote host; do not put project files there.`,
    'bash runs `bash -lc` on the remote host in a fresh shell each call (pass workdir instead of cd). run_in_background is unavailable; for long-running processes use `nohup <cmd> > /tmp/<name>.log 2>&1 &` and read the log.',
    'present accepts remote paths (absolute or relative to the workspace root); the delivery card opens a preview of the remote file in the sidebar. Files on this computer can still be presented, but not mixed with remote files in one call.',
    'Local files cannot be copied to the remote host by path. To put an image or file from this conversation (pasted by the user or produced by a tool) into the workspace, use upload_to_remote with its attachment id (sha256:…) and a path relative to the workspace root.',
    'Never run `git commit`, `git push`, `git reset --hard`, `git rebase` or other history-changing git commands on the remote host unless the user explicitly asks for that exact action in this conversation; leave changes uncommitted and tell the user.',
    ...localShell
  ].join('\n')
}

/** 本机没有内置 bash（Windows 上只有 pwsh）时的远程 bash 定义，契约与内置 bash 的前台结果一致。 */
function remoteBashDefinition(binding: RemoteBinding, env: RemoteToolEnv, guard: (b: RemoteBinding, e: ToolExec) => void | Promise<void>): ToolDefinitionLike {
  return {
    name: 'bash',
    description:
      'Execute a bash command (`bash -lc`) on the remote host of this workspace and return its stdout/stderr. Each call runs in a fresh shell; pass `workdir` instead of using `cd`. Long output is truncated to its tail.',
    parameters: {
      command: { type: 'string', required: true, description: 'The bash command to execute.' },
      description: {
        type: 'string',
        required: true,
        description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).'
      },
      timeoutMs: { type: 'number', description: 'Timeout in milliseconds. Defaults to 120000, capped at 600000; the command is killed on expiry.' },
      workdir: { type: 'string', description: 'Working directory for this command. Defaults to the workspace root; a relative path is resolved against it.' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'foreground' },
          // 与 DSH 0.2.1 起内置 bash 的前台结果一致（issue #14）；本定义由插件自己声明，不受宿主版本影响。
          cwd: { type: 'string', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
          signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          timedOut: { type: 'boolean', required: true },
          aborted: { type: 'boolean', required: true },
          timeoutMs: { type: 'number', required: true },
          stdout: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: { text: { type: 'string', required: true }, truncated: { type: 'boolean', required: true } }
          },
          stderr: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: { text: { type: 'string', required: true }, truncated: { type: 'boolean', required: true } }
          }
        }
      },
      render: (_args: unknown, value: BashValue) => [{ type: 'text', text: renderBash(value) }]
    },
    async execute(args: unknown, exec: unknown) {
      await guard(binding, exec as ToolExec)
      return await remoteBash(env, args as never, exec as ToolExec)
    },
    presentCall(args: { command?: string; description?: string }) {
      return { card: 'generic', title: args.description ?? args.command ?? 'bash', kind: 'execute', rawInput: args.command }
    }
  }
}
