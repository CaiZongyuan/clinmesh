import type { ActorContext, CommandEffect } from './command-executor.ts'
import type { InpatientModuleService } from '../modules/inpatient/index.ts'

interface InpatientPciSelectionOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientPciSelection {
  constructor(readonly owner: InpatientPciSelectionOwner) {}

  read(context: ActorContext, admissionId: string, requestId?: string, source: 'current' | 'confirmation' = 'current') {
    return this.owner.moduleService.readPciSelection(context, admissionId, requestId, source)
  }

  drafts(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    return this.owner.moduleService.listPciSelectionDrafts(context, admissionId)
  }

  prepareDraft(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string, requestId: string) {
    this.owner.moduleService.pciSelection.prepareDraft(context, admissionId, requestId)
  }

  preparePending(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    this.owner.moduleService.preparePendingPciSelections(context, admissionId)
  }

  save(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.savePciSelection(context, raw, idempotencyKey)
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.owner.moduleService.confirmPciSelection(context, raw, idempotencyKey)
  }

  confirmDraftInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    materialIds: string[],
    effects: CommandEffect[],
  ) {
    return this.owner.moduleService.confirmPciSelectionDraftInTransaction(
      context,
      admissionId,
      requestId,
      materialIds,
      effects,
    )
  }
}
