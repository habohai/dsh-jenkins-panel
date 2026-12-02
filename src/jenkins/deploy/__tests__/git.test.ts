import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { assertCommit, assertRef, createGitRunner } from '../git.js'
import type { ExecFileFn } from '../kubectl.js'

/** 真实 execFile（测试注入面与生产同形态） */
const realExec: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    try {
      const stdout = execFileSync(file, [...args], { timeout: options.timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      resolve({ stdout, stderr: '' })
    } catch (err) {
      reject(err)
    }
  })

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const repo = mkdtempSync(join(tmpdir(), 'dsh-deploy-git-'))
let firstCommit = ''
let secondCommit = ''
let mainBranch = ''

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

if (gitAvailable) {
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '--quiet', '-m', 'first'])
  firstCommit = git('rev-parse', 'HEAD')
  mainBranch = git('rev-parse', '--abbrev-ref', 'HEAD')
  git('checkout', '--quiet', '-b', 'dev')
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '--quiet', '-m', 'second'])
  secondCommit = git('rev-parse', 'HEAD')
  git('checkout', '--quiet', mainBranch)
}

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('assertCommit / assertRef（非法入参不进子进程）', () => {
  it('commit 必须是十六进制', () => {
    expect(assertCommit('564fe78')).toBe('564fe78')
    expect(() => assertCommit('HEAD')).toThrow()
    expect(() => assertCommit('--upload-pack=evil')).toThrow()
  })

  it('branch 不允许以 - 开头或含 ..', () => {
    expect(assertRef('dev')).toBe('dev')
    expect(assertRef('feat/rollback')).toBe('feat/rollback')
    expect(() => assertRef('--upload-pack=evil')).toThrow()
    expect(() => assertRef('dev..main')).toThrow()
  })
})

describe.skipIf(!gitAvailable)('createGitRunner（真实临时仓库，只读）', () => {
  const runner = createGitRunner(realExec)

  it('第一笔提交是 dev 的祖先', async () => {
    const result = await runner.isAncestor({ repoPath: repo, commit: firstCommit.slice(0, 7), branch: 'dev' })
    expect(result.isAncestor).toBe(true)
  })

  it('dev 上的提交不是主分支的祖先（需求 §10.3 的 false 用例）', async () => {
    const result = await runner.isAncestor({ repoPath: repo, commit: secondCommit.slice(0, 7), branch: mainBranch })
    expect(result.isAncestor).toBe(false)
  })

  it('本地没有 origin/<branch> 时回退本地分支（不 fetch）', async () => {
    const result = await runner.isAncestor({ repoPath: repo, commit: firstCommit.slice(0, 7), branch: 'dev', remote: 'origin' })
    expect(result.isAncestor).toBe(true)
  })

  it('分支不存在 → null + 原因', async () => {
    const result = await runner.isAncestor({ repoPath: repo, commit: firstCommit.slice(0, 7), branch: 'does-not-exist' })
    expect(result.isAncestor).toBeNull()
    expect(result.reason).toContain('没有分支')
  })

  it('仓库路径不存在 → null + 原因', async () => {
    const result = await runner.isAncestor({ repoPath: join(repo, 'nope'), commit: firstCommit.slice(0, 7), branch: 'dev' })
    expect(result.isAncestor).toBeNull()
    expect(result.reason).toContain('不存在')
  })

  it('仓库工作区未被改动（只读）', () => {
    expect(git('status', '--porcelain')).toBe('')
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe(mainBranch)
  })
})

describe('createGitRunner 入参校验（不启动子进程）', () => {
  it('非法 commit/branch 直接返回原因且不 exec', async () => {
    const exec = vi.fn<ExecFileFn>(async () => ({ stdout: '', stderr: '' }))
    const runner = createGitRunner(exec)
    const badCommit = await runner.isAncestor({ repoPath: repo, commit: '--upload-pack=evil', branch: 'dev' })
    expect(badCommit.isAncestor).toBeNull()
    const badBranch = await runner.isAncestor({ repoPath: repo, commit: firstCommit.slice(0, 7) || '1234567', branch: '--upload-pack=evil' })
    expect(badBranch.isAncestor).toBeNull()
    expect(exec).not.toHaveBeenCalled()
  })
})