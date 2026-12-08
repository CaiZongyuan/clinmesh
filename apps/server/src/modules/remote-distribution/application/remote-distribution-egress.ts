import type { DeploymentPolicyGuard } from '../../../kernel/index.ts'

/**
 * 远端分发（`remote-distribution`）可选插件的统一外发调用点。
 * 将数据包推送（push）与拉取（pull）接入部署策略守卫。
 */

export interface RemoteDistributionPushContext {
  readonly remoteId: string
  readonly packId?: string | undefined
  readonly version?: string | undefined
  readonly bundleDir?: string | undefined
}

export interface RemoteDistributionPullContext {
  readonly remoteId: string
  readonly packId: string
  readonly version: string
  readonly downloadMedia?: boolean | undefined
}

/**
 * 向远端仓库推送数据包的单一部署策略校验入口。
 */
export function assertRemoteDistributionPushAllowed(
  context: RemoteDistributionPushContext,
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('remote-distribution', {
    detail: `remote-distribution:push:${context.remoteId}`,
  })
}

/**
 * 从远端仓库拉取数据包的单一部署策略校验入口。
 */
export function assertRemoteDistributionPullAllowed(
  context: RemoteDistributionPullContext,
  deploymentPolicy?: DeploymentPolicyGuard,
): void {
  deploymentPolicy?.assertAllowed('remote-distribution', {
    detail: `remote-distribution:pull:${context.remoteId}`,
  })
}
