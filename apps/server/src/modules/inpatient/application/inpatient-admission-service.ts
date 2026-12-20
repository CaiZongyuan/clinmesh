import { VirtualBusinessClock } from '../../../kernel/index.ts'
import { doctorInpatientHistoryRecordSchema } from '@clinmesh/contracts/agent'
import {
  advanceVirtualTimeInputSchema,
  advanceVirtualTimeResponseSchema,
  inpatientBedInputSchema,
  inpatientCatalogSchema,
  inpatientCommandResponseSchema,
  inpatientDetailSchema,
  inpatientListSchema,
  inpatientReferralInputSchema,
  inpatientReferralListSchema,
  inpatientReferralResponseSchema,
  inpatientRegistrationInputSchema,
  inpatientSwapInputSchema,
  inpatientSwapResponseSchema,
} from '@clinmesh/contracts/inpatient'
import { inpatientProcedureItemSchema } from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  buildEncounterToOutpatientSubjectSqlPredicate,
  type ActorContext,
  type CommandEffect,
  type CommandTransaction,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import {
  INPATIENT_CLINICAL_ROLES,
  INPATIENT_HISTORY_PREFIX,
  INPATIENT_READERS,
  assertAdmissionBedActionAllowed,
  assertSwapBedsAllowed,
  enumerateShanghaiBusinessMidnights,
  formatInpatientConceptLabel,
  parseInpatientConcept,
} from '../domain/inpatient-rules.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

export class InpatientAdmissionService {
  readonly #unit: InpatientUnitContext

  constructor(unit: InpatientUnitContext) {
    this.#unit = unit
  }

  detail(context: ActorContext, admissionId: string) {
    return this.#unit.detail(context, admissionId)
  }

