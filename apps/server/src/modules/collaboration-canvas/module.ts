import {
  DEPLOYMENT_POLICY_PORT,
  type DeploymentPolicyGuard,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import {
  AGENT_RUNTIME_PORT,
  type AgentCollaborationCanvasBridgePort,
  type AgentRuntimePort,
} from '../agent-runtime/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import {
  OpenArtifactService,
  type OpenArtifactServiceOptions,
} from './application/open-artifact-service.ts'
import { createOpenArtifactToolsBundle } from './domain/open-artifact-tools.ts'
import { createCollaborationCanvasRouter } from './http/routes.ts'
import {
  COLLABORATION_CANVAS_PORT,
  type CollaborationCanvasPort,
} from './ports.ts'

export interface CreateCollaborationCanvasModuleOptions {
  readonly openArtifact?: OpenArtifactServiceOptions | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly reportRuntimeError?: ((input: { readonly error: unknown; readonly scope: string }) => void) | undefined
  readonly collaborationCanvas?: CollaborationCanvasPort | undefined
}

const COLLABORATION_CANVAS_MODULE_METADATA = {
  id: 'collaboration-canvas',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'agent-runtime'],
  ownedTables: [] as readonly string[],
  providesPorts: [COLLABORATION_CANVAS_PORT],
  consumesPorts: [IDENTITY_PORT, AGENT_RUNTIME_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createCollaborationCanvasModule(
  options: CreateCollaborationCanvasModuleOptions = {},
): ModuleDefinition {
  return {
    ...COLLABORATION_CANVAS_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const agentRuntime = context.ports.resolve(AGENT_RUNTIME_PORT)
      const deploymentPolicy = options.deploymentPolicy
        ?? context.deploymentPolicy
        ?? context.ports.tryResolve(DEPLOYMENT_POLICY_PORT)
      const reportError = options.reportRuntimeError ?? (() => {})

      const canvasService: CollaborationCanvasPort = options.collaborationCanvas ?? new OpenArtifactService({
        trustedOrigins: options.trustedOrigins,
        deploymentPolicy,
        onReport: (_scope, error) => reportError({ error, scope: 'collaboration-canvas' }),
        ...options.openArtifact,
      })

      context.ports.register(COLLABORATION_CANVAS_PORT, canvasService, {
        providerModuleId: 'collaboration-canvas',
      })

      context.mountRoutes('/', createCollaborationCanvasRouter({
        identity,
        agentRuntime,
        openArtifact: canvasService,
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
      }))

      let linkedAgentRuntime: AgentRuntimePort | undefined

      const bridge: AgentCollaborationCanvasBridgePort = {
        service: canvasService,
        createToolsBundle: resolveSessionContext => createOpenArtifactToolsBundle({
          openArtifact: canvasService,
          resolveSessionContext,
        }),
      }

      return {
        async link(linkContext) {
          const runtimePort = linkContext.ports.tryResolve(AGENT_RUNTIME_PORT)
          if (runtimePort !== undefined) {
            await runtimePort.attachCollaborationCanvasBridge?.(bridge)
            linkedAgentRuntime = runtimePort
          }
        },
        healthCheck: () => {
          const writeDisabled = deploymentPolicy !== undefined && !deploymentPolicy.isAllowed('plugin-write-business-db')
          return {
            ok: true,
            message: writeDisabled
              ? 'Collaboration canvas plugin ready (read-only degraded: plugin-write-business-db disabled)'
              : 'Collaboration canvas plugin ready',
            details: {
              enabled: canvasService.isEnabled(),
              readOnlyDegraded: writeDisabled,
              ...(writeDisabled ? { writeDisabledByPolicy: 'plugin-write-business-db' } : {}),
            },
          }
        },
        async shutdown() {
          try {
            await linkedAgentRuntime?.attachCollaborationCanvasBridge?.(undefined)
            linkedAgentRuntime = undefined
          } finally {
            canvasService.close()
          }
        },
      }
    },
  }
}

export const collaborationCanvasModule: ModuleDefinition = createCollaborationCanvasModule()
