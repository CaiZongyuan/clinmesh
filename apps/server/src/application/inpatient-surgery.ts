import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'
import type { ActorContext } from './command-executor.ts'

interface InpatientSurgeryOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientSurgery {
  constructor(readonly owner: InpatientSurgeryOwner) {}

  catalog(context: ActorContext) {
    return this.owner.moduleService.surgeryCatalog(context)
  }

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readSurgery(context, admissionId)
  }

  executedForAdmission(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.executedSurgeries(context, admissionId)
  }

  executionFacts(context: RepositoryContext, admissionId: string, status: 'in-progress' | 'completed') {
    return this.owner.moduleService.surgeryExecutionFacts(context, admissionId, status)
  }

  assertNoPending(context: ActorContext, admissionId: string) {
    this.owner.moduleService.surgery.assertNoPending(context, admissionId)
  }

  assertExecution(context: ActorContext, admissionId: string, executionId: string) {
    this.owner.moduleService.assertSurgeryExecution(context, admissionId, executionId)
  }

  request(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.requestSurgery(context, raw, idempotencyKey)
  }

  confirmConsent(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.confirmSurgeryConsent(context, raw, idempotencyKey)
  }

  prepare(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'check-preop' | 'cancel') {
    return this.owner.moduleService.prepareSurgery(context, raw, idempotencyKey, action)
  }

  convertToPci(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.convertSurgeryToPci(context, raw, idempotencyKey)
  }

  finalizeStandby(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.finalizeSurgeryStandby(context, raw, idempotencyKey)
  }

  execute(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.executeSurgery(context, raw, idempotencyKey)
  }

  start(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.startSurgery(context, raw, idempotencyKey)
  }

  recordMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.recordSurgeryMaterial(context, raw, idempotencyKey)
  }

  recordMedication(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.recordSurgeryMedication(context, raw, idempotencyKey)
  }

  supplementMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.supplementSurgeryMaterial(context, raw, idempotencyKey)
  }

  correctMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.correctSurgeryMaterial(context, raw, idempotencyKey)
  }

  complete(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.completeSurgery(context, raw, idempotencyKey)
  }

  previewCompletion(context: ActorContext, raw: unknown) {
    return this.owner.moduleService.previewSurgeryCompletion(context, raw)
  }
}
