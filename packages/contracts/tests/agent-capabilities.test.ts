import { describe, expect, it } from 'vitest'
import * as agentCapabilities from '@clinmesh/contracts/agent-capabilities'
import {
  AGENT_ACTIVITY_EVENT_CATALOG,
  AGENT_HARD_BLACKLIST_RULES,
  agentCapabilitiesManifestSchema,
  buildRoleAgentCapabilitiesManifest,
  classifyHisOperationPermission,
  isBuiltinAssistantAllowedOperation,
  isBuiltinAssistantFixedRuleOperation,
  isHardBlacklistedHisOperation,
  isHisOperationCallableFromCodeExecution,
  listBuiltinAssistantDelegatedOperations,
  requiresClinicianConfirmation,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import { roleCodeSchema } from '@clinmesh/contracts/his'
import {
  HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS,
  getHisOperation,
  hisOperationCatalog,
} from '@clinmesh/contracts/his-operations'
import { clinicalDocumentOperationIds } from '../src/his-operations-runtime.ts'

/**
 * Explicit allowlist of non-draft / non-preview `risk: 'write'` operations that may run
 * autonomously without clinician Park+Signal confirmation.
 * Every new non-draft write operation added to `hisOperationCatalog` MUST either be marked
 * `risk: 'high-risk-write'` or explicitly categorized here with clinical rationale.
 */
const AUTONOMOUS_NON_DRAFT_WRITE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  consultationAndPreviewCancel: [
    ['encounter', 'clinical-document', 'sign', 'cancel'].join('.'),
    'encounter.consultation.ask',
    'encounter.consultation.reply.retry',
  ],
  investigationRetries: [
    'examination-request.retry',
    'imaging-request.retry',
    'inpatient.investigation.retry',
    'laboratory-request.retry-generation',
    'pathology-request.retry',
  ],
  syntheticCaseStarts: [
    'registration.synthetic-case.start',
    'registration.synthetic-case.start-inpatient',
  ],
  drgPlanningAndReviewWorkflow: [
    'inpatient.drg.record-checks.explain',
    'inpatient.drg.reservation.create',
    'inpatient.drg.reservation.release',
    'inpatient.drg.reservation.replace-batch',
    'inpatient.drg.review.handoff',
    'inpatient.drg.review.todo.act',
    'inpatient.material-estimate.cancel',
    'inpatient.material-estimate.request',
  ],
  idempotentSimulationPreparation: [
    'admin.authored-case-pack.prepare',
    'admin.inpatient-monitoring-demo.prepare',
    'admin.pci-case.prepare',
    'inpatient.pci-data.prepare',
  ],
  // 内核入站可靠性幂等恢复命令（仅限管理员或白名单系统主体，不含丢弃高危写）。
  inboundReliabilityRecovery: [
    'inbound.backfill.trigger',
    'inbound.dead-letter.retry',
  ],
}

const KNOWN_NON_CATALOG_AGENT_TOOLS = new Set([
  'propose_clinician_preference',
  'codemode',
  'list_agent_capabilities',
  'macro_clinical_briefing',
  'macro_outpatient_write_preflight',
  'macro_safety_completion_audit',
  'macro_search_clinical_catalog',
  'read_clinical_playbook',
  'read_imaging_reports',
  'read_lab_results',
  'read_medication_orders',
  'read_visible_case_summary',
  'read_vital_trends',
  'tool_search',
  'ui_act_workspace',
  'ui_navigate_workspace',
  'ui_read_workspace',
  'ui_stage_form_draft',
  'ui_undo_agent_edits',
])

