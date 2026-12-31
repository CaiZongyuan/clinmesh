import type { DeploymentPolicyGuard } from '../../../kernel/index.ts'

/**
 * Medical Spatial（`medical-spatial`）可选插件的统一部署策略校验入口。
 * 将插件写工作区边界（`plugin-write-business-db`）与本机导出边界（`local-file-export`）统一接入策略守卫。
 */

export interface MedicalSpatialWriteOutContext {
  readonly operation:
    | 'research.session.create'
    | 'research.clinical-handoff'
    | 'clinical.ai-advisory'
    | 'core.proxy.write'
  readonly roleCode?: string | undefined
}

export function isMedicalSpatialWriteOutAllowed(
  deploymentPolicy?: DeploymentPolicyGuard,
  roleCode?: string,
): boolean {
  if (deploymentPolicy === undefined) return true
  return deploymentPolicy.isAllowed('plugin-write-business-db', roleCode === undefined ? undefined : { roleCode })
}

export function assertMedicalSpatialWriteOutAllowed(
  context: MedicalSpatialWriteOutContext,
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('plugin-write-business-db', {
    ...(context.roleCode === undefined ? {} : { roleCode: context.roleCode }),
    detail: `medical-spatial:${context.operation}`,
  })
}

export function isMedicalSpatialExportAllowed(
  deploymentPolicy?: DeploymentPolicyGuard,
  roleCode?: string,
): boolean {
  if (deploymentPolicy === undefined) return true
  return deploymentPolicy.isAllowed('local-file-export', roleCode === undefined ? undefined : { roleCode })
}

export function assertMedicalSpatialExportAllowed(
  context: { readonly operation: string; readonly roleCode?: string | undefined },
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('local-file-export', {
    ...(context.roleCode === undefined ? {} : { roleCode: context.roleCode }),
    detail: `medical-spatial:${context.operation}`,
  })
}
