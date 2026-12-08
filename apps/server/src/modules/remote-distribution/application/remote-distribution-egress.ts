/**
 * Named egress call sites for the `remote-distribution` optional plugin.
 *
 * W2-8 (#751) wires deployment policy checks (`allowRemoteDistribution`) into
 * these single call sites without touching plugin internals.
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
 * Single egress call site for pushing a pack to an artifact remote.
 */
export function assertRemoteDistributionPushAllowed(
  _context: RemoteDistributionPushContext,
): void {
  // W2-8 (#751): add one-line deploymentPolicy check for remote distribution push here.
}

/**
 * Single egress call site for pulling a pack from an artifact remote.
 */
export function assertRemoteDistributionPullAllowed(
  _context: RemoteDistributionPullContext,
): void {
  // W2-8 (#751): add one-line deploymentPolicy check for remote distribution pull here.
}
