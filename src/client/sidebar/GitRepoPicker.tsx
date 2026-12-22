/*
 * @Description: Git 面板的仓库下拉 —— 工作区仓库 + 本会话关联的外部仓库（切换 / 关联 / 移除），以及关联时的目录浏览
 * @Author: YangHeng
 * @Date: 2026-12-21 17:30:00
 * @FilePath: /dsh-workspace/src/client/sidebar/GitRepoPicker.tsx
 *
 * 关联列表、每个仓库的默认分支、上次选中的仓库都存在宿主（gitRepos，按会话），侧栏 / 会话顶部 / 手机端共用。
 * 只能关联与会话同一台机器上的目录：本机会话列本机目录（localList），远程会话列那台主机（sftpList）。
 * 宿主没有 gitRepos（旧版宿主、只刷新了页面）时退回原来的单仓库行为，默认分支仍存浏览器。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { GitReposInput, GitReposOutput } from '../../wire/dto.js'
import type { SidebarBodyProps } from './RemoteFileTab.js'
import { getDefaultRef, setDefaultRef } from './git-default.js'
import { displayPath, toLocalPosix } from './remote-index.js'
import { nativePicker } from '../workspace/native-picker.js'
import { IconArrowUp, IconButton, IconChevron, IconClose, IconFolder, IconPlus, IconRefresh } from './ui.js'

/** 交给 Git 面板主体的当前仓库。 */
export interface GitBodyRepo {
  /** 'workspace' 或关联仓库 id。 */
  id: string
  /** 关联仓库根（与工作区路径同一写法）；工作区仓库为 undefined（主体用工作区自己的根）。 */
  root?: string
  name?: string
  /** 仓库下拉（宿主不支持时为 undefined）。 */
  picker?: ReactNode
  defaultRef: string | null
  setDefaultRef(ref: string | null): void
}

const WORKSPACE = 'workspace'

/** 去掉 sessionId 的 gitRepos 入参（按联合类型逐项 Omit，否则 Omit 会把联合压成公共字段）。 */
type RepoOp = GitReposInput extends infer I ? (I extends GitReposInput ? Omit<I, 'sessionId'> : never) : never

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** POSIX 形式路径的上一级；已到根（/ 或 /C:）时为 undefined。 */
function parentOf(p: string): string | undefined {
  const s = p.replace(/\/+$/, '')
  if (s === '' || /^\/[A-Za-z]:$/.test(s)) return undefined
  const i = s.lastIndexOf('/')
  return i <= 0 ? '/' : s.slice(0, i)
}

/** 本地 POSIX → localList 要的原生路径（盘符根补反斜杠）。 */
function nativeOf(p: string): string {
  const d = displayPath(p)
  return /^[A-Za-z]:$/.test(d) ? `${d}\\` : d
}

export function GitRepoSwitch(props: SidebarBodyProps & { render(repo: GitBodyRepo): ReactNode }) {
  const { t, api, sessionId, index } = props
  const workspace = index.workspaceFor(sessionId)
  const [data, setData] = useState<GitReposOutput | null>(null)
  /** 宿主不支持 gitRepos：退回单仓库。 */
  const [unsupported, setUnsupported] = useState(false)
  const [repoId, setRepoId] = useState<string | null>(null)
  /** 旧行为下的默认分支（浏览器本地）。 */
  const [legacyRef, setLegacyRef] = useState<string | null>(() => getDefaultRef(sessionId))

  const run = useCallback(
    async (input: RepoOp): Promise<GitReposOutput> => {
      const out = await api.call('gitRepos', { sessionId, ...input } as GitReposInput)
      setData(out)
      return out
    },
    [api, sessionId]
  )

  const hasWorkspace = workspace !== undefined
  useEffect(() => {
    if (!hasWorkspace) return
    let alive = true
    setData(null)
    setRepoId(null)
    setUnsupported(false)
    void (async () => {
      try {
        let out = await api.call('gitRepos', { sessionId, op: 'list' })
        // 旧的「会话默认分支」存在浏览器：首次迁到宿主（作为工作区仓库的默认分支），然后删掉本地这条。
        if (!out.migrated) {
          const old = getDefaultRef(sessionId)
          out = await api.call('gitRepos', {
            sessionId,
            op: 'prefs',
            migrated: true,
            ...(old !== null && out.defaultRefs[WORKSPACE] === undefined ? { defaultRef: { repo: WORKSPACE, ref: old } } : {})
          })
          setDefaultRef(sessionId, null)
        }
        if (!alive) return
        setData(out)
        setRepoId(out.lastRepo ?? WORKSPACE)
      } catch {
        if (!alive) return
        setUnsupported(true)
        setRepoId(WORKSPACE)
      }
    })()
    return () => {
      alive = false
    }
  }, [api, sessionId, hasWorkspace])

  // 「AI 改动」导航（aiOpen）只属于工作区仓库：停在关联仓库时先切回去，主体会在下一轮处理导航。
  const navParams = props.useTabInfo?.().tab.navigation?.params as { aiOpen?: unknown } | undefined
  const wantsAi = typeof navParams?.aiOpen === 'string'
  useEffect(() => {
    if (wantsAi && repoId !== null && repoId !== WORKSPACE) setRepoId(WORKSPACE)
  }, [wantsAi, repoId])

  const select = (id: string): void => {
    setRepoId(id)
    void run({ op: 'prefs', lastRepo: id }).catch(() => undefined)
  }

  if (!hasWorkspace) return <>{props.render({ id: WORKSPACE, defaultRef: null, setDefaultRef: () => undefined })}</>
  if (repoId === null) return <div className="dshws-tree-note">{t('files.loading')}</div>

  if (unsupported || data === null) {
    return (
      <>
        {props.render({
          id: WORKSPACE,
          defaultRef: legacyRef,
          setDefaultRef: (ref) => {
            setDefaultRef(sessionId, ref)
            setLegacyRef(ref)
          }
        })}
      </>
    )
  }

  // 当前仓库已被移除（别处操作）时回到工作区仓库。
  const current = data.repos.find((r) => r.id === repoId) ?? data.repos[0]
  const id = current?.id ?? WORKSPACE
  const picker = (
    <RepoPicker
      t={t}
      api={api}
      local={workspace.local}
      hostId={workspace.hostId}
      data={data}
      current={id}
      onSelect={select}
      onRefresh={() => run({ op: 'list', check: true })}
      onLink={async (p) => {
        const out = await run({ op: 'link', path: p })
        if (out.linked !== undefined) setRepoId(out.linked.repo)
      }}
      onUnlink={async (repo) => {
        await run({ op: 'unlink', repo })
        if (repo === id) setRepoId(WORKSPACE)
      }}
    />
  )
  return (
    <>
      {props.render({
        id,
        ...(id !== WORKSPACE && current !== undefined ? { root: current.root, name: current.name } : {}),
        picker,
        defaultRef: data.defaultRefs[id] ?? null,
        setDefaultRef: (ref) => void run({ op: 'prefs', defaultRef: { repo: id, ref } }).catch(() => undefined)
      })}
    </>
  )
}

