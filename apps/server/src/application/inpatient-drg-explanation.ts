import {
  DrgRepository,
  InpatientDrgExplanation as ModuleInpatientDrgExplanation,
  type DrgModelExecutionOptions,
} from '../modules/drg-cn/index.ts'
import {
  createDrgInpatientContextAdapter,
  createDrgModelExecutionOptions,
  createDrgRuntimeContextAdapter,
  type LegacyDrgModelExecutionOptions,
} from './billing-context-adapter.ts'
import type { ActorContext } from './command-executor.ts'
import type { InpatientService } from './inpatient-service.ts'
import type { OutboxHandlerInput } from './outbox-dispatcher.ts'

export class InpatientDrgExplanation extends ModuleInpatientDrgExplanation {
  constructor(
    owner: InpatientService,
    contextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded',
  ) {
    super({
      repository: new DrgRepository(owner.database),
      commands: owner.commands,
      inpatientContext: createDrgInpatientContextAdapter(owner),
      runtimeContext: createDrgRuntimeContextAdapter(owner.database, owner.fhir),
      billing: owner.billingService,
      drgReview: owner.drgReview,
      contextStatus,
    })
  }

  override process(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions | LegacyDrgModelExecutionOptions,
  ) {
    const resolved = 'bindModel' in options ? options : createDrgModelExecutionOptions(options)
    return super.process(event, resolved)
  }
}
