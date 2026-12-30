import {
  startSyntheticInpatientCaseRequestSchema,
  startSyntheticInpatientCaseResultSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import {
  isLegacyPatientPersonaContent,
  startSyntheticCaseRequestSchema,
  startSyntheticCaseResultSchema,
  syntheticPatientProfileSchema,
} from '@clinmesh/contracts/scenario'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type {
  ActorContext,
  CommandExecutor,
  CommandTransaction,
} from '../../../kernel/index.ts'
import { InpatientError, type InpatientPort } from '../../inpatient/ports.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import { SyntheticCaseVisitError } from '../domain/errors.ts'
import type { PatientPersonaRepository } from '../infra/persona-repository.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import type { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'

import { coronaryMaterial, isFaceToFaceCoronaryPackage, isSimulatedPrevisitCoronaryPackage } from './coronary-journey.ts'

export { SyntheticCaseVisitError }

export class SyntheticCaseVisitService {
  readonly #briefs: PatientPersonaRepository
  readonly #cases: SyntheticCaseRepository
  readonly #commands: CommandExecutor
  readonly #inpatient: InpatientPort
  readonly #outpatient: OutpatientPort
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #preferredRegistration: ((context: ActorContext) => { packageIds: string[]; visitTypeId: string } | undefined) | undefined

  constructor(input: {
    preferredRegistration?: (context: ActorContext) => { packageIds: string[]; visitTypeId: string } | undefined
    briefs: PatientPersonaRepository
    cases: SyntheticCaseRepository
    commands: CommandExecutor
    inpatient: InpatientPort
    outpatient: OutpatientPort
    profiles: SyntheticPatientProfileRepository
  }) {
    this.#preferredRegistration = input.preferredRegistration
    this.#briefs = input.briefs
    this.#cases = input.cases
    this.#commands = input.commands
    this.#inpatient = input.inpatient
    this.#outpatient = input.outpatient
    this.#profiles = input.profiles
  }

  getPatientMaterial(input: { workspaceId: string; epoch: string; registrationId: string }) {
    return coronaryMaterial(this.#cases.registrationAuthoring(input))
  }

  findInpatientMaterialization(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly admissionId: string; readonly patientId: string } | undefined {
    const target = this.#cases.findMaterializationAccessTarget(context.workspaceId, context.epoch, caseId)
    if (target?.visitKind !== 'inpatient') return undefined
    return { admissionId: target.encounterId, patientId: target.patientId }
  }

  listReadyForRegistration(input: {
    context: ActorContext
    page: number
    pageSize: number
    search?: string
  }) {
    if (input.context.roleCode !== 'registrar') {
      throw new SyntheticCaseVisitError(
        'ROLE_NOT_ALLOWED',
        'Only a registrar can list Synthetic Cases awaiting registration',
      )
    }
    return this.#cases.listForRegistration({
      preferred: this.#preferredRegistration?.(input.context),
      page: input.page,
      pageSize: input.pageSize,
      ...(input.search === undefined ? {} : { search: input.search }),
      workspaceId: input.context.workspaceId,
    })
  }

  readonly previsitTasks = new Map<string, Promise<void>>()

  start(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    previsitMode?: 'human' | 'ai' | undefined
    request: z.infer<typeof startSyntheticCaseRequestSchema>
  }) {
    return this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: startSyntheticCaseResultSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: {
        activeBriefRevision: input.request.activeBriefRevision,
        departmentId: input.request.departmentId,
        expectedCaseRevision: input.request.expectedCaseRevision,
        locationId: input.request.locationId,
        syntheticCaseId: input.caseId,
        visitDate: input.request.visitDate,
        visitTypeId: input.request.visitTypeId,
      },
      operation: 'synthetic-case.start-outpatient-visit',
      authorize: () => {
        if (!['administrator', 'registrar'].includes(input.context.roleCode)
          && !(input.context.actorKind === 'system' && input.context.actorId === 'system:simulation-registrar'
            && input.context.systemScope?.requestId === input.caseId)) {
          throw new SyntheticCaseVisitError(
            'ROLE_NOT_ALLOWED',
            'Only an administrator or registrar can start a Synthetic Case',
          )
        }
      },
    }, (transaction) => {
      const { brief, profile, syntheticCase } = this.#assets(input)
      const result = this.#outpatient.applyStartSyntheticCase(transaction, {
        brief,
        context: input.context,
        expectedCaseRevision: input.request.expectedCaseRevision,
        profile,
        syntheticCase,
      }, () => this.#outpatient.applyMaterializeSyntheticOutpatientVisit(transaction, {
        faceToFace: isFaceToFaceCoronaryPackage(profile.source.authoring?.packageId),
        brief,
        context: input.context,
        departmentId: input.request.departmentId,
        expectedCaseRevision: input.request.expectedCaseRevision,
        locationId: input.request.locationId,
        profile,
        syntheticCase,
        visitDate: input.request.visitDate,
        visitTypeId: input.request.visitTypeId,
      }))
      const shouldSimulatePrevisit = input.previsitMode !== undefined
        ? input.previsitMode === 'ai'
        : isSimulatedPrevisitCoronaryPackage(profile.source.authoring?.packageId)
      if (shouldSimulatePrevisit) {
        if (!('simulatePrevisit' in this.#outpatient) || typeof this.#outpatient.simulatePrevisit !== 'function') {
          throw new SyntheticCaseVisitError('ROLE_NOT_ALLOWED', 'AI 患者未启用，请管理员核对仿真模式')
        }
        const followup = this.#outpatient.simulatePrevisit(input.context, {
          registrationId: result.data.registrationId, runId: syntheticCase.caseId,
        })
        if (followup) transaction.onCommit(() => {
          // Registration and opening are durable. A racing encounter may already
          // have bound the intake, in which case its original answers win.
          const task = followup().catch(() => undefined).finally(() => this.previsitTasks.delete(input.caseId))
          this.previsitTasks.set(input.caseId, task)
        })
      }
      return result
    })
  }

  startInpatient(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    request: z.infer<typeof startSyntheticInpatientCaseRequestSchema>
  }) {
    return this.#commands.execute({
      context: input.context,
      idempotencyKey: input.idempotencyKey,
      input: { caseId: input.caseId, ...input.request },
      operation: 'synthetic-case.start-inpatient-visit',
      expectedVersions: {},
      dataSchema: startSyntheticInpatientCaseResultSchema,
      authorize: () => {
        this.#inpatient.assertRole(input.context, ['registrar'])
        if (input.request.expectedEpoch !== input.context.epoch) {
          throw new InpatientError('INPATIENT_EPOCH_CONFLICT', '入院意图所属数据世代已变化')
        }
      },
    }, (transaction) => {
      const { brief, profile, syntheticCase } = this.#assets(input)
      return this.#outpatient.applyStartSyntheticCase(transaction, {
        brief,
        profile,
        syntheticCase,
        context: input.context,
        expectedCaseRevision: input.request.expectedCaseRevision,
      }, () => this.applyMaterializeInpatient({
        transaction,
        context: input.context,
        caseId: syntheticCase.caseId,
        caseRevision: input.request.expectedCaseRevision,
        profile,
        briefRevision: brief.revision,
        wardId: input.request.wardId,
      }))
    })
  }

  replayInpatientCases(input: {
    fromContext: ActorContext
    toContext: ActorContext
    transaction: CommandTransaction
  }): void {
    const rows = this.#cases.listInpatientMaterializationsForReplay(
      input.fromContext.workspaceId,
      input.fromContext.epoch,
    )
    for (const row of rows) {
      this.applyMaterializeInpatient({
        transaction: input.transaction,
        context: input.toContext,
        caseId: row.case_id,
        caseRevision: row.case_revision,
        briefRevision: row.brief_revision,
        wardId: 'ward-general',
        profile: {
          profileId: row.profile_id,
          revision: row.profile_revision,
          identity: syntheticPatientProfileSchema.shape.identity.parse(JSON.parse(row.identity_json)),
          demographics: syntheticPatientProfileSchema.shape.demographics.parse(JSON.parse(row.demographics_json)),
        },
      })
    }
  }

  applyMaterializeInpatient(input: {
    transaction: CommandTransaction
    context: ActorContext
    caseId: string
    caseRevision: number
    profile: Parameters<OutpatientPort['applyMaterializeSyntheticPatient']>[0]['profile']
    briefRevision: number
    wardId: string
  }) {
    const patient = this.#outpatient.applyMaterializeSyntheticPatient(input)
    const admissionId = uuidv7()
    const context = input.context
    this.#cases.insertInpatientMaterialization({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      caseId: input.caseId,
      caseRevision: input.caseRevision,
      profileId: input.profile.profileId,
      profileRevision: input.profile.revision,
      briefRevision: input.briefRevision,
      patientId: patient.id,
      encounterId: admissionId,
      actorId: context.actorId,
      createdAt: this.#inpatient.virtualTime(context),
    })
    const registered = this.#inpatient.applyRegister(input.transaction, context, {
      expectedEpoch: context.epoch,
      patientId: patient.id,
      patientVersion: patient.meta!.versionId!,
      admissionRoute: 'direct',
      wardId: input.wardId,
      depositFen: 0,
    }, admissionId)
    return {
      data: {
        syntheticCaseId: input.caseId,
        patientId: patient.id,
        admissionId,
        encounterId: admissionId,
        status: 'registered' as const,
      },
      effects: [
        { kind: 'created' as const, reference: `Patient/${patient.id}`, versionId: patient.meta!.versionId! },
        ...registered.effects,
      ],
    }
  }

  #assets(input: { caseId: string; context: ActorContext; request: { activeBriefRevision: number } }) {
    const syntheticCase = this.#cases.get(input.context.workspaceId, input.caseId)
    if (syntheticCase === undefined || this.#cases.registrationCancelled(input.context.workspaceId, input.caseId)) {
      throw new SyntheticCaseVisitError('CASE_NOT_FOUND', 'The Synthetic Case was not found')
    }
    const profile = this.#profiles.getRevision(
      input.context.workspaceId,
      syntheticCase.profileId,
      syntheticCase.profileRevision,
    )
    if (profile === undefined) {
      throw new SyntheticCaseVisitError('PROFILE_NOT_FOUND', 'The Synthetic Patient Profile was not found')
    }
    const brief = this.#briefs.getRevision(
      input.context.workspaceId,
      input.caseId,
      input.request.activeBriefRevision,
    )
    if (brief === undefined) {
      throw new SyntheticCaseVisitError('BRIEF_NOT_READY', 'The selected Patient Persona was not found')
    }
    if (syntheticCase.status !== 'started' && isLegacyPatientPersonaContent(brief.content)) {
      throw new SyntheticCaseVisitError(
        'BRIEF_NOT_READY',
        'Regenerate and select a Patient Persona before starting this legacy case',
      )
    }
    return { brief, profile, syntheticCase }
  }
}
