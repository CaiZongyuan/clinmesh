import type { z } from 'zod'
import type { previsitTaskInputSchema } from '@clinmesh/contracts/previsit-task'
import type { TurnProcessing } from './diagnostics.ts'
export type { TurnProcessing } from './diagnostics.ts'
import type { FallbackReason } from './fallback.ts'
export type { FallbackReason } from './fallback.ts'
import type { PrevisitIntake } from './intake.ts'
import type { Suggestion, TurnContext } from './turn.ts'
import type { PrevisitTurn } from '@clinmesh/contracts/previsit-turn'
import type { PrevisitRecord, PrevisitRegistrationContext } from '@clinmesh/contracts/patient-channel'
import type { PatientChannelSession } from '../identity/ports.ts'
import type {
  PrevisitAcceptedUtterance,
  PrevisitHandoff,
  PrevisitOrganization,
  PrevisitSupplement,
  PrevisitTaskView,
} from '@clinmesh/contracts/previsit-task'
import type { VisitFactWrite } from '@clinmesh/contracts/visit-facts'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'

export interface TaskScope {
  visitId: string
  patientId: string
}

export interface RecordTurnOptions {
  readonly acceptedUtterance?: PrevisitAcceptedUtterance | undefined
  readonly expectedFactsVersion?: number | undefined
  readonly candidateWrite?: VisitFactWrite | undefined
}

export type PrevisitTaskAction = Exclude<z.infer<typeof previsitTaskInputSchema>, { action: 'supplement' }>
export type AuthorizePrevisitAction = (
  execute: (actor: ActorContext, current: PatientChannelSession) => void,
) => void
type RunTaskAction = (authorize: AuthorizePrevisitAction, options?: Pick<TurnContext, 'signal' | 'onProgress' | 'onPreview' | 'simulationPhase'> & {
  onAccepted?: (utteranceId: string) => void
  patientFailed?: boolean
  directSummary?: boolean
}) => Promise<PrevisitTaskView>

export interface PrevisitTaskPort {
  view(session: PatientChannelSession): PrevisitTaskView
  prepareAction(session: PatientChannelSession, input: PrevisitTaskAction, clientKey?: string): RunTaskAction | undefined
  bindPatientTurn(
    record: (session: PatientChannelSession, view: PrevisitTaskView, text: string, reply: PrevisitTurn, now: string, simulated: boolean) => void,
    submitted: (session: PatientChannelSession, now: string) => void,
  ): void
  bindHospitalRecords(read: (session: PatientChannelSession) => readonly PrevisitRecord[]): void
  bindWaitingRoom(read: (session: PatientChannelSession, text?: string) => (TurnContext & Pick<PrevisitTaskView, 'waiting'>) | undefined): void

  create(actor: ActorContext, input: TaskScope & {
    records?: readonly PrevisitRecord[]
    visitDate: string
    intake?: PrevisitIntake
    registration?: PrevisitRegistrationContext | undefined
  }): void
  /** 仅医院端可提供当前任务有权展示的记录快照。 */
  authorizeRecords(actor: ActorContext, scope: TaskScope, records: readonly PrevisitRecord[]): void
  acceptUtterance(session: PatientChannelSession, input: {
    revision: number
    text: string
    source?: 'guide' | undefined
    expectedFactsVersion?: number | undefined
  }): PrevisitAcceptedUtterance
  abortActive(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, scope: TaskScope): boolean
  suggest(session: PatientChannelSession, text: string, respondent: 'self' | 'family', context?: TurnContext): Promise<Suggestion>
  begin(session: PatientChannelSession, simulated: boolean, brief?: { chiefComplaint: string; summary: string }): void
  record(actor: ActorContext, session: PatientChannelSession, at: string, text: string, suggestion?: Suggestion, revision?: number, sourceKind?: 'guide', options?: RecordTurnOptions): PrevisitTurn
  organize(actor: ActorContext, scope: TaskScope, input: PrevisitOrganization, expectedRevision?: number): void
  submit(actor: ActorContext, scope: TaskScope, handedAt: string, options?: { revision?: number; expectedFactsVersion?: number; patientFailed?: boolean }): void
  receive(actor: ActorContext, scope: TaskScope, now: string): PrevisitHandoff | undefined
  supplements(actor: ActorContext, scope: TaskScope): PrevisitSupplement[]
  supplement(actor: ActorContext, session: PatientChannelSession, at: string, input: {
    text: string
    author?: 'patient' | 'family' | undefined
    source?: 'patient-text' | 'patient-voice' | undefined
  }): PrevisitSupplement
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
export {
  PrevisitCandidateWorkspace,
  type CandidateToolReceipt,
  type CandidateWorkspaceInit,
  type CandidateWorkspaceSnapshot,
  type StageCandidateChangeInput,
  type StageCandidateClueInput,
  type StagedCandidateEntry,
} from './candidates.ts'
