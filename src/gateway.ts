/*
 * @Description: Typert 远程网关 —— 浏览器调用宿主的唯一入口
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/gateway.ts
 */
import type { Context } from '@deepseek-ai/cordis'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { RemoteError, RemoteService, remoteErrorOf } from './wire/remote.js'
import type { WorkspaceRuntime } from './runtime.js'
import type { GroupRecord, HostAuth, HostProxy, HostRecord } from './types.js'
import { ERROR_CODES, SERVICE } from './wire/contract.js'
import type { AuthInput, MethodIO, ProxyInput, SaveGroupInput, SaveHostInput } from './wire/dto.js'
import { isSsh2Available, ssh2LoadFailure } from './ssh/lazy.js'
import { HostKeyChangedError } from './ssh/hostkey.js'
import { SshConnection } from './ssh/connection.js'
import { ResolveError, resolveTarget } from './vault/inherit.js'
import type { ResolvedTarget } from './types.js'
import { VaultLockedError, VaultUninitializedError, normalizeGroupPath } from './vault/store.js'
import type { TerminalView } from './terminal/registry.js'
import { RemoteConflictError, RemoteExistsError, normalizeRemotePath } from './sftp/remote-fs.js'
import { DEFAULT_IGNORE } from './sftp/ignore.js'
import { insideRoot, previewUrl } from './preview-route.js'
import { GitError, RemoteGit } from './git/remote-git.js'
import { LocalBrowseError, listLocalDirectory, makeLocalDirectory } from './local/browse.js'
import { fromLocalPosix, isLocalId, localReader, toLocalPosix } from './local/local-fs.js'
import { LOCAL_ID_PREFIX, sessionOfLocalId } from './local/local-fs.js'
import { LOCAL_LINK_HOST, WORKSPACE_REPO, type GitLink } from './git/links.js'
import type { GitRepoView, GitReposOutput } from './wire/dto.js'
import { realpath, stat } from 'node:fs/promises'
import { LocalGit } from './local/local-git.js'
import type { GitRepo } from './git/remote-git.js'
import type { RemoteFs } from './sftp/remote-fs.js'
import { execRootOf, toRemotePath } from './workspace/bindings.js'
import { bindingPathView, execFromEither, resolveWorkspaceRoots, sftpFromEither } from './ssh/path-view.js'
import { REMOTE_MARKER } from './agent/present-tool.js'
import { BetterSidebarError, betterSidebarSetEnabled, betterSidebarStatus } from './better-sidebar.js'
import { isAllowedExternalUrl } from './wire/open-with.js'
import { openExternal } from './open-external.js'
import { foldAiChanges } from './agent/ai-changes.js'
import { subagentLive, workflowRuns } from './tasks/service.js'
import { createTeamTask, updateTeamTask } from './host-internal/teams.js'
import { MemoryNotFoundError } from './memory/store.js'
import { sameScope } from './secrets/private-env.js'
import { pathKey } from './workspace/bindings.js'

/** 远程（RemoteFs）与本地（LocalFs）共同的文件操作面。 */
type FileOps = Pick<
  RemoteFs,
  'home' | 'list' | 'readText' | 'readData' | 'writeText' | 'mkdir' | 'createFile' | 'rename' | 'remove' | 'copy' | 'search' | 'openDownload' | 'upload' | 'statPath'
>

/**
 * 本机浏览错误 → 远程错误。消息沿用宿主 DirectoryBrowseError 的格式（`directory-picker/<kind>: ...`），
 * 浏览器端 classifyBrowseError / isEmptyDirQuirk 对两种来源一视同仁。
 */
function localRemote(error: unknown): unknown {
  if (!(error instanceof LocalBrowseError)) return error
  const kind = error.kind === 'invalid' ? 'unreadable' : error.kind
  const code = error.kind === 'exists' ? ERROR_CODES.exists : ERROR_CODES.failed
  return new RemoteError(code, `directory-picker/${kind}: ${error.message}`, {})
}

/** 新建主机测试时的临时 id（不会进入保险箱）。 */
const DRAFT_ID = '__draft__'

/** 本机路径比较键：Windows 不区分大小写。 */
function localKey(p: string): string {
  const r = path.resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** 路径最后一段（下拉里显示的仓库名）。 */
function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter((s) => s !== '')
  return parts[parts.length - 1] ?? p
}

/**
 * 会话的 Git 仓库上下文（全部由宿主按会话 cwd 推导，不信浏览器）：
 * - 本机：root 为原生路径
 * - 远程：root 为 SFTP 视角，execRoot 为 exec 视角
 */
type RepoContext = { local: true; root: string } | { local: false; hostId: string; root: string; execRoot: string; prefix: string }

/** 编辑器资源分段大小（字符数）。 */
const ASSET_CHUNK_CHARS = 512 * 1024

type In<M extends keyof MethodIO> = MethodIO[M][0]
type Out<M extends keyof MethodIO> = Promise<MethodIO[M][1]>

/** SFTP 协议状态码（ssh2 放在 error.code 上）。 */
const SFTP_NO_SUCH_FILE = 2
const SFTP_PERMISSION_DENIED = 3

/**
 * 把内部异常映射为带稳定 code 的 RemoteError。
 *
 * 网关会把普通 Error 统一包成 `gateway/internal`，浏览器就无法区分
 * 「保险箱锁了（该弹解锁框）」与「连接失败（该显示原因）」。所以这里逐类映射。
 */
export function toRemote(error: unknown): RemoteError {
  // 已经是带 code 的 RemoteError（如 ssh2-unavailable）就原样放行，
  // 否则会被下面的兜底分支改写成 failed，浏览器据 code 的分支全部失效。
  const existing = remoteErrorOf(error)
  if (existing !== undefined) return existing as RemoteError
  if (error instanceof VaultLockedError) {
    return new RemoteError(ERROR_CODES.vaultLocked, error.message, {})
  }
  if (error instanceof VaultUninitializedError) {
    return new RemoteError(ERROR_CODES.vaultUninitialized, error.message, {})
  }
  if (error instanceof HostKeyChangedError) {
    return new RemoteError(ERROR_CODES.hostKeyChanged, error.message, {
      endpoint: error.endpoint,
      expected: error.expected,
      actual: error.actual
    })
  }
  if (error instanceof ResolveError) {
    return new RemoteError(ERROR_CODES.invalidConfig, error.message, {})
  }
  if (error instanceof RemoteConflictError) {
    return new RemoteError(ERROR_CODES.conflict, error.message, { mtime: error.mtime, size: error.size })
  }
  if (error instanceof MemoryNotFoundError) {
    return new RemoteError(ERROR_CODES.notFound, error.message, {})
  }
  if (error instanceof RemoteExistsError) {
    return new RemoteError(ERROR_CODES.exists, error.message, { path: error.remotePath })
  }
  const sftpCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  // 本地文件（node:fs）的错误码。
  if (sftpCode === 'ENOENT') return new RemoteError(ERROR_CODES.notFound, '路径不存在（可能已被删除或移动）。', {})
  if (sftpCode === 'EACCES' || sftpCode === 'EPERM') return new RemoteError(ERROR_CODES.failed, '权限不足：当前用户无权执行此操作（或文件正被其他程序占用）。', {})
  if (sftpCode === 'EEXIST') return new RemoteError(ERROR_CODES.exists, '目标已存在。', { path: String((error as { path?: unknown }).path ?? '') })
  if (sftpCode === 'ENOTEMPTY') return new RemoteError(ERROR_CODES.failed, '目录不为空。', {})
  if (sftpCode === SFTP_NO_SUCH_FILE) {
    // ssh2 的原始消息只有 "No such file"，补上可读说明。
    return new RemoteError(ERROR_CODES.notFound, '远端路径不存在（可能已被删除或移动）。', {})
  }
  if (sftpCode === SFTP_PERMISSION_DENIED) {
    return new RemoteError(ERROR_CODES.failed, '权限不足：当前登录用户无权执行此操作。', {})
  }
  const message = error instanceof Error ? error.message : String(error)
  return new RemoteError(ERROR_CODES.failed, message, {})
}

export class WorkspaceGateway extends RemoteService {
  private readonly rt: WorkspaceRuntime

  constructor(ctx: Context, runtime: WorkspaceRuntime) {
    super(ctx, SERVICE)
    this.rt = runtime
  }

