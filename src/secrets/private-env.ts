/*
 * @Description: 私有环境变量 —— 按工作区解析生效变量、拼注入语句、对模型可见输出打码
 * @Author: YangHeng
 * @Date: 2026-12-22 14:50:00
 * @FilePath: /dsh-workspace/src/secrets/private-env.ts
 *
 * 三处共用同一份逻辑：远程 Agent 的 bash（agent/backend.ts）、远程终端（terminal/ssh-shell.ts）、
 * 本地会话接管的 shell（agent/local-secrets.ts）。
 *
 * 防护定位是「尽力而为」：值不进提示词、不进工具参数，输出里按字面替换成 [REDACTED:名称]。
 * 模型刻意转码（base64、逐字符输出）仍能绕过 —— 这是把值交给 shell 进程的固有代价，不在这里假装能防住。
 */
import path from 'node:path'
import { SECRET_MASK_MIN_LENGTH } from '../types.js'
import { SECRET_NAME, type Vault } from '../vault/store.js'
import { pathKey } from '../workspace/bindings.js'

export interface PrivateEnv {
  /** 该工作区生效的变量（名称与备注不是秘密，保险箱上锁时也能给出）。 */
  variables: Array<{ name: string; note?: string }>
  /** 已解密的键值；取不到值（保险箱上锁等）时为空对象。 */
  env: Record<string, string>
  /** 有生效变量，但值没取到（保险箱上锁 / 解密失败）：命令照常执行，只是没有注入。 */
  locked: boolean
}

const EMPTY: PrivateEnv = { variables: [], env: {}, locked: false }

/** 未注入时附在命令结果里的说明（模型据此知道变量为空的原因，而不是去猜）。 */
export const NOT_INJECTED_HINT =
  '[dsh-workspace] private environment variables were NOT injected into this command: the vault is locked. Ask the user to unlock it on the Remote Workspace page, then run the command again.'

/** 生效范围是否覆盖某个工作区：同一目录，或工作区位于该目录之下。 */
function scopeCovers(scope: string, workspaceKey: string): boolean {
  const key = pathKey(scope)
  return workspaceKey === key || workspaceKey.startsWith(key.endsWith(path.sep) ? key : `${key}${path.sep}`)
}

/** 两个生效范围是否指向同一个工作区（保存时查重用）。 */
export function sameScope(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/**
 * 解析某个工作区生效的私有环境变量。
 *
 * 同名优先级：指定了该工作区的条目 > 全局条目；多条都覆盖时取范围最具体（路径最长）的一条。
 * 绝不抛错：这里在每次命令执行前调用，出错只会让命令没有注入，不能让命令本身失败。
 * @param workspace 工作区的本机路径（本地工作区目录 / 远程工作区的占位目录）；缺省时只有全局变量生效。
 */
export function resolvePrivateEnv(vault: Vault, workspace: string | undefined): PrivateEnv {
  try {
    const views = vault.listSecretViews()
    if (views.length === 0) return EMPTY
    const key = workspace === undefined || workspace === '' ? undefined : pathKey(workspace)
    /** 名称 → 选中的条目与它的具体程度（全局为 0）。 */
    const chosen = new Map<string, { id: string; note?: string; weight: number }>()
    for (const view of views) {
      let weight = -1
      if (view.scopes.length === 0) weight = 0
      else if (key !== undefined) {
        for (const scope of view.scopes) {
          if (scopeCovers(scope, key)) weight = Math.max(weight, pathKey(scope).length)
        }
      }
      if (weight < 0) continue
      const current = chosen.get(view.name)
      if (current === undefined || weight > current.weight) {
        chosen.set(view.name, { id: view.id, ...(view.note !== undefined ? { note: view.note } : {}), weight })
      }
    }
    if (chosen.size === 0) return EMPTY
    const variables = [...chosen.entries()]
      .map(([name, item]) => ({ name, ...(item.note !== undefined ? { note: item.note } : {}) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (!vault.isUnlocked()) return { variables, env: {}, locked: true }
    try {
      const values = new Map(vault.listSecretsPlain().map((s) => [s.id, s.value]))
      const env: Record<string, string> = {}
      for (const [name, item] of chosen) {
        const value = values.get(item.id)
        if (value !== undefined) env[name] = value
      }
      return { variables, env, locked: false }
    } catch {
      return { variables, env: {}, locked: true }
    }
  } catch {
    return EMPTY
  }
}

/** POSIX shell 单引号转义：' → '\'' 。 */
function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 合法变量名的键值对。名字会被拼进 shell 语句，这里再过一次白名单（保存时已校验，纵深防御）。 */
function entriesOf(env: Record<string, string>): Array<[string, string]> {
  return Object.entries(env).filter(([name]) => SECRET_NAME.test(name))
}

/** `export A='x' B='y'; `（POSIX shell）。没有变量时返回空串。 */
export function posixExportPrefix(env: Record<string, string>): string {
  const entries = entriesOf(env)
  if (entries.length === 0) return ''
  return `export ${entries.map(([k, v]) => `${k}=${posixQuote(v)}`).join(' ')}; `
}

/** 多行值（如 PEM 私钥）按行打码的最短行长：read / grep 逐行返回，整段匹配不到；太短的行容易误伤。 */
const MASK_LINE_MIN_LENGTH = 16

/** 一个值在输出里可能出现的写法：原文、JSON 转义后的写法、多行值的每一行。 */
function maskForms(value: string): string[] {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1)])
  const lines = value.split(/\r?\n/)
  if (lines.length > 1) {
    for (const line of lines) if (line.trim().length >= MASK_LINE_MIN_LENGTH) forms.add(line.trim())
  }
  return [...forms]
}

/** 对任意工具返回值打码：字符串按字面替换，数组 / 普通对象递归；没有命中时返回原对象（引用不变）。 */
export type Masker = <T>(value: T) => T

/**
 * 构造打码函数。打码用的是「全部」私有变量的值，不只当前工作区生效的那些：
 * 别的工作区的密钥出现在输出里（比如读到了那边写下的 .env）同样不该进模型上下文。
 *
 * 取不到值（没有变量、保险箱上锁）时返回 undefined —— 上锁时本来也没有注入，无值可泄。
 * 短于 SECRET_MASK_MIN_LENGTH 的值不参与（按字面替换短串会大面积误伤正常输出），界面在保存时提醒。
 */
export function createMasker(vault: Vault): Masker | undefined {
  let entries: Array<{ name: string; value: string }>
  try {
    if (!vault.hasSecrets() || !vault.isUnlocked()) return undefined
    entries = vault
      .listSecretsPlain()
      .filter((s) => s.value.length >= SECRET_MASK_MIN_LENGTH)
      .flatMap((s) => maskForms(s.value).map((value) => ({ name: s.name, value })))
      // 长的先替换：一个值是另一个值的子串时，先替换短的会把长的切碎。
      .sort((a, b) => b.value.length - a.value.length)
  } catch {
    return undefined
  }
  if (entries.length === 0) return undefined

  const maskText = (text: string): string => {
    let out = text
    for (const entry of entries) {
      if (out.includes(entry.value)) out = out.split(entry.value).join(`[REDACTED:${entry.name}]`)
    }
    return out
  }
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return maskText(value)
    if (value === null || typeof value !== 'object' || depth > 16) return value
    if (Array.isArray(value)) {
      let changed = false
      const next = value.map((item) => {
        const masked = walk(item, depth + 1)
        if (masked !== item) changed = true
        return masked
      })
      return changed ? next : value
    }
    // 只处理普通对象：Buffer、Date、类实例原样放行，不去改它们的内部结构。
    const proto = Object.getPrototypeOf(value) as unknown
    if (proto !== Object.prototype && proto !== null) return value
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const masked = walk(v, depth + 1)
      if (masked !== v) changed = true
      next[k] = masked
    }
    return changed ? next : value
  }
  return (<T>(value: T): T => walk(value, 0) as T) as Masker
}

