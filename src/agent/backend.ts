/*
 * @Description: 远程 Agent 工具的后端接口 + SSH 实现
 * @Author: YangHeng
 * @FilePath: /dsh-workspace/src/agent/backend.ts
 *
 * 工具逻辑（参数校验、先读后写、输出格式）只依赖这个接口，单测用本地替身，
 * 真机测试用 SSH 实现。P2 的 stdio 加速层也只需再实现一遍本接口。
 */
import type { WorkspaceRuntime } from '../runtime.js'
import { confinedUpload, type ConfinedUploadInput, type ConfinedUploadResult } from '../sftp/confined-upload.js'
import { IDENTITY_VIEW, type PathView } from '../ssh/path-view.js'

export interface RemoteStat {
  type: 'dir' | 'file' | 'symlink' | 'other'
  size: number
  mtimeMs: number
}

export interface RunOptions {
  /** 远程工作目录（POSIX 绝对路径）。 */
  cwd: string
  timeoutMs: number
  /** 每个输出流保留的最大字节数（保留尾部 —— 报错通常在最后）。 */
  maxBytes: number
  signal?: AbortSignal
}

export interface RunResult {
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  /** 退出码；被信号终止、超时或中止时为 null。 */
  code: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
}

export interface AgentBackend {
  /** 跟随符号链接的 stat；不存在返回 undefined。 */
  stat(path: string): Promise<RemoteStat | undefined>
  /** 不跟随符号链接的 stat；不存在返回 undefined。 */
  lstat(path: string): Promise<RemoteStat | undefined>
  readBytes(path: string, maxBytes: number): Promise<Buffer>
  /** 原子写入：父目录不存在则创建；保留权限位；符号链接写到真实目标。 */
  writeText(path: string, content: string): Promise<void>
  run(command: string, options: RunOptions): Promise<RunResult>
  /** 受限上传：只写到工作区根（真实路径）之内，不跟随目标处的符号链接（见 sftp/confined-upload.ts）。 */
  upload(input: ConfinedUploadInput): Promise<ConfinedUploadResult>
}

/** 文件版本：大小 + 修改时间（SFTP 的 mtime 精度为秒，同秒内的外部修改检测不到，是协议限制）。 */
export function versionOf(stat: RemoteStat): string {
  return `${stat.size}:${stat.mtimeMs}`
}

/** POSIX shell 单引号转义。 */
export function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 超时/取消后等远端 `timeout` 自己到期关闭通道的宽限时间。到点仍没有 close 事件就强制
 * 关闭通道并结算 Promise —— 通道假死时 close 可能永远不来，那会让工具一直转圈。
 */
const CLOSE_GRACE_MS = 5_000

// ------------------------------------------------------------------ SSH 实现

interface ExecStream {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'close', listener: (code: number | null, signal?: string | null) => void): unknown
  stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown }
  signal?(name: string): unknown
  close(): unknown
}

/** 只保留最后 max 字节的缓冲。 */
class TailBuffer {
  private chunks: Buffer[] = []
  private size = 0
  truncated = false
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.max && this.chunks.length > 0) {
      this.truncated = true
      const head = this.chunks[0] as Buffer
      const excess = this.size - this.max
      if (head.length <= excess) {
        this.chunks.shift()
        this.size -= head.length
      } else {
        this.chunks[0] = head.subarray(excess)
        this.size -= excess
      }
    }
  }
  text(): string {
    // 截断点可能切在多字节字符中间：丢掉开头不完整的 UTF-8 续字节。
    let buf = Buffer.concat(this.chunks)
    if (this.truncated) {
      let skip = 0
      while (skip < 3 && skip < buf.length && ((buf[skip] as number) & 0xc0) === 0x80) skip += 1
      buf = buf.subarray(skip)
    }
    return buf.toString('utf8')
  }
}

/**
 * 后端对外的路径一律是 exec 视角（与 bash / glob / grep 一致，模型只认一种写法），
 * 文件读写走 SFTP，需要换成 SFTP 视角（issue #17：DSM 的 SFTP 把 /volume1 当作 /）。
 */
export class SshAgentBackend implements AgentBackend {
  constructor(
    private readonly rt: WorkspaceRuntime,
    private readonly hostId: string
  ) {}

