import type { ActorContext } from './command-executor.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'

interface InpatientRecordsOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientRecords {
  constructor(readonly owner: InpatientRecordsOwner) {}

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readRecord(context, admissionId)
  }

  submit(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.submitRecord(context, raw, idempotencyKey)
  }

  review(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.reviewRecord(context, raw, idempotencyKey)
  }

  archive(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.archiveRecord(context, raw, idempotencyKey)
  }
}