  /** 统一包裹：同步与异步异常都走 toRemote。 */
  private async guard<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      throw toRemote(error)
    }
  }

  // ---------------------------------------------------------------- 状态

  state(_: In<'state'>): Out<'state'> {
    return this.guard(async () => {
      // 先等启动时的自动解锁：否则界面会先闪出「已锁定」再自己消失。
      await this.rt.autoUnlockReady
      const { vault, pool, knownHosts } = this.rt
      const failure = ssh2LoadFailure()
      return {
        initialized: vault.isInitialized(),
        unlocked: vault.isUnlocked(),
        autoUnlock: { enabled: this.rt.autoUnlock.enabled(), scheme: this.rt.autoUnlock.scheme },
        ssh2: {
          available: isSsh2Available(),
          ...(failure !== undefined
            ? { error: failure instanceof Error ? failure.message : String(failure) }
            : {})
        },
        hosts: vault.listHostViews(),
        groups: vault.listGroupViews(),
        statuses: pool.listStatuses(),
        knownHosts: knownHosts.list(),
        terminals: this.rt.terminals.list(),
        recentTerminals: this.rt.terminals.listRecent(),
        webRoutes: this.rt.web.mounted
      }
    })
  }

  // ---------------------------------------------------------------- 主密码

  initVault(input: In<'initVault'>): Out<'initVault'> {
    return this.guard(() => {
      this.rt.vault.initialize(input.password)
      this.rt.log.info('', 'vault', '已设置主密码。')
      return { ok: true as const }
    })
  }

  unlock(input: In<'unlock'>): Out<'unlock'> {
    return this.guard(() => {
      const ok = this.rt.vault.unlock(input.password)
      // 解锁失败要留痕：连续失败可能是有人在试密码。
      if (ok) this.rt.log.info('', 'vault', '保险箱已解锁。')
      else this.rt.log.warn('', 'vault', '主密码错误，解锁失败。')
      return { ok }
    })
  }

  lock(_: In<'lock'>): Out<'lock'> {
    return this.guard(() => {
      this.rt.vault.lock()
      this.rt.log.info('', 'vault', '保险箱已上锁。')
      return { ok: true as const }
    })
  }

  changePassword(input: In<'changePassword'>): Out<'changePassword'> {
    return this.guard(async () => {
      const ok = this.rt.vault.changeMasterPassword(input.oldPassword, input.newPassword)
      if (ok) this.rt.log.info('', 'vault', '主密码已修改。')
      else this.rt.log.warn('', 'vault', '修改主密码失败：原密码错误。')
      // 已开启自动解锁：换成新密钥，否则下次启动会因密钥不匹配而解锁失败。
      if (ok && this.rt.autoUnlock.enabled()) await this.rt.autoUnlock.save(this.rt.vault.exportKey())
      return { ok }
    })
  }

  /**
   * 自动解锁开关。开启需要再输入一次主密码（确认是本人在操作），然后把密钥加密保存在本机；
   * 关闭即删除该文件，下次启动恢复手动输入主密码。
   */
  setAutoUnlock(input: In<'setAutoUnlock'>): Out<'setAutoUnlock'> {
    return this.guard(async () => {
      if (!input.enabled) {
        this.rt.autoUnlock.clear()
        this.rt.log.info('', 'vault', '已关闭自动解锁，下次启动需要输入主密码。')
        return { ok: true, enabled: false }
      }
      if (!this.rt.vault.unlock(input.password ?? '')) {
        this.rt.log.warn('', 'vault', '开启自动解锁失败：主密码错误。')
        return { ok: false, enabled: this.rt.autoUnlock.enabled() }
      }
      await this.rt.autoUnlock.save(this.rt.vault.exportKey())
      this.rt.log.info('', 'vault', `已开启自动解锁（${this.rt.autoUnlock.scheme === 'dpapi' ? 'Windows DPAPI 加密保存' : '仅本人可读的文件'}）。`)
      return { ok: true, enabled: true }
    })
  }

  // ---------------------------------------------------------------- 主机

  saveHost(input: In<'saveHost'>): Out<'saveHost'> {
    return this.guard(() => {
      const { vault, pool } = this.rt
      const existing = input.id !== undefined ? vault.getHost(input.id) : undefined
      if (input.id !== undefined && existing === undefined) {
        throw new Error(`主机不存在：${input.id}`)
      }
      if (input.id !== undefined && input.jumpHostIds.includes(input.id)) {
        throw new Error('主机不能把自己设为跳板机。')
      }
      for (const jumpId of input.jumpHostIds) {
        if (vault.getHost(jumpId) === undefined) throw new Error(`跳板机不存在：${jumpId}`)
      }

      const plain = plainHostFields(input)

      if (existing === undefined) {
        const auth = input.auth == null ? undefined : buildAuth(input.auth, undefined)
        const proxy = input.proxy == null ? undefined : buildProxy(input.proxy, undefined)
        const created = vault.createHost({
          ...plain,
          ...(auth !== undefined ? { auth } : {}),
          ...(proxy !== undefined ? { proxy } : {})
        })
        this.rt.log.info(created.id, 'config', `已新增主机「${created.label}」。`)
        logLocalShellChange(this.rt, created.id, undefined, input.allowLocalShell)
        logLocalFilesChange(this.rt, created.id, undefined, input.allowLocalFiles)
        return viewOf(this.rt, created.id)
      }

      // 编辑：只有真的改了凭据才去取旧密文 —— 改个备注不该要求解锁。
      const patch: Parameters<typeof vault.updateHost>[1] = { ...plain }
      if (input.auth !== undefined) {
        patch.auth =
          input.auth === null ? null : buildAuth(input.auth, () => this.secretsOf(existing.id).auth)
      }
      if (input.proxy !== undefined) {
        patch.proxy =
          input.proxy === null
            ? null
            : buildProxy(input.proxy, () => this.secretsOf(existing.id).proxy)
      }
      vault.updateHost(existing.id, patch)

      // 只有「连接方式」变了才断开：改名、改备注、改启动命令不影响已建立的连接，
      // 断开会把该主机上正在用的终端全部杀掉。
      if (connectionChanged(existing, input)) {
        pool.disconnect(existing.id)
        this.rt.log.info(existing.id, 'config', '连接参数已变更，已断开旧连接，下次使用时按新配置重连。')
      }
      this.rt.log.info(existing.id, 'config', `已更新主机「${input.label}」。`)
      logLocalShellChange(this.rt, existing.id, existing.allowLocalShell, input.allowLocalShell)
      logLocalFilesChange(this.rt, existing.id, existing.allowLocalFiles, input.allowLocalFiles)
      return viewOf(this.rt, existing.id)
    })
  }

  deleteHost(input: In<'deleteHost'>): Out<'deleteHost'> {
    return this.guard(() => {
      const host = this.rt.vault.getHost(input.id)
      this.rt.vault.deleteHost(input.id)
      this.rt.terminals.closeHost(input.id)
      this.rt.pool.disconnect(input.id)
      this.rt.log.info(input.id, 'config', `已删除主机「${host?.label ?? input.id}」。`)
      return { ok: true as const }
    })
  }

  /** 按需取某主机的旧凭据（编辑时沿用未修改的密码）。 */
  private secretsOf(id: string): HostRecord {
    const host = this.rt.vault.getHostWithSecrets(id)
    if (host === undefined) throw new Error(`主机不存在：${id}`)
    return host
  }

  // ---------------------------------------------------------------- 分组

  saveGroup(input: In<'saveGroup'>): Out<'saveGroup'> {
    return this.guard(() => {
      const { vault } = this.rt
      const path = normalizeGroupPath(input.path)
      const previous =
        input.previousPath !== undefined ? normalizeGroupPath(input.previousPath) : undefined

      // 先原子地改名（密文随记录一起搬走），之后就是对新路径的普通更新。
      if (previous !== undefined && previous !== '' && previous !== path) {
        vault.renameGroup(previous, path)
      }

      const existingSecrets = (): GroupRecord | undefined =>
        vault.listGroupsWithSecrets().find((g) => g.path === path)

      const defaults: Parameters<typeof vault.upsertGroup>[1] = plainGroupDefaults(input)
      if (input.auth !== undefined) {
        defaults.auth =
          input.auth === null ? null : buildAuth(input.auth, () => existingSecrets()?.defaults.auth)
      }
      if (input.proxy !== undefined) {
        defaults.proxy =
          input.proxy === null
            ? null
            : buildProxy(input.proxy, () => existingSecrets()?.defaults.proxy)
      }
      vault.upsertGroup(path, defaults)

      this.rt.log.info('', 'config', `已保存分组「${path}」。`)
      const view = vault.listGroupViews().find((g) => g.path === path)
      if (view === undefined) throw new Error(`分组保存后未找到：${path}`)
      return view
    })
  }

  deleteGroup(input: In<'deleteGroup'>): Out<'deleteGroup'> {
    return this.guard(() => {
      this.rt.vault.deleteGroup(input.path)
      this.rt.log.info('', 'config', `已删除分组「${input.path}」，其下主机已移到根。`)
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 连接

  /**
   * 测试连接。
   *
   * 用一条独立连接而不是连接池：测试不应该顶掉用户正在用的终端连接，
   * 也不应该在池里留下一条没人用的连接。测完即关。
   */
  testConnection(input: In<'testConnection'>): Out<'testConnection'> {
    return this.guard(() => this.runTest(this.rt.resolveHost(input.id), input.id))
  }

  /**
   * 用表单里尚未保存的配置测试连接（编辑 / 新建弹窗里的「测试」按钮）。
   *
   * 不落盘：按与保存相同的规则构造一条临时主机记录（凭据留空 = 沿用旧值），
   * 在内存里替换进主机库再解析目标 —— 分组继承、跳板链都按「保存后」的样子生效。
   */
  testDraft(input: In<'testDraft'>): Out<'testDraft'> {
    return this.guard(() => {
      const { vault } = this.rt
      const existing = input.id !== undefined ? vault.getHost(input.id) : undefined
      if (input.id !== undefined && existing === undefined) throw new Error(`主机不存在：${input.id}`)
      if (input.id !== undefined && input.jumpHostIds.includes(input.id)) {
        throw new Error('主机不能把自己设为跳板机。')
      }

      const draftId = existing?.id ?? DRAFT_ID
      const previous = existing === undefined ? undefined : () => this.secretsOf(existing.id)
      // 与保存语义一致：undefined = 不改（沿用旧值），null = 去掉。
      const auth =
        input.auth === undefined
          ? previous?.().auth
          : input.auth === null
            ? undefined
            : buildAuth(input.auth, previous === undefined ? undefined : () => previous().auth)
      const proxy =
        input.proxy === undefined
          ? previous?.().proxy
          : input.proxy === null
            ? undefined
            : buildProxy(input.proxy, previous === undefined ? undefined : () => previous().proxy)

      const now = new Date().toISOString()
      const draft: HostRecord = {
        ...plainHostFields(input),
        id: draftId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(auth !== undefined ? { auth } : {}),
        ...(proxy !== undefined ? { proxy } : {})
      }

      // 已解锁用全量明文库（跳板、分组继承的凭据都要）；未解锁只能用无凭据版本。
      const library = vault.isUnlocked()
        ? vault.exportPlain()
        : { hosts: vault.listHosts(), groups: vault.listGroups() }
      const hosts = new Map(library.hosts.map((h) => [h.id, h]))
      hosts.set(draftId, draft)
      let target: ResolvedTarget
      try {
        target = resolveTarget(draftId, hosts, library.groups)
      } catch (error) {
        if (error instanceof ResolveError && !vault.isUnlocked() && vault.isInitialized() && /锁定/.test(error.message)) {
          throw new VaultLockedError()
        }
        throw error
      }
      return this.runTest(target, existing?.id ?? '')
    })
  }

  /**
   * 执行一次连接测试。
   *
   * 用一条独立连接而不是连接池：测试不应该顶掉用户正在用的终端连接，
   * 也不应该在池里留下一条没人用的连接。测完即关。
   */
  private async runTest(target: ResolvedTarget, logId: string): Promise<MethodIO['testConnection'][1]> {
    if (!isSsh2Available()) {
      throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
    }
    const startedAt = Date.now()
    let connection: SshConnection | undefined
    try {
      connection = await SshConnection.connect(target, this.rt.knownHosts, this.rt.log, {
        timeoutMs: this.rt.config.connectTimeoutMs
      })
      const system = await execOnce(connection, 'uname -srm')
      const latencyMs = Date.now() - startedAt
      this.rt.log.info(logId, 'test', `连接测试成功（${latencyMs}ms）：${system}`)
      return { ok: true, latencyMs, message: '连接成功', system }
    } catch (error) {
      // 指纹变更是安全事件，要以专门的 code 抛给浏览器，不能降级成普通失败。
      if (error instanceof HostKeyChangedError) throw error
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, message }
    } finally {
      connection?.close()
    }
  }

  disconnect(input: In<'disconnect'>): Out<'disconnect'> {
    return this.guard(() => {
      this.rt.pool.disconnect(input.id)
      this.rt.log.info(input.id, 'handshake', '已手动断开连接。')
      return { ok: true as const }
    })
  }

  /**
   * 遗忘某主机的指纹记录，下次连接重新走 TOFU。
   * 这是「服务器重装后指纹变更」的正规恢复路径，必须由用户显式触发。
   */
  forgetHostKey(input: In<'forgetHostKey'>): Out<'forgetHostKey'> {
    return this.guard(() => {
      const host = this.rt.vault.getHost(input.id)
      if (host === undefined) throw new Error(`主机不存在：${input.id}`)
      this.rt.knownHosts.forget(host.hostname, host.port)
      this.rt.log.warn(
        input.id,
        'handshake',
        `已遗忘 ${host.hostname}:${host.port} 的主机指纹，下次连接将重新记录。`
      )
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 日志

  logs(input: In<'logs'>): Out<'logs'> {
    return this.guard(() => this.rt.log.list(input.hostId, input.limit ?? 200))
  }

  clearLogs(input: In<'clearLogs'>): Out<'clearLogs'> {
    return this.guard(() => {
      this.rt.log.clear(input.hostId)
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 终端

  /**
   * 打开终端。等 shell 真正就绪才返回，失败以带 code 的错误抛出：
   * 保险箱锁定时浏览器据此弹解锁框，而不是得到一个立刻报错的空终端。
   */
  openTerminal(input: In<'openTerminal'>): Out<'openTerminal'> {
    return this.guard(async () => {
      if (!isSsh2Available()) {
        throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
      }
      const host = this.rt.vault.getHost(input.hostId)
      if (host === undefined) throw new Error(`主机不存在：${input.hostId}`)
      const title = input.title?.trim() || defaultTitle(host.label, this.rt.terminals.list(), input.hostId)
      return await this.rt.terminals.open(input.hostId, {
        cols: input.cols,
        rows: input.rows,
        title,
        ...(input.cwd !== undefined && input.cwd.trim() !== '' ? { cwd: input.cwd } : {})
      })
    })
  }

  closeTerminal(input: In<'closeTerminal'>): Out<'closeTerminal'> {
    return this.guard(() => {
      this.rt.terminals.close(input.id)
      return { ok: true as const }
    })
  }

  renameTerminal(input: In<'renameTerminal'>): Out<'renameTerminal'> {
    return this.guard(() => this.rt.terminals.rename(input.id, input.title))
  }

  setTerminalKeepAlive(input: In<'setTerminalKeepAlive'>): Out<'setTerminalKeepAlive'> {
    return this.guard(() => this.rt.terminals.setKeepAlive(input.id, input.keepAlive))
  }

  clearRecentTerminals(_: In<'clearRecentTerminals'>): Out<'clearRecentTerminals'> {
    return this.guard(() => {
      this.rt.terminals.clearRecent()
      return { ok: true as const }
    })
  }

  // ---------------------------------------------------------------- 文件（SFTP）

  sftpHome(input: In<'sftpHome'>): Out<'sftpHome'> {
    return this.guard(async () => {
      const home = await this.fs(input.hostId).home(input.hostId)
      if (isLocalId(input.hostId)) return { path: home }
      // 顺带告知 SFTP 根在 SSH 里的位置（issue #17），添加工作区弹窗据此提示映射；检测失败不影响浏览。
      const prefix = await this.rt.paths
        .view(input.hostId)
        .then((v) => v.prefix)
        .catch(() => '')
      return prefix === '' ? { path: home } : { path: home, execPrefix: prefix }
    })
  }

  sftpList(input: In<'sftpList'>): Out<'sftpList'> {
    return this.guard(() => this.fs(input.hostId).list(input.hostId, input.path))
  }

  sftpRead(input: In<'sftpRead'>): Out<'sftpRead'> {
    return this.guard(() =>
      this.fs(input.hostId).readText(input.hostId, input.path, this.rt.config.maxReadBytes)
    )
  }

  /**
   * 分段下发编辑器脚本。
   *
   * 为什么不用 HTTP 静态路由：DSH Desktop 里插件的 HTTP 路由实测不可达（资源路由 404），
   * 而本调用走的是浏览器与宿主之间已确认可用的通道，网页版 / 桌面版一致。
   * 分段是为了避免单条消息过大；前端拼接后生成 blob 地址加载，整页只取一次。
   */
  editorAsset(input: In<'editorAsset'>): Out<'editorAsset'> {
    return this.guard(() => {
      const asset = this.readAsset(input.name)
      const total = Math.max(1, Math.ceil(asset.text.length / ASSET_CHUNK_CHARS))
      if (input.index >= total) throw new Error(`分段序号越界：${input.index}/${total}`)
      const start = input.index * ASSET_CHUNK_CHARS
      return { index: input.index, total, chunk: asset.text.slice(start, start + ASSET_CHUNK_CHARS), version: asset.version }
    })
  }

  private assetCache = new Map<string, { text: string; version: string }>()

  /** 读取资源（只接受 EDITOR_ASSETS 白名单里的名字，由输入 schema 保证），按文件版本缓存。 */
  private readAsset(name: string): { text: string; version: string } {
    const dir = this.rt.web.assetsDir
    if (dir === undefined) throw new Error('编辑器资源目录未设置。')
    const file = path.join(dir, name)
    const stat = statSync(file)
    const version = `${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}`
    const cached = this.assetCache.get(name)
    if (cached !== undefined && cached.version === version) return cached
    const fresh = { text: readFileSync(file, 'utf8'), version }
    this.assetCache.set(name, fresh)
    return fresh
  }

  /** 单个内联资源的上限：远程调用是整包 JSON（base64 再膨胀 1/3），太大的图片 / 字体直接放弃内联。 */
  sftpReadData(input: In<'sftpReadData'>): Out<'sftpReadData'> {
    return this.guard(() => this.fs(input.hostId).readData(input.hostId, input.path, 8 * 1024 * 1024))
  }

  sftpWrite(input: In<'sftpWrite'>): Out<'sftpWrite'> {
    return this.guard(() =>
      this.fs(input.hostId).writeText(input.hostId, input.path, input.content, input.expectedMtime)
    )
  }

  sftpMkdir(input: In<'sftpMkdir'>): Out<'sftpMkdir'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).mkdir(input.hostId, input.parent, input.name)
    }))
  }

  sftpCreateFile(input: In<'sftpCreateFile'>): Out<'sftpCreateFile'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).createFile(input.hostId, input.parent, input.name)
    }))
  }

  sftpRename(input: In<'sftpRename'>): Out<'sftpRename'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).rename(input.hostId, input.path, input.name)
    }))
  }

  /** 删除（目录递归）。安全边界在 RemoteFs.remove 里强制，浏览器端的确认只是第一道。 */
  sftpRemove(input: In<'sftpRemove'>): Out<'sftpRemove'> {
    return this.guard(() => this.fs(input.hostId).remove(input.hostId, input.path))
  }

  sftpCopy(input: In<'sftpCopy'>): Out<'sftpCopy'> {
    return this.guard(async () => ({
      path: await this.fs(input.hostId).copy(input.hostId, input.source, input.targetDir)
    }))
  }

  sftpSearch(input: In<'sftpSearch'>): Out<'sftpSearch'> {
    return this.guard(() => this.fs(input.hostId).search(input.hostId, input.root, input.query))
  }

  /**
   * 文件树自动刷新：批量取目录 mtime。单个目录失败（被删、无权限、本机越出工作区）只返回 null，不让整批失败。
   * 非目录同样返回 null —— 浏览器据此把它当作「已不存在的目录」重载其父目录。
   */
  sftpDirStamps(input: In<'sftpDirStamps'>): Out<'sftpDirStamps'> {
    return this.guard(async () => {
      const fs = this.fs(input.hostId)
      const stamps: Record<string, number | null> = {}
      await Promise.all(
        [...new Set(input.paths)].map(async (p) => {
          try {
            const s = await fs.statPath(input.hostId, p)
            stamps[p] = s !== undefined && s.type === 'dir' ? Math.floor(s.mtimeMs) : null
          } catch {
            stamps[p] = null
          }
        })
      )
      return { stamps }
    })
  }

  /** 「打开方式」：协议白名单 = 内置编辑器 + 用户保存的模板协议（不信任浏览器传来的 URL）。 */
  openExternalUrl(input: In<'openExternalUrl'>): Out<'openExternalUrl'> {
    return this.guard(async () => {
      if (!isAllowedExternalUrl(input.url, this.rt.prefs.get().sidebar.openWith)) {
        throw new RemoteError(ERROR_CODES.failed, '不允许打开该地址（协议不在白名单内，可在「侧边栏」页的「打开方式」里添加模板）。', {})
      }
      await openExternal(input.url)
      this.rt.log.info('', 'config', `已打开外部地址：${input.url.slice(0, 200)}`)
      return { ok: true as const }
    })
  }

  getPrefs(_: In<'getPrefs'>): Out<'getPrefs'> {
    return this.guard(() => this.prefsOutput())
  }

  setIgnore(input: In<'setIgnore'>): Out<'setIgnore'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setIgnore(input.rules)
      this.rt.log.info('', 'config', `已更新自定义忽略规则（${prefs.ignore.length} 条）。`)
      return this.prefsOutput(prefs)
    })
  }

  setTakeover(input: In<'setTakeover'>): Out<'setTakeover'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setTakeover(input.enabled)
      this.rt.log.info('', 'config', `已${input.enabled ? '开启' : '关闭'}「接管添加工作区」，刷新页面后生效。`)
      return this.prefsOutput(prefs)
    })
  }

  setFilesTakeover(input: In<'setFilesTakeover'>): Out<'setFilesTakeover'> {
    return this.guard(() => {
      const prefs = this.rt.prefs.setFilesTakeover(input.enabled)
      this.rt.log.info('', 'config', `已${input.enabled ? '开启' : '关闭'}「接管 DSH 文件侧栏」。`)
      return this.prefsOutput(prefs)
    })
  }

  setSidebarPrefs(input: In<'setSidebarPrefs'>): Out<'setSidebarPrefs'> {
    return this.guard(() => this.prefsOutput(this.rt.prefs.setSidebar(input)))
  }

  /** dsh-better-sidebar 状态：只在用户打开「侧边栏」管理页时查询（宿主 pluginManager 可选，缺席返回 available=false）。 */
  betterSidebarStatus(_: In<'betterSidebarStatus'>): Out<'betterSidebarStatus'> {
    return this.guard(() => betterSidebarStatus(this.rt.host.pluginManager))
  }

  /** 禁用 / 启用 dsh-better-sidebar：仅由用户在管理页确认后触发（整个 profile 生效）。 */
  betterSidebarSetEnabled(input: In<'betterSidebarSetEnabled'>): Out<'betterSidebarSetEnabled'> {
    return this.guard(async () => {
      try {
        const out = await betterSidebarSetEnabled(this.rt.host.pluginManager, input.enabled)
        const verb = input.enabled ? '启用' : '禁用'
        if (out.application === 'failed') this.rt.log.warn('', 'config', `${verb} dsh-better-sidebar 失败：${out.error ?? ''}`)
        else this.rt.log.info('', 'config', `已${verb} dsh-better-sidebar（${out.application}）。`)
        return out
      } catch (error) {
        if (error instanceof BetterSidebarError) throw new RemoteError(ERROR_CODES.failed, error.message, {})
        throw error
      }
    })
  }

  private prefsOutput(prefs = this.rt.prefs.get()): MethodIO['getPrefs'][1] {
    return {
      ignore: prefs.ignore,
      defaultIgnore: [...DEFAULT_IGNORE],
      takeoverAddWorkspace: prefs.takeoverAddWorkspace,
      takeoverFilesSidebar: prefs.takeoverFilesSidebar,
      sidebar: prefs.sidebar
    }
  }

  /**
   * Git 仓库面板。只允许在工作区根目录里执行，浏览器不能拿任意目录让宿主跑 git：
   * - 远程：根目录必须是该主机已登记的远程工作区
   * - 本地（hostId = local:<sessionId>）：根目录由宿主按会话 cwd 推导，忽略浏览器传的 root
   * - 关联的外部仓库（repo ≠ workspace）：只认本会话白名单（gitRepos link 登记过的），忽略浏览器传的 root
   * 改动类操作（暂存 / 丢弃 / 提交 / 切换分支）写连接日志，事后可查。
   */
  git(input: In<'git'>): Out<'git'> {
    return this.guard(async () => {
      if (input.repo !== undefined && input.repo !== WORKSPACE_REPO) {
        const { link, local } = await this.requireLink(input.sessionId, input.repo, input.hostId)
        if (local) return await this.localGit(input, link.root, '[关联] ')
        const view = await this.rt.paths.view(link.hostId)
        return await this.remoteGit(input, link.hostId, link.root, link.execRoot ?? view.toExec(link.root), '[关联] ')
      }
      if (isLocalId(input.hostId)) return await this.localGit(input, (await this.rt.localScope(input.hostId)).root, '')
      const hostId = this.requireHost(input.hostId)
      const root = normalizeRemotePath(input.root)
      const binding = this.rt.bindings.list().find((b) => b.hostId === hostId && b.remotePath === root)
      if (binding === undefined) {
        throw new Error(`不是已登记的远程工作区：${root}`)
      }
      // 浏览器传的是 SFTP 视角，git 跑在 exec 里（issue #17）：进出各换一次视角。
      const view = await this.rt.paths.view(hostId)
      return await this.remoteGit(input, hostId, root, binding.execPath ?? view.toExec(root), '')
    })
  }

  /** 远程仓库（工作区或关联仓库）：root 为 SFTP 视角，execRoot 为 exec 视角；调用方已校验允许在这里执行。 */
  private async remoteGit(input: In<'git'>, hostId: string, root: string, execRoot: string, tag: string): Promise<unknown> {
    const view = await this.rt.paths.view(hostId)
    const rootGit = new RemoteGit(this.rt, hostId, execRoot)
    // 在「另一个 git 工作目录」里执行（分支检出在那里）：只允许本仓库自己的工作目录，由 git 列出为准。
    let git: GitRepo = rootGit
    let where = execRoot
    if (input.worktree !== undefined && normalizeRemotePath(input.worktree) !== root) {
      where = execFromEither(view.prefix, normalizeRemotePath(input.worktree))
      if (!(await rootGit.isOwnWorktree(where))) throw new Error(`不是该仓库的工作目录：${where}`)
      git = new RemoteGit(this.rt, hostId, where)
    }
    const result = await this.gitOp(git, input, hostId, `${tag}${where}`)
    // 分支检出所在目录：换回 SFTP 视角，前端据此列目录 / 打开文件。
    if (input.op === 'branchInfo') {
      const info = result as { worktreePath?: string }
      if (info.worktreePath !== undefined) return { ...info, worktreePath: sftpFromEither(view.prefix, info.worktreePath) }
    }
    return result
  }

  /** 本地仓库（工作区或关联仓库，root 为原生路径）：路径在线上是本地 POSIX 形式（/C:/x），这里与原生路径互转。 */
  private async localGit(input: In<'git'>, root: string, tag: string): Promise<unknown> {
    const rootGit = new LocalGit(root)
    let git: GitRepo = rootGit
    let where = root
    if (input.worktree !== undefined) {
      const wt = fromLocalPosix(input.worktree)
      const same = localKey(wt) === localKey(root)
      if (!same) {
        if (!(await rootGit.isOwnWorktree(wt))) throw new Error(`不是该仓库的工作目录：${input.worktree}`)
        git = new LocalGit(wt)
        where = wt
      }
    }
    const result = await this.gitOp(git, input, '', `${tag}${where}`)
    // 分支检出所在目录：换回线上的本地 POSIX 形式，前端据此列目录 / 打开文件。
    if (input.op === 'branchInfo') {
      const info = result as { worktreePath?: string }
      if (info.worktreePath !== undefined) return { ...info, worktreePath: toLocalPosix(info.worktreePath) }
    }
    return result
  }

  private async repoContext(sessionId: string): Promise<RepoContext> {
    const binding = this.rt.bindings.resolve(await this.sessionCwd(sessionId))
    if (binding === undefined) return { local: true, root: (await this.rt.localScope(`${LOCAL_ID_PREFIX}${sessionId}`)).root }
    const hostId = this.requireHost(binding.hostId)
    const view = await this.rt.paths.view(hostId)
    return { local: false, hostId, root: binding.remotePath, execRoot: binding.execPath ?? view.toExec(binding.remotePath), prefix: view.prefix }
  }

  /**
   * 关联仓库的执行许可：必须是本会话登记过的，且与会话同一台机器、与本次调用的主机一致。
   * 会话后来换了工作区（cwd 变了）时，旧主机上的关联一律拒绝。
   */
  private async requireLink(sessionId: string | undefined, repo: string, hostId: string): Promise<{ link: GitLink; local: boolean }> {
    if (sessionId === undefined) throw new Error('关联仓库缺少会话 id。')
    const link = this.rt.gitLinks.get(sessionId, repo)
    if (link === undefined) throw new Error('该关联仓库不存在或已被移除，请刷新。')
    const ctx = await this.repoContext(sessionId)
    if (link.hostId === LOCAL_LINK_HOST) {
      if (!ctx.local || !isLocalId(hostId) || sessionOfLocalId(hostId) !== sessionId) throw new Error('关联仓库与当前会话不在同一台机器上。')
      return { link, local: true }
    }
    if (ctx.local || ctx.hostId !== link.hostId || hostId !== link.hostId) throw new Error('关联仓库与当前会话不在同一台机器上。')
    return { link, local: false }
  }

  /** 当前会话可见的关联项（同一台机器上的）。 */
  private linksFor(sessionId: string, ctx: RepoContext): GitLink[] {
    const host = ctx.local ? LOCAL_LINK_HOST : ctx.hostId
    return this.rt.gitLinks.read(sessionId).links.filter((l) => l.hostId === host)
  }

  private async reposOutput(sessionId: string, ctx: RepoContext, check: boolean): Promise<GitReposOutput> {
    const view = (root: string): string => (ctx.local ? toLocalPosix(root) : root)
    const links = this.linksFor(sessionId, ctx)
    const repos: GitRepoView[] = [{ id: WORKSPACE_REPO, root: view(ctx.root), name: baseName(ctx.root) }]
    const availability = check
      ? await Promise.all(
          links.map((l) =>
            (ctx.local ? new LocalGit(l.root) : new RemoteGit(this.rt, ctx.hostId, l.execRoot ?? execFromEither(ctx.prefix, l.root)))
              .topLevel()
              .then((t) => t !== undefined, () => false)
          )
        )
      : []
    links.forEach((l, i) => repos.push({ id: l.id, root: view(l.root), name: baseName(l.root), ...(check ? { available: availability[i] } : {}) }))
    const data = this.rt.gitLinks.read(sessionId)
    const ids = new Set(repos.map((r) => r.id))
    return {
      repos,
      defaultRefs: Object.fromEntries(Object.entries(data.defaultRefs).filter(([k]) => ids.has(k))),
      lastRepo: data.lastRepo !== undefined && ids.has(data.lastRepo) ? data.lastRepo : null,
      migrated: data.migrated === true
    }
  }

  /**
   * 关联：选中的目录定位到仓库根（子目录也行），不是仓库就拒绝；与工作区仓库或已有关联同根时不新增。
   * 返回仓库 id（工作区仓库为 workspace）。
   */
  private async linkRepo(sessionId: string, ctx: RepoContext, raw: string): Promise<{ repo: string; existed: boolean }> {
    if (ctx.local) {
      const native = process.platform === 'win32' && !/^[A-Za-z]:[\\/]?/.test(raw) ? fromLocalPosix(raw) : path.resolve(raw)
      const dir = await realpath(native).catch(() => undefined)
      if (dir === undefined || !(await stat(dir)).isDirectory()) throw new Error(`目录不存在：${raw}`)
      if (localKey(dir) === localKey(ctx.root)) return { repo: WORKSPACE_REPO, existed: true }
      const top = await new LocalGit(dir).topLevel()
      if (top === undefined) throw new Error(`不是 git 仓库：${raw}`)
      const root = path.resolve(top)
      const wsTop = await new LocalGit(ctx.root).topLevel().catch(() => undefined)
      if ([ctx.root, wsTop].some((w) => w !== undefined && localKey(w) === localKey(root))) return { repo: WORKSPACE_REPO, existed: true }
      const { link, existed } = this.rt.gitLinks.add(sessionId, { hostId: LOCAL_LINK_HOST, root }, localKey)
      if (!existed) this.rt.log.info('', 'git', `关联本机仓库：${root}`)
      return { repo: link.id, existed }
    }
    const sftpDir = normalizeRemotePath(raw)
    if (sftpFromEither(ctx.prefix, sftpDir) === ctx.root) return { repo: WORKSPACE_REPO, existed: true }
    const execDir = execFromEither(ctx.prefix, sftpDir)
    const top = await new RemoteGit(this.rt, ctx.hostId, execDir).topLevel()
    if (top === undefined) throw new Error(`不是 git 仓库或目录不存在：${raw}`)
    const root = sftpFromEither(ctx.prefix, top)
    const wsTop = await new RemoteGit(this.rt, ctx.hostId, ctx.execRoot).topLevel().catch(() => undefined)
    if (root === ctx.root || (wsTop !== undefined && top === wsTop)) return { repo: WORKSPACE_REPO, existed: true }
    const { link, existed } = this.rt.gitLinks.add(sessionId, { hostId: ctx.hostId, root, ...(top !== root ? { execRoot: top } : {}) }, (p) => p)
    if (!existed) this.rt.log.info(ctx.hostId, 'git', `关联远程仓库：${root}`)
    return { repo: link.id, existed }
  }

  /** Git 面板仓库列表与偏好（见 wire/dto.ts GitReposInput）。 */
  gitRepos(input: In<'gitRepos'>): Out<'gitRepos'> {
    return this.guard(async () => {
      this.sweepGitLinks()
      const ctx = await this.repoContext(input.sessionId)
      const store = this.rt.gitLinks
      switch (input.op) {
        case 'list':
          return await this.reposOutput(input.sessionId, ctx, input.check === true)
        case 'link': {
          const linked = await this.linkRepo(input.sessionId, ctx, input.path)
          store.update(input.sessionId, (d) => {
            d.lastRepo = linked.repo
          })
          return { ...(await this.reposOutput(input.sessionId, ctx, false)), linked }
        }
        case 'unlink':
          if (input.repo === WORKSPACE_REPO) throw new Error('工作区仓库不能移除。')
          store.remove(input.sessionId, input.repo)
          return await this.reposOutput(input.sessionId, ctx, false)
        case 'prefs':
          store.update(input.sessionId, (d) => {
            if (input.defaultRef !== undefined) {
              if (input.defaultRef.ref === null) delete d.defaultRefs[input.defaultRef.repo]
              else d.defaultRefs[input.defaultRef.repo] = input.defaultRef.ref
            }
            if (input.lastRepo !== undefined) d.lastRepo = input.lastRepo
            if (input.migrated === true) d.migrated = true
          })
          return await this.reposOutput(input.sessionId, ctx, false)
      }
    })
  }

  private gitLinksSwept = false
  /**
   * 清理已删除会话的关联记录。宿主没有提供会话删除事件，改为每个进程第一次用到时扫一遍：
   * 只在持久化服务明确查不到该会话时删除（服务缺席或查询出错都保留，宁可残留也不误删）。
   */
  private sweepGitLinks(): void {
    const persistence = this.rt.host.sessionPersistence
    if (this.gitLinksSwept || persistence === undefined) return
    this.gitLinksSwept = true
    void (async () => {
      for (const id of this.rt.gitLinks.sessions()) {
        try {
          if (this.rt.host.sessions?.get(id) === undefined && (await persistence.stat(id)) === undefined) this.rt.gitLinks.drop(id)
        } catch {
          /* 见方法注释 */
        }
      }
    })()
  }

  private async gitOp(git: GitRepo, input: In<'git'>, hostId: string, where: string): Promise<unknown> {
    const note = (what: string): void => this.rt.log.info(hostId, 'git', `${where}：${what}`)
    try {
      switch (input.op) {
        case 'status':
          return await git.status()
        case 'log':
          return { commits: await git.log(input.skip, input.limit, input.ref) }
        case 'tree':
          return await git.tree(input.ref, input.dir)
        case 'file':
          return await git.file(input.ref, input.path)
        case 'compare':
          return await git.compare(input.base, input.target)
        case 'branches':
          return { branches: await git.branches() }
        case 'show':
          return { files: await git.show(input.hash, input.parent) }
        case 'diff':
          return await git.diff(input.target)
        case 'stage':
          await git.stage(input.paths)
          note(`暂存 ${input.paths.length} 个文件`)
          return { ok: true }
        case 'unstage':
          await git.unstage(input.paths)
          note(`取消暂存 ${input.paths.length} 个文件`)
          return { ok: true }
        case 'discard':
          await git.discard(input.tracked, input.untracked)
          this.rt.log.warn(hostId, 'git', `${where}：丢弃改动 ${input.tracked.length + input.untracked.length} 个文件（${[...input.tracked, ...input.untracked].slice(0, 5).join(', ')}）`)
          return { ok: true }
        case 'commit': {
          const hash = await git.commit(input.message)
          note(`提交 ${hash}：${input.message.split('\n')[0]}`)
          return { hash }
        }
        // ---- 编辑非检出分支（临时索引，不碰工作目录）
        case 'branchInfo':
          return await git.branchInfo(input.ref)
        case 'branchChanges':
          return await git.branchChanges(input.ref)
        case 'branchSave':
          await git.branchSave(input.ref, input.path, input.content)
          return { ok: true }
        case 'branchRevert':
          await git.branchRevert(input.ref, input.paths)
          note(`${input.ref}：撤销 ${input.paths.length} 个文件的未提交改动`)
          return { ok: true }
        case 'branchDiscard':
          await git.branchDiscard(input.ref)
          this.rt.log.warn(hostId, 'git', `${where}：丢弃分支 ${input.ref} 的全部未提交改动`)
          return { ok: true }
        case 'branchCommit': {
          const hash = await git.branchCommit(input.ref, input.message)
          note(`在分支 ${input.ref} 上提交 ${hash}（未检出）：${input.message.split('\n')[0]}`)
          return { hash }
        }
        case 'createBranch': {
          const ref = await git.createBranch(input.name, input.from)
          note(`基于 ${input.from} 新建本地分支 ${ref}（未检出）`)
          return { ref }
        }
      }
    } catch (error) {
      if (error instanceof GitError) throw new RemoteError(ERROR_CODES.failed, error.message, {})
      throw error
    }
  }
  // ---------------------------------------------------------------- 本机目录（添加工作区兜底）

  /** 宿主目录选择器只有 native 能力时（macOS 桌面版），「添加工作区」的应用内浏览走这里。 */
  localList(input: In<'localList'>): Out<'localList'> {
    return this.guard(() => listLocalDirectory(input.path).catch((error: unknown) => Promise.reject(localRemote(error))))
  }

  localMkdir(input: In<'localMkdir'>): Out<'localMkdir'> {
    return this.guard(async () => {
      try {
        return { path: await makeLocalDirectory(input.parent, input.name) }
      } catch (error) {
        throw localRemote(error)
      }
    })
  }

  /**
   * 交付卡片里的文件 → 远程路径（不是远程工作区文件返回 null，浏览器交还宿主处理）。
   * 读事件与宿主 /api/present.open 同一个入口（sessionQuery.readEvent），校验规则同宿主 isPresentedData / isPresentedFile；
   * 路径换算与远程 present（agent/present-tool.ts）一致：toRemotePath 抛错 = 本机文件。
   */
  presentedFile(input: In<'presentedFile'>): Out<'presentedFile'> {
    return this.guard(async () => {
      const query = this.ctx.get('sessionQuery') as
        | { readEvent(q: { sessionId: string; seq: number; before: number; after: number }, signal: AbortSignal): Promise<unknown> }
        | undefined
      if (query === undefined) return { remote: null }
      const read = (await query.readEvent({ sessionId: input.sessionId, seq: input.seq, before: 0, after: 0 }, AbortSignal.timeout(10_000))) as
        | { target?: { type?: unknown; data?: unknown }; session?: { cwd?: unknown } }
        | undefined
      const data = read?.target?.type === 'deliverables/presented' ? (read.target.data as { turn?: unknown; callId?: unknown; files?: unknown }) : undefined
      // 与宿主 isPresentedData 同样的校验。
      const validTurn = typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1
      if (data === undefined || !validTurn || typeof data.callId !== 'string' || data.callId === '' || !Array.isArray(data.files)) return { remote: null }
      const file = data.files[input.index] as ({ path?: unknown } & Record<string, unknown>) | undefined
      if (typeof file?.path !== 'string' || file.path.trim() === '') return { remote: null }
      const binding = this.rt.bindings.resolve(typeof read?.session?.cwd === 'string' ? read.session.cwd : undefined)
      if (binding === undefined) return { remote: null }
      let remotePath: string
      // 事件里的路径是模型给的 exec 视角，侧栏按 SFTP 视角打开（issue #17）；只凭登记换算，不为此连主机。
      const view = bindingPathView(binding)
      try {
        remotePath = toRemotePath({ ...binding, remotePath: execRootOf(binding) }, file.path)
      } catch {
        return { remote: null }
      }
      remotePath = sftpFromEither(view.prefix, remotePath)
      // 远程 present 写入的事件带远程标记：以它为准（与分类时的结论一致，含工作区根以外的远程路径）。
      if (file[REMOTE_MARKER] === binding.hostId) return { remote: { hostId: binding.hostId, remotePath } }
      // 没有标记（宿主原实现写的、或旧版本写的）：只有落在远程工作区根内才当远程文件 ——
      // macOS / Linux 宿主上交还宿主的本机文件（/Users/me/a.png）也以 / 开头，不能据此误判。
      if (insideRoot(binding.remotePath, remotePath)) return { remote: { hostId: binding.hostId, remotePath } }
      return { remote: null }
    })
  }

  /**
   * 本机任意路径只读（查看器打开工作区外的文件：聊天链接、交付卡片、@ 引用常指向下载目录 / 桌面）。
   * 只读不写：写入仍走 sftpWrite（hostId = local:<会话>，LocalFs.resolve 限定工作区并 realpath 防逃逸）。
   * 路径校验见 resolveReadablePath（拒绝相对 / UNC / 设备路径）；鉴权沿用宿主 /api 网关，不对未登录的局域网访问开放。
   */
  localRead(input: In<'localRead'>): Out<'localRead'> {
    return this.guard(() => localReader.readText(input.path, this.rt.config.maxReadBytes))
  }

  /** 字节版（base64，整包进内存，所以与 sftpReadData 同一上限；大文件走 HTTP 下载路由的 local:*）。 */
  localReadData(input: In<'localReadData'>): Out<'localReadData'> {
    return this.guard(() => localReader.readData(input.path, 8 * 1024 * 1024))
  }

  /** 「AI 改动」折叠结果的缓存：Git 侧栏每几秒轮询一次，事件没变就不重复折叠。 */
  private aiCache = new Map<string, { key: string; result: MethodIO['aiChanges'][1] }>()

  /**
   * 会话事件：运行中的会话读内存快照（与 better-sidebar 的 changes.ops、本插件 upload_to_remote 同一入口），
   * 不在内存里的冷会话只读打开持久化日志。都拿不到返回 undefined。
   */
  private async sessionEvents(sessionId: string): Promise<{ events: readonly unknown[]; live: boolean } | undefined> {
    const live = this.rt.host.sessions?.get(sessionId)
    if (typeof live?.snapshotEvents === 'function') return { events: live.snapshotEvents(), live: true }
    const persistence = this.rt.host.sessionPersistence
    if (typeof persistence?.open !== 'function') return undefined
    try {
      const handle = await persistence.open(sessionId, 'read')
      try {
        return { events: (await handle.read()).events, live: false }
      } finally {
        await handle.close()
      }
    } catch {
      return undefined
    }
  }

  private async sessionCwd(sessionId: string): Promise<string | undefined> {
    const cwd = this.rt.host.sessions?.get(sessionId)?.header?.cwd ?? (await this.rt.host.sessionPersistence?.stat(sessionId))?.header?.cwd
    return cwd === '' ? undefined : cwd
  }

  /**
   * 「AI 改动」：模型在该会话里写入 / 编辑 / 删除过的文件（见 agent/ai-changes.ts）。
   * 路径换算：远程会话按远程工作区规则（与远程工具一致，本机路径不计入）；本机会话相对 cwd 解析成本地 POSIX 形式。
   */
  aiChanges(input: In<'aiChanges'>): Out<'aiChanges'> {
    return this.guard(async () => {
      const cached = this.aiCache.get(input.sessionId)
      const got = await this.sessionEvents(input.sessionId)
      if (got === undefined) return { available: false, turn: null, files: [] }
      const cwd = await this.sessionCwd(input.sessionId)
      const last = got.events[got.events.length - 1] as { seq?: unknown } | undefined
      const key = `${got.live ? 'live' : 'cold'}:${got.events.length}:${String(last?.seq)}:${cwd ?? ''}`
      if (cached !== undefined && cached.key === key) return cached.result
      const binding = this.rt.bindings.resolve(cwd)
      const resolve = (raw: string): string | undefined => {
        try {
          if (binding !== undefined) return toRemotePath(binding, raw)
          const abs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) ? path.resolve(raw) : cwd === undefined ? undefined : path.resolve(cwd, raw)
          return abs === undefined ? undefined : toLocalPosix(abs)
        } catch {
          return undefined
        }
      }
      const result = foldAiChanges(got.events, resolve, { remote: binding !== undefined })
      this.aiCache.set(input.sessionId, { key, result })
      // 只留最近用过的少量会话，避免长时间运行时缓存无限增长。
      if (this.aiCache.size > 32) this.aiCache.delete(this.aiCache.keys().next().value as string)
      return result
    })
  }

  /** 任务页：任务树每个会话的实时活动摘要（宿主内部对象缺失时 available=false）。 */
  tasksSubagentLive(input: In<'tasksSubagentLive'>): Out<'tasksSubagentLive'> {
    return this.guard(() => subagentLive(this.rt.host.internal, input.rootSessionId))
  }

  /** 任务页：任务树内的工作流 run。树根不在内存时退回只读打开持久化日志（与 AI 改动同一入口）。 */
  tasksWorkflowRuns(input: In<'tasksWorkflowRuns'>): Out<'tasksWorkflowRuns'> {
    return this.guard(() => workflowRuns(this.rt.host.internal, input.rootSessionId, async (id) => (await this.sessionEvents(id))?.events))
  }

  /** 团队看板：新建任务。拒绝原因以结果返回（不抛错），浏览器按 reason 提示。 */
  teamsTaskCreate(input: In<'teamsTaskCreate'>): Out<'teamsTaskCreate'> {
    return this.guard(() => createTeamTask(this.rt.host.internal, input))
  }

  /** 团队看板：修改任务（CAS，revision 过期 → reason:'conflict'）。 */
  teamsTaskUpdate(input: In<'teamsTaskUpdate'>): Out<'teamsTaskUpdate'> {
    return this.guard(() => updateTeamTask(this.rt.host.internal, input))
  }

  /** 作用域记忆：按 op 分派到 MemoryService（界面上的所有写入者都是用户）。 */
  memory(input: In<'memory'>): Out<'memory'> {
    return this.guard(() => this.rt.memory.service.handle(input))
  }

  /** 局域网访问（远程访问）：修改类 op 由 LanService 校验本机凭证（经代理的页面只读）。 */
  lan(input: In<'lan'>): Out<'lan'> {
    return this.guard(() => {
      const lan = this.rt.lan
      if (lan === undefined) throw new RemoteError(ERROR_CODES.failed, '远程访问模块未就绪。', {})
      return lan.handle(input)
    })
  }

  /** 远程会话里某文件被改之前的原文（agent/preimages.ts 的基线）；拿不到返回 null，浏览器退回相对 HEAD。 */
  aiChangeBase(input: In<'aiChangeBase'>): Out<'aiChangeBase'> {
    return this.guard(async () => {
      const binding = this.rt.bindings.resolve(await this.sessionCwd(input.sessionId))
      if (binding === undefined) return { base: null }
      const target = normalizeRemotePath(input.path)
      const entry = this.rt.preimages.list(input.sessionId).find((e) => e.hostId === binding.hostId && e.path === target)
      if (entry === undefined) return { base: null }
      if (entry.absent) return { base: { absent: true, text: '', binary: false } }
      if (entry.tooLarge || entry.sha256 === null) return { base: null }
      const buffer = this.rt.preimages.read(input.sessionId, entry.sha256)
      if (buffer === undefined) return { base: null }
      const binary = buffer.subarray(0, 8000).includes(0)
      return { base: { absent: false, text: binary ? '' : buffer.toString('utf8'), binary } }
    })
  }

  remoteWorkspaces(_: In<'remoteWorkspaces'>): Out<'remoteWorkspaces'> {
    return this.guard(() => ({
      workspaces: this.rt.bindings.list().map((b) => ({ localPath: b.localPath, hostId: b.hostId, remotePath: b.remotePath, title: b.title }))
    }))
  }

  /**
   * 预览地址。令牌只绑定「该文件所在的远程工作区根目录」：不属于任何远程工作区的路径拒绝签发，
   * 这样预览页（以及它引用的相对资源）最多只能读到这个工作区里的文件。
   */
  previewUrl(input: In<'previewUrl'>): Out<'previewUrl'> {
    return this.guard(async () => {
      const target = normalizeRemotePath(input.path)
      if (isLocalId(input.hostId)) {
        // 本地：令牌绑定会话工作区根目录（或同仓库的其他 git 工作目录），路径用线上的本地 POSIX 形式。
        const native = await this.rt.localFiles.resolve(input.hostId, target)
        const scope = await this.rt.localScope(input.hostId)
        const roots = [scope.root, ...(await scope.extraRoots())]
        const root = roots.find((r) => insideRoot(toLocalPosix(r), toLocalPosix(native)))
        if (root === undefined) throw new Error(`该文件不在当前工作区内：${target}`)
        return { url: previewUrl(this.rt.previews.grant(input.hostId, toLocalPosix(root), input.trusted === true), target) }
      }
      const hostId = this.requireHost(input.hostId)
      const bound = this.rt.bindings.list().filter((b) => b.hostId === hostId)
      let root = bound
        .filter((b) => insideRoot(b.remotePath, target))
        .sort((a, b) => b.remotePath.length - a.remotePath.length)[0]?.remotePath
      // Git 面板里关联的外部仓库（用户在某个会话里登记过的白名单）：令牌只绑定那个仓库根。
      if (root === undefined) {
        root = this.rt.gitLinks
          .rootsOnHost(hostId)
          .filter((r) => insideRoot(r, target))
          .sort((a, b) => b.length - a.length)[0]
      }
      // 也允许远程工作区仓库自己的其他 git 工作目录（分支检出在那里时，远程 Git 面板在那里预览）；
      // 由 git 列出为准，令牌只绑定那个工作目录。
      if (root === undefined) {
        for (const b of bound) {
          // git 列出的是 exec 视角，换回 SFTP 视角再与浏览器给的路径比较（issue #17）。
          const roots = await (async () => {
            const view = await this.rt.paths.view(hostId)
            const listed = await new RemoteGit(this.rt, hostId, b.execPath ?? view.toExec(b.remotePath)).worktreeRoots()
            return listed.map((w) => sftpFromEither(view.prefix, w))
          })().catch(() => [] as string[])
          const hit = roots.find((w) => insideRoot(w, target))
          if (hit !== undefined) {
            root = hit
            break
          }
        }
      }
      if (root === undefined) throw new Error(`该文件不在任何远程工作区内：${target}`)
      return { url: previewUrl(this.rt.previews.grant(hostId, root, input.trusted === true), target) }
    })
  }

  /**
   * 远程工作区：先确认远程目录真实存在（连不上 / 路径错在这里就报，而不是建出一个坏工作区），
   * 再建本地占位目录并登记。DSH 工作区本身由浏览器端用返回的 localPath 创建（与官方流程一致）。
   * 路径可以是 SFTP 或 SSH 视角（手动输入时用户未必分得清）：统一存 SFTP 视角，并在 exec 里探测登记 exec 视角（issue #17）。
   */
  createRemoteWorkspace(input: In<'createRemoteWorkspace'>): Out<'createRemoteWorkspace'> {
    return this.guard(async () => {
      const hostId = this.requireHost(input.hostId)
      const host = this.rt.vault.getHost(hostId) as HostRecord
      const paths = this.rt.paths
      const roots = await resolveWorkspaceRoots(normalizeRemotePath(input.remotePath), {
        view: await paths.view(hostId),
        statSftp: (p) => this.rt.files.statPath(hostId, p),
        probeExecDir: (p) => paths.probeDir(hostId, p)
      })
      const remotePath = roots.sftpPath
      const binding = this.rt.bindings.create({
        hostId,
        endpoint: [host.hostname, host.username, String(host.port)].filter(Boolean).join('-'),
        remotePath,
        execPath: roots.execPath,
        title: input.title.trim()
      })
      const mapped = roots.execPath === remotePath ? '' : `，SSH 路径 ${roots.execPath}`
      this.rt.log.info(hostId, 'workspace', `已创建远程工作区「${binding.title}」→ ${remotePath}${mapped}（本地占位 ${binding.localPath}）`)
      return { localPath: binding.localPath, title: binding.title }
    })
  }

  /**
   * 文件操作的实现：local:<sessionId> 走本地工作区（根目录由宿主按会话推导），其余为保险箱里的远程主机。
   * 两者接口一致，侧栏前端无需区分。
   */
  private fs(hostId: string): FileOps {
    if (isLocalId(hostId)) return this.rt.localFiles
    this.requireHost(hostId)
    return this.rt.files
  }

  /** 主机必须存在于保险箱里：浏览器不能拿任意 id 让宿主去连。 */
  private requireHost(hostId: string): string {
    if (this.rt.vault.getHost(hostId) === undefined) throw new Error(`主机不存在：${hostId}`)
    if (!isSsh2Available()) {
      throw new RemoteError(ERROR_CODES.ssh2Unavailable, 'ssh2 不可用，请查看连接日志中的修复指引。', {})
    }
    return hostId
  }

  // ---------------------------------------------------------------- 自更新

  updateStatus(_: In<'updateStatus'>): Out<'updateStatus'> {
    return this.guard(() => this.rt.updater.status())
  }

  updateCheck(input: In<'updateCheck'>): Out<'updateCheck'> {
    return this.guard(() => this.rt.updater.check(input.force === true))
  }

  /** 安装在后台进行（pnpm 可能要一两分钟），立即返回；界面轮询 updateStatus 看进度。 */
  updateInstall(input: In<'updateInstall'>): Out<'updateInstall'> {
    return this.guard(() => (input.source === 'latest' ? this.rt.updater.startLatest() : this.rt.updater.startUpload(input.token)))
  }

  // ---------------------------------------------------------------- 备份

  exportVault(_: In<'exportVault'>): Out<'exportVault'> {
    return this.guard(() => {
      const data = this.rt.vault.exportPlain()
      this.rt.log.warn('', 'vault', `已导出明文备份（${data.hosts.length} 台主机）。请妥善保管该文件。`)
      return data
    })
  }

  importVault(input: In<'importVault'>): Out<'importVault'> {
    return this.guard(() => {
      const result = this.rt.vault.importPlain(input)
      this.rt.log.info('', 'vault', `已导入 ${result.hosts} 台主机、${result.groups} 个分组、${result.secrets} 个私有环境变量。`)
      return result
    })
  }

  // ---------------------------------------------------------------- 私有环境变量（日志只记名称，绝不记值）

  listSecrets(_: In<'listSecrets'>): Out<'listSecrets'> {
    return this.guard(() => {
      const { vault, bindings, memory } = this.rt
      const hosts = new Map(vault.listHosts().map((h) => [h.id, h.label]))
      const remote = bindings.list()
      const workspaces = remote.map((b) => ({
        path: b.localPath,
        title: b.title,
        detail: `${hosts.get(b.hostId) ?? b.hostId}:${b.remotePath}`,
        remote: true
      }))
      // 宿主工作区登记表里也有远程工作区的占位目录：按路径去重，只补本地的。
      const seen = new Set(remote.map((b) => pathKey(b.localPath)))
      for (const ws of memory.refs.workspaceRegistry?.list() ?? []) {
        const key = pathKey(ws.path)
        if (seen.has(key)) continue
        seen.add(key)
        workspaces.push({ path: ws.path, title: ws.title ?? baseName(ws.path), detail: ws.path, remote: false })
      }
      return { secrets: vault.listSecretViews(), groups: vault.listSecretGroups(), workspaces }
    })
  }

  saveSecret(input: In<'saveSecret'>): Out<'saveSecret'> {
    return this.guard(() => {
      const view = this.rt.vault.saveSecret(input, sameScope)
      this.rt.log.info('', 'config', `已保存私有环境变量 ${view.name}（${view.scopes.length === 0 ? '全部工作区' : `${view.scopes.length} 个工作区`}）。`)
      return view
    })
  }

  deleteSecret(input: In<'deleteSecret'>): Out<'deleteSecret'> {
    return this.guard(() => {
      const name = this.rt.vault.listSecretViews().find((s) => s.id === input.id)?.name
      this.rt.vault.deleteSecret(input.id)
      if (name !== undefined) this.rt.log.info('', 'config', `已删除私有环境变量 ${name}。`)
      return { ok: true as const }
    })
  }

  arrangeSecrets(input: In<'arrangeSecrets'>): Out<'arrangeSecrets'> {
    return this.guard(() => {
      this.rt.vault.arrangeSecrets(input)
      return { ok: true as const }
    })
  }

  revealSecret(input: In<'revealSecret'>): Out<'revealSecret'> {
    return this.guard(() => ({ value: this.rt.vault.getSecretValue(input.id) }))
  }
}

