import { createAgent, registerTools } from '@ui-sdk/react/agent'

type DocsAgent = ReturnType<typeof createAgent>

interface MountedWebMcp {
  readonly agent: DocsAgent
  readonly unregister: () => void
  refs: number
}

let activeBridge: MountedWebMcp | null = null

/**
 * Mounts a shared, read-safe WebMCP agent bridge in the browser so external
 * browser agents can inspect and navigate `@clinmesh/ui` controls via
 * `snapshot`, `query`, and `act`. Safe no-op during SSR/SSG.
 */
export function mountWebMcpBridge(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }
  if (activeBridge !== null) {
    activeBridge.refs += 1
    return () => {
      releaseWebMcpBridge()
    }
  }
  const agent = createAgent({
    allow: step => !step.confirm,
  })
  const unregister = registerTools(agent, {
    allow: step => !step.confirm,
  })
  activeBridge = { agent, unregister, refs: 1 }
  return () => {
    releaseWebMcpBridge()
  }
}

function releaseWebMcpBridge(): void {
  if (activeBridge === null) return
  activeBridge.refs -= 1
  if (activeBridge.refs <= 0) {
    activeBridge.unregister()
    activeBridge = null
  }
}

export { createAgent, registerTools }
