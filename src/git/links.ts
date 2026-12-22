/*
 * @Description: Git 面板「关联的外部仓库」—— 按会话保存的白名单与面板偏好
 * @Author: YangHeng
 * @Date: 2026-12-21 17:30:00
 * @FilePath: /dsh-workspace/src/git/links.ts
 *
 * 为什么放在宿主：这份列表同时是安全白名单 —— git 接口只认这里登记过的目录，
 * 浏览器之后只传关联 id，不能拿任意路径让宿主跑 git。侧栏、会话顶部、手机端读到的是同一份。
 *
 * 布局：<插件根>/git-links/<会话 id>.json（会话删除时整文件删除）
 * 默认分支 / 上次选中的仓库也放这里（与关联列表同属「本会话的 Git 面板状态」）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { renameWithRetry } from '../fs-atomic.js'
import { pluginRoot, safeSegment } from '../paths.js'

/** 工作区仓库本身的 id（固定，不落盘为关联项）。 */
export const WORKSPACE_REPO = 'workspace'

/** 本机仓库在关联记录里的 hostId（本机的线上 id 带会话号，不适合落盘比较）。 */
export const LOCAL_LINK_HOST = 'local'

/** 每个会话最多关联的仓库数。 */
export const GIT_LINKS_MAX = 20

export interface GitLink {
  id: string
  /** 远程主机 id；本机为 'local'。 */
  hostId: string
  /** 仓库根：远程为 SFTP 视角，本机为原生绝对路径。 */
  root: string
  /** 远程：仓库根在 SSH exec 里的路径（issue #17，与 SFTP 视角不同时才有）。 */
  execRoot?: string
  addedAt: string
}

export interface GitLinkFile {
  version: 1
  links: GitLink[]
  /** 仓库 id（含 workspace）→ 默认查看的分支（完整引用名）。 */
  defaultRefs: Record<string, string>
  /** 上次选中的仓库 id。 */
  lastRepo?: string
  /** 已从浏览器 localStorage 迁移过旧的默认分支（只迁一次）。 */
  migrated?: boolean
}

const empty = (): GitLinkFile => ({ version: 1, links: [], defaultRefs: {} })

export class GitLinkStore {
  constructor(private readonly dir: () => string = () => path.join(pluginRoot(), 'git-links')) {}

  private fileOf(sessionId: string): string {
    return path.join(this.dir(), `${safeSegment(sessionId)}.json`)
  }

  /** 读失败（不存在 / 损坏）一律按空记录处理：这里只是面板状态，不能因为它让 Git 面板打不开。 */
  read(sessionId: string): GitLinkFile {
    const file = this.fileOf(sessionId)
    if (!existsSync(file)) return empty()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<GitLinkFile>
      return {
        version: 1,
        links: Array.isArray(raw.links) ? raw.links.filter((l) => typeof l?.id === 'string' && typeof l.root === 'string' && typeof l.hostId === 'string') : [],
        defaultRefs: raw.defaultRefs !== null && typeof raw.defaultRefs === 'object' ? { ...raw.defaultRefs } : {},
        ...(typeof raw.lastRepo === 'string' ? { lastRepo: raw.lastRepo } : {}),
        ...(raw.migrated === true ? { migrated: true } : {})
      }
    } catch {
      return empty()
    }
  }

  private write(sessionId: string, data: GitLinkFile): void {
    mkdirSync(this.dir(), { recursive: true })
    const file = this.fileOf(sessionId)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2))
    renameWithRetry(tmp, file)
  }

  /** 读 - 改 - 写。 */
  update(sessionId: string, fn: (data: GitLinkFile) => void): GitLinkFile {
    const data = this.read(sessionId)
    fn(data)
    this.write(sessionId, data)
    return data
  }

  get(sessionId: string, id: string): GitLink | undefined {
    return this.read(sessionId).links.find((l) => l.id === id)
  }

  /**
   * 登记一个仓库根。同主机同根（key 由调用方按平台规则给出）已存在时返回已有项，不重复添加。
   * 超过上限抛错。
   */
  add(sessionId: string, entry: Omit<GitLink, 'id' | 'addedAt'>, key: (p: string) => string): { link: GitLink; existed: boolean } {
    const data = this.read(sessionId)
    const hit = data.links.find((l) => l.hostId === entry.hostId && key(l.root) === key(entry.root))
    if (hit !== undefined) return { link: hit, existed: true }
    if (data.links.length >= GIT_LINKS_MAX) throw new Error(`每个会话最多关联 ${GIT_LINKS_MAX} 个仓库，请先移除不用的。`)
    const link: GitLink = { ...entry, id: randomBytes(6).toString('hex'), addedAt: new Date().toISOString() }
    data.links.push(link)
    this.write(sessionId, data)
    return { link, existed: false }
  }

  /** 只删关联记录（以及它的偏好），不碰磁盘上的仓库。 */
  remove(sessionId: string, id: string): void {
    this.update(sessionId, (d) => {
      d.links = d.links.filter((l) => l.id !== id)
      delete d.defaultRefs[id]
      if (d.lastRepo === id) delete d.lastRepo
    })
  }

  /** 会话删除时清理。 */
  drop(sessionId: string): void {
    rmSync(this.fileOf(sessionId), { force: true })
  }

  /** 有记录的会话 id（文件名即 safeSegment 后的会话 id；会话 id 本身只含安全字符时与原值一致）。 */
  sessions(): string[] {
    const dir = this.dir()
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -5))
  }

  /** 所有会话里登记在某主机上的仓库根（远程预览令牌据此放行关联仓库里的文件）。 */
  rootsOnHost(hostId: string): string[] {
    const dir = this.dir()
    if (!existsSync(dir)) return []
    const roots: string[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      for (const l of this.read(name.slice(0, -5)).links) if (l.hostId === hostId) roots.push(l.root)
    }
    return roots
  }
}