  /** 该主机的路径映射；运行时没有映射服务（测试替身）时按两视角一致处理。 */
  private async view(): Promise<PathView> {
    return this.rt.paths === undefined ? IDENTITY_VIEW : await this.rt.paths.view(this.hostId)
  }

  /** exec 视角 → SFTP 视角；SFTP 看不到的位置明确报错，而不是让 SFTP 在它自己的根下读到同名的别的文件。 */
  private async sftpPath(execPath: string): Promise<string> {
    const view = await this.view()
    const p = view.toSftp(execPath)
    if (p === undefined) {
      throw new Error(
        `"${execPath}" is not reachable through SFTP on this host (its SFTP root is ${view.prefix} for SSH commands); read or change it with bash instead`
      )
    }
    return p
  }

  async stat(path: string): Promise<RemoteStat | undefined> {
    return await this.rt.files.statPath(this.hostId, await this.sftpPath(path))
  }

  async lstat(path: string): Promise<RemoteStat | undefined> {
    return await this.rt.files.lstatPath(this.hostId, await this.sftpPath(path))
  }

  async readBytes(path: string, maxBytes: number): Promise<Buffer> {
    return await this.rt.files.readBytes(this.hostId, await this.sftpPath(path), maxBytes)
  }

  async writeText(path: string, content: string): Promise<void> {
    const target = await this.sftpPath(path)
    const parent = target.slice(0, target.lastIndexOf('/')) || '/'
    await this.rt.files.mkdirp(this.hostId, parent)
    await this.rt.files.writeText(this.hostId, target, content, undefined)
  }

  async upload(input: ConfinedUploadInput): Promise<ConfinedUploadResult> {
    const view = await this.view()
    const toExec = (p: string): string => view.toExec(p)
    const { beforeOverwrite } = input
    // 受限上传内部全程 SFTP 视角（根、真实路径、家目录判断自洽）；进出时各换一次视角。
    const result = await confinedUpload(await this.rt.files.sftp(this.hostId), {
      ...input,
      root: await this.sftpPath(input.root),
      ...(beforeOverwrite !== undefined
        ? { beforeOverwrite: async (t: { path: string; realPath: string }) => await beforeOverwrite({ path: toExec(t.path), realPath: toExec(t.realPath) }) }
        : {})
    })
    // 走「file」连接池的 SFTP 会话：大文件上传不拖慢终端与 Agent 的命令通道。
    return { ...result, path: toExec(result.path), requestedPath: toExec(result.requestedPath), realPath: toExec(result.realPath) }
  }

