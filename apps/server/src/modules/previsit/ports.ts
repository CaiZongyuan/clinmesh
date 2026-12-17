import type { PrevisitIntake } from './intake.ts'
import type { Suggestion, TurnContext } from './turn.ts'
import type { PrevisitTurn } from '@clinmesh/contracts/previsit-turn'
import type { PrevisitRegistrationContext } from '@clinmesh/contracts/patient-channel'
import type { PatientChannelSession } from '../identity/ports.ts'
import type { PrevisitHandoff, PrevisitOrganization } from '@clinmesh/contracts/previsit-task'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'

export interface TaskScope {
  visitId: string
  patientId: string
}

export interface PrevisitTaskPort {
  create(actor: ActorContext, input: TaskScope & {
    visitDate: string
    intake?: PrevisitIntake
    registration?: PrevisitRegistrationContext | undefined
  }): void
  suggest(session: PatientChannelSession, text: string, respondent: 'self' | 'family', context?: TurnContext): Promise<Suggestion>
  begin(session: PatientChannelSession, simulated: boolean): void
  record(actor: ActorContext, session: PatientChannelSession, at: string, text: string, suggestion?: Suggestion, revision?: number): PrevisitTurn
  organize(actor: ActorContext, scope: TaskScope, input: PrevisitOrganization): void
  submit(actor: ActorContext, scope: TaskScope, handedAt: string, options?: { revision?: number; patientFailed?: boolean }): void
  receive(actor: ActorContext, scope: TaskScope, now: string): PrevisitHandoff | undefined
  simulationTurns(actor: ActorContext, scope: TaskScope): PrevisitTurn[]
  handoff(actor: ActorContext, scope: TaskScope): PrevisitHandoff | undefined
}

export const PREVISIT_TASK_PORT = createPortToken<PrevisitTaskPort>('previsit.task', {
  owner: 'previsit', description: '创建预问诊任务并按就诊读取已交出的交接包',
})
export { rawTurn, openingReply } from './turn.ts'
export type { Suggestion } from './turn.ts'
export { containsForbiddenClinicalDirective, buildPrevisitForbiddenTerms } from './output-guard.ts'
export { previsitIntakeSchema, visiblePrescriptionSchema, visibleResultSchema } from './intake.ts'
