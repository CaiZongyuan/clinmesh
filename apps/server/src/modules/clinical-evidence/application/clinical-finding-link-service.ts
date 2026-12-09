import {
  DEFAULT_EXTERNAL_REPORT_LIST_LIMIT,
  clinicalFindingLinkSchema,
  listClinicalFindingLinksQuerySchema,
  listClinicalFindingLinksResponseSchema,
  recordClinicalFindingLinkBodySchema,
  recordClinicalFindingLinkResponseSchema,
  revokeClinicalFindingLinkBodySchema,
  revokeClinicalFindingLinkResponseSchema,
  type ClinicalFindingLink,
  type ListClinicalFindingLinksQuery,
  type ListClinicalFindingLinksResponse,
  type RecordClinicalFindingLinkBody,
  type RecordClinicalFindingLinkResponse,
  type RevokeClinicalFindingLinkBody,
  type RevokeClinicalFindingLinkResponse,
} from '@clinmesh/contracts/external-reports'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  FhirRepositoryError,
  resolveActorKind,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import { ClinicalFindingLinkError } from '../domain/errors.ts'
import { normalizeObservationPair } from '../domain/external-report-rules.ts'
import {
  ClinicalEvidenceRepository,
  type ClinicalFindingLinkDbRow,
} from '../infra/clinical-evidence-repository.ts'
import type { DsapOutpatientContext } from '../ports.ts'

const LICENSED_DOCTOR_ROLES = new Set(['outpatient-doctor', 'inpatient-doctor'])
const LIST_ALLOWED_ROLES = new Set(['outpatient-doctor', 'inpatient-doctor', 'administrator'])
const INVALID_FINDING_REFERENCE_STATUSES = new Set(['entered-in-error', 'cancelled', 'unknown'])

const findingReferenceSchema = z.object({
  status: z.string().optional(),
  subject: z.object({
    reference: z.string().optional(),
  }).loose().optional(),
}).loose()

function mapFindingLinkRow(row: ClinicalFindingLinkDbRow): ClinicalFindingLink {
  return clinicalFindingLinkSchema.parse({
    linkId: row.link_id,
    patientId: row.patient_id,
    bodySiteConceptCode: row.body_site_concept_code,
    earlierObservationId: row.earlier_observation_id,
    laterObservationId: row.later_observation_id,
    earlierSourceRef: row.earlier_source_ref,
    laterSourceRef: row.later_source_ref,
    decision: row.decision,
    status: row.status,
    supersedesLinkId: row.supersedes_link_id,
    note: row.note,
    actorId: row.actor_id,
    practitionerId: row.practitioner_id,
    practitionerRoleId: row.practitioner_role_id,
    decidedAt: row.decided_at,
    revokedAt: row.revoked_at,
    revokedByActorId: row.revoked_by_actor_id,
    revokedByPractitionerRoleId: row.revoked_by_practitioner_role_id,
    updatedAt: row.updated_at,
  })
}

function isSqliteUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error
    && (
      error.message.includes('UNIQUE constraint failed')
      || (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE'
    )
}

export interface ClinicalFindingLinkServiceOptions {
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly outpatientContext: DsapOutpatientContext
}

/**
 * Manages clinician-confirmed cross-period lesion/finding anchors (`clinical_finding_link`):
 * - Read query (`evidence.finding-link.list`)
 * - Create / atomic single-transaction re-adjudication (`evidence.finding-link.record`, `high-risk-write`)
 * - Revocation (`evidence.finding-link.revoke`, `high-risk-write`)
 *
 * Writes strictly require a signed-in licensed human doctor (`outpatient-doctor` / `inpatient-doctor`)
 * in the workspace; all agents (including evaluation grants), system actors, and non-doctor roles are rejected.
 */
export class ClinicalFindingLinkService {
  readonly #commands: CommandExecutor
  readonly #evidence: ClinicalEvidenceRepository
  readonly #fhir: FhirRepository
  readonly #outpatient: DsapOutpatientContext

  constructor(options: ClinicalFindingLinkServiceOptions) {
    this.#commands = options.commands
    this.#evidence = new ClinicalEvidenceRepository(options.database)
    this.#fhir = options.fhir
    this.#outpatient = options.outpatientContext
  }

