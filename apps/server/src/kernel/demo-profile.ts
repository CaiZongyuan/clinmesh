import {
  DEMO_PROFILE_CAPABILITY_LABELS_ZH,
  DEMO_PROFILE_ERROR_CODE,
  isDemoProfileCapabilityDisabled,
  resolveDemoProfile,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
} from '@clinmesh/contracts/runtime-assembly'

export class DemoProfileCapabilityError extends Error {
  readonly code = DEMO_PROFILE_ERROR_CODE
  readonly status = 403 as const
  readonly demoProfile: DemoProfileId
  readonly capability: DemoProfileCapabilityKey

  constructor(options: {
    readonly demoProfile: DemoProfileId
    readonly capability: DemoProfileCapabilityKey
    readonly detail?: string | undefined
    readonly message?: string | undefined
  }) {
    const label = DEMO_PROFILE_CAPABILITY_LABELS_ZH[options.capability]
    const detailSuffix = options.detail ? `（${options.detail}）` : ''
    super(options.message ?? `${label}已在首期演示配置中关闭${detailSuffix}。`)
    this.name = 'DemoProfileCapabilityError'
    this.demoProfile = options.demoProfile
    this.capability = options.capability
  }
}

export function assertDemoProfileCapabilityAllowed(
  demoProfile: DemoProfileId | undefined,
  capability: DemoProfileCapabilityKey,
  detail?: string,
): void {
  const resolved = resolveDemoProfile(demoProfile)
  if (!isDemoProfileCapabilityDisabled(resolved, capability)) return
  throw new DemoProfileCapabilityError({
    demoProfile: resolved,
    capability,
    detail,
  })
}