// ------------------------------------------------------------------ 辅助

/**
 * 编辑是否改变了「怎么连」。
 * 分组路径算在内：换分组可能换掉继承来的用户名、凭据、跳板与代理。
 */
function connectionChanged(before: HostRecord, input: SaveHostInput): boolean {
  if (input.auth !== undefined || input.proxy !== undefined) return true
  const nextUser = nonEmpty(input.username) ? input.username.trim() : undefined
  return (
    before.hostname !== input.hostname.trim() ||
    before.port !== input.port ||
    before.username !== nextUser ||
    before.groupPath !== normalizeGroupPath(input.groupPath) ||
    before.jumpHostIds.join('\n') !== input.jumpHostIds.join('\n')
  )
}

/** 同一主机开多个终端时自动编号：srv、srv (2)、srv (3)… */
function defaultTitle(label: string, open: TerminalView[], hostId: string): string {
  const count = open.filter((t) => t.hostId === hostId).length
  return count === 0 ? label : `${label} (${count + 1})`
}

function viewOf(rt: WorkspaceRuntime, id: string): MethodIO['saveHost'][1] {
  const view = rt.vault.listHostViews().find((h) => h.id === id)
  if (view === undefined) throw new Error(`主机保存后未找到：${id}`)
  return view
}

/**
 * 「远程会话保留本机 shell」变化时留痕（warn）：打开后模型可以在本机执行命令，事后排查要能查到是谁、何时打开的。
 * next 缺省（旧页面没提交这个键）= 未改，不记。
 */