interface RepoPickerProps {
  t: SidebarBodyProps['t']
  api: SidebarBodyProps['api']
  local: boolean
  hostId: string
  data: GitReposOutput
  current: string
  onSelect(id: string): void
  onRefresh(): Promise<unknown>
  onLink(path: string): Promise<void>
  onUnlink(id: string): Promise<void>
}

function RepoPicker(props: RepoPickerProps) {
  const { t, data, current } = props
  const [open, setOpen] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  // 走 ref：onRefresh 每次渲染都是新函数，放进依赖会在下拉打开期间反复刷新。
  const refreshRef = useRef(props.onRefresh)
  refreshRef.current = props.onRefresh
  const onRefresh = useCallback(() => refreshRef.current(), [])

  // 每次打开都检测一次可用性（目录可能被删 / 不再是仓库）；不常驻轮询。
  useEffect(() => {
    if (!open) return
    setError(null)
    void onRefresh().catch((err: unknown) => setError(messageOf(err)))
  }, [open, onRefresh])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (hostRef.current !== null && !hostRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) setBrowsing(false)
  }, [open])

  const cur = data.repos.find((r) => r.id === current) ?? data.repos[0]
  const linkedCount = data.repos.length - 1

  return (
    <div className="dshws-bp dshws-rp" ref={hostRef}>
      <button
        type="button"
        className="dshws-bp-trigger"
        data-linked={current !== WORKSPACE}
        aria-expanded={open}
        title={cur !== undefined ? t('git.repo.hint', { path: displayPath(cur.root) }) : ''}
        onClick={() => setOpen(!open)}
      >
        <IconFolder size={15} />
        <span className="dshws-bp-name">{cur?.name ?? ''}</span>
        <IconChevron size={12} open={open} className="dshws-ico dshws-bp-caret" />
      </button>
      {open ? (
        <div className="dshws-bp-pop dshws-rp-pop" role="dialog">
          {browsing ? (
            <DirBrowser
              t={t}
              api={props.api}
              local={props.local}
              hostId={props.hostId}
              start={cur?.root ?? ''}
              onCancel={() => setBrowsing(false)}
              onPick={async (p) => {
                await props.onLink(p)
                setOpen(false)
              }}
            />
          ) : (
            <>
              <div className="dshws-bp-head">
                <span className="dshws-rp-title">{t('git.repo.title')}</span>
                <IconButton title={t('git.repo.check')} onClick={() => void onRefresh().catch((err: unknown) => setError(messageOf(err)))}>
                  <IconRefresh />
                </IconButton>
              </div>
              <div className="dshws-bp-list">
                {error !== null ? <div className="dshws-tree-note" data-tone="error">{error}</div> : null}
                {data.repos.map((r) => (
                  <div key={r.id} className="dshws-git-branch-row" data-viewing={r.id === current}>
                    <button
                      type="button"
                      className="dshws-git-branch"
                      title={displayPath(r.root)}
                      onClick={() => {
                        setOpen(false)
                        props.onSelect(r.id)
                      }}
                    >
                      <span className="dshws-git-branch-mark"><IconFolder size={14} /></span>
                      <span className="dshws-side-name">{r.name}</span>
                      {r.id === WORKSPACE ? <span className="dshws-pill" data-tone="accent">{t('git.repo.workspace')}</span> : null}
                      {r.available === false ? <span className="dshws-pill" data-tone="warn">{t('git.repo.unavailable')}</span> : null}
                      <span className="dshws-git-dir dshws-mono">{displayPath(r.root)}</span>
                    </button>
                    {r.id !== WORKSPACE ? (
                      <span className="dshws-git-branch-pin">
                        <IconButton
                          title={t('git.repo.unlink')}
                          onClick={() => {
                            setError(null)
                            void props.onUnlink(r.id).catch((err: unknown) => setError(messageOf(err)))
                          }}
                        >
                          <IconClose />
                        </IconButton>
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
              <button type="button" className="dshws-rp-add" disabled={linkedCount >= 20} title={linkedCount >= 20 ? t('git.repo.limit') : t('git.repo.addHint')} onClick={() => setBrowsing(true)}>
                <IconPlus size={14} />
                <span>{t('git.repo.add')}</span>
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

interface DirBrowserProps {
  t: SidebarBodyProps['t']
  api: SidebarBodyProps['api']
  local: boolean
  hostId: string
  /** 起始目录（POSIX 形式）。 */
  start: string
  onCancel(): void
  onPick(path: string): Promise<void>
}

/**
 * 应用内目录浏览（桌面与手机同一个组件）：路径框可直接粘贴并回车跳转。
 * 内部统一用 POSIX 形式（本机 /C:/x），显示与提交时再换成原生写法。
 */
function DirBrowser(props: DirBrowserProps) {
  const { t, api, local, hostId } = props
  const [dir, setDir] = useState(props.start)
  const [input, setInput] = useState(displayPath(props.start))
  const [entries, setEntries] = useState<Array<{ name: string; path: string }> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pickNative = local ? nativePicker(undefined) : undefined

  const load = useCallback(
    async (p: string) => {
      setEntries(null)
      setError(null)
      try {
        if (local) {
          const r = await api.call('localList', { path: nativeOf(p) })
          setEntries(r.entries.filter((e) => !e.hidden).map((e) => ({ name: e.name, path: toLocalPosix(e.path) })))
        } else {
          const r = await api.call('sftpList', { hostId, path: p || '/' })
          const base = p.replace(/\/+$/, '')
          setEntries(r.entries.filter((e) => e.type === 'dir' || e.linkIsDir === true).map((e) => ({ name: e.name, path: `${base}/${e.name}` })))
        }
      } catch (err) {
        setError(messageOf(err))
        setEntries([])
      }
    },
    [api, local, hostId]
  )

  useEffect(() => {
    void load(dir)
  }, [dir, load])

  const go = (p: string): void => {
    setDir(p)
    setInput(displayPath(p))
  }

  const pick = async (p: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await props.onPick(local ? nativeOf(p) : p)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const fromInput = (): string => (local ? toLocalPosix(input.trim()) : input.trim())
  const up = parentOf(dir)

  return (
    <div className="dshws-rp-browse">
      <div className="dshws-bp-head">
        <IconButton title={t('git.repo.up')} disabled={up === undefined} onClick={() => up !== undefined && go(up)}>
          <IconArrowUp />
        </IconButton>
        <input
          className="dshws-input dshws-mono"
          value={input}
          placeholder={t('git.repo.pathPlaceholder')}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && input.trim() !== '') go(fromInput())
          }}
        />
      </div>
      <div className="dshws-bp-list">
        {error !== null ? <div className="dshws-tree-note" data-tone="error">{error}</div> : null}
        {entries === null ? <div className="dshws-tree-note">{t('files.loading')}</div> : null}
        {entries !== null && entries.length === 0 && error === null ? <div className="dshws-tree-note">{t('git.repo.noSubdirs')}</div> : null}
        {entries?.map((e) => (
          <button key={e.path} type="button" className="dshws-git-branch" title={displayPath(e.path)} onClick={() => go(e.path)}>
            <span className="dshws-git-branch-mark"><IconFolder size={14} /></span>
            <span className="dshws-side-name">{e.name}</span>
          </button>
        ))}
      </div>
      <div className="dshws-rp-actions">
        {pickNative !== undefined ? (
          <button
            type="button"
            className="dshws-link-btn"
            disabled={busy}
            onClick={() => {
              void pickNative().then((p) => (p !== null && p !== '' ? pick(toLocalPosix(p)) : undefined))
            }}
          >
            {t('git.repo.system')}
          </button>
        ) : null}
        <span className="dshws-rp-spacer" />
        <button type="button" className="dshws-link-btn" data-tone="muted" disabled={busy} onClick={props.onCancel}>
          {t('git.repo.cancel')}
        </button>
        <button type="button" className="dshws-link-btn dshws-rp-primary" disabled={busy || input.trim() === ''} title={t('git.repo.pickHint')} onClick={() => void pick(fromInput())}>
          {t('git.repo.pick')}
        </button>
      </div>
    </div>
  )
}
