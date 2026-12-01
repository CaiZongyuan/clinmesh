import {
  DrgRepository,
  InpatientDrgAgent as ModuleInpatientDrgAgent,
  type DrgModelExecutionOptions,
} from '../modules/drg-cn/index.ts'
import {
  createDrgAuxiliaryTaskAdapter,
  createDrgInpatientContextAdapter,
  createDrgModelExecutionOptions,
  createDrgRuntimeContextAdapter,
  type LegacyDrgModelExecutionOptions,
} from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'
import type { OutboxHandlerInput } from './outbox-dispatcher.ts'

export class InpatientDrgAgent extends ModuleInpatientDrgAgent {
  constructor(owner: InpatientService) {
    super({
      repository: new DrgRepository(owner.database),
      commands: owner.commands,
      inpatientContext: createDrgInpatientContextAdapter(owner),
      runtimeContext: createDrgRuntimeContextAdapter(owner.database, owner.fhir),
      billing: owner.billingService,
      followup: owner.followup,
      drgReview: owner.drgReview,
      drgExplanations: owner.drgExplanations,
      auxiliaryTasks: createDrgAuxiliaryTaskAdapter(owner),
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