function logLocalShellChange(rt: WorkspaceRuntime, hostId: string, prev: boolean | undefined, next: boolean | undefined): void {
  if (next === undefined || next === (prev === true)) return
  rt.log.warn(
    hostId,
    'config',
    next
      ? '已允许该主机的远程工作区会话调用本机 shell（pwsh / powershell / cmd）—— 这些命令将在本机执行；已打开的会话从下一轮对话起生效。'
      : '已禁止该主机的远程工作区会话调用本机 shell；已打开的会话从下一轮对话起隐藏。'
  )
}

/**
 * 「远程会话可用本机文件读写」变化时留痕（warn）：打开后模型的内置文件工具可以读改本机文件，
 * 事后排查要能查到是谁、何时打开的。next 缺省（旧页面没提交这个键）= 未改，不记。
 */
function logLocalFilesChange(rt: WorkspaceRuntime, hostId: string, prev: boolean | undefined, next: boolean | undefined): void {
  if (next === undefined || next === (prev === true)) return
  rt.log.warn(
    hostId,
    'config',
    next
      ? '已允许该主机的远程工作区会话用内置文件工具（read / write / edit / glob / grep）读写本机文件 —— 本机绝对路径将直接作用于这台电脑；已打开的会话从下一轮对话起生效。'
      : '已禁止该主机的远程工作区会话读写本机文件；已打开的会话从下一轮对话起恢复拒绝本机路径。'
  )
}

