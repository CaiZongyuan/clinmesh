import { studioSessionSchema } from '@clinmesh/contracts/imaging'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ActorContext } from '../../kernel/index.ts'

type Runtime = ReturnType<typeof import('../../../.medical-spatial/runtime.js').createStudioRuntime>

export class StudioSessions {
  private runtime?: Promise<Runtime>
  constructor(private readonly root: string) {}

  async session(directory: string, actor: ActorContext, parent: string, release?: string) {
    const scope = [actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId, actor.practitionerRoleId, actor.roleCode, parent]
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex')
    this.runtime ??= import('../../../.medical-spatial/runtime.js').then(module =>
      module.createStudioRuntime({ root: this.root, projectId: 'clinmesh-research' }),
    )
    const runtime = await this.runtime
    const workspaceDir = join(directory, 'studio', key)
    if (release) {
      runtime.release(workspaceDir, release)
      return { released: true }
    }
    return studioSessionSchema.parse(await runtime.acquire({ workspaceDir, parentOrigin: parent }))
  }

  async shutdown() {
    const runtime = await this.runtime?.catch(() => undefined)
    await runtime?.shutdown()
  }
}
