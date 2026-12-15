/**
 * ancestry 判定（部署事实；需求 §5 T1、§8/§9.5）
 *
 * 只跑一个只读子命令：`git merge-base --is-ancestor <commit> <ref>`。
 * 明确不做：`fetch`、`checkout`、`switch`、`worktree` 变更 —— 判定完全基于本地已有对象。
 *
 * 安全性：repoPath 必须存在且是目录；commit 必须是 7–40 位十六进制；ref 不允许以 `-`
 * 开头（避免被 git 当成选项），且只允许分支名常见字符。三者都用参数数组传给 execFile，
 * 不经 shell。
 */
import { statSync } from 'node:fs'

import type { ExecFileFn } from './kubectl.js'

/** 本地 git 执行结果 */
export interface AncestryResult {
  /** true/false；无法判定（ref 不存在、仓库不可用、git 缺失）为 null */
  isAncestor: boolean | null
  /** 判定失败原因（可读；成功时为 undefined） */
  reason?: string
}

/** ancestry 判定器接口 */
export interface GitRunner {
  isAncestor(input: { repoPath: string; commit: string; branch: string; remote?: string }): Promise<AncestryResult>
}

const SHA = /^[0-9a-f]{7,40}$/i
/** 分支名允许的字符（含 `feature/x` 这类斜杠路径）；不允许以 `-` 开头 */
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/

/** 校验 commit（非法直接抛错，绝不进入子进程） */
export function assertCommit(value: string): string {
  if (!SHA.test(value)) throw new Error(`commit 必须是 7–40 位十六进制：${JSON.stringify(value)}`)
  return value
}

/** 校验 ref（分支名） */
export function assertRef(value: string): string {
  if (!REF.test(value) || value.includes('..')) throw new Error(`branch 名称非法：${JSON.stringify(value)}`)
  return value
}

/** 校验仓库路径（存在 + 是目录） */
export function assertRepoPath(value: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('repoPath 为空')
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(value)
  } catch {
    throw new Error(`repoPath 不存在：${value}`)
  }
  if (!stat.isDirectory()) throw new Error(`repoPath 不是目录：${value}`)
  return value
}

/** 执行 git 并返回退出码（不抛；非 0 退出码用于判定而不是异常） */
async function runGit(
  exec: ExecFileFn,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string }> {
  try {
    await exec('git', args, { timeout: timeoutMs, maxBuffer: 256 * 1024 })
    return { code: 0, stderr: '' }
  } catch (err) {
    const candidate = err as { code?: unknown; status?: unknown; stderr?: unknown; killed?: unknown }
    const stderr = typeof candidate?.stderr === 'string' ? candidate.stderr : ''
    // execFile 用 `code`（数字退出码），execFileSync 用 `status`；两者都归一成退出码
    const raw = typeof candidate?.code === 'number' ? candidate.code : candidate?.status
    const code = typeof raw === 'number' ? raw : null
    return { code: candidate?.killed === true ? null : code, stderr }
  }
}

/** 构造判定器（exec 与超时可注入；默认 5s，只读命令） */
export function createGitRunner(exec: ExecFileFn, timeoutMs = 5_000): GitRunner {
  return {
    async isAncestor({ repoPath, commit, branch, remote = 'origin' }): Promise<AncestryResult> {
      try {
        assertRepoPath(repoPath)
        assertCommit(commit)
        const localRef = assertRef(branch)
        const remoteName = assertRef(remote)
        const candidates = [`${remoteName}/${localRef}`, localRef]

        // 先确认 ref 存在（否则 merge-base 的退出码无法区分「不是祖先」与「ref 不存在」）
        let ref: string | undefined
        for (const candidate of candidates) {
          const check = await runGit(exec, ['-C', repoPath, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], timeoutMs)
          if (check.code === 0) {
            ref = candidate
            break
          }
        }
        if (ref === undefined) {
          return { isAncestor: null, reason: `本地仓库没有分支 ${candidates.join(' / ')}（未 fetch，故不联网确认）` }
        }

        const result = await runGit(
          exec,
          ['-C', repoPath, 'merge-base', '--is-ancestor', commit, ref],
          timeoutMs,
        )
        if (result.code === 0) return { isAncestor: true }
        if (result.code === 1) return { isAncestor: false }
        const detail = result.stderr.trim().split('\n').slice(0, 2).join(' ').slice(0, 200)
        return {
          isAncestor: null,
          reason:
            result.code === null
              ? 'git 不可用或超时'
              : `git merge-base 失败${detail === '' ? '' : `：${detail}`}（commit 可能在本地不存在）`,
        }
      } catch (err) {
        return { isAncestor: null, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}