/** 取主机的非凭据字段，空串统一视为「未设置」。 */
function plainHostFields(input: SaveHostInput): Omit<HostRecord, 'id' | 'createdAt' | 'updatedAt' | 'auth' | 'proxy'> {
  return {
    label: input.label.trim(),
    hostname: input.hostname.trim(),
    port: input.port,
    groupPath: normalizeGroupPath(input.groupPath),
    jumpHostIds: input.jumpHostIds,
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {}),
    ...(nonEmpty(input.startupCommand) ? { startupCommand: input.startupCommand } : {}),
    ...(input.environmentVariables !== undefined && Object.keys(input.environmentVariables).length > 0
      ? { environmentVariables: input.environmentVariables }
      : {}),
    ...(nonEmpty(input.notes) ? { notes: input.notes } : {}),
    // 不能像上面那样「只在为真时写入」：updateHost 是合并补丁，关掉时必须显式写 false 才会覆盖旧值；
    // 键缺省（旧页面提交）= 不改。
    ...(input.allowLocalShell !== undefined ? { allowLocalShell: input.allowLocalShell } : {}),
    ...(input.allowLocalFiles !== undefined ? { allowLocalFiles: input.allowLocalFiles } : {})
  }
}

function plainGroupDefaults(input: SaveGroupInput): {
  username?: string
  port?: number
  jumpHostIds?: string[]
  startupCommand?: string
  environmentVariables?: Record<string, string>
  auth?: HostAuth | null
  proxy?: HostProxy | null
} {
  return {
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.jumpHostIds !== undefined && input.jumpHostIds.length > 0
      ? { jumpHostIds: input.jumpHostIds }
      : {}),
    ...(nonEmpty(input.startupCommand) ? { startupCommand: input.startupCommand } : {}),
    ...(input.environmentVariables !== undefined && Object.keys(input.environmentVariables).length > 0
      ? { environmentVariables: input.environmentVariables }
      : {})
  }
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ''
}

