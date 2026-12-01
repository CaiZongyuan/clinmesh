import type { ActorContext } from './command-executor.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'

interface InpatientPciDataOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientPciData {
  constructor(readonly owner: InpatientPciDataOwner) {}

  read(context: ActorContext) {
    return this.owner.moduleService.readPciData(context)
  }

  prepare(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.preparePciData(context, raw, idempotencyKey)
  }
}