  async run(command: string, options: RunOptions): Promise<RunResult> {
    const connection = await this.rt.pool.acquire(this.hostId, 'agent', () => this.rt.resolveHost(this.hostId))
    // 登录 shell（加载 PATH 等环境），优先 bash，精简系统退回 sh。
    // 工作目录不存在时明确报错，而不是在家目录里执行（那可能在错误的地方改文件）。
    //
    // 期限交给远端的 coreutils `timeout`：SSH 的 "signal" 通道请求 OpenSSH 服务端不支持，
    // 而关闭通道又不会给没有控制终端的进程发 SIGHUP —— 命令会变成孤儿继续跑。也就是说
    // 客户端侧无论如何都杀不掉它，只有内核的定时器能保证它到点退出。
    const seconds = Math.max(1, Math.ceil(options.timeoutMs / 1000))
    // 取消时要在远端把这条命令找出来杀掉，所以 argv 里必须有一个每次唯一的标记。
    // 用 `: <标记>;` 前缀注入（`:` 是 shell 内建的空操作，不改变退出码，也不占用 $0），
    // 标记因此出现在 timeout 与 bash 两条 argv 里，ps / pgrep -f 都能看到。
    const marker = `dshws-run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const script =
      `cd ${sq(options.cwd)} 2>/dev/null || { echo "workdir not found: ${options.cwd.replace(/["\\$`]/g, '')}" >&2; exit 1; }; ` +
      `if command -v bash >/dev/null 2>&1; then SH=bash; else SH=sh; fi; ` +
      `if command -v timeout >/dev/null 2>&1; then exec timeout -k 2 ${seconds} "$SH" -lc ${sq(`: ${marker}; ${command}`)}; else exec "$SH" -lc ${sq(`: ${marker}; ${command}`)}; fi`
    return await new Promise<RunResult>((resolve, reject) => {
      const startedAt = Date.now()
      connection.raw().exec(script, {}, (err, rawStream) => {
        if (err !== null && err !== undefined) {
          reject(err)
          return
        }
        const stream = rawStream as ExecStream
        const out = new TailBuffer(options.maxBytes)
        const errOut = new TailBuffer(options.maxBytes)
        let timedOut = false
        let aborted = false
        let settled = false
        let graceTimer: ReturnType<typeof setTimeout> | undefined
        const settle = (code: number | null, signal: string | null): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (graceTimer !== undefined) clearTimeout(graceTimer)
          options.signal?.removeEventListener('abort', onAbort)
          // 远端的 coreutils timeout 到点会自己退出并给出 124。期限向上取整到秒后，
          // 远端与客户端的定时器常常落在同一瞬间，远端经常先赢 —— 这时 close 事件的 code
          // 已经是 124，不能因为本地标志没置上就把它当成普通的「退出码 124」，
          // 否则 glob / grep 的超时会静默降级成「搜索成功但结果不全」。
          //
          // 时间闸门用来排除「命令自己 exit 124」：远端 timeout 最早也要到 timeoutMs 之后
          // 才可能触发，所以只有已经越过期限的 124 才是真的超时。
          if (!timedOut && !aborted && code === 124 && Date.now() - startedAt >= options.timeoutMs) timedOut = true
          resolve({
            stdout: out.text(),
            stderr: errOut.text(),
            stdoutTruncated: out.truncated,
            stderrTruncated: errOut.truncated,
            code: timedOut || aborted ? null : typeof code === 'number' ? code : null,
            signal: timedOut || aborted ? null : signal,
            timedOut,
            aborted
          })
        }
        /**
         * 取消时在远端把这条命令杀掉。
         *
         * 不能等它：`signal('KILL')` 是 OpenSSH 不实现的空操作，关闭通道也不会给无控制终端的
         * 进程发 SIGHUP，而远端 timeout 只知道「总期限」，不知道用户取消了。所以另开一条 exec
         * 发一条 pkill 过去 —— 发出去就不再等它（它自己也是一条短命命令），命令在远端被信号
         * 终止，通道随后关闭，调用方的 Promise 照常按 close 事件结算。
         *
         * 匹配串首字符写成 `[d]`：pkill 的 -f 会匹配到承载它的这条 shell 的 argv，若用明文，
         * 它会把自己（以及紧随其后的 -KILL）一起杀掉。
         */
        const killRemote = (): void => {
          const pattern = marker.replace(/^d/, '[d]')
          try {
            connection.raw().exec(`pkill -TERM -f -- ${sq(pattern)} >/dev/null 2>&1; sleep 1; pkill -KILL -f -- ${sq(pattern)} >/dev/null 2>&1`, {}, () => {
              /* 尽力而为：连接已断或服务端拒绝都不影响本地结算 */
            })
          } catch {
            /* 连接已不可用 */
          }
        }
        const stop = (): void => {
          if (graceTimer !== undefined) return
          // 先发信号杀进程（服务端支持时生效），再等远端 timeout 自己到期关闭通道 ——
          // 抢在它前面关会丢掉命令最后的输出与真实退出码（timeout 用 124 表示超时）。
          try {
            stream.signal?.('KILL')
          } catch {
            /* 服务端不支持信号 */
          }
          graceTimer = setTimeout(() => {
            try {
              stream.close()
            } catch {
              /* 已关闭 */
            }
            // 通道的 close 事件可能永远不来（连接假死、进程已不可达）：兜底结算，
            // 否则这个 Promise 永远不 settle，工具会一直转圈。
            settle(null, null)
          }, CLOSE_GRACE_MS)
        }
        const timer = setTimeout(() => {
          timedOut = true
          stop()
        }, options.timeoutMs)
        const onAbort = (): void => {
          aborted = true
          // 取消与超时不同：远端没有自己的「取消」期限，只能由客户端过去把它杀掉。
          // 异步发出、不等待，避免把调用方多挂一秒。
          killRemote()
          stop()
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (options.signal?.aborted === true) onAbort()

        stream.on('data', (chunk: Buffer) => out.push(chunk))
        stream.stderr.on('data', (chunk: Buffer) => errOut.push(chunk))
        stream.on('close', (code: number | null, signal?: string | null) => {
          settle(code, signal ?? null)
        })
      })
    })
  }
}

export { TailBuffer }
