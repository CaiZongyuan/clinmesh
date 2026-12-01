import type { ActorContext } from './command-executor.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'

interface InpatientDischargeOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientDischarge {
  constructor(readonly owner: InpatientDischargeOwner) {}

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readDischarge(context, admissionId)
  }

  events(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.discharge.events(context, admissionId)
  }

  activeDeparture(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.discharge.activeDeparture(context, admissionId)
  }

  action(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'issue' | 'depart' | 'recall' | 'clear') {
    return this.owner.moduleService.actionDischarge(context, raw, idempotencyKey, action)
  }

  assertOrdersFinished(context: ActorContext, admissionId: string) {
    this.owner.moduleService.discharge.assertOrdersFinished(context, admissionId)
  }

  preview(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.previewDischargeSettlement(context, admissionId)
  }

  snapshot(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.dischargeSnapshot(context, admissionId)
  }

  settle(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.settleDischarge(context, raw, idempotencyKey)
  }
}
