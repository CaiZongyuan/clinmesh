import {
  DEPLOYMENT_POLICY_ERROR_CODE,
  type CapabilityMatrixResponse,
} from '@clinmesh/contracts/runtime-assembly'
import { isDeploymentPolicyAllowedInMatrix } from '../../shell/runtime-capabilities.ts'

export interface ClinicalResearchCsvExportContext {
  readonly workspaceId: string
  readonly roleCode: string
  readonly rowCount: number
  readonly capabilities?: CapabilityMatrixResponse | undefined
}

export class ClinicalResearchExportPolicyError extends Error {
  readonly code = DEPLOYMENT_POLICY_ERROR_CODE
  readonly policyKey = 'local-file-export' as const
  readonly roleCode: string

  constructor(roleCode: string, message = '导出到本机文件已被部署策略关闭（临床科研 CSV 导出）。') {
    super(message)
    this.name = 'ClinicalResearchExportPolicyError'
    this.roleCode = roleCode
  }
}

export function isClinicalResearchCsvExportAllowed(
  capabilities: CapabilityMatrixResponse | undefined,
): boolean {
  return isDeploymentPolicyAllowedInMatrix(capabilities, 'local-file-export')
}

/**
 * 临床科研 CSV 导出单一调用点（并入 `lakehouse` 插件）。
 * 依据服务端能力矩阵中的 `local-file-export`（已含按岗位白名单判定）执行拦截。
 */
export function assertClinicalResearchCsvExportAllowed(
  context: ClinicalResearchCsvExportContext,
): void {
  if (!isClinicalResearchCsvExportAllowed(context.capabilities)) {
    throw new ClinicalResearchExportPolicyError(context.roleCode)
  }
}
