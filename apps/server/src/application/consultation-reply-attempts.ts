import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../kernel/index.ts'
import {
  ConsultationReplyAttempts as OutpatientConsultationReplyAttempts,
  OutpatientConsultationRepository,
  consultationReplyProjectionFromRepo,
  type ConsultationReplyAttempt,
} from '../modules/outpatient/index.ts'
import { createOutpatientExternalContextAdapter } from './outpatient-context-adapter.ts'

export type { ConsultationReplyAttempt }

/** Forwarding shim preserving `new ConsultationReplyAttempts(database)` for legacy callers. */
export class ConsultationReplyAttempts extends OutpatientConsultationReplyAttempts {
  constructor(database: ClinMeshDatabase) {
    super(
      new OutpatientConsultationRepository(database),
      createOutpatientExternalContextAdapter(database),
    )
  }
}

export function consultationReplyProjection(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  doctorTurnId: string,
) {
  return consultationReplyProjectionFromRepo(
    new OutpatientConsultationRepository(database),
    context,
    doctorTurnId,
  )
}
