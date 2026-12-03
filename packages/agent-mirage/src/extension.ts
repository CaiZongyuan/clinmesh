import type { Extension } from '@earendil-works/pi-durable'
import type { Workspace } from '@struktoai/mirage-node'
import {
  MirageExecutionEnv,
  buildSystemPrompt,
  mirageExtension,
  type MirageExecutionEnvOptions,
} from '@struktoai/mirage-pi-durable'

export interface CreateClinMeshMiragePiBridgeOptions {
  readonly cwd?: string | undefined
  readonly sessionId?: string | undefined
  readonly id?: string | undefined
  readonly extraInstructions?: string | undefined
  readonly watch?: MirageExecutionEnvOptions['watch'] | undefined
}

export interface ClinMeshMiragePiBridge {
  readonly env: MirageExecutionEnv
  readonly extension: Extension
  readonly systemPrompt: string
}

const CLINMESH_MIRAGE_DEFAULT_INSTRUCTIONS = [
  'ClinMesh Mirage Workspace Rules:',
  '- All mounted filesystems (`/data/catalog`, `/data/reference`, `/data/guidelines`, `/data/lakehouse`, `/data/cases`, `/clinical/read-view`) are strictly read-only.',
  '- Hidden Case Truth, Hidden Facts, and raw credentials are masked at the VFS layer and must never be probed or inferred.',
  '- To invoke HIS reads or controlled clinical/administrative writes, use the virtual `clinmesh` CLI (`clinmesh ops list`, `clinmesh ops describe <op>`, `clinmesh ops run <op> ...`).',
  '- High-risk write operations require explicit clinician/host confirmation before dispatch.',
].join('\n')

/**
 * Integrates a ClinMesh Mirage `Workspace` with `@earendil-works/pi-durable` via
 * `@struktoai/mirage-pi-durable` (`MirageExecutionEnv`, `mirageExtension`, and
 * `buildSystemPrompt`).
 */
export async function createClinMeshMiragePiBridge(
  workspace: Workspace,
  options: CreateClinMeshMiragePiBridgeOptions = {},
): Promise<ClinMeshMiragePiBridge> {
  const envOptions: MirageExecutionEnvOptions = {
    cwd: options.cwd ?? '/',
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.watch === undefined ? {} : { watch: options.watch }),
  }

  const env = new MirageExecutionEnv(workspace, envOptions)
  const extension = mirageExtension(
    workspace,
    options.sessionId === undefined ? {} : { sessionId: options.sessionId },
  )

  const extraInstructions = options.extraInstructions === undefined
    ? CLINMESH_MIRAGE_DEFAULT_INSTRUCTIONS
    : `${CLINMESH_MIRAGE_DEFAULT_INSTRUCTIONS}\n\n${options.extraInstructions}`

  const systemPrompt = await buildSystemPrompt({
    workspace,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    extraInstructions,
  })

  return {
    env,
    extension,
    systemPrompt,
  }
}