/**
 * 由表单输入构造认证信息。
 *
 * 凭据留空 = 沿用旧值：浏览器拿不到原文，编辑表单无法回填，
 * 所以只能约定「不填就是不改」。旧值通过 previous() 惰性获取 ——
 * 只有确实需要沿用时才解密，从而只在必要时要求解锁。
 */
function buildAuth(input: AuthInput, previous: (() => HostAuth | undefined) | undefined): HostAuth {
  switch (input.kind) {
    case 'password': {
      if (nonEmpty(input.password)) return { kind: 'password', password: input.password }
      const old = previous?.()
      if (old?.kind === 'password' && old.password !== '') return old
      throw new Error('请填写密码。')
    }
    case 'keyPath': {
      const passphrase = resolvePassphrase(input, previous, 'keyPath')
      return {
        kind: 'keyPath',
        keyPath: input.keyPath.trim(),
        ...(passphrase !== undefined ? { passphrase } : {})
      }
    }
    case 'keyContent': {
      let keyContent = input.keyContent
      if (!nonEmpty(keyContent)) {
        const old = previous?.()
        if (old?.kind === 'keyContent' && old.keyContent !== '') keyContent = old.keyContent
        else throw new Error('请粘贴私钥内容。')
      }
      const passphrase = resolvePassphrase(input, previous, 'keyContent')
      return { kind: 'keyContent', keyContent, ...(passphrase !== undefined ? { passphrase } : {}) }
    }
    case 'agent':
      return { kind: 'agent' }
  }
}

