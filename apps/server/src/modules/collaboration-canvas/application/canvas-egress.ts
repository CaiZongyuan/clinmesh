import type { DeploymentPolicyGuard } from '../../../kernel/index.ts'

/**
 * 协作画布（`collaboration-canvas`）可选插件的统一外发调用点。
 * 将画布写出业务库与画布本机导出两类出口统一接入部署策略守卫。
 */

export interface CollaborationCanvasWriteOutContext {
  readonly operation:
    | 'daemon.start'
    | 'daemon.restart'
    | 'config.enable'
    | 'tool.call'
    | 'artifact.write-file'
    | 'artifact.update-metadata'
    | 'artifact.delete'
  readonly roleCode?: string | undefined
  readonly sessionId?: string | undefined
  readonly artifactId?: string | undefined
  readonly toolName?: string | undefined
}

export interface CollaborationCanvasExportContext {
  readonly operation:
    | 'artifact.open'
    | 'artifact.thumbnail'
    | 'tool.export'
  readonly roleCode?: string | undefined
  readonly artifactId?: string | undefined
  readonly sessionId?: string | undefined
}

/**
 * 画布写出业务库（本地 Open Artifact 工作区与守护进程状态）的单一策略校验入口。
 */
export function assertCollaborationCanvasWriteOutAllowed(
  context: CollaborationCanvasWriteOutContext,
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('plugin-write-business-db', {
    ...(context.roleCode === undefined ? {} : { roleCode: context.roleCode }),
    detail: 'collaboration-canvas',
  })
}

/**
 * 画布导出与视图提取操作的单一策略校验入口（支持管理员按岗位白名单放行）。
 */
export function assertCollaborationCanvasExportAllowed(
  context: CollaborationCanvasExportContext,
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('local-file-export', {
    ...(context.roleCode === undefined ? {} : { roleCode: context.roleCode }),
    detail: 'collaboration-canvas',
  })
}
