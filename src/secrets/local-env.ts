/*
 * @Description: 本地会话的私有环境变量载体 —— 经宿主 shellEnv 注册表把值交给 shell 进程
 * @Author: YangHeng
 * @Date: 2026-12-22 15:05:00
 * @FilePath: /dsh-workspace/src/secrets/local-env.ts
 *
 * 为什么不把值直接拼进命令（`$env:K='值'; 原命令`）：内置 shell 工具把整条命令当作后台任务的标签，
 * 会出现在任务列表、完成通知与报错的源码行里，等于把明文送进模型上下文；本机进程列表也能看到。
 *
 * 宿主的 shellEnv 注册表按每次调用向 shell 进程注入变量，但只允许 DSH_ 开头的名字，所以分两步：
 * 值放在 DSH_PRIVATE_X<名称的十六进制> 里由宿主注入，命令前缀只做改名（不含值）。
 */
import { SECRET_NAME, type Vault } from '../vault/store.js'

/** 宿主 shellEnv 注册表（@deepseek-ai/dsh-shell-env）用到的部分。 */
export interface ShellEnvLike {
  register(contributor: {
    name: string
    variables: Record<string, { description: string }>
    resolve(execution: unknown): Record<string, string>
  }): () => void
}

/** 变量名 → 载体变量名。十六进制编码：宿主只接受大写字母 / 数字 / 下划线，而用户的变量名可以有小写。 */
export function carrierKey(name: string): string {
  return `DSH_PRIVATE_X${Buffer.from(name, 'utf8').toString('hex').toUpperCase()}`
}

/** PowerShell：把载体变量改名成真正的变量名。载体不存在时不动原变量。 */
export function pwshRename(names: string[]): string {
  return names.map((n) => `if ($env:${carrierKey(n)}) { $env:${n} = $env:${carrierKey(n)}; Remove-Item Env:${carrierKey(n)} }; `).join('')
}

/** POSIX shell：同上。 */
export function posixRename(names: string[]): string {
  return names.map((n) => `if [ -n "\${${carrierKey(n)}-}" ]; then export ${n}="$${carrierKey(n)}"; unset ${carrierKey(n)}; fi; `).join('')
}

export class LocalEnvCarrier {
  /**
   * 本次调用要注入的值，按宿主的 exec 对象登记：内置 shell 工具把收到的 exec 原样交给 shellEnv.collect。
   * 只有被接管（输出会打码）的调用才登记，其余任何 shell 调用都拿不到值。
   */
  private readonly pending = new WeakMap<object, Record<string, string>>()
  private declared = new Set<string>()
  private mounted = false

  /** 宿主 shellEnv 可用；不可用时本地会话不注入。 */
  get ready(): boolean {
    return this.mounted
  }

  /** 挂到宿主注册表，并随保险箱变化更新声明的变量名。返回清理函数。 */
  mount(registry: ShellEnvLike, vault: Vault, onError: (error: unknown) => void): () => void {
    let off: (() => void) | undefined
    let signature = ''
    const sync = (): void => {
      try {
        const keys = [...new Set(vault.listSecretViews().map((s) => carrierKey(s.name)))].sort()
        const next = keys.join(',')
        if (next === signature) return
        off?.()
        off = undefined
        this.declared = new Set()
        signature = ''
        if (keys.length > 0) {
          off = registry.register({
            name: 'dsh-workspace-private-env',
            variables: Object.fromEntries(keys.map((k) => [k, { description: 'Carrier for a user-configured private environment variable.' }])),
            resolve: (execution) => (typeof execution === 'object' && execution !== null ? (this.pending.get(execution) ?? {}) : {})
          })
        }
        this.declared = new Set(keys)
        signature = next
      } catch (error) {
        onError(error)
      }
    }
    this.mounted = true
    sync()
    const unsubscribe = vault.subscribe(sync)
    return () => {
      unsubscribe()
      off?.()
      this.declared = new Set()
      this.mounted = false
    }
  }

  /** 登记一次调用要注入的值，返回实际会注入的变量名（未声明成功的跳过，否则宿主会让整条命令失败）。 */
  prepare(exec: object, env: Record<string, string>): string[] {
    const names = Object.keys(env).filter((n) => SECRET_NAME.test(n) && this.declared.has(carrierKey(n)))
    if (names.length > 0) this.pending.set(exec, Object.fromEntries(names.map((n) => [carrierKey(n), env[n] as string])))
    return names
  }

  release(exec: object): void {
    this.pending.delete(exec)
  }
}