  listFindingLinks(
    context: ActorContext,
    patientId: string,
    rawQuery: ListClinicalFindingLinksQuery = {},
  ): ListClinicalFindingLinksResponse {
    const query = listClinicalFindingLinksQuerySchema.parse(rawQuery)
    try {
      if (!LIST_ALLOWED_ROLES.has(context.roleCode)) {
        throw new ClinicalFindingLinkError(
          'ROLE_NOT_ALLOWED',
          `Role "${context.roleCode}" cannot query clinical finding links`,
          403,
        )
      }
      if (!this.#fhir.exists(context, 'Patient', patientId)) {
        throw new ClinicalFindingLinkError('PATIENT_NOT_FOUND', `Patient/${patientId} was not found`, 404)
      }
      const limit = query.limit ?? DEFAULT_EXTERNAL_REPORT_LIST_LIMIT
      const offset = query.offset ?? 0
      const rows = this.#evidence.listClinicalFindingLinks(context, patientId, { ...query, limit, offset })
      const totalCount = this.#evidence.countClinicalFindingLinks(context, patientId, query)
      const activeCount = this.#evidence.countActiveClinicalFindingLinks(context, patientId)
      const response = listClinicalFindingLinksResponseSchema.parse({
        activeCount,
        items: rows.map(mapFindingLinkRow),
        patientId,
        totalCount,
      })
      this.#commands.auditRead(context, 'evidence.finding-link.list', { patientId, ...query }, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'evidence.finding-link.list', { patientId, ...query }, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  recordFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly body: RecordClinicalFindingLinkBody
    readonly idempotencyKey: string
  }): RecordClinicalFindingLinkResponse {
    const parsed = recordClinicalFindingLinkBodySchema.parse(input.body)
    return this.#commands.execute({
      authorize: () => this.#assertLicensedHumanDoctor(input.context),
      context: input.context,
      dataSchema: recordClinicalFindingLinkResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { patientId: input.patientId, ...parsed },
      operation: 'evidence.finding-link.record',
    }, () => {
      const doctor = this.#assertLicensedHumanDoctor(input.context)
      const now = this.#outpatient.virtualTime(input.context)

      this.#assertPatientAndReferences(input.context, input.patientId, parsed)

      const effects: CommandEffect[] = []
      let supersededLink: ClinicalFindingLink | null = null

      if (parsed.supersedesLinkId !== undefined) {
        const prior = this.#evidence.findClinicalFindingLinkById(input.context, parsed.supersedesLinkId)
        if (prior === undefined || prior.patient_id !== input.patientId) {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_NOT_FOUND',
            `Finding link ${parsed.supersedesLinkId} was not found for Patient/${input.patientId}`,
            404,
          )
        }
        if (prior.status !== 'active') {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_NOT_ACTIVE',
            `Finding link ${parsed.supersedesLinkId} is "${prior.status}" and cannot be superseded`,
            409,
          )
        }
        const [priorLow, priorHigh] = normalizeObservationPair(
          prior.earlier_observation_id,
          prior.later_observation_id,
        )
        const [nextLow, nextHigh] = normalizeObservationPair(
          parsed.earlierObservationId,
          parsed.laterObservationId,
        )
        if (priorLow !== nextLow || priorHigh !== nextHigh) {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_PAIR_MISMATCH',
            `Re-adjudication supersedesLinkId=${parsed.supersedesLinkId} must target the same observation pair`,
            409,
          )
        }

        // Atomically transition the prior active row to `superseded` BEFORE inserting the new `active` row
        // inside the same CommandExecutor SQLite transaction so the unordered pair unique index is satisfied.
        const updated = this.#evidence.markClinicalFindingLinkSuperseded(input.context, {
          linkId: prior.link_id,
          updatedAt: now,
        })
        if (updated !== 1) {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_NOT_ACTIVE',
            `Finding link ${prior.link_id} was concurrently modified and is no longer active`,
            409,
          )
        }
        const reloadedPrior = this.#evidence.findClinicalFindingLinkById(input.context, prior.link_id)
        if (reloadedPrior === undefined) {
          throw new Error(`Expected superseded finding link ${prior.link_id}`)
        }
        supersededLink = mapFindingLinkRow(reloadedPrior)
        effects.push({
          kind: 'updated',
          reference: `ClinicalFindingLink/${prior.link_id}`,
          versionId: '2',
        })
      } else {
        const existingActive = this.#evidence.findActiveClinicalFindingLinkByPair(
          input.context,
          parsed.earlierObservationId,
          parsed.laterObservationId,
        )
        if (existingActive !== undefined) {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_ACTIVE_CONFLICT',
            `Observation pair (${parsed.earlierObservationId}, ${parsed.laterObservationId}) already has an active anchor (${existingActive.link_id}); pass supersedesLinkId to re-adjudicate`,
            409,
          )
        }
      }

      const linkId = uuidv7()
      try {
        this.#evidence.insertClinicalFindingLink(input.context, {
          actorId: doctor.actorId,
          bodySiteConceptCode: parsed.bodySiteConceptCode,
          decidedAt: now,
          decision: parsed.decision,
          earlierObservationId: parsed.earlierObservationId,
          earlierSourceRef: parsed.earlierSourceRef,
          laterObservationId: parsed.laterObservationId,
          laterSourceRef: parsed.laterSourceRef,
          linkId,
          note: parsed.note ?? null,
          patientId: input.patientId,
          practitionerId: doctor.practitionerId,
          practitionerRoleId: doctor.practitionerRoleId,
          status: 'active',
          supersedesLinkId: parsed.supersedesLinkId ?? null,
          updatedAt: now,
        })
      } catch (error) {
        if (isSqliteUniqueConstraintError(error)) {
          throw new ClinicalFindingLinkError(
            'FINDING_LINK_ACTIVE_CONFLICT',
            `Observation pair (${parsed.earlierObservationId}, ${parsed.laterObservationId}) violates active pair uniqueness`,
            409,
          )
        }
        throw error
      }

      const inserted = this.#evidence.findClinicalFindingLinkById(input.context, linkId)
      if (inserted === undefined) {
        throw new Error(`Expected inserted clinical finding link ${linkId}`)
      }
      effects.push({
        kind: 'created',
        reference: `ClinicalFindingLink/${linkId}`,
        versionId: '1',
      })

      return {
        data: {
          link: mapFindingLinkRow(inserted),
          supersededLink,
        },
        effects,
      }
    })
  }

  revokeFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly linkId: string
    readonly body: RevokeClinicalFindingLinkBody
    readonly idempotencyKey: string
  }): RevokeClinicalFindingLinkResponse {
    const parsed = revokeClinicalFindingLinkBodySchema.parse(input.body)
    return this.#commands.execute({
      authorize: () => this.#assertLicensedHumanDoctor(input.context),
      context: input.context,
      dataSchema: revokeClinicalFindingLinkResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { linkId: input.linkId, patientId: input.patientId, ...parsed },
      operation: 'evidence.finding-link.revoke',
    }, () => {
      const doctor = this.#assertLicensedHumanDoctor(input.context)
      const now = this.#outpatient.virtualTime(input.context)

      const existing = this.#evidence.findClinicalFindingLinkById(input.context, input.linkId)
      if (existing === undefined || existing.patient_id !== input.patientId) {
        throw new ClinicalFindingLinkError(
          'FINDING_LINK_NOT_FOUND',
          `Finding link ${input.linkId} was not found for Patient/${input.patientId}`,
          404,
        )
      }
      if (existing.status !== 'active') {
        throw new ClinicalFindingLinkError(
          'FINDING_LINK_NOT_ACTIVE',
          `Finding link ${input.linkId} is "${existing.status}" and cannot be revoked`,
          409,
        )
      }

      const changed = this.#evidence.revokeClinicalFindingLink(input.context, {
        linkId: existing.link_id,
        note: parsed.note ?? null,
        revokedAt: now,
        revokedByActorId: doctor.actorId,
        revokedByPractitionerRoleId: doctor.practitionerRoleId,
        updatedAt: now,
      })
      if (changed !== 1) {
        throw new ClinicalFindingLinkError(
          'FINDING_LINK_NOT_ACTIVE',
          `Finding link ${existing.link_id} was concurrently modified and is no longer active`,
          409,
        )
      }

      const revoked = this.#evidence.findClinicalFindingLinkById(input.context, existing.link_id)
      if (revoked === undefined) {
        throw new Error(`Expected revoked clinical finding link ${existing.link_id}`)
      }

      return {
        data: {
          link: mapFindingLinkRow(revoked),
        },
        effects: [{
          kind: 'updated',
          reference: `ClinicalFindingLink/${revoked.link_id}`,
          versionId: '2',
        }],
      }
    })
  }

  #assertLicensedHumanDoctor(context: ActorContext): {
    readonly actorId: string
    readonly practitionerId: string
    readonly practitionerRoleId: string
  } {
    const actorKind = resolveActorKind(context)
    if (actorKind !== 'human' || context.agentGrantId !== undefined) {
      throw new ClinicalFindingLinkError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        '跨期病灶定锚写入与撤销仅允许执业医生本人在工作区确认，禁止智能体或系统主体调用',
        403,
      )
    }
    if (!LICENSED_DOCTOR_ROLES.has(context.roleCode)) {
      throw new ClinicalFindingLinkError(
        'ROLE_NOT_ALLOWED',
        `跨期病灶定锚仅允许执业医生（outpatient-doctor / inpatient-doctor）执行，当前角色为 "${context.roleCode}"`,
        403,
      )
    }
    if (context.practitionerId === undefined || context.practitionerRoleId === undefined) {
      throw new ClinicalFindingLinkError(
        'PRACTITIONER_ROLE_REQUIRED',
        '跨期病灶定锚需要有效的执业医生身份与岗位绑定',
        403,
      )
    }
    return {
      actorId: context.actorId,
      practitionerId: context.practitionerId,
      practitionerRoleId: context.practitionerRoleId,
    }
  }

  #assertPatientAndReferences(
    context: RepositoryContext,
    patientId: string,
    body: RecordClinicalFindingLinkBody,
  ): void {
    if (!this.#fhir.exists(context, 'Patient', patientId)) {
      throw new ClinicalFindingLinkError('PATIENT_NOT_FOUND', `Patient/${patientId} was not found`, 404)
    }
    const expectedSubjectRef = `Patient/${patientId}`

    for (const obsId of [body.earlierObservationId, body.laterObservationId]) {
      this.#assertFhirResourceBelongsToPatient(context, 'Observation', obsId, expectedSubjectRef)
    }
    for (const sourceRef of [body.earlierSourceRef, body.laterSourceRef]) {
      const slashIndex = sourceRef.indexOf('/')
      const resourceType = sourceRef.slice(0, slashIndex)
      const resourceId = sourceRef.slice(slashIndex + 1)
      this.#assertFhirResourceBelongsToPatient(context, resourceType, resourceId, expectedSubjectRef)
    }
  }

  #assertFhirResourceBelongsToPatient(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    expectedSubjectRef: string,
  ): void {
    let resource: unknown
    try {
      resource = this.#fhir.read(context, resourceType, resourceId)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        throw new ClinicalFindingLinkError(
          'FINDING_REFERENCE_NOT_FOUND',
          `${resourceType}/${resourceId} was not found`,
          404,
        )
      }
      throw error
    }
    const parsed = findingReferenceSchema.parse(resource)
    if (parsed.subject?.reference !== expectedSubjectRef) {
      throw new ClinicalFindingLinkError(
        'FINDING_REFERENCE_PATIENT_MISMATCH',
        `${resourceType}/${resourceId} does not belong to ${expectedSubjectRef}`,
        409,
      )
    }
    if (parsed.status === undefined || INVALID_FINDING_REFERENCE_STATUSES.has(parsed.status)) {
      throw new ClinicalFindingLinkError(
        'FINDING_REFERENCE_INVALID_STATUS',
        `${resourceType}/${resourceId} status "${parsed.status ?? 'missing'}" is not eligible for clinical finding linking`,
        409,
      )
    }
  }
}
