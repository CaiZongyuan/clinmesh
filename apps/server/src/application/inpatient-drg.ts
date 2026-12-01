import type { DrgRules } from '@clinmesh/contracts/drg'
import {
  DrgRepository,
  InpatientDrg as ModuleInpatientDrg,
} from '../modules/drg-cn/index.ts'
import { createDrgInpatientContextAdapter } from './billing-context-adapter.ts'
import type { InpatientService } from './inpatient-service.ts'

export class InpatientDrg extends ModuleInpatientDrg {
  constructor(owner: InpatientService, rules: DrgRules | null) {
    super({
      repository: new DrgRepository(owner.database),
      commands: owner.commands,
      inpatientContext: createDrgInpatientContextAdapter(owner),
      billing: owner.billingService,
      rules,
    })
  }
}
