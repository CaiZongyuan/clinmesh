import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import {
  coronaryActiveRunSchema,
  type CoronaryActiveRun,
  type CoronaryPendingItem,
  type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import type { SyntheticCaseInstance } from '@clinmesh/contracts/scenario'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { ClinicalProposalPort } from '../../clinical-proposal/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { IdentityPort, PatientChannelPort } from '../../identity/ports.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type { CompiledAuthoredCase } from '../domain/authored-case-pack-compiler.ts'
import { coronaryGoldenCases, isChestCt3dGoldenCase } from '../domain/coronary-golden-cases.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'
import { HandoffRepository, type ActorHandoffRunRow, type Handoff } from '../infra/handoff-repository.ts'
import type { ImagingPreparationService } from './imaging-preparation-service.ts'
import type { SyntheticCaseVisitService } from './synthetic-case-visit-service.ts'

const CHEST_CT_3D_INITIAL_DOCUMENT: ClinicalDocumentContent = {
  allergyHistory: '否认已知药物及食物过敏史。',
  assessment: '慢性刺激性咳嗽伴偶发痰中带血丝，待查。',
  auxiliaryExamination: '暂无本院近期辅助检查结果，拟行胸部 CT 平扫进一步评估。',
  chiefComplaint: '持续刺激性干咳三周伴偶发痰中带血丝。',
  disposition: '完善胸部 CT 平扫检查，结合影像结果进一步明确病因并制定诊疗方案。',
  familyHistory: '否认特殊遗传及传染病家族史。',
  followUp: '胸部 CT 平扫回报后及时复诊评估，如出现咯血加重、胸痛或呼吸困难请随时急诊。',
  historyOfPresentIllness: '患者 58 岁男性，3 周前无明显诱因出现持续性刺激性干咳，夜间及晨起略明显，偶见痰中带血丝，无明显高热、剧烈胸痛或喘憋，今来门诊进一步评估。',
  menstrualHistory: '男性不适用。',
  obstetricHistory: '既往婚育史无特殊。',
  physicalExamination: '神志清楚，步入诊室，查体合作。体温 36.6℃，脉搏 78 次/分，呼吸 18 次/分，血压 138/84 mmHg，血氧饱和度 98%。双肺呼吸音清，未闻及明显干湿性啰音，心律齐，腹软无压痛。',
  priorMedicalHistory: '原发性高血压病史，规律口服苯磺酸氨氯地平片 5 mg 每日一次，既往诊室血压约 142/86 mmHg。否认糖尿病、心脏病及胸部手术史。',
}

const investigationDraftLabelByKind = {
  laboratory: '检验申请',
  examination: '功能检查申请',
  imaging: '放射检查申请',
  pathology: '病理申请',
} as const

export class CoronaryHandoff {
  readonly repository: HandoffRepository
  constructor(
    db: ClinMeshDatabase,
    readonly identity: IdentityPort,
    readonly visits: SyntheticCaseVisitService,
    readonly outpatient: OutpatientPort,
    readonly billing: BillingPort | undefined,
    readonly diagnostics: DiagnosticsPort | undefined,
    readonly active: (scope: Handoff) => boolean,
    readonly patientChannel?: PatientChannelPort | undefined,
    readonly clinicalProposal?: ClinicalProposalPort | undefined,
    readonly imagingPreparation?: ImagingPreparationService | undefined,
    readonly dispatchPending?: (() => Promise<void>) | undefined,
  ) { this.repository = new HandoffRepository(db) }

  inspectCaseRunState(actor: ActorContext, outpatientCaseId: string | null): {
    readonly reportedCount: number
    readonly pendingItems: CoronaryPendingItem[]
  } {
    if (!outpatientCaseId) return { reportedCount: 0, pendingItems: [] }
    const pendingItems: CoronaryPendingItem[] = []
    const seen = new Set<string>()
    const addPending = (item: CoronaryPendingItem) => {
      const key = `${item.kind}:${item.title}`
      if (seen.has(key)) return
      seen.add(key)
      pendingItems.push(item)
    }

    const outpatientSummary = this.outpatient.readCasePendingSummary?.(actor, outpatientCaseId)
    const signedDocCount = outpatientSummary?.signedDocumentCount ?? 0
    const nextDocVersion = signedDocCount + 1
    if (outpatientSummary?.hasPendingDocumentDraft) {
      addPending({
        kind: 'clinical-document',
        title: `门诊病历第 ${nextDocVersion} 版`,
        statusLabel: '未签署',
      })
    }
    if (outpatientSummary?.hasPendingDiagnosisDraft) {
      addPending({
        kind: 'diagnosis',
        title: '门诊诊断',
        statusLabel: '未签署',
      })
    }
    if (outpatientSummary?.hasPendingMedicationDraft) {
      addPending({
        kind: 'prescription',
        title: '门诊处方',
        statusLabel: '未签发',
      })
    }

    const openChangesets = this.clinicalProposal?.listOpenDraftGroups?.(
      { workspaceId: actor.workspaceId, epoch: actor.epoch },
      'outpatient',
      outpatientCaseId,
    ) ?? []
    for (const group of openChangesets) {
      if (group.groupKind === 'clinical-note') {
        addPending({
          kind: 'clinical-document',
          title: `门诊病历第 ${nextDocVersion} 版`,
          statusLabel: '未签署',
        })
      } else if (group.groupKind === 'diagnosis-set') {
        addPending({
          kind: 'diagnosis',
          title: '门诊诊断',
          statusLabel: '未签署',
        })
      } else if (group.groupKind === 'prescription-sheet' || group.groupKind === 'medication-conclusion') {
        addPending({
          kind: 'prescription',
          title: '门诊处方',
          statusLabel: '未签发',
        })
      } else if (group.groupKind === 'investigation-batch') {
        const label = group.investigationKind
          ? investigationDraftLabelByKind[group.investigationKind]
          : '检查申请'
        addPending({
          kind: 'investigation-draft',
          title: label,
          statusLabel: '未签发',
        })
      }
    }

    const pendingDraftTarget = this.diagnostics?.pendingInvestigationDraftTarget?.(actor, outpatientCaseId)
    if (pendingDraftTarget) {
      addPending({
        kind: 'investigation-draft',
        title: investigationDraftLabelByKind[pendingDraftTarget],
        statusLabel: '未签发',
      })
    }

    const billingCharges = this.billing
      ? this.billing.billingCase({
          context: this.#cashier(actor, outpatientCaseId),
          caseId: outpatientCaseId,
          page: 1,
          pageSize: 100,
        }).charges
      : []
    const chargeByRequestId = new Map(
      billingCharges
        .filter(charge => typeof charge.requestId === 'string' && charge.requestId.length > 0)
        .map(charge => [charge.requestId!, charge]),
    )

    const requests = this.diagnostics?.listCaseRequestSummaries?.(actor, outpatientCaseId) ?? []
    let reportedCount = 0
    const listedRequestIds = new Set<string>()
    for (const request of requests) {
      if (request.status === 'reported' || request.status === 'acknowledged') {
        reportedCount += 1
        continue
      }
      if (request.status === 'cancelled') continue
      listedRequestIds.add(request.requestId)
      let statusLabel: string
      if (request.status === 'generation-failed') {
        statusLabel = '报告生成失败'
      } else if (request.status === 'accepted' || request.status === 'in-progress') {
        statusLabel = request.kind === 'laboratory' ? '检验中' : '检查中'
      } else {
        const charge = chargeByRequestId.get(request.requestId)
        statusLabel = charge && ['billable', 'pending', 'processing', 'ambiguous'].includes(charge.status)
          ? '待缴费'
          : '已开单'
      }
      addPending({
        kind: 'investigation',
        title: request.title,
        statusLabel,
      })
    }

    for (const charge of billingCharges) {
      if (!['ambiguous', 'pending', 'processing'].includes(charge.status)) continue
      if (charge.requestId && listedRequestIds.has(charge.requestId)) continue
      addPending({
        kind: 'payment',
        title: charge.descriptionZh || '门诊收费项目',
        statusLabel: charge.status === 'ambiguous' ? '支付待核对' : '支付处理中',
      })
    }


    return { reportedCount, pendingItems }
  }

  #buildRunSummary(actor: ActorContext, row: ActorHandoffRunRow, includePending: boolean): CoronaryActiveRun {
    const golden = coronaryGoldenCases(row.visitDate ?? '2026-08-24')[row.selection.draftId].authoredCase
    const patientName = golden.patient.name
    const caseTitle = golden.title.replace(/伴外院资料$/, '')
    const visit = row.outpatientCaseId
      ? this.outpatient.resolveOutpatientSubjectSummary?.(actor, row.outpatientCaseId)
      : undefined
    let encounterStatus: CoronaryActiveRun['encounterStatus']
    if (!row.outpatientCaseId || !visit) {
      encounterStatus = 'not-registered'
    } else if (visit.status === 'completed' || visit.encounterStatus === 'completed') {
      encounterStatus = 'completed'
    } else if (visit.status === 'awaiting-triage') {
      encounterStatus = 'awaiting-triage'
    } else if (visit.status === 'awaiting-doctor') {
      encounterStatus = 'awaiting-doctor'
    } else {
      encounterStatus = 'in-progress'
    }
    const { reportedCount, pendingItems } = includePending && encounterStatus !== 'completed'
      ? this.inspectCaseRunState(actor, row.outpatientCaseId)
      : {
          reportedCount: row.outpatientCaseId
            ? (this.diagnostics?.listCaseRequestSummaries?.(actor, row.outpatientCaseId) ?? [])
                .filter(item => item.status === 'reported' || item.status === 'acknowledged').length
            : 0,
          pendingItems: [],
        }
    return coronaryActiveRunSchema.parse({
      draftId: row.selection.draftId,
      caseId: row.caseId,
      patientName,
      caseTitle,
      selection: row.selection,
      stage: row.stage,
      startedAt: row.startedAt,
      encounterStatus,
      reportedCount,
      outpatientCaseId: row.outpatientCaseId,
      registrationId: row.registrationId,
      encounterId: row.encounterId,
      pendingItems,
    })
  }

  listActiveRuns(actor: ActorContext): CoronaryActiveRun[] {
    const runs: CoronaryActiveRun[] = []
    for (const row of this.repository.listByActor(actor, 'active')) {
      const summary = this.#buildRunSummary(actor, row, true)
      if (summary.encounterStatus === 'completed') continue
      runs.push(summary)
    }
    return runs
  }

  listArchivedRuns(actor: ActorContext): CoronaryActiveRun[] {
    return this.repository.listByActor(actor, 'archived')
      .map(row => this.#buildRunSummary(actor, row, false))
  }

  #inspectExistingActiveRuns(
    actor: ActorContext,
    draftId: CoronarySelection['draftId'],
    excludeCaseId?: string,
    markCompletedFinished = false,
  ): Array<{ row: ActorHandoffRunRow; summary: CoronaryActiveRun }> {
    const existingRows = this.repository.listByActor(actor, 'active', draftId)
      .filter(row => excludeCaseId === undefined || row.caseId !== excludeCaseId)
    const activeExisting: Array<{ row: ActorHandoffRunRow; summary: CoronaryActiveRun }> = []
    for (const row of existingRows) {
      const summary = this.#buildRunSummary(actor, row, true)
      if (summary.encounterStatus === 'completed') {
        if (markCompletedFinished) this.repository.setStage(actor, row.caseId, 'finished')
        continue
      }
      activeExisting.push({ row, summary })
    }
    return activeExisting
  }

  #assertActiveRunsCanProceed(
    activeExisting: ReadonlyArray<{ row: ActorHandoffRunRow; summary: CoronaryActiveRun }>,
    options?: { readonly restart?: boolean | undefined; readonly confirmPending?: boolean | undefined },
  ): void {
    if (activeExisting.length === 0) return
    const primary = activeExisting[0]!
    if (activeExisting.length > 1 || options?.restart !== true) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_ALREADY_ACTIVE',
        '该病例已有进行中的体验，请选择继续上次或重新开始',
        409,
        { activeRun: primary.summary },
      )
    }
    const pendingItems = activeExisting.flatMap(entry => entry.summary.pendingItems)
    if (pendingItems.length > 0 && options?.confirmPending !== true) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_RESTART_CONFIRMATION_REQUIRED',
        '这次体验还有未完成事项，请确认后再重新开始',
        409,
        { activeRun: primary.summary, pendingItems },
      )
    }
  }

  assertNoUnconfirmedActiveConflict(
    actor: ActorContext,
    selection: CoronarySelection,
    options?: { readonly restart?: boolean | undefined; readonly confirmPending?: boolean | undefined },
  ): void {
    const activeExisting = this.#inspectExistingActiveRuns(actor, selection.draftId)
    this.#assertActiveRunsCanProceed(activeExisting, options)
  }

  #resolveChestCt3dActors(actor: ActorContext): {
    readonly adminActor: ActorContext
    readonly doctorActor: ActorContext
  } {
    if (!this.diagnostics || !this.billing || !this.imagingPreparation) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_IMAGING_UNAVAILABLE',
        '当前工作区未启用完整的门诊、放射或收费模块，无法启动三维影像演示病例',
        409,
      )
    }
    const scope = {
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      scenarioRunId: actor.scenarioRunId,
    }
    const adminActor = actor.roleCode === 'administrator'
      ? actor
      : this.identity.resolveSeededRoleActor?.(scope, 'administrator')
    const doctorActor = actor.roleCode === 'outpatient-doctor'
      ? actor
      : this.identity.resolveSeededRoleActor?.(scope, 'outpatient-doctor')
    if (adminActor === undefined || doctorActor === undefined) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_IMAGING_UNAVAILABLE',
        '当前工作区缺少管理员或门诊医生演练岗位，无法启动三维影像演示病例',
        409,
      )
    }
    return { adminActor, doctorActor }
  }

  #resolveChestCt3dPrimaryDiagnosis(doctorActor: ActorContext) {
    const diagnoses = this.outpatient.clinicalCatalog(doctorActor).diagnoses
    const primary = diagnoses.find(item => item.id === 'diagnosis-cough')
      ?? diagnoses.find(item => item.code === 'R05')
    if (primary === undefined) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_CATALOG_CONFLICT',
        '当前门诊诊断目录缺少主诊断 R05（咳嗽），无法完成三维影像病例准备',
        409,
      )
    }
    return primary
  }

  async preflightChestCt3d(actor: ActorContext, compiledCase: CompiledAuthoredCase): Promise<void> {
    const { doctorActor } = this.#resolveChestCt3dActors(actor)
    this.#resolveChestCt3dPrimaryDiagnosis(doctorActor)
    const installed = await this.imagingPreparation!.isChestCtAssetInstalledForCase({
      birthDate: compiledCase.definition.patient.birthDate,
      gender: compiledCase.definition.patient.gender,
      historyResources: compiledCase.goldenCase.externalHistory.visibleResources.map(item => ({
        resource: item.resource,
        sourceReference: item.sourceReference,
      })),
      indexEncounterReference: compiledCase.goldenCase.caseTruth.indexEncounterReference,
      indexResources: compiledCase.goldenCase.caseTruth.hiddenResources.map(item => ({
        resource: item.resource,
        sourceReference: item.sourceReference,
      })),
      sourceHash: compiledCase.source.hash,
    })
    if (!installed) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED',
        '本地尚未安装胸部 CT 影像素材，请先运行 pnpm imaging:sync 安装后再启动三维影像演示病例',
        409,
      )
    }
  }

  isChestCt3dSetupComplete(actor: ActorContext, outpatientCaseId: string): boolean {
    if (!this.diagnostics || !this.billing || !this.imagingPreparation) return false
    const { doctorActor } = this.#resolveChestCt3dActors(actor)
    const imagingState = this.diagnostics.imagingState(doctorActor, outpatientCaseId)
    return imagingState.requests.some(
      item =>
        item.service.examCode === 'chest-ct-plain'
        && (item.status === 'reported' || item.status === 'acknowledged')
        && item.report?.studyId !== undefined,
    )
  }

  findIncompleteChestCt3dActiveRun(actor: ActorContext): ActorHandoffRunRow | undefined {
    const activeExisting = this.#inspectExistingActiveRuns(actor, 'chest-ct-3d')
    if (activeExisting.length !== 1) return undefined
    const primary = activeExisting[0]!.row
    if (!primary.outpatientCaseId || !primary.encounterId) return undefined
    return this.isChestCt3dSetupComplete(actor, primary.outpatientCaseId) ? undefined : primary
  }

  async completeChestCt3dDemoSetup(input: {
    readonly actor: ActorContext
    readonly syntheticCaseId: string
    readonly outpatientCaseId: string
    readonly encounterId: string
  }): Promise<void> {
    const { actor, syntheticCaseId, outpatientCaseId, encounterId } = input
    const { adminActor, doctorActor } = this.#resolveChestCt3dActors(actor)
    const diagnostics = this.diagnostics!
    const billing = this.billing!
    const imagingPreparation = this.imagingPreparation!

    // Fast-path idempotent check: if the promised chest CT report is already published, skip all writes.
    if (this.isChestCt3dSetupComplete(actor, outpatientCaseId)) {
      return
    }

    diagnostics.ensureBaselineServices?.()

    // 1. 绑定本病例对应的胸部 CT 平扫（与胸片）影像素材
    const currentPrep = imagingPreparation.getCasePreparation(adminActor, syntheticCaseId)
    if (!currentPrep.bindings.some(binding => binding.examCode === 'chest-ct-plain')) {
      await imagingPreparation.prepareBatch({
        caseIds: [syntheticCaseId],
        context: adminActor,
        idempotencyKey: `chest-ct-3d-img-prep-${syntheticCaseId}`,
      })
    }
    const verifiedPrep = imagingPreparation.getCasePreparation(adminActor, syntheticCaseId)
    if (!verifiedPrep.bindings.some(binding => binding.examCode === 'chest-ct-plain')) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED',
        '本地尚未安装胸部 CT 影像素材，请先运行 pnpm imaging:sync 安装后再启动三维影像演示病例',
        409,
      )
    }

    // 2. 门诊医生接诊（归属发起医生；管理员发起时归属演示门诊医生）
    let detail = this.outpatient.doctorCaseDetail(doctorActor, outpatientCaseId)
    if (detail.status === 'awaiting-doctor') {
      this.outpatient.startFirstVisit({
        context: doctorActor,
        encounterId,
        expectedVersions: {
          [`Encounter/${encounterId}`]: detail.encounter.versionId,
          [`Task/${detail.taskId}`]: detail.taskVersion,
        },
        idempotencyKey: `chest-ct-3d-start-${syntheticCaseId}`,
      })
      detail = this.outpatient.doctorCaseDetail(doctorActor, outpatientCaseId)
    }

    // 3. 签署首版临床中性结构化病历（零隐藏诊断泄漏）
    if ((detail.clinicalDocument?.signed.length ?? 0) === 0) {
      const encVer = detail.encounter.versionId
      const expectedVersions = { [`Encounter/${encounterId}`]: encVer }
      const existingDocDraftVersion = detail.clinicalDocument?.draft?.version ?? 0
      const docDraftVersion = existingDocDraftVersion > 0
        ? existingDocDraftVersion
        : this.outpatient.saveClinicalDocumentDraft({
            bypassChangesetOwnershipGuard: true,
            context: doctorActor,
            document: CHEST_CT_3D_INITIAL_DOCUMENT,
            encounterId,
            expectedDraftVersion: existingDocDraftVersion,
            expectedVersions,
            idempotencyKey: `chest-ct-3d-doc-draft-${syntheticCaseId}-e${encVer}-v${existingDocDraftVersion}`,
          }).data.draftVersion
      const preview = this.outpatient.previewStructuredClinicalDocumentSign({
        context: doctorActor,
        encounterId,
        expectedDraftVersion: docDraftVersion,
        expectedVersions,
        idempotencyKey: `chest-ct-3d-doc-preview-${syntheticCaseId}-e${encVer}-v${docDraftVersion}`,
      }).data
      this.outpatient.signStructuredClinicalDocument({
        commitToken: preview.commitToken,
        context: doctorActor,
        encounterId,
        expectedVersions,
        idempotencyKey: `chest-ct-3d-doc-sign-${syntheticCaseId}-e${encVer}-v${docDraftVersion}`,
        previewId: preview.previewId,
      })
      detail = this.outpatient.doctorCaseDetail(doctorActor, outpatientCaseId)
    }

    // 4. 确认中性症状主诊断（R05 咳嗽）
    if (detail.diagnosis?.confirmation === undefined) {
      const primary = this.#resolveChestCt3dPrimaryDiagnosis(doctorActor)
      const encVer = detail.encounter.versionId
      const expectedVersions = { [`Encounter/${encounterId}`]: encVer }
      const existingDiagDraftVersion = detail.diagnosis?.draftVersion ?? 0
      const diagDraftVersion = this.outpatient.saveDiagnosisDraft({
        bypassChangesetOwnershipGuard: true,
        context: doctorActor,
        encounterId,
        entries: [{ catalogItemId: primary.id, role: 'primary' }],
        expectedDraftVersion: existingDiagDraftVersion,
        expectedVersions,
        idempotencyKey: `chest-ct-3d-diag-draft-${syntheticCaseId}-e${encVer}-v${existingDiagDraftVersion}`,
      }).data.draftVersion
      this.outpatient.confirmDiagnosis({
        context: doctorActor,
        encounterId,
        expectedDraftVersion: diagDraftVersion,
        expectedVersions,
        idempotencyKey: `chest-ct-3d-diag-confirm-${syntheticCaseId}-e${encVer}-v${diagDraftVersion}`,
      })
      detail = this.outpatient.doctorCaseDetail(doctorActor, outpatientCaseId)
    }

    // 5. 开立胸部 CT 平扫（imaging-chest-ct-plain）
    let imagingState = diagnostics.imagingState(doctorActor, outpatientCaseId)
    let ctRequest = imagingState.requests.find(
      item => item.service.examCode === 'chest-ct-plain' && item.status !== 'cancelled',
    )
    if (ctRequest === undefined) {
      const encVer = detail.encounter.versionId
      const expectedVersions = { [`Encounter/${encounterId}`]: encVer }
      const existingImgDraftVersion = imagingState.draftVersion
      const hasMatchingDraft = imagingState.draft?.service.id === 'imaging-chest-ct-plain' && existingImgDraftVersion > 0
      const imgDraftVersion = hasMatchingDraft
        ? existingImgDraftVersion
        : diagnostics.saveImagingDraft({
            bypassChangesetOwnershipGuard: true,
            context: doctorActor,
            encounterId,
            expectedDraftVersion: existingImgDraftVersion,
            expectedVersions,
            idempotencyKey: `chest-ct-3d-img-draft-${syntheticCaseId}-e${encVer}-v${existingImgDraftVersion}`,
            indication: '持续刺激性干咳三周伴偶发痰中带血丝，排查肺部病变',
            serviceId: 'imaging-chest-ct-plain',
          }).data.draftVersion
      ctRequest = (await diagnostics.issueImagingRequest({
        context: doctorActor,
        encounterId,
        expectedDraftVersion: imgDraftVersion,
        expectedVersions,
        idempotencyKey: `chest-ct-3d-img-issue-${syntheticCaseId}-e${encVer}-v${imgDraftVersion}`,
      })).data.request
    }

    // 6. 自动完成门诊放射预付费放行
    if (ctRequest.status === 'issued') {
      const cashier = this.#cashier(actor, outpatientCaseId)
      const bill = billing.billingCase({
        context: cashier,
        caseId: outpatientCaseId,
        page: 1,
        pageSize: 100,
      })
      const charge = bill.charges.find(item => item.requestId === ctRequest!.id)
      if (charge !== undefined && charge.status === 'billable' && charge.category === 'imaging') {
        const payExpectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
        const preview = billing.previewPayment({
          context: cashier,
          caseId: outpatientCaseId,
          category: charge.category,
          chargeItemId: charge.chargeItemId,
          expectedVersions: payExpectedVersions,
          idempotencyKey: `chest-ct-3d-pay-preview-${charge.chargeItemId}-v${charge.chargeVersion}`,
          simulatorRule: 'success',
        }).data
        billing.confirmPayment({
          commitToken: preview.commitToken,
          context: cashier,
          expectedVersions: payExpectedVersions,
          idempotencyKey: `chest-ct-3d-pay-confirm-${charge.chargeItemId}-v${charge.chargeVersion}`,
          previewId: preview.previewId,
        })
      }
    }

    // 7. 若上次报告生成失败已持久化为 generation-failed，先经 retryImagingRequest 重新入队后再派发 outbox
    if (ctRequest.status === 'generation-failed') {
      ctRequest = diagnostics.retryImagingRequest({
        context: doctorActor,
        expectedRequestVersion: ctRequest.version,
        expectedVersions: { [`Task/${ctRequest.taskId}`]: ctRequest.taskVersion },
        idempotencyKey: `chest-ct-3d-img-retry-${ctRequest.id}-v${ctRequest.version}`,
        requestId: ctRequest.id,
      }).data.request
    }

    await this.dispatchPending?.()
    imagingState = diagnostics.imagingState(doctorActor, outpatientCaseId)
    ctRequest = imagingState.requests.find(
      item => item.service.examCode === 'chest-ct-plain' && item.status !== 'cancelled',
    )
    if (
      ctRequest === undefined
      || ctRequest.status === 'generation-failed'
      || (ctRequest.status !== 'reported' && ctRequest.status !== 'acknowledged')
      || !ctRequest.report?.studyId
    ) {
      throw new AuthoredCasePackError(
        'GOLDEN_CASE_IMAGING_REPORT_FAILED',
        '胸部 CT 平扫报告生成失败，请核对本地影像素材安装状态（pnpm imaging:check）',
        409,
      )
    }
  }

  select(
    actor: ActorContext,
    current: SyntheticCaseInstance,
    selection: CoronarySelection,
    options?: { readonly restart?: boolean | undefined; readonly confirmPending?: boolean | undefined },
  ): { previsitEntryPath?: string } | undefined {
    const { workspaceId, epoch, scenarioRunId } = actor
    const { caseId, activeBriefRevision } = current
    const activeExisting = this.#inspectExistingActiveRuns(actor, selection.draftId, caseId, true)
    this.#assertActiveRunsCanProceed(activeExisting, options)
    // Archive only this actor's existing active run(s) for the same draftId; never touch other cases or other actors.
    for (const entry of activeExisting) {
      this.repository.setStage(actor, entry.row.caseId, 'ended')
    }

    const instantCt = isChestCt3dGoldenCase(selection.draftId)
    const normalizedSelection: CoronarySelection = instantCt
      ? { ...selection, previsitMode: 'human', participation: 'human', handoff: selection.handoff ?? 'automatic' }
      : selection

    if (!this.repository.insert(actor, caseId, normalizedSelection)) return undefined
    if (normalizedSelection.handoff !== 'automatic' || !activeBriefRevision) return undefined
    const previsitMode = instantCt ? 'human' : (normalizedSelection.previsitMode ?? normalizedSelection.participation)
    const scope = { workspaceId, epoch, scenarioRunId }
    const context = this.identity.resolveSystemActor({
      ...scope, actorId: 'system:simulation-registrar', operation: 'synthetic-case.start-outpatient-visit',
      resource: 'synthetic-case', systemScope: { requestId: caseId },
    })
    const choices = this.outpatient.registrationCatalog(context)
    const departmentId = instantCt
      ? (choices.departments.find(item => item.id === 'department-general-medicine')?.id ?? choices.departments[0]!.id)
      : (choices.departments.find(item => item.id === 'department-cardiology' || item.nameZh === '心血管内科')?.id
        ?? choices.departments[0]!.id)
    const locationId = instantCt
      ? (choices.locations.find(item => item.id === 'location-outpatient')?.id ?? choices.locations[0]!.id)
      : (choices.locations.find(item => item.id === 'location-outpatient-cardiology-302')?.id
        ?? choices.locations[0]!.id)
    const visitTypeId = instantCt
      ? (choices.visitTypes.find(item => item.id === 'visit-general')?.id ?? choices.visitTypes[0]!.id)
      : 'visit-specialist-cad'
    const visit = this.visits.start({
      context, caseId, idempotencyKey: 'register-' + caseId, previsitMode,
      request: {
        activeBriefRevision, expectedCaseRevision: current.revision,
        departmentId, locationId,
        visitDate: choices.virtualDate, visitTypeId,
      },
    }).data
    const triageChiefComplaint = instantCt
      ? '持续刺激性干咳三周伴偶发痰中带血丝'
      : selection.draftId === 'chest-b'
        ? '间断活动后胸闷两周'
        : '快走或上坡时胸闷三周'
    this.outpatient.recordTriage({
      context: this.identity.resolveSystemActor({
        ...scope, actorId: 'system:simulation-triage', operation: 'encounter.record-triage',
        resource: 'encounter', systemScope: { requestId: visit.encounterId },
      }),
      encounterId: visit.encounterId, idempotencyKey: 'triage-' + caseId,
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
      triage: {
        acuityCode: 'level-3',
        bloodPressure: instantCt ? { diastolicMmHg: 84, systolicMmHg: 138 } : { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: triageChiefComplaint,
        oxygenSaturationPct: 98,
        pulseBpm: instantCt ? 78 : 76,
        respirationBpm: 18,
        temperatureC: instantCt ? 36.6 : 36.7,
      },
    })
    this.repository.setStage(actor, caseId, 'doctor')
    if (!instantCt && previsitMode === 'human' && this.patientChannel && (actor.actorKind ?? 'human') === 'human') {
      try {
        const issued = this.patientChannel.issue(
          actor,
          { scopeKind: 'previsit', scopeId: visit.registrationId },
          'coronary-previsit-entry-' + caseId,
        )
        if (issued.entryPath) {
          return { previsitEntryPath: issued.entryPath }
        }
      } catch {
        // Actors without direct patient-channel issuance rights (e.g. administrator) omit previsitEntryPath.
      }
    }
    return undefined
  }

  canEnd(actor: ActorContext, caseId: string) {
    const visit = this.outpatient.resolveOutpatientSubjectSummary?.(actor, caseId)
    return !!visit && visit.status !== 'completed' && visit.encounterStatus !== 'completed' && !this.#pending(actor, caseId)
  }

  hasPendingTasks(actor: ActorContext) {
    return this.repository.terminalVisits(actor).some(caseId => this.#pending(actor, caseId))
  }

  #pending(actor: ActorContext, caseId: string) {
    if (!this.diagnostics || !this.billing) return true
    if (this.diagnostics.queueRequests(actor, [caseId])
      .some(r => !['reported', 'acknowledged', 'cancelled'].includes(r.status))) return true
    const context = this.#cashier(actor, caseId)
    const bill = this.billing.billingCase({ context, caseId, page: 1, pageSize: 1 })
    return bill.charges.some(charge => ['ambiguous', 'pending', 'processing'].includes(charge.status))
  }

  #cashier({ workspaceId, epoch, scenarioRunId }: Pick<Handoff, 'workspaceId' | 'epoch' | 'scenarioRunId'>, caseId: string) {
    return this.identity.resolveSystemActor({
      workspaceId, epoch, scenarioRunId, actorId: 'system:simulation-cashier', operation: 'simulation.investigation-payment.preview',
      resource: 'charge', systemScope: { subjectKind: 'outpatient', subjectId: caseId },
    })
  }

  advance() {
    for (const run of this.repository.pending()) {
      if (!this.active(run)) continue
      let stage: Handoff['stage']
      try {
        stage = this.#next(run)
      } catch {
        stage = 'blocked'
      }
      if (run.stage !== stage) this.repository.update(run, stage)
    }
  }

  #next(run: Handoff): Handoff['stage'] {
    const { caseId, encounterId, patientId } = run
    const visit = this.outpatient.resolveOutpatientSubjectSummary?.(run, caseId)
    if (!visit || visit.encounterId !== encounterId || visit.patientId !== patientId) return 'blocked'
    if (visit.status === 'completed' || visit.encounterStatus === 'completed') return 'finished'
    if (visit.status === 'awaiting-triage') return 'triage'
    if (visit.status === 'awaiting-doctor') return 'doctor'
    if (!this.billing || !this.diagnostics) return 'blocked'
    const context = this.#cashier(run, caseId)
    const requests = this.diagnostics.queueRequests(context, [caseId])
    if (requests.some(r => r.status === 'generation-failed')) return 'blocked'
    if (!requests.some(r => r.status === 'issued')) {
      return requests.some(r => r.status === 'accepted' || r.status === 'in-progress') ? 'diagnostics' : 'doctor'
    }
    const bill = this.billing.billingCase({ context, caseId, page: 1, pageSize: 100 })
    if (bill.encounterId !== encounterId || bill.patient.id !== patientId) return 'blocked'
    const charges = bill.charges.filter(c => c.requestId && requests.some(r => r.requestId === c.requestId && r.status === 'issued'))
    if (charges.some(c => c.status === 'ambiguous')) return 'unknown'
    if (charges.some(c => c.status === 'declined')) return 'declined'
    const charge = charges.find(c => c.status === 'billable')
    if (!charge) return 'diagnostics'
    if (run.mode === 'manual') return 'payment'
    if (run.stage === 'blocked' || run.stage === 'declined' || run.stage === 'unknown') return run.stage
    if (run.stage !== 'payment') return 'payment'
    const { chargeItemId, category } = charge
    if (category === 'registration' || category === 'medication') return 'blocked'
    const expectedVersions = { [`ChargeItem/${chargeItemId}`]: String(charge.chargeVersion) }
    const preview = this.billing.previewPayment({
      context, caseId, category, chargeItemId, expectedVersions,
      simulatorRule: 'success', idempotencyKey: 'simulation-preview-' + chargeItemId,
    }).data
    const result = this.billing.confirmPayment({
      context, expectedVersions, previewId: preview.previewId, commitToken: preview.commitToken,
      idempotencyKey: 'simulation-confirm-' + chargeItemId,
    }).data
    return result.outcome === 'ambiguous' ? 'unknown' : result.outcome === 'declined' ? 'declined' : 'diagnostics'
  }
}
