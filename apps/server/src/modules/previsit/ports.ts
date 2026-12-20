import type { TurnProcessing } from './diagnostics.ts'
export type { TurnProcessing } from './diagnostics.ts'
import type { FallbackReason } from './fallback.ts'
export type { FallbackReason } from './fallback.ts'
import type { PrevisitIntake } from './intake.ts'
import type { Suggestion, TurnContext } from './turn.ts'
import type { PrevisitTurn } from '@clinmesh/contracts/previsit-turn'
import type { PrevisitRecord, PrevisitRegistrationContext } from '@clinmesh/contracts/patient-channel'
import type { PatientChannelSession } from '../identity/ports.ts'
import type { PrevisitTaskView, PrevisitHandoff, PrevisitOrganization } from '@clinmesh/contracts/previsit-task'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'

export interface TaskScope {
  visitId: string
  patientId: string
}

export interface PrevisitTaskPort {
  bindPatientTurn(record: (session: PatientChannelSession, view: PrevisitTaskView, text: string, reply: PrevisitTurn, now: string) => void): void
  bindHospitalRecords(read: (session: PatientChannelSession) => readonly PrevisitRecord[]): void
  bindWaitingRoom(read: (session: PatientChannelSession) => (TurnContext & Pick<PrevisitTaskView, 'waiting'>) | undefined): void

  create(actor: ActorContext, input: TaskScope & {
    records?: readonly PrevisitRecord[]
    visitDate: string
    intake?: PrevisitIntake
    registration?: PrevisitRegistrationContext | undefined
  }): void
  /** 仅医院端可提供当前任务有权展示的记录快照。 */
  authorizeRecords(actor: ActorContext, scope: TaskScope, records: readonly PrevisitRecord[]): void
  suggest(session: PatientChannelSession, text: string, respondent: 'self' | 'family', context?: TurnContext): Promise<Suggestion>
  begin(session: PatientChannelSession, simulated: boolean): void
  record(actor: ActorContext, session: PatientChannelSession, at: string, text: string, suggestion?: Suggestion, revision?: number): PrevisitTurn
  organize(actor: ActorContext, scope: TaskScope, input: PrevisitOrganization): void
  submit(actor: ActorContext, scope: TaskScope, handedAt: string, options?: { revision?: number; patientFailed?: boolean }): void
  receive(actor: ActorContext, scope: TaskScope, now: string): PrevisitHandoff | undefined
  turnDiagnostics(actor: ActorContext, scope: TaskScope): {
    fallbacks: ReadonlyMap<number, FallbackReason>
    processing: ReadonlyMap<number, TurnProcessing>
  }
  progressByVisit(actor: ActorContext, scopes: TaskScope[]): ReadonlyMap<string, { rounds: number; handedOff: boolean }>
  simulationTurns(actor: ActorContext, scope: TaskScope): PrevisitTurn[]
  liveLinkedClueIds(actor: ActorContext, scope: TaskScope, clues: PrevisitHandoff['visitFacts']['clues']): string[]
  handoff(actor: ActorContext, scope: TaskScope): PrevisitHandoff | undefined
}

export const PREVISIT_TASK_PORT = createPortToken<PrevisitTaskPort>('previsit.task', {
  owner: 'previsit', description: '创建预问诊任务并按就诊读取已交出的交接包',
})
export { rawTurn, openingReply } from './turn.ts'
export type { Suggestion } from './turn.ts'
export { containsForbiddenClinicalDirective, buildPrevisitForbiddenTerms } from './output-guard.ts'
export { previsitIntakeSchema, visiblePrescriptionSchema, visibleResultSchema } from './intake.ts'
