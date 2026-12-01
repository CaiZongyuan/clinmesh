import type { InpatientModuleService } from '../modules/inpatient/index.ts'
import type { ActorContext } from './command-executor.ts'
import {
  createInpatientModelExecutionOptions,
  type StandaloneModelExecutionArgs,
} from './inpatient-context-adapter.ts'
import type { OutboxHandlerInput, OutboxHandlerResult } from './outbox-dispatcher.ts'

interface InpatientIntraoperativeReviewOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientIntraoperativeReview {
  constructor(readonly owner: InpatientIntraoperativeReviewOwner) {}

  owns(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.owner.moduleService.ownsIntraoperativeReviewTask(workspaceId, epoch, taskId)
  }

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readIntraoperativeReviews(context, admissionId)
  }

  refreshPending(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void {
    this.owner.moduleService.refreshPendingIntraoperativeReviews(workspaceId, epoch, preloadedTaskIds)
  }

  process(event: OutboxHandlerInput, options: StandaloneModelExecutionArgs): Promise<OutboxHandlerResult> {
    return this.owner.moduleService.processIntraoperativeReviewEvent(
      event,
      createInpatientModelExecutionOptions(options),
    )
  }
}
