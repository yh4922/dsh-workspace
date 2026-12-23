/*
 * @Description: 私有环境变量测试 —— 存储、作用域优先级、打码、本地会话注入（真实 PowerShell 与宿主 shellEnv）
 * @Author: YangHeng
 * @Date: 2026-12-22 15:25:00
 * @FilePath: /dsh-workspace/src/secrets/private-env.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import { mountAgentTools } from '../agent/register.js'
import { remoteBash } from '../agent/remote-tools.js'
import { vaultFile } from '../paths.js'
import { Vault, VaultLockedError } from '../vault/store.js'
import { carrierKey, LocalEnvCarrier, posixRename, pwshRename, type ShellEnvLike } from './local-env.js'
import { createMasker, posixExportPrefix, privateEnvPromptText, resolvePrivateEnv, sameScope } from './private-env.js'

const VALUE = `sk-it's "quoted" $HOME \`x\` %PATH% 中文`

let sandbox: string
let vault: Vault
let project: string

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-sec-'))
  process.env.DSH_HOME = sandbox
  project = path.join(sandbox, 'project')
  mkdirSync(path.join(project, 'sub'), { recursive: true })
  mkdirSync(path.join(sandbox, 'project-other'))
  vault = new Vault()
  vault.initialize('master-pw')
})
afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(sandbox, { recursive: true, force: true })
})

describe('保险箱存储', () => {
  it('落盘与视图都不含明文；上锁后能列名称、不能取值', () => {
    const view = vault.saveSecret({ name: 'API_KEY', value: 'plain-secret-value', scopes: [] })
    expect(readFileSync(vaultFile(), 'utf8')).not.toContain('plain-secret-value')
    expect(JSON.stringify(vault.listSecretViews())).not.toContain('plain-secret-value')
    vault.lock()
    expect(vault.listSecretViews().map((s) => s.name)).toEqual(['API_KEY'])
    expect(() => vault.getSecretValue(view.id)).toThrow(VaultLockedError)
    // 值留空 = 不改，不要求解锁
    vault.saveSecret({ id: view.id, name: 'API_KEY', note: '备注', scopes: [] })
    vault.unlock('master-pw')
    expect(vault.getSecretValue(view.id)).toBe('plain-secret-value')
  })

  it('改主密码、导出导入后仍能取值', () => {
    const { id } = vault.saveSecret({ name: 'API_KEY', value: VALUE, scopes: [project] })
    expect(vault.changeMasterPassword('master-pw', 'another-pw')).toBe(true)
    expect(vault.getSecretValue(id)).toBe(VALUE)
    const backup = vault.exportPlain()
    vault.deleteSecret(id)
    expect(vault.importPlain({ secrets: [...backup.secrets, { ...backup.secrets[0]!, id: 'bad', name: 'A; rm -rf /' }] }).secrets).toBe(1)
    expect(vault.getSecretValue(id)).toBe(VALUE)
  })

  it('分组与排序：上锁可用、不影响注入，随改密 / 备份保留', () => {
    const a = vault.saveSecret({ name: 'A_KEY', value: 'value-a', scopes: [], group: '云存储' })
    const b = vault.saveSecret({ name: 'B_KEY', value: 'value-b', scopes: [] })
    const before = resolvePrivateEnv(vault, project)
    expect(vault.listSecretGroups()).toEqual(['云存储'])
    vault.lock()
    vault.arrangeSecrets({
      groups: ['空组', '测试'],
      items: [
        { id: b.id, group: '测试' },
        { id: 'gone', group: '测试' },
        { id: a.id, group: '' }
      ]
    })
    vault.unlock('master-pw')
    expect(resolvePrivateEnv(vault, project)).toEqual(before)
    const shape = (v: Vault): unknown => v.listSecretViews().map((s) => [s.name, s.group, s.order])
    const expected = [
      ['A_KEY', undefined, 2],
      ['B_KEY', '测试', 0]
    ]
    expect(shape(vault)).toEqual(expected)
    // 编辑时不传分组 = 保留分组与顺序
    vault.saveSecret({ id: b.id, name: 'B_KEY', scopes: [] })
    vault.changeMasterPassword('master-pw', 'another-pw')
    expect(shape(vault)).toEqual(expected)
    const backup = vault.exportPlain()
    vault.deleteSecret(b.id)
    vault.arrangeSecrets({ groups: [], items: [] })
    vault.importPlain(backup)
    expect(shape(vault)).toEqual(expected)
    // 重新读盘（空分组也在）
    expect(new Vault().listSecretGroups()).toEqual(['空组', '测试'])
  })

  it('拒绝非法变量名与同范围重名', () => {
    vault.saveSecret({ name: 'K', value: 'value-1', scopes: [] })
    vault.saveSecret({ name: 'K', value: 'value-2', scopes: [project] }, sameScope)
    expect(() => vault.saveSecret({ name: 'K', value: 'x', scopes: [] })).toThrow()
    expect(() => vault.saveSecret({ name: 'K', value: 'x', scopes: [`${project}${path.sep}`] }, sameScope)).toThrow()
    expect(() => vault.saveSecret({ name: 'A-B', value: 'x', scopes: [] })).toThrow()
  })
})

describe('作用域与打码', () => {
  it('工作区覆盖全局；子目录算在内，同前缀的兄弟目录不算', () => {
    vault.saveSecret({ name: 'K', value: 'global-value', scopes: [] })
    vault.saveSecret({ name: 'K', value: 'project-value', scopes: [project] })
    expect(resolvePrivateEnv(vault, path.join(project, 'sub')).env).toEqual({ K: 'project-value' })
    expect(resolvePrivateEnv(vault, path.join(sandbox, 'project-other')).env).toEqual({ K: 'global-value' })
    vault.lock()
    expect(resolvePrivateEnv(vault, project)).toEqual({ variables: [{ name: 'K' }], env: {}, locked: true })
  })

  it('原文、JSON 转义、多行值逐行都打码；短值不打码', () => {
    const line = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'
    vault.saveSecret({ name: 'QUOTED', value: VALUE, scopes: [] })
    vault.saveSecret({ name: 'PEM', value: `-----BEGIN-----\n${line}\n-----END-----`, scopes: [] })
    vault.saveSecret({ name: 'SHORT', value: 'dev', scopes: [] })
    const out = createMasker(vault)!({ a: [`x ${VALUE} y`, JSON.stringify({ v: VALUE })], lines: [{ number: 1, text: line }], s: 'dev' })
    expect(out.a[0]).toBe('x [REDACTED:QUOTED] y')
    expect(out.a[1]).toBe('{"v":"[REDACTED:QUOTED]"}')
    expect(out.lines).toEqual([{ number: 1, text: '[REDACTED:PEM]' }])
    expect(out.s).toBe('dev')
  })

  it('提示词只有名称与备注', () => {
    vault.saveSecret({ name: 'API_KEY', value: 'plain-secret-value', note: '测试环境', scopes: [] })
    const text = privateEnvPromptText(resolvePrivateEnv(vault, project), false)
    expect(text).toContain('API_KEY (测试环境)')
    // 改名映射的写法随会话类型变化：远程只有 bash
    expect(text).toContain('$env:TARGET = $env:NAME')
    expect(privateEnvPromptText(resolvePrivateEnv(vault, project), true)).not.toContain('$env:')
    expect(text).not.toContain('plain-secret-value')
  })
})

describe('远程 bash', () => {
  it('值经 env 选项交给后端，不进命令；上锁时附说明', async () => {
    vault.saveSecret({ name: 'K', value: 'remote-value', scopes: [] })
    const calls: Array<{ command: string; env?: Record<string, string> }> = []
    const env = {
      binding: { localPath: project, hostId: 'h', remotePath: '/srv', title: 't', createdAt: '' },
      backend: {
        run: async (command: string, o: { env?: Record<string, string> }) => {
          calls.push({ command, ...(o.env !== undefined ? { env: o.env } : {}) })
          return { stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, code: 0, signal: null, timedOut: false, aborted: false }
        }
      },
      sandboxMode: async () => undefined,
      privateEnv: () => resolvePrivateEnv(vault, project)
    } as never
    const exec = { signal: new AbortController().signal }
    await remoteBash(env, { command: 'echo $K', description: 'd' }, exec)
    expect(calls[0]).toEqual({ command: 'echo $K', env: { K: 'remote-value' } })
    vault.lock()
    const locked = await remoteBash(env, { command: 'echo $K', description: 'd' }, exec)
    expect(calls[1]).toEqual({ command: 'echo $K' })
    expect(locked.stderr.text).toContain('NOT injected')
  })

  it('export 前缀正确转义单引号', () => {
    expect(posixExportPrefix({ K: "a'b", 'X;Y': 'z' })).toBe(`export K='a'\\''b'; `)
  })
})

/** 本地会话替身：内置 shell 用真实进程执行，环境来自宿主的 ShellEnvRegistry。 */
function localSession(shell: 'pwsh' | 'bash', file: string, argsOf: (command: string) => string[]) {
  const ctx = new Context()
  const registry = new ShellEnvRegistry(ctx as never)
  const carrier = new LocalEnvCarrier()
  const errors: unknown[] = []
  const unmount = carrier.mount(registry as unknown as ShellEnvLike, vault, (e) => errors.push(e))
  const commands: string[] = []
  const builtins: Record<string, unknown> = {
    [shell]: {
      name: shell,
      host: 'bound',
      execute: async (args: { command: string }, exec: unknown) => {
        commands.push(args.command)
        const r = spawnSync(file, argsOf(args.command), { env: { ...process.env, ...registry.collect(exec as never) }, encoding: 'utf8' })
        return { kind: 'foreground', stdout: { text: r.stdout, truncated: false }, stderr: { text: r.stderr, truncated: false } }
      }
    },
    read: { name: 'read', execute: async () => ({ lines: [{ number: 1, text: `KEY=${VALUE}` }] }) }
  }
  const registered = new Map<string, { host?: string; execute(a: unknown, e: unknown): Promise<any> }>()
  const agent = {
    session: { id: 's', header: { id: 's', cwd: project } },
    ctx: {
      inject: (_: string[], cb: (c: unknown) => void) => {
        cb({
          tools: {
            get: (n: string) => builtins[n],
            register: (d: { name: string }) => {
              registered.set(d.name, d as never)
              return () => registered.delete(d.name)
            },
            restrict: () => () => undefined
          }
        })
        return { dispose: () => undefined }
      }
    }
  }
  const log = { info() {}, warn() {}, error: (...a: unknown[]) => errors.push(a) }
  const host = { on: () => () => undefined, emit() {}, get: (n: string) => (n === 'agents' ? { list: () => [agent] } : undefined) }
  const off = mountAgentTools(host as never, {
    rt: { vault, log } as never,
    bindings: { resolve: () => undefined } as never,
    preimages: {} as never,
    subscribeHosts: (l) => vault.subscribe(l),
    localEnv: carrier
  })
  return {
    registered,
    commands,
    errors,
    registry,
    exec: () => ({ agent, signal: new AbortController().signal }),
    dispose: () => {
      off()
      unmount()
    }
  }
}

