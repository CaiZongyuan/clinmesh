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
    registration?: PrevisitRegistrationContext | undefined
  }): void
  record(session: PatientChannelSession, at: string, text?: string): void
  organize(actor: ActorContext, scope: TaskScope, input: PrevisitOrganization): void
  submit(actor: ActorContext, scope: TaskScope, handedAt: string, revision?: number): void
  receive(actor: ActorContext, scope: TaskScope, now: string): PrevisitHandoff | undefined
  handoff(actor: ActorContext, scope: TaskScope): PrevisitHandoff | undefined
}

export const PREVISIT_TASK_PORT = createPortToken<PrevisitTaskPort>('previsit.task', {
  owner: 'previsit', description: '创建预问诊任务并按就诊读取已交出的交接包',
})