/** 没取到值时在命令结果的 stderr 里补一句说明；结果不是前台命令的形状（后台任务等）时原样返回。 */
export function withNotInjectedHint<T>(value: T): T {
  const stderr = (value as { stderr?: { text?: unknown } } | null | undefined)?.stderr
  if (stderr === undefined || stderr === null || typeof stderr.text !== 'string') return value
  const text = stderr.text === '' ? `${NOT_INJECTED_HINT}\n` : `${stderr.text.replace(/\n?$/, '\n')}${NOT_INJECTED_HINT}\n`
  return { ...(value as object), stderr: { ...stderr, text } } as T
}

/**
 * 系统提示词：告诉模型有哪些变量可用（只有名称与备注，没有值）。没有生效变量时返回空串。
 * @param remote 远程工作区会话（变量只注入远程 bash；本机 shell 即使保留也不注入）。
 */
export function privateEnvPromptText(privateEnv: PrivateEnv, remote: boolean): string {
  if (privateEnv.variables.length === 0) return ''
  const list = privateEnv.variables.map((v) => (v.note !== undefined ? `${v.name} (${v.note.replace(/\s+/g, ' ')})` : v.name)).join(', ')
  return [
    `Private environment variables are configured for this workspace: ${list}.`,
    remote
      ? 'They are set in the environment of every bash command you run on the remote host: reference them by name (e.g. "$NAME"). They are not available to local shells.'
      : 'They are set in the environment of every shell command you run: reference them by name ($env:NAME in pwsh / powershell, "$NAME" in bash). They are not set for cmd.',
    [
      'If the code or tool you run reads a different variable name, map it yourself in the same command:',
      remote ? 'TARGET="$NAME" <command>.' : '$env:TARGET = $env:NAME; <command> in pwsh / powershell, TARGET="$NAME" <command> in bash.',
      'Choose the names from the code, the notes above and what the user asked for; do not rename variables in the code just to match. Every command runs in a fresh process, so repeat the mapping in each command that needs it. If several variables could fit (for example test and production credentials) and the user has not said which, ask first. Tell the user which mapping you used.'
    ].join(' '),
    'Their values are intentionally hidden from you and appear as [REDACTED:NAME] in tool output. Use the variables as they are; do not print, encode, split or otherwise try to reveal their values, do not write the values into files, and do not ask the user to paste them into the conversation.'
  ].join('\n')
}