describe('本地会话', () => {
  it('没有变量时零接管；新增后接管，删光后撤销', () => {
    const s = localSession('pwsh', 'pwsh', () => [])
    expect([...s.registered.keys()]).toEqual([])
    const { id } = vault.saveSecret({ name: 'K', value: 'some-value', scopes: [] })
    expect([...s.registered.keys()].sort()).toEqual(['pwsh', 'read'])
    expect(s.registered.get('pwsh')!.host).toBe('bound')
    vault.deleteSecret(id)
    expect([...s.registered.keys()]).toEqual([])
    s.dispose()
    expect(s.errors).toEqual([])
  })

  it.runIf(process.platform === 'win32')('真实 PowerShell：值注入成功、不进命令文本、输出打码', async () => {
    const file = spawnSync('pwsh', ['-v']).status === 0 ? 'pwsh' : 'powershell'
    vault.saveSecret({ name: 'my_Key', value: VALUE, scopes: [] })
    const s = localSession('pwsh', file, (c) => ['-NoProfile', '-Command', c])
    const exec = s.exec()
    const tool = s.registered.get('pwsh')!
    // 长度正确 = 值完整到达（引号、$、反引号都没被解释）；载体变量用完即删
    const r = await tool.execute({ command: `$env:my_Key.Length; "[$env:${carrierKey('my_Key')}]"` }, exec)
    expect(r.stdout.text.split(/\r?\n/).slice(0, 2)).toEqual([String(VALUE.length), '[]'])
    expect(s.commands[0]).not.toContain('sk-it')
    // 调用结束后同一个 exec 也取不到值；没经过接管的调用同样取不到
    expect(JSON.stringify(s.registry.collect(exec as never))).not.toContain('sk-it')
    expect(await s.registered.get('read')!.execute({}, exec)).toEqual({ lines: [{ number: 1, text: 'KEY=[REDACTED:my_Key]' }] })

    vault.lock()
    const locked = await tool.execute({ command: '"ok"' }, s.exec())
    expect(locked.stdout.text.trim()).toBe('ok')
    expect(locked.stderr.text).toContain('NOT injected')
    s.dispose()
    expect(s.errors).toEqual([])
  }, 60_000)

  it.runIf(process.platform === 'win32')('真实 PowerShell：直接打印变量时被打码', async () => {
    vault.saveSecret({ name: 'K', value: 'ascii-secret-value', scopes: [] })
    const s = localSession('pwsh', 'powershell', (c) => ['-NoProfile', '-Command', c])
    const r = await s.registered.get('pwsh')!.execute({ command: '$env:K' }, s.exec())
    expect(r.stdout.text.trim()).toBe('[REDACTED:K]')
    s.dispose()
  }, 60_000)

  it('报错信息同样打码', async () => {
    vault.saveSecret({ name: 'K', value: 'ascii-secret-value', scopes: [] })
    const s = localSession('pwsh', 'x', () => {
      throw new Error('failed: ascii-secret-value')
    })
    await expect(s.registered.get('pwsh')!.execute({ command: 'x' }, s.exec())).rejects.toThrow('failed: [REDACTED:K]')
    s.dispose()
  })

  it('改名前缀不含值', () => {
    expect(pwshRename(['K'])).toBe('if ($env:DSH_PRIVATE_X4B) { $env:K = $env:DSH_PRIVATE_X4B; Remove-Item Env:DSH_PRIVATE_X4B }; ')
    expect(posixRename(['K'])).toBe('if [ -n "${DSH_PRIVATE_X4B-}" ]; then export K="$DSH_PRIVATE_X4B"; unset DSH_PRIVATE_X4B; fi; ')
  })
})
