import { createPortToken, type ActorContext } from '../../kernel/index.ts'

export type ClosureQuery = { patientId?: string | undefined; closureId?: never } | { closureId: string; patientId?: never }

export const CLOSURE_RESOLUTION_PORT = createPortToken<{
  assertResolvable(actor: ActorContext, input: { closureId: string; resolution: string; resolutionNote?: string }): void
}>('longitudinal-care.closure-resolution', {
  owner: 'longitudinal-care', description: '按当前闭环全部报告版本与处置依据校验结束资格',
})
