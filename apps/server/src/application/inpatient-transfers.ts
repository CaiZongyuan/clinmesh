import type { ActorContext } from './command-executor.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'

interface InpatientTransfersOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientTransfers {
  constructor(readonly owner: InpatientTransfersOwner) {}

  catalog(context: ActorContext) {
    return this.owner.moduleService.transferCatalog(context)
  }

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readTransfers(context, admissionId)
  }

  incoming(context: ActorContext) {
    return this.owner.moduleService.incomingTransfers(context)
  }

  assertNoPending(context: ActorContext, admissionId: string) {
    this.owner.moduleService.transfers.assertNoPending(context, admissionId)
  }

  assertHandoverReady(context: ActorContext, admissionId: string) {
    this.owner.moduleService.transfers.assertHandoverReady(context, admissionId)
  }

  request(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.requestTransfer(context, raw, idempotencyKey)
  }

  action(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'handover' | 'receive' | 'cancel') {
    return this.owner.moduleService.actionTransfer(context, raw, idempotencyKey, action)
  }
}