function resolvePassphrase(
  input: { passphrase?: string; clearPassphrase?: boolean },
  previous: (() => HostAuth | undefined) | undefined,
  kind: 'keyPath' | 'keyContent'
): string | undefined {
  if (input.clearPassphrase === true) return undefined
  if (nonEmpty(input.passphrase)) return input.passphrase
  const old = previous?.()
  if (old?.kind === kind && old.passphrase !== undefined) return old.passphrase
  return undefined
}

function buildProxy(input: ProxyInput, previous: (() => HostProxy | undefined) | undefined): HostProxy {
  const base: HostProxy = {
    kind: input.kind,
    host: input.host.trim(),
    port: input.port,
    ...(nonEmpty(input.username) ? { username: input.username.trim() } : {})
  }
  if (input.clearPassword === true) return base
  if (nonEmpty(input.password)) return { ...base, password: input.password }
  // 没有用户名就不可能有代理密码，不必为此去解密旧值。
  if (base.username === undefined) return base
  const old = previous?.()
  return old?.password !== undefined ? { ...base, password: old.password } : base
}

/** 执行一条短命令并返回去掉首尾空白的 stdout。 */
function execOnce(connection: SshConnection, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    connection.raw().exec(command, {}, (err, stream) => {
      if (err !== null && err !== undefined) {
        reject(err)
        return
      }
      const s = stream as NodeJS.ReadableStream & { on(event: 'close', l: () => void): void }
      let out = ''
      s.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
      })
      s.on('close', () => {
        resolve(out.trim())
      })
    })
  })
}
