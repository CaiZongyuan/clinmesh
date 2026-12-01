import {
  DrgRepository,
  InpatientDrgReview as ModuleInpatientDrgReview,
} from '../modules/drg-cn/index.ts'
import {
  createDrgInpatientContextAdapter,
  createDrgRuntimeContextAdapter,
} from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientDrgReview extends ModuleInpatientDrgReview {
  constructor(owner: InpatientService) {
    super({
      repository: new DrgRepository(owner.database),
      commands: owner.commands,
      inpatientContext: createDrgInpatientContextAdapter(owner),
      runtimeContext: createDrgRuntimeContextAdapter(owner.database, owner.fhir),
      billing: owner.billingService,
      drg: owner.drg,
      followup: owner.followup,
      readAgent: (context, admissionId) => owner.drgAgent.read(context, admissionId),
    })
  }
}
