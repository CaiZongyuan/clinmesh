import {
  DrgRepository,
  InpatientDrgFollowup as ModuleInpatientDrgFollowup,
} from '../modules/drg-cn/index.ts'
import {
  createDrgInpatientContextAdapter,
  createDrgRuntimeContextAdapter,
} from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientDrgFollowup extends ModuleInpatientDrgFollowup {
  constructor(
    owner: InpatientService,
    contextStatus: (context: ActorContext) => 'active' | 'inactive' | 'superseded',
  ) {
    super({
      repository: new DrgRepository(owner.database),
      commands: owner.commands,
      inpatientContext: createDrgInpatientContextAdapter(owner),
      runtimeContext: createDrgRuntimeContextAdapter(owner.database, owner.fhir),
      drg: owner.drg,
      contextStatus,
    })
  }
}
