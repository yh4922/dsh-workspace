/*
 * @Description: Git 面板关联仓库存储测试
 * @Author: YangHeng
 * @Date: 2026-12-21 17:30:00
 * @FilePath: /dsh-workspace/src/git/links.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GIT_LINKS_MAX, GitLinkStore } from './links.js'

let sandbox: string
let store: GitLinkStore
const same = (p: string): string => p
const ci = (p: string): string => p.toLowerCase().replace(/\\/g, '/')

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshws-links-'))
  store = new GitLinkStore(() => sandbox)
})
afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

describe('GitLinkStore', () => {
  it('没有记录时为空', () => {
    expect(store.read('s1')).toEqual({ version: 1, links: [], defaultRefs: {} })
  })

  it('增加、按会话隔离、去重', () => {
    const a = store.add('s1', { hostId: 'h1', root: '/srv/a' }, same)
    expect(a.existed).toBe(false)
    expect(store.add('s1', { hostId: 'h1', root: '/srv/a' }, same)).toEqual({ link: a.link, existed: true })
    // 同路径不同主机不算重复
    expect(store.add('s1', { hostId: 'h2', root: '/srv/a' }, same).existed).toBe(false)
    expect(store.read('s1').links).toHaveLength(2)
    expect(store.read('s2').links).toHaveLength(0)
    expect(store.get('s1', a.link.id)?.root).toBe('/srv/a')
  })

  it('本机 Windows 路径按调用方给的 key 去重（不区分大小写）', () => {
    store.add('s1', { hostId: 'local', root: 'C:\\Work\\Repo' }, ci)
    expect(store.add('s1', { hostId: 'local', root: 'c:\\work\\repo' }, ci).existed).toBe(true)
  })

  it(`最多 ${GIT_LINKS_MAX} 个`, () => {
    for (let i = 0; i < GIT_LINKS_MAX; i++) store.add('s1', { hostId: 'h', root: `/r${i}` }, same)
    expect(() => store.add('s1', { hostId: 'h', root: '/more' }, same)).toThrow(/最多/)
    // 已存在的仍能命中（不受上限影响）
    expect(store.add('s1', { hostId: 'h', root: '/r0' }, same).existed).toBe(true)
  })

  it('移除只删记录与它的偏好', () => {
    const { link } = store.add('s1', { hostId: 'h', root: '/a' }, same)
    store.update('s1', (d) => {
      d.defaultRefs[link.id] = 'refs/heads/x'
      d.defaultRefs.workspace = 'refs/heads/main'
      d.lastRepo = link.id
    })
    store.remove('s1', link.id)
    const d = store.read('s1')
    expect(d.links).toHaveLength(0)
    expect(d.defaultRefs).toEqual({ workspace: 'refs/heads/main' })
    expect(d.lastRepo).toBeUndefined()
  })

  it('损坏的文件按空记录处理，写入后恢复', () => {
    mkdirSync(sandbox, { recursive: true })
    writeFileSync(path.join(sandbox, 's1.json'), '{oops')
    expect(store.read('s1').links).toEqual([])
    store.add('s1', { hostId: 'h', root: '/a' }, same)
    expect(store.read('s1').links).toHaveLength(1)
  })

  it('drop 删除会话文件；rootsOnHost 汇总所有会话', () => {
    store.add('s1', { hostId: 'h', root: '/a' }, same)
    store.add('s2', { hostId: 'h', root: '/b' }, same)
    store.add('s2', { hostId: 'x', root: '/c' }, same)
    expect(store.rootsOnHost('h').sort()).toEqual(['/a', '/b'])
    store.drop('s1')
    expect(existsSync(path.join(sandbox, 's1.json'))).toBe(false)
    expect(store.rootsOnHost('h')).toEqual(['/b'])
  })
})