  list(context: ActorContext) {
    this.#unit.assertReadRole(context, INPATIENT_READERS)
    return this.#unit.external.consistentRead(() => {
      const accessPredicate = this.#unit.accessJudgment?.buildSubjectAccessPredicate(
        context,
        {
          workspaceIdExpr: 'inpatient_admission.workspace_id',
          epochExpr: 'inpatient_admission.epoch',
          subjectIdExpr: 'inpatient_admission.admission_id',
          patientIdExpr: 'inpatient_admission.patient_id',
        },
        { subjectKind: 'inpatient', mode: 'read' },
      )
      const scoped = (INPATIENT_CLINICAL_ROLES as readonly string[]).includes(context.roleCode)
      const ids = this.#unit.admissionRepo.listAdmissionIds(
        context,
        accessPredicate !== undefined
          ? { accessPredicate }
          : scoped
            ? { organizationId: context.organizationId ?? '', wardId: context.locationId ?? '' }
            : undefined,
      )
      return inpatientListSchema.parse({
        items: ids.map(id => this.#unit.detail(context, id).admission),
      })
    })
  }

  catalog(context: ActorContext) {
    this.#unit.assertReadRole(context, [...INPATIENT_READERS, 'outpatient-doctor'])
    const scoped = (INPATIENT_CLINICAL_ROLES as readonly string[]).includes(context.roleCode)
    const wards = this.#unit.catalogRepository.listInpatientWards(
      context.workspaceId,
      context.epoch,
      scoped
        ? { organizationId: context.organizationId ?? '', wardId: context.locationId ?? '' }
        : undefined,
    )
    const activeOccupancyByBed = this.#unit.admissionRepo.listActiveOccupancyByBed(context)
    const beds = wards.flatMap(ward =>
      this.#unit.catalogRepository
        .listInpatientBeds(context.workspaceId, context.epoch, ward.ward_id)
        .map((bed) => {
          const admissionId = activeOccupancyByBed.get(bed.bed_id)
          return {
            id: bed.bed_id,
            wardId: ward.ward_id,
            roomId: bed.room_id,
            name: bed.name,
            dailyPriceFen: bed.daily_price_fen,
            ...(admissionId === undefined ? {} : { admissionId }),
          }
        }),
    )
    return inpatientCatalogSchema.parse({
      wards: wards.map(ward => ({
        id: ward.ward_id,
        name: ward.name,
        organizationId: ward.organization_id,
        acceptingAdmissions: ward.ward_id === 'ward-general',
      })),
      beds,
    })
  }

  searchCatalog(context: ActorContext, raw: unknown) {
    if (this.#unit.catalogSearch === undefined) {
      throw new InpatientError('CATALOG_SEARCH_UNAVAILABLE', '住院目录检索服务未挂载', 503)
    }
    return this.#unit.catalogSearch.search(context, raw)
  }

  referrals(context: ActorContext) {
    this.#unit.assertReadRole(context, ['registrar', 'outpatient-doctor'])
    const accessJudgment = this.#unit.accessJudgment
    const rows = context.roleCode === 'outpatient-doctor' && accessJudgment !== undefined
      ? this.#unit.admissionRepo.listReferrals(
          context,
          buildEncounterToOutpatientSubjectSqlPredicate(
            {
              workspaceIdExpr: 'inpatient_referral.workspace_id',
              epochExpr: 'inpatient_referral.epoch',
              encounterIdExpr: 'inpatient_referral.encounter_id',
            },
            subjectRefs => accessJudgment.buildSubjectAccessPredicate(context, subjectRefs, {
              subjectKind: 'outpatient',
              mode: 'read',
            }),
          ),
        )
      : (() => {
          const allRows = this.#unit.admissionRepo.listReferrals(context)
          if (context.roleCode !== 'outpatient-doctor') return allRows
          const allowedEncounters = this.#unit.outpatient.listResponsibleEncounterIds(
            context,
            context.practitionerRoleId ?? '',
          )
          return allRows.filter(row => allowedEncounters.has(row.encounter_id))
        })()
    return inpatientReferralListSchema.parse({
      items: rows.map((row) => {
        const patient = this.#unit.fhir.read(context, 'Patient', row.patient_id)
        const names = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)
        const patientGender = z.enum(['female', 'male', 'other', 'unknown']).optional().safeParse(patient.gender).data
        const patientBirthDate = z.iso.date().optional().safeParse(patient.birthDate).data
        const deptId = this.#unit.outpatient.findEncounterDepartmentId(context, row.encounter_id)
        const issuingDepartment = deptId === undefined
          ? undefined
          : this.#unit.catalogRepository.findOutpatientDepartmentNameZh(context.workspaceId, context.epoch, deptId)
        let issuingDoctorName: string | undefined
        if (this.#unit.fhir.exists(context, 'ServiceRequest', row.referral_id)) {
          const sr = this.#unit.fhir.read(context, 'ServiceRequest', row.referral_id)
          const requesterRef = z.object({ requester: z.object({ reference: z.string().optional() }).optional() })
            .safeParse(sr).data?.requester?.reference
          const roleId = requesterRef?.startsWith('PractitionerRole/')
            ? requesterRef.slice('PractitionerRole/'.length)
            : undefined
          issuingDoctorName = roleId
            ? this.#unit.external.resolvePractitionerRoleDisplayName(context, roleId)
            : undefined
        }
        return {
          id: row.referral_id,
          patientId: row.patient_id,
          patientName: names?.[0]?.text ?? row.patient_id,
          ...(patientGender === undefined ? {} : { patientGender }),
          ...(patientBirthDate === undefined ? {} : { patientBirthDate }),
          ...(issuingDepartment ? { issuingDepartment } : {}),
          ...(issuingDoctorName ? { issuingDoctorName } : {}),
          patientVersion: patient.meta!.versionId!,
          encounterId: row.encounter_id,
          wardId: row.ward_id,
          reason: row.reason,
          status: row.status,
          issuedAt: row.issued_at,
        }
      }),
    })
  }

  issueReferral(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientReferralInputSchema.parse(raw)
    let responsiblePatientId: string | undefined
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.referral.issue',
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      dataSchema: inpatientReferralResponseSchema.shape.data,
      authorize: () => {
        this.#unit.assertRole(context, ['outpatient-doctor'])
        const accessJudgment = this.#unit.accessJudgment
        if (accessJudgment !== undefined) {
          const subject = this.#unit.admissionRepo.findOutpatientSubjectByEncounter(context, input.encounterId)
          if (subject === undefined) {
            throw new InpatientError('ROLE_NOT_ALLOWED', '仅负责门诊医生可开具住院证', 403)
          }
          const decision = accessJudgment.evaluateSubjectAccess(context, {
            subjectKind: 'outpatient',
            subjectId: subject.caseId,
            patientId: subject.patientId,
          })
          if (decision.source !== 'personal-responsibility' || decision.handoffReadonly) {
            throw new InpatientError('ROLE_NOT_ALLOWED', '仅负责门诊医生可开具住院证', 403)
          }
          responsiblePatientId = subject.patientId
          return
        }
        responsiblePatientId = this.#unit.outpatient.findResponsibleEncounterPatientId(
          context,
          input.encounterId,
          context.practitionerRoleId ?? '',
        )
        if (responsiblePatientId === undefined) {
          throw new InpatientError('ROLE_NOT_ALLOWED', '仅负责门诊医生可开具住院证', 403)
        }
      },
    }, () => {
      const patientId = responsiblePatientId ?? this.#unit.outpatient.findResponsibleEncounterPatientId(
        context,
        input.encounterId,
        context.practitionerRoleId ?? '',
      )
      if (patientId === undefined) {
        throw new InpatientError('ROLE_NOT_ALLOWED', '仅负责门诊医生可开具住院证', 403)
      }
      if (!this.catalog(context).wards.some(ward => ward.id === input.wardId)) {
        throw new InpatientError('INPATIENT_WARD_NOT_FOUND', '住院病区不存在', 404)
      }
      if (input.wardId !== 'ward-general') {
        throw new InpatientError('INPATIENT_WARD_UNAVAILABLE', '当前病区不接收新的住院证，请使用默认住院病区')
      }
      const id = uuidv7()
      const now = this.#unit.virtualTime(context)
      this.#unit.admissionRepo.insertReferral(context, {
        referralId: id,
        patientId,
        encounterId: input.encounterId,
        wardId: input.wardId,
        reason: input.reason,
        issuedAt: now,
      })
      const resource = this.#unit.fhir.create(context, {
        resourceType: 'ServiceRequest',
        id,
        status: 'active',
        intent: 'order',
        code: { concept: { text: '住院证' } },
        subject: { reference: `Patient/${patientId}` },
        encounter: { reference: `Encounter/${input.encounterId}` },
        requester: { reference: `PractitionerRole/${context.practitionerRoleId}` },
        authoredOn: now,
        note: [{ text: input.reason }],
      })
      return {
        data: { referral: this.referrals(context).items.find(referral => referral.id === id)! },
        effects: [{ kind: 'created' as const, reference: `ServiceRequest/${id}`, versionId: resource.meta!.versionId! }],
      }
    })
  }

  register(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRegistrationInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.admission.register',
      expectedVersions: { [`Patient/${input.patientId}`]: input.patientVersion },
      dataSchema: inpatientCommandResponseSchema.shape.data,
      authorize: () => {
        this.#unit.assertRole(context, ['registrar'])
        if (input.expectedEpoch !== context.epoch) {
          throw new InpatientError('INPATIENT_EPOCH_CONFLICT', '登记意图所属数据世代已变化，请核对当前住院与费用记录')
        }
      },
    }, (transaction) => this.applyRegister(transaction, context, input))
  }

  applyRegister(
    transaction: CommandTransaction,
    context: ActorContext,
    input: z.infer<typeof inpatientRegistrationInputSchema>,
    admissionId = uuidv7(),
  ): { data: z.infer<typeof inpatientDetailSchema>; effects: CommandEffect[] } {
    const ward = this.#unit.catalogRepository.findInpatientWard(context.workspaceId, context.epoch, input.wardId)
    if (ward === undefined) {
      throw new InpatientError('INPATIENT_WARD_NOT_FOUND', '住院病区不存在', 404)
    }
    if (input.referralId === undefined && input.wardId !== 'ward-general') {
      throw new InpatientError('INPATIENT_WARD_UNAVAILABLE', '当前病区不接收新的入院登记，请使用默认住院病区或原已签发住院证')
    }
    let sourceEncounterId = input.sourceEncounterId
    if (input.referralId !== undefined) {
      const referral = this.#unit.admissionRepo.findReferral(context, input.referralId)
      if (
        referral === undefined
        || referral.patient_id !== input.patientId
        || referral.ward_id !== input.wardId
        || referral.status !== 'issued'
      ) {
        throw new InpatientError('INPATIENT_REFERRAL_INVALID', '住院证无效、已转收或与患者病区不符')
      }
      if (sourceEncounterId !== undefined && sourceEncounterId !== referral.encounter_id) {
        throw new InpatientError('INPATIENT_SOURCE_INVALID', '合成病例来源与住院证不符')
      }
      sourceEncounterId = referral.encounter_id
    }
    const sources = this.#unit.external.findSyntheticCaseMaterializationIds(
      context,
      input.patientId,
      sourceEncounterId,
    )
    if (sources.length > 1) {
      throw new InpatientError('INPATIENT_SOURCE_AMBIGUOUS', '患者有多个合成病例来源，请明确原门诊就诊')
    }
    if (input.sourceEncounterId !== undefined && sources.length === 0) {
      throw new InpatientError('INPATIENT_SOURCE_INVALID', '未找到患者的指定合成病例来源')
    }
    const id = admissionId
    const time = this.#unit.virtualTime(context)
    this.#unit.admissionRepo.ensureRecordNumber(context, input.patientId, `MR-${uuidv7()}`)
    this.#unit.admissionRepo.insertAdmission(context, {
      admissionId: id,
      patientId: input.patientId,
      inpatientNumber: `ZY-${id}`,
      admissionRoute: input.admissionRoute,
      referralId: input.referralId ?? null,
      sourceCaseId: sources[0] ?? null,
      wardId: input.wardId,
      organizationId: ward.organization_id,
      registeredAt: time,
    })
    this.#unit.careTeamWrite?.recordInpatientAdmissionPool(context, {
      admissionId: id,
      patientId: input.patientId,
      organizationId: ward.organization_id,
      wardId: input.wardId,
      sourceReference: `Encounter/${id}`,
      assignedAt: time,
    })
    this.#unit.diagnostics.registerInpatientRequestContext(context, {
      admissionId: id,
      patientId: input.patientId,
    })
    const encounter = transaction.fhir.create(context, {
      resourceType: 'Encounter',
      id,
      status: 'planned',
      class: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'IMP' }] }],
      identifier: [{ system: 'https://caizongyuan.github.io/clinmesh/identifier/inpatient-number', value: `ZY-${id}` }],
      subject: { reference: `Patient/${input.patientId}` },
      serviceProvider: { reference: `Organization/${ward.organization_id}` },
    })
    const account = transaction.fhir.create(context, {
      resourceType: 'Account',
      id,
      status: 'active',
      subject: [{ reference: `Patient/${input.patientId}` }],
      name: `住院费用账户 ${id}`,
    })
    const effects: CommandEffect[] = [encounter, account].map(resource => ({
      kind: 'created' as const,
      reference: `${resource.resourceType}/${resource.id}`,
      versionId: resource.meta!.versionId!,
    }))
    if (input.depositFen > 0) {
      const transactionId = this.#unit.billing.recordInpatientRegistrationDeposit(context, id, input.depositFen)
      effects.push({ kind: 'created', reference: `InpatientPayment/${transactionId}`, versionId: '1' })
      effects.push({ kind: 'created', reference: `InpatientDeposit/${transactionId}`, versionId: '1' })
    }
    if (input.referralId !== undefined) {
      this.#unit.admissionRepo.markReferralReceived(context, input.referralId)
      const referral = transaction.fhir.read(context, 'ServiceRequest', input.referralId)
      const updated = transaction.fhir.update(context, { ...referral, status: 'completed' }, referral.meta!.versionId!)
      effects.push({ kind: 'updated', reference: `ServiceRequest/${input.referralId}`, versionId: updated.meta!.versionId! })
    }
    effects.push(...(this.#unit.packSelection?.visitCreated(context, { kind: 'inpatient', id, patientId: input.patientId }) ?? []))
    return { data: this.#unit.detailUnchecked(context, id, undefined, { skipAccessCheck: true }), effects }
  }

  assignBed(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'receive' | 'move-bed') {
    const input = inpatientBedInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.admission.${action}`,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientDetailSchema,
      authorize: () => {
        this.#unit.assertRole(context, ['ward-nurse'])
        this.#unit.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#unit.admissionBinding(context, input.admissionId)
      const admission = this.#unit.detail(context, input.admissionId).admission
      this.#unit.assertNotArchived(context, input.admissionId)
      assertAdmissionBedActionAllowed(action, admission.status)
      this.#unit.assertBedAvailableInWard(context, input.bedId, admission.wardId)
      const time = this.#unit.virtualTime(context)
      this.#unit.endOccupancy(context, input.admissionId, time)
      this.#unit.startOccupancy(context, input.admissionId, input.bedId, time)
      this.#unit.admissionRepo.markAdmissionAdmitted(context, input.admissionId, time)
      const encounter = this.#unit.updateBedProjection(context, input.admissionId, input.bedId, input.encounterVersion, time)
      return {
        data: this.#unit.detail(context, input.admissionId),
        effects: [{ kind: 'updated' as const, reference: `Encounter/${input.admissionId}`, versionId: encounter.meta!.versionId! }],
      }
    })
  }

  swapBeds(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSwapInputSchema.parse(raw)
    if (input.admissionId === input.otherAdmissionId) {
      throw new InpatientError('INPATIENT_SWAP_INVALID', '换床必须指定两次不同住院')
    }
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.admission.swap-bed',
      expectedVersions: {
        [`Encounter/${input.admissionId}`]: input.encounterVersion,
        [`Encounter/${input.otherAdmissionId}`]: input.otherEncounterVersion,
      },
      dataSchema: inpatientSwapResponseSchema.shape.data,
      authorize: () => {
        this.#unit.assertRole(context, ['ward-nurse'])
        this.#unit.admissionBinding(context, input.admissionId)
        this.#unit.admissionBinding(context, input.otherAdmissionId)
      },
    }, () => {
      this.#unit.admissionBinding(context, input.admissionId)
      this.#unit.admissionBinding(context, input.otherAdmissionId)
      const a = this.#unit.detail(context, input.admissionId).admission
      const b = this.#unit.detail(context, input.otherAdmissionId).admission
      this.#unit.assertNotArchived(context, input.admissionId)
      this.#unit.assertNotArchived(context, input.otherAdmissionId)
      assertSwapBedsAllowed(a, b)
      const time = this.#unit.virtualTime(context)
      this.#unit.endOccupancy(context, a.id, time)
      this.#unit.endOccupancy(context, b.id, time)
      this.#unit.startOccupancy(context, a.id, b.bedId!, time)
      this.#unit.startOccupancy(context, b.id, a.bedId!, time)
      const left = this.#unit.updateBedProjection(context, a.id, b.bedId!, input.encounterVersion, time)
      const right = this.#unit.updateBedProjection(context, b.id, a.bedId!, input.otherEncounterVersion, time)
      return {
        data: {
          admission: this.#unit.detail(context, a.id).admission,
          otherAdmission: this.#unit.detail(context, b.id).admission,
        },
        effects: [left, right].map(resource => ({
          kind: 'updated' as const,
          reference: `Encounter/${resource.id}`,
          versionId: resource.meta!.versionId!,
        })),
      }
    })
  }

  advanceTime(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = advanceVirtualTimeInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'scenario.advance-time',
      expectedVersions: {},
      dataSchema: advanceVirtualTimeResponseSchema.shape.data,
      authorize: () => this.#unit.assertRole(context, ['administrator']),
    }, () => {
      const current = this.#unit.virtualTime(context)
      const targetMs = Date.parse(input.targetVirtualTime)
      const expectedMs = Date.parse(input.expectedVirtualTime)
      const anchor = this.#unit.commands.businessClock
      if (!(anchor instanceof VirtualBusinessClock) ||
        expectedMs < Date.parse(anchor.state.readEpochState(context)!.virtualTime) ||
        expectedMs > Date.parse(current) || targetMs < Date.parse(current)) {
        throw new InpatientError('VIRTUAL_TIME_CONFLICT', '虚拟时间已变化或目标时间早于当前时间')
      }
      const midnights = enumerateShanghaiBusinessMidnights(current, input.targetVirtualTime)
      const bedPriceById = new Map(
        this.#unit.catalogRepository
          .listInpatientBeds(context.workspaceId, context.epoch)
          .map(bed => [bed.bed_id, bed.daily_price_fen]),
      )
      let count = 0
      const effects: CommandEffect[] = []
      for (const { timeIso, businessDate } of midnights) {
        const occupancies = this.#unit.admissionRepo.listActiveOccupanciesForMidnightBilling(context, timeIso)
        for (const occupancy of occupancies) {
          const dailyPriceFen = bedPriceById.get(occupancy.bed_id)
          if (dailyPriceFen === undefined) continue
          if (this.#unit.billing.recordInpatientCharge(context, {
            admissionId: occupancy.admission_id,
            organizationId: occupancy.organization_id,
            kind: 'bed',
            sourceId: occupancy.admission_id,
            serviceDate: businessDate,
            amountFen: dailyPriceFen,
            virtualTime: timeIso,
            label: '住院床位费',
            coverageJson: JSON.stringify({
              code: `synthetic-inpatient-bed:${occupancy.bed_id}`,
              version: '1',
              included: true,
              priorSelfPayBps: 0,
            }),
          }, effects)) {
            count += 1
          }
        }
      }
      const targetIso = new Date(targetMs).toISOString()
      this.#unit.pharmacy.applyDueInpatientExecutions(context, current, targetIso, effects)
      const changed = targetMs !== Date.parse(current)
      const clockRevision = this.#unit.external.advanceVirtualTimeClock(context, targetIso, changed)
      if (changed) {
        effects.push({ kind: 'updated', reference: `ScenarioClock/${context.scenarioRunId}`, versionId: String(clockRevision) })
      }
      return {
        data: { virtualTime: targetIso, clockRevision, bedChargesCreated: count },
        effects,
      }
    })
  }

  confirmDiagnosis(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#unit.pharmacy.confirmInpatientDiagnosis(context, raw, idempotencyKey)
  }

  // ── Outpatient Cross-Module Read Helpers ───────────────────────────────────

  isInpatientCase(context: RepositoryContext, caseId: string): boolean {
    return this.#unit.admissionRepo.hasAdmission(context, caseId)
  }

  hasActiveInpatientWork(context: RepositoryContext): boolean {
    return this.#unit.admissionRepo.hasActiveInpatientWork(context)
  }

  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean {
    return this.#unit.admissionRepo.hasActiveAdmissionForPatient(context, patientId)
  }

  #readInpatientHistoryAdmissions(context: ActorContext, patientId: string) {
    const discharged = this.#unit.admissionRepo.listDischargedAdmissionsForPatient(context, patientId)
    const results: Array<{ admissionId: string; admittedAt: string; dischargedAt: string }> = []
    for (const row of discharged) {
      if (!this.#unit.fhir.exists(context, 'Encounter', row.admission_id)) continue
      const encounter = this.#unit.fhir.read(context, 'Encounter', row.admission_id)
      const parsed = z.object({
        status: z.string().optional(),
        subject: z.object({ reference: z.string().optional() }).optional(),
        actualPeriod: z.object({ end: z.string().optional() }).optional(),
      }).safeParse(encounter)
      if (!parsed.success) continue
      if (
        (parsed.data.status !== 'discharged' && parsed.data.status !== 'completed')
        || parsed.data.subject?.reference !== `Patient/${patientId}`
        || parsed.data.actualPeriod?.end === undefined
      ) {
        continue
      }
      results.push({
        admissionId: row.admission_id,
        admittedAt: row.admitted_at,
        dischargedAt: parsed.data.actualPeriod.end,
      })
    }
    return results
  }

  listInpatientHistoryItems(context: ActorContext, patientId: string) {
    return this.#readInpatientHistoryAdmissions(context, patientId).map(row => ({
      entryId: `${INPATIENT_HISTORY_PREFIX}${row.admissionId}`,
      clinicalDate: row.dischargedAt,
      source: 'local-completed' as const,
      resourceType: 'InpatientEncounter',
      title: '本院住院诊疗摘要',
    }))
  }

  readInpatientHistoryDetail(context: ActorContext, patientId: string, entryId: string) {
    const admission = this.#readInpatientHistoryAdmissions(context, patientId)
      .find(row => `${INPATIENT_HISTORY_PREFIX}${row.admissionId}` === entryId)
    if (admission === undefined) return undefined

    const diagnosis = this.#unit.readDiagnosis(context, admission.admissionId)
    const diagnoses = diagnosis.entries.map((entry) => {
      const code = parseInpatientConcept(entry.coding)
      return {
        code: code.code ?? code.coding?.[0]?.code ?? '',
        display: formatInpatientConceptLabel(code),
        role: entry.role,
        ...(entry.note === undefined ? {} : { note: entry.note }),
      }
    })

    const angiographyReportByProcedure = this.#unit.diagnostics.listAngiographyReportIdsByAdmission(
      context,
      admission.admissionId,
    )
    const procedures = this.#unit.surgeryRepo
      .listExecutions(context, admission.admissionId, 'completed')
      .map((execution) => {
        const { coding: code } = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
        const reportId = angiographyReportByProcedure.get(execution.execution_id)
        let conclusion: string | undefined
        if (reportId !== undefined && this.#unit.fhir.exists(context, 'DiagnosticReport', reportId)) {
          const report = this.#unit.fhir.read(context, 'DiagnosticReport', reportId)
          const parsedReport = z.object({
            encounter: z.object({ reference: z.string().optional() }).optional(),
            subject: z.object({ reference: z.string().optional() }).optional(),
            status: z.string().optional(),
            conclusion: z.string().optional(),
          }).safeParse(report)
          if (
            parsedReport.success
            && parsedReport.data.encounter?.reference === `Encounter/${execution.admission_id}`
            && parsedReport.data.subject?.reference === `Patient/${patientId}`
            && ['final', 'partial', 'amended', 'corrected'].includes(parsedReport.data.status ?? '')
            && parsedReport.data.conclusion !== undefined
          ) {
            conclusion = parsedReport.data.conclusion
          }
        }
        return {
          code: code.code ?? '',
          display: formatInpatientConceptLabel(code),
          performedAt: execution.performed_at,
          ...(conclusion === undefined ? {} : { conclusion }),
        }
      })

    const medications = this.#unit.pharmacy.listInpatientMedicationsForHistory(context, admission.admissionId)

    const supersededReports = this.#unit.diagnostics.listSupersededDiagnosticReportIds(context)
    const encounterRef = `Encounter/${admission.admissionId}`
    const patientRef = `Patient/${patientId}`
    const reports = this.#unit.fhir
      .listActiveByType(context, 'DiagnosticReport')
      .filter((resource) => {
        if (typeof resource.id === 'string' && supersededReports.has(resource.id)) return false
        const parsed = z.object({
          encounter: z.object({ reference: z.string().optional() }).optional(),
          subject: z.object({ reference: z.string().optional() }).optional(),
          status: z.string().optional(),
        }).safeParse(resource)
        return parsed.success
          && parsed.data.encounter?.reference === encounterRef
          && parsed.data.subject?.reference === patientRef
          && ['final', 'amended', 'corrected'].includes(parsed.data.status ?? '')
      })
      .map((resource) => {
        const report = z.object({
          code: z.unknown(),
          issued: z.string().optional(),
          conclusion: z.string().optional(),
          result: z.array(z.object({ reference: z.string() })).optional(),
        }).parse(resource)
        const findings = (report.result ?? []).flatMap((result) => {
          if (!result.reference.startsWith('Observation/')) return []
          const obsId = result.reference.slice('Observation/'.length)
          if (!this.#unit.fhir.exists(context, 'Observation', obsId)) return []
          const obsResource = this.#unit.fhir.read(context, 'Observation', obsId)
          const parsedObs = z.object({
            encounter: z.object({ reference: z.string().optional() }).optional(),
            subject: z.object({ reference: z.string().optional() }).optional(),
            status: z.string().optional(),
            code: z.unknown(),
            valueQuantity: z.object({ value: z.number(), unit: z.string().optional() }).optional(),
            valueCodeableConcept: z.unknown().optional(),
            valueInteger: z.number().int().optional(),
            valueBoolean: z.boolean().optional(),
            valueString: z.string().optional(),
          }).safeParse(obsResource)
          if (
            !parsedObs.success
            || parsedObs.data.encounter?.reference !== encounterRef
            || parsedObs.data.subject?.reference !== patientRef
            || !['final', 'amended', 'corrected'].includes(parsedObs.data.status ?? '')
          ) {
            return []
          }
          const obs = parsedObs.data
          const value = obs.valueQuantity !== undefined
            ? `${obs.valueQuantity.value} ${obs.valueQuantity.unit ?? ''}`.trim()
            : obs.valueCodeableConcept !== undefined
              ? formatInpatientConceptLabel(parseInpatientConcept(obs.valueCodeableConcept))
              : obs.valueInteger !== undefined
                ? String(obs.valueInteger)
                : obs.valueBoolean !== undefined
                  ? (obs.valueBoolean ? '是' : '否')
                  : obs.valueString
          return value === undefined ? [] : [`${formatInpatientConceptLabel(parseInpatientConcept(obs.code))}：${value}`]
        })
        return {
          title: formatInpatientConceptLabel(parseInpatientConcept(report.code)),
          ...(report.issued === undefined ? {} : { issuedAt: report.issued }),
          conclusion: report.conclusion ?? '',
          findings,
        }
      })

    return {
      source: 'local-completed' as const,
      entryId,
      clinicalDate: admission.dischargedAt,
      title: '本院住院诊疗摘要',
      record: doctorInpatientHistoryRecordSchema.parse({
        kind: 'inpatient',
        ...admission,
        diagnoses,
        procedures,
        medications,
        reports,
      }),
    }
  }
}