describe('Agent capabilities & Clinical Risk Tier single source of truth', () => {
  it('uses hisOperationCatalog risk === high-risk-write as the sole confirmation source without EXTRA_CONFIRMATION_OPERATION_IDS bypass', () => {
    expect('EXTRA_CONFIRMATION_OPERATION_IDS' in agentCapabilities).toBe(false)

    for (const op of hisOperationCatalog) {
      expect(requiresClinicianConfirmation(op), op.id).toBe(op.risk === 'high-risk-write')
      const expectedTier = isHardBlacklistedHisOperation(op)
        ? 'deny'
        : op.risk === 'high-risk-write'
          ? 'confirm'
          : 'allow'
      expect(classifyHisOperationPermission(op), op.id).toBe(expectedTier)
    }
    expect(AGENT_HARD_BLACKLIST_RULES.some(rule => rule.id === 'deny.human-only-governance')).toBe(true)
  })

  it('contains zero ghost operation IDs or ghost tool names across manifests and event catalogs', () => {
    const validOperationIds = new Set(hisOperationCatalog.map(op => op.id))
    const validCatalogToolNames = new Set(hisOperationCatalog.map(op => toAgentHisToolName(op.id)))

    for (const roleCode of roleCodeSchema.options) {
      const manifest = buildRoleAgentCapabilitiesManifest(roleCode)
      for (const item of [...manifest.confirmationOperations, ...manifest.sampleDefaultAllowedOperations]) {
        expect(validOperationIds.has(item.operationId), `${roleCode}: ${item.operationId}`).toBe(true)
        expect(item.toolName).toBe(toAgentHisToolName(item.operationId))
        expect(item.permission).toBe(item.risk === 'high-risk-write' ? 'confirm' : 'allow')
      }
      expect(manifest.counts.confirmationGatedOperations).toBe(manifest.confirmationOperations.length)
      expect(manifest.counts.defaultAllowedOperations + manifest.counts.confirmationGatedOperations)
        .toBe(manifest.counts.totalRoleOperations)
    }

    for (const event of AGENT_ACTIVITY_EVENT_CATALOG) {
      for (const toolName of event.tools) {
        const exists = validCatalogToolNames.has(toolName) || KNOWN_NON_CATALOG_AGENT_TOOLS.has(toolName)
        expect(exists, `ghost tool in event ${event.id}: ${toolName}`).toBe(true)
      }
    }
  })

  it('gates all irreversible inpatient, triage, and admin clinical/financial commits behind confirm (high-risk-write)', () => {
    const requiredHighRiskIds = [
      // Inpatient orders
      'inpatient.order.issue',
      'inpatient.order.verify',
      'inpatient.order.request-stop',
      'inpatient.order.verify-stop',
      // Inpatient dispensing, administration & execution
      'inpatient.execution.dispense',
      'inpatient.execution.administer',
      'inpatient.execution.complete',
      'inpatient.execution.request-prn',
      // Inpatient surgery & high-value consumables
      'inpatient.surgery.request',
      'inpatient.surgery.check-preop',
      'inpatient.surgery.confirm-consent',
      'inpatient.surgery.cancel',
      'inpatient.surgery.start',
      'inpatient.surgery.record-material',
      'inpatient.surgery.record-medication',
      'inpatient.surgery.correct-material',
      'inpatient.surgery.supplement-material',
      'inpatient.surgery.complete',
      'inpatient.surgery.execute',
      'inpatient.surgery.convert-to-pci',
      'inpatient.surgery.finalize-standby',
      'inpatient.pci-selection.confirm',
      'inpatient.material-estimate.confirm',
      // Medical records, finance, DRG payer, investigations, transfers, admission/beds, discharge, triage & admin publish
      'inpatient.charge.reverse',
      'inpatient.record.submit',
      'inpatient.record.review',
      'inpatient.record.archive',
      'inpatient.drg.payer.review',
      'inpatient.investigation.issue',
      'inpatient.investigation.send',
      'inpatient.investigation.cancel',
      'inpatient.transfer.request',
      'inpatient.transfer.handover',
      'inpatient.transfer.receive',
      'inpatient.transfer.cancel',
      'inpatient.admission.register',
      'inpatient.admission.receive',
      'inpatient.admission.move-bed',
      'inpatient.admission.swap-bed',
      'inpatient.diagnosis.confirm',
      'inpatient.discharge.issue',
      'inpatient.discharge.depart',
      'inpatient.discharge.recall',
      'inpatient.discharge.clear',
      'inpatient.discharge.settle',
      'inpatient.referral.issue',
      'triage.record',
      'admin.laboratory-services.publish',
      'admin.disease-packs.disable',
      'admin.disease-packs.enable',
      'local-ingestion.batch.ingest',
      'identity-quarantine.confirm-merge',
      'doctor.case.clinical-prompts.dismiss',
      'inpatient.clinical-prompts.dismiss',
      // W0-3a upgraded clinical facts, report acknowledgements, and patient identity/registration
      'patient.create',
      'registration.create',
      'doctor.case.bedside-questionnaire.record',
      'encounter.risk-assessment.record',
      'inpatient.investigation.acknowledge',
      'inpatient.vital-signs.record',
      'inpatient.risk-assessment.record',
      'inpatient.bedside-questionnaire.record',
    ]

    for (const id of requiredHighRiskIds) {
      const op = getHisOperation(id)
      expect(op.risk, id).toBe('high-risk-write')
      expect(classifyHisOperationPermission(op), id).toBe('confirm')
    }

    // Human-only / no-agent-grant operations MUST be hard-blacklisted ('deny')
    // and completely excluded from built-in assistant manifests and external Grants (including sandbox evaluation).
    const humanOnlyBlacklistedHighRiskIds = [
      'evidence.document.archive', 'evidence.document.review',
      'longitudinal.closure.review',
      'longitudinal.action.edit', 'longitudinal.action.preview', 'longitudinal.action.apply',
      'admin.disease-packs.dev-reload',
      'doctor.patient.disease-pack-binding.confirm',
      'doctor.patient.disease-pack-binding.exit',
      'doctor.patient.disease-pack-binding.adopt',
      'doctor.patient.disease-pack-binding.disable',
      'doctor.case.disease-packs.toggle',
      'inpatient.disease-packs.toggle',
      'admin.disease-packs.install',
      'evidence.patient.clinical-fact-verification.record',
      'doctor.case.clinical-fact-verification.record',
      'inpatient.clinical-fact-verification.record',
      'agent-write-approval.update',
      'longitudinal.closure.issue-external',
      'care-team.transfer',
      'catalog.concept-mappings.approve',
      'catalog.concept-mappings.reject',
      'catalog.concept-mappings.deprecate',
      'clinical-changeset.directive.acknowledge',
      'evidence.finding-link.record',
      'evidence.finding-link.revoke',
      'admin.consultation-mode.set',
      'doctor.consultation.participate',
      'identity.patient-channel.entry.issue',
      'identity.staff-account.create',
      'inbound.dead-letter.discard',
    ] as const
    const humanOnlyBlacklistedWriteIds = [
      'voice.ambient-scribe.start', 'voice.ambient-scribe.pause', 'voice.ambient-scribe.resume',
      'voice.ambient-scribe.decline', 'voice.ambient-scribe.withdraw-decline', 'voice.ambient-scribe.end',
      'voice.ambient-scribe.exam-lane.toggle', 'voice.ambient-scribe.speaker',
      'voice.ambient-scribe.manual-segment',
      'doctor.case.ambient-trigger.pause', 'doctor.case.ambient-trigger.retry',
      'longitudinal.closure.claim-orphan',
      'longitudinal.closure.return-visit',
      'longitudinal.closure.abnormal-followup',
      'longitudinal.work-item.claim',
      'longitudinal.work-item.record-contact',
      'longitudinal.work-item.escalate',
      'longitudinal.work-item.resolve',
      'prescription.return',
      'inpatient.order.return',
      'inpatient.dispense.return',
      'admin.duty-roster.revoke',
      'admin.duty-roster.set',
      'admin.integration-assessment.confirm',
      'admin.model-usage.feature-quotas.update',
      'agent-action.approve',
      'agent-action.reject',
      'medical-spatial.study-session.create',
      'medical-spatial.study-research-handoff.create',
      'medical-spatial.study-ai-advisory.run',
    ] as const
    const humanOnlyBlacklistedReadIds = [
      'evidence.document.list',
      'voice.ambient-scribe.read',
      'admin.duty-roster.list',
      'admin.model-usage.feature-quotas.read',
      'agent-write-approval.read',
    ] as const
    const humanOrSystemNoAgentGrantWriteIds = [
      'evidence.external-report.ingest',
      'outpatient.case.direct-intake',
    ] as const
    const allHumanOnlyBlacklistedIds = [
      ...humanOnlyBlacklistedHighRiskIds,
      ...humanOnlyBlacklistedWriteIds,
      ...humanOnlyBlacklistedReadIds,
      ...humanOrSystemNoAgentGrantWriteIds,
    ] as const
    expect([...HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS].toSorted()).toEqual(
      [...allHumanOnlyBlacklistedIds].toSorted(),
    )
    const governanceBlacklistRule = AGENT_HARD_BLACKLIST_RULES.find(
      rule => rule.id === 'deny.human-only-governance',
    )
    expect(governanceBlacklistRule).toBeDefined()
    for (const id of HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS) {
      expect(governanceBlacklistRule!.pattern).toContain(id)
    }

    const adminManifest = buildRoleAgentCapabilitiesManifest('administrator')
    const adminManifestOpIds = new Set([
      ...adminManifest.confirmationOperations.map(item => item.operationId),
      ...adminManifest.sampleDefaultAllowedOperations.map(item => item.operationId),
    ])
    const doctorManifest = buildRoleAgentCapabilitiesManifest('outpatient-doctor')
    const doctorManifestOpIds = new Set([
      ...doctorManifest.confirmationOperations.map(item => item.operationId),
      ...doctorManifest.sampleDefaultAllowedOperations.map(item => item.operationId),
    ])
    expect(adminManifest.counts.blacklistedOperations).toBeGreaterThanOrEqual(allHumanOnlyBlacklistedIds.length)
    for (const id of humanOnlyBlacklistedHighRiskIds) {
      const op = getHisOperation(id)
      expect(op.risk, id).toBe('high-risk-write')
      expect(op.identities, id).toEqual(['human'])
      expect(isHardBlacklistedHisOperation(op), id).toBe(true)
      expect(classifyHisOperationPermission(op), id).toBe('deny')
      expect(adminManifestOpIds.has(id), `${id} must not be exposed in administrator assistant manifest`).toBe(false)
      expect(doctorManifestOpIds.has(id), `${id} must not be exposed in doctor assistant manifest`).toBe(false)
    }
    for (const id of humanOnlyBlacklistedWriteIds) {
      const op = getHisOperation(id)
      expect(op.mode, id).toBe('command')
      expect(op.risk, id).toBe('write')
      expect(requiresClinicianConfirmation(op), id).toBe(false)
      expect(op.identities, id).toEqual(['human'])
      expect(isHardBlacklistedHisOperation(op), id).toBe(true)
      expect(classifyHisOperationPermission(op), id).toBe('deny')
      expect(adminManifestOpIds.has(id), `${id} must not be exposed in administrator assistant manifest`).toBe(false)
      expect(doctorManifestOpIds.has(id), `${id} must not be exposed in doctor assistant manifest`).toBe(false)
    }
    for (const id of humanOnlyBlacklistedReadIds) {
      const op = getHisOperation(id)
      expect(op.mode, id).toBe('query')
      expect(op.risk, id).toBe('read')
      expect(requiresClinicianConfirmation(op), id).toBe(false)
      expect(op.identities, id).toEqual(['human'])
      expect(isHardBlacklistedHisOperation(op), id).toBe(true)
      expect(classifyHisOperationPermission(op), id).toBe('deny')
      expect(adminManifestOpIds.has(id), `${id} must not be exposed in administrator assistant manifest`).toBe(false)
      expect(doctorManifestOpIds.has(id), `${id} must not be exposed in doctor assistant manifest`).toBe(false)
    }
    for (const id of humanOrSystemNoAgentGrantWriteIds) {
      const op = getHisOperation(id)
      expect(op.risk, id).toBe('write')
      expect(op.identities, id).toEqual(['human', 'system'])
      expect(isHardBlacklistedHisOperation(op), id).toBe(true)
      expect(classifyHisOperationPermission(op), id).toBe('deny')
      expect(doctorManifestOpIds.has(id), `${id} must not be exposed in doctor assistant manifest`).toBe(false)
    }

    // Old ghost IDs must never exist in catalog
    for (const ghostId of [
      'inpatient.orders.issue',
      'inpatient.orders.stop',
      'inpatient.medication.dispense',
      'inpatient.bed.assign',
    ]) {
      expect(() => getHisOperation(ghostId)).toThrow()
    }
  })

  it('locks every default-allowed non-draft/non-preview/non-propose write operation to the explicit audited allowlist and enforces propose invariants', () => {
    const allowlistedIds = Object.values(AUTONOMOUS_NON_DRAFT_WRITE_ALLOWLIST).flat().toSorted()
    const uniqueAllowlisted = [...new Set(allowlistedIds)]
    expect(uniqueAllowlisted).toEqual(allowlistedIds)

    const actualAllowedNonDraftWrites = hisOperationCatalog
      .filter(op => op.mode !== 'draft' && op.mode !== 'preview' && op.mode !== 'propose' && op.risk !== 'read' && classifyHisOperationPermission(op) === 'allow')
      .map(op => op.id)
      .toSorted()

    expect(actualAllowedNonDraftWrites).toEqual(allowlistedIds)

    const proposeOps = hisOperationCatalog.filter(op => op.mode === 'propose')
    expect(proposeOps.map(op => op.id)).toContain('catalog.concept-mappings.propose')
    expect(proposeOps.map(op => op.id)).toContain('admin.integration-assessment.propose')
    expect(proposeOps.map(op => op.id)).toContain('admin.integration-assessment.probe')
    expect(proposeOps.map(op => op.id)).toContain('clinical-changeset.propose')
    expect(proposeOps.map(op => op.id)).toContain('agent-action.propose')
    for (const op of proposeOps) {
      expect(op.risk, op.id).toBe('write')
      if (op.id === 'clinical-changeset.propose' || op.id === 'agent-action.propose') {
        expect(op.identities, op.id).toEqual(['agent'])
      } else {
        expect(op.identities, op.id).toEqual(['agent', 'human'])
      }
      expect(op.worlds, op.id).toEqual(['sandbox', 'live'])
      expect(op.requirements.idempotency, op.id).toBe('required')
      expect(classifyHisOperationPermission(op), op.id).toBe('allow')
      expect(isHisOperationCallableFromCodeExecution(op), op.id).toBe(false)
    }
  })

  it('defaults codeExecutionEnabled to false with zero codemode exposure, and exposes read-only codemode only when enabled', () => {
    const defaultManifest = agentCapabilitiesManifestSchema.parse(
      buildRoleAgentCapabilitiesManifest('outpatient-doctor'),
    )
    expect(defaultManifest.codeExecutionEnabled).toBe(false)
    const defaultComputeEvent = defaultManifest.events.find(event => event.id === 'event.compute')
    expect(defaultComputeEvent).toBeDefined()
    expect(defaultComputeEvent?.tools).not.toContain('codemode')
    expect(JSON.stringify(defaultManifest)).not.toMatch(/codemode|QuickJS|代码执行|沙箱/i)

    const enabledManifest = agentCapabilitiesManifestSchema.parse(
      buildRoleAgentCapabilitiesManifest('outpatient-doctor', { codeExecutionEnabled: true }),
    )
    expect(enabledManifest.codeExecutionEnabled).toBe(true)
    const enabledComputeEvent = enabledManifest.events.find(event => event.id === 'event.compute')
    expect(enabledComputeEvent?.tools).toContain('codemode')
    expect(enabledComputeEvent?.descriptionZh).toContain('只读查询')
    expect(enabledComputeEvent?.descriptionZh).not.toContain('草稿/预览')
  })

  it('restricts code execution catalog callability strictly to non-blacklisted read-only query operations', () => {
    const queryOps = hisOperationCatalog.filter(op => op.mode === 'query')
    expect(queryOps.length).toBeGreaterThan(0)

    for (const op of hisOperationCatalog) {
      const expected = !isHardBlacklistedHisOperation(op) && op.mode === 'query' && op.risk === 'read'
      expect(isHisOperationCallableFromCodeExecution(op), `${op.id} (${op.mode}/${op.risk})`).toBe(expected)
    }

    for (const excludedId of [
      ['encounter', 'clinical-document', 'draft', 'set'].join('.'),
      'encounter.diagnosis.draft.set',
      'encounter.completion.preview',
      ['encounter', 'clinical-document', 'sign', 'preview'].join('.'),
      'encounter.consultation.ask',
      ['encounter', 'clinical-document', 'sign'].join('.'),
      'encounter.complete',
      'catalog.concept-mappings.propose',
      'catalog.concept-mappings.approve',
      'admin.integration-assessment.propose',
      'admin.integration-assessment.probe',
      'admin.integration-assessment.confirm',
    ]) {
      expect(isHisOperationCallableFromCodeExecution(getHisOperation(excludedId)), excludedId).toBe(false)
    }
  })

  it('enforces the built-in assistant fixed rule projection and excludes write-preview operations without changing catalog identities', () => {
    const delegatedOps = listBuiltinAssistantDelegatedOperations()
    const delegatedIds = new Set(delegatedOps.map(op => op.id))

    // 必备新提出与读取工具全部落入内置助手委托工具投影
    for (const requiredId of [
      'clinical-changeset.read',
      'clinical-changeset.propose',
      'agent-action.propose',
      'agent-action.list',
      'care-team.list',
      'doctor.case.get',
      'encounter.completion.preview',
      'inpatient.drg.simulate',
    ]) {
      const op = getHisOperation(requiredId)
      expect(isBuiltinAssistantFixedRuleOperation(op), requiredId).toBe(true)
      expect(isBuiltinAssistantAllowedOperation(op), requiredId).toBe(true)
      expect(delegatedIds.has(requiredId), requiredId).toBe(true)
    }

    // 会写入预览记录的预检操作（mode: preview, risk: write）不得出现在内置助手投影中，但目录 identities 保持不变
    const writePreviewOps = hisOperationCatalog.filter(op => op.mode === 'preview' && op.risk === 'write')
    expect(writePreviewOps.length).toBeGreaterThan(0)
    for (const op of writePreviewOps) {
      expect(op.identities, op.id).toContain('agent')
      expect(isBuiltinAssistantFixedRuleOperation(op), op.id).toBe(false)
      expect(isBuiltinAssistantAllowedOperation(op), op.id).toBe(false)
      expect(delegatedIds.has(op.id), op.id).toBe(false)
    }

    // 直接写命令／草稿／纯人类操作均不得出现在内置助手委托投影中
    for (const blockedId of [
      clinicalDocumentOperationIds.previewSign,
      clinicalDocumentOperationIds.cancelSign,
      'payment.preview',
      'refund.preview',
      'encounter.consultation.ask',
      'encounter.diagnosis.confirm',
      'clinical-changeset.edit',
      'clinical-changeset.adopt',
      'clinical-changeset.dismiss',
      'clinical-changeset.restore',
      'clinical-changeset.sign.preview',
      'clinical-changeset.sign',
      'clinical-changeset.recover',
      'agent-action.approve',
      'agent-action.reject',
      'agent-write-approval.read',
    ]) {
      const op = getHisOperation(blockedId)
      expect(isBuiltinAssistantAllowedOperation(op), blockedId).toBe(false)
      expect(delegatedIds.has(blockedId), blockedId).toBe(false)
    }

    // 全部 6 项人类待签批变更操作均不得暴露进内置助手能力清单与工具集（同时保留沙箱评测授权路径）
    const doctorManifest = buildRoleAgentCapabilitiesManifest('outpatient-doctor')
    const inpatientManifest = buildRoleAgentCapabilitiesManifest('inpatient-doctor')
    const clinicianManifestOpIds = new Set([
      ...doctorManifest.sampleDefaultAllowedOperations.map(op => op.operationId),
      ...doctorManifest.confirmationOperations.map(op => op.operationId),
      ...inpatientManifest.sampleDefaultAllowedOperations.map(op => op.operationId),
      ...inpatientManifest.confirmationOperations.map(op => op.operationId),
    ])
    for (const humanChangesetOpId of [
      'clinical-changeset.edit',
      'clinical-changeset.adopt',
      'clinical-changeset.dismiss',
      'clinical-changeset.restore',
      'clinical-changeset.sign.preview',
      'clinical-changeset.sign',
      'clinical-changeset.recover',
    ]) {
      const op = getHisOperation(humanChangesetOpId)
      expect(isHardBlacklistedHisOperation(op), humanChangesetOpId).toBe(true)
      expect(classifyHisOperationPermission(op), humanChangesetOpId).toBe('deny')
      expect(clinicianManifestOpIds.has(humanChangesetOpId), humanChangesetOpId).toBe(false)
      expect(HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS.has(humanChangesetOpId), humanChangesetOpId).toBe(false)
    }
  })
})
