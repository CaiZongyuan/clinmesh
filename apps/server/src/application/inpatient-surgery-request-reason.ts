import type { InpatientModuleService } from '../modules/inpatient/index.ts'
import type { ActorContext } from './command-executor.ts'
import {
  createInpatientModelExecutionOptions,
  type StandaloneModelExecutionArgs,
} from './inpatient-context-adapter.ts'
import type { OutboxHandlerInput, OutboxHandlerResult } from './outbox-dispatcher.ts'

interface InpatientSurgeryRequestReasonOwner {
  readonly moduleService: InpatientModuleService
}

/** Compatibility forwarding shim delegating to `modules/inpatient`. */
export class InpatientSurgeryRequestReason {
  constructor(
    readonly owner: InpatientSurgeryRequestReasonOwner,
    readonly contextStatus?: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded',
  ) {}

  state(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.surgeryRequestReasons.state(context, admissionId)
  }

  read(context: ActorContext, admissionId: string) {
    return this.owner.moduleService.readSurgeryRequestReason(context, admissionId)
  }

  request(context: ActorContext, raw: unknown, key: string) {
    return this.owner.moduleService.requestSurgeryRequestReason(context, raw, key)
  }

  owns(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.owner.moduleService.ownsSurgeryRequestReasonTask(workspaceId, epoch, taskId)
  }

  process(event: OutboxHandlerInput, options: StandaloneModelExecutionArgs): Promise<OutboxHandlerResult> {
    return this.owner.moduleService.processSurgeryRequestReasonEvent(
      event,
      createInpatientModelExecutionOptions(options),
    )
  }
}
