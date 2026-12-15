/**
 * 工作空间子视图（CLIENT-M2-06 阶段 5；docs §5 workspace.info / workspace.cleanup）
 *
 * - `workspace.info`：路径/最后构建/可构建；排队中 → empty；
 * - 清理：dry-run **预览**（workspace.cleanup dryRun=true，不执行）→ 二次确认 →
 *   执行（dryRun=false）；操作后显示结果。
 */
import { useEffect, useState, type ReactNode } from 'react'

import { cleanupWorkspace, fetchWorkspaceInfo, isNotFoundError, type WorkspaceInfo } from '../api.js'

export interface WorkspaceViewProps {
  connection: string
  jobName: string
  queued: boolean
  sessionId?: string
  /**
   * 取数失败时的替换错误信息（构建详情在「记录失效」时下传归因说明 + 删除链接）；
   * 缺省按原样展示 `加载失败：<error>`。
   */
  errorNotice?: ReactNode
}

/** 清理确认流状态（纯状态机，供测试断言） */
export type CleanupFlow = 'idle' | 'previewing' | 'confirming' | 'cleaning' | 'done'

export function WorkspaceView({ connection, jobName, queued, sessionId, errorNotice }: WorkspaceViewProps) {
  const [info, setInfo] = useState<WorkspaceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [flow, setFlow] = useState<CleanupFlow>('idle')
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    if (queued) return
    let cancelled = false
    setInfo(null)
    setError(null)
    setFlow('idle')
    fetchWorkspaceInfo(connection, jobName, { sessionId })
      .then((ws) => {
        if (!cancelled) setInfo(ws)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [connection, jobName, sessionId, queued])

  if (queued) {
    return <div className="jenkins_empty">构建未开始，无工作空间</div>
  }
  // 记录失效（上层判定）：本视图的取数必然同样 404，直接展示上层给的归因说明（含删除链接）
  if (errorNotice) return <div className="jenkins_empty">{errorNotice}</div>
  if (error) {
    // 404 语义：等上层的「记录失效」判定（errorNotice）——按等待态显示，不得先闪原 404 文案
    if (isNotFoundError(error)) return <div className="jenkins_empty jenkins_loading">加载中…</div>
    return <div className="jenkins_empty">加载失败：{error}</div>
  }
  if (!info) {
    return <div className="jenkins_empty jenkins_loading">加载工作空间…</div>
  }

  const preview = async () => {
    setFlow('previewing')
    setMessage(null)
    try {
      await cleanupWorkspace(connection, jobName, true, { sessionId })
      setFlow('confirming') // dry-run 预览即信息展示（days 参数暂不生效，见 routes 变更记录）
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
      setFlow('idle')
    }
  }

  const confirmClean = async () => {
    setFlow('cleaning')
    setMessage(null)
    try {
      const res = await cleanupWorkspace(connection, jobName, false, { sessionId })
      setMessage(res.message ?? '已清空工作空间')
      setFlow('done')
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
      setFlow('idle')
    }
  }

  return (
    <div>
      <div className="jenkins_kv">
        <span className="jenkins_kvKey">路径：</span>
        <span>{info.workspacePath ?? '—'}</span>
      </div>
      {info.workspaceNode !== undefined && (
        <div className="jenkins_kv">
          <span className="jenkins_kvKey">运行节点：</span>
          <span>{info.workspaceNode}</span>
        </div>
      )}
      <div className="jenkins_kv">
        <span className="jenkins_kvKey">最后构建：</span>
        <span>
          {info.lastBuildNumber != null ? `#${info.lastBuildNumber}` : '—'}
          {info.lastBuildResult ? `（${info.lastBuildResult}）` : ''}
        </span>
      </div>
      <div className="jenkins_kv">
        <span className="jenkins_kvKey">可构建：</span>
        <span>{info.buildable ? '是' : '否'}</span>
      </div>

      <div className="jenkins_toolbar" style={{ marginTop: 8 }}>
        {flow === 'confirming' || flow === 'previewing' ? (
          <>
            <button type="button" className="jenkins_pillBtn" onClick={preview} disabled={flow === 'previewing'}>
              {flow === 'previewing' ? '预览中…' : '刷新预览'}
            </button>
            <button type="button" className="jenkins_pillBtn jenkins_pillBtnDanger" onClick={confirmClean} disabled={flow === 'previewing'}>
              确认清理
            </button>
            <button type="button" className="jenkins_pillBtn" onClick={() => setFlow('idle')}>
              取消
            </button>
          </>
        ) : (
          <button type="button" className="jenkins_pillBtn jenkins_pillBtnDanger" onClick={preview} disabled={flow === 'cleaning'}>
            清理工作空间
          </button>
        )}
      </div>

      {flow === 'confirming' && (
        <div className="jenkins_confirmBox">
          [dry-run 预览] 将清空工作空间「{info.workspacePath ?? '—'}」。此操作不可撤销，请确认后执行。
        </div>
      )}
      {message && <div className="jenkins_opMessage">{message}</div>}
      {info.workspacePath === undefined && (
        <div className="jenkins_note">
          未获取到工作空间路径：控制器 <code>/ws</code> 与最近构建日志里都没有工作空间线索。
        </div>
      )}
      {info.workspacePath !== undefined && info.workspaceNode !== undefined && (
        <div className="jenkins_note">
          路径来自最近构建日志：工作空间运行在临时 agent/Pod 内，控制器 <code>/ws</code> 不可达，
          「清理工作空间」对这类流水线可能无效。
        </div>
      )}
      <div className="jenkins_note">清理需 dry-run 预览 + 二次确认后执行。</div>
    </div>
  )
}
