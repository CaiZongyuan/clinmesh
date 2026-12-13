import { describe, expect, it } from 'vitest'
import * as agentCapabilities from '@clinmesh/contracts/agent-capabilities'
import {
  AGENT_ACTIVITY_EVENT_CATALOG,
  buildRoleAgentCapabilitiesManifest,
  classifyHisOperationPermission,
  requiresClinicianConfirmation,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import { roleCodeSchema } from '@clinmesh/contracts/his'
import { getHisOperation, hisOperationCatalog } from '@clinmesh/contracts/his-operations'

/**
 * Explicit allowlist of non-draft / non-preview `risk: 'write'` operations that may run
 * autonomously without clinician Park+Signal confirmation.
 * Every new non-draft write operation added to `hisOperationCatalog` MUST either be marked
 * `risk: 'high-risk-write'` or explicitly categorized here with clinical rationale.
 */
const AUTONOMOUS_NON_DRAFT_WRITE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  financialReviewPreviews: [
    'inpatient.financial.insurance.preview',
    'inpatient.financial.payment.preview',
    'inpatient.financial.refund.preview',
  ],
  consultationAndPreviewCancel: [
    ['encounter', 'clinical-document', 'sign', 'cancel'].join('.'),
    'encounter.consultation.ask',
    'encounter.consultation.reply.retry',
  ],
  candidateContextDismissal: [
    // Audited encounter-local display preference; does not change diagnoses, formal pack activation or treatment authorization.
    'doctor.case.disease-pack-preloads.dismiss',
  ],
  investigationRetries: [
    'examination-request.retry',
    'imaging-request.retry',
    'inpatient.investigation.retry',
    'laboratory-request.retry-generation',
    'pathology-request.retry',
  ],
  reportAcknowledgements: [
    'examination-report.acknowledge',
    'imaging-report.acknowledge',
    'inpatient.investigation.acknowledge',
    'laboratory-report.acknowledge',
    'pathology-report.acknowledge',
  ],
  bedsideObservationsAndRiskAssessment: [
    'doctor.case.bedside-questionnaire.record',
    'encounter.risk-assessment.record',
    'inpatient.bedside-questionnaire.record',
    'inpatient.daily-care.record',
    'inpatient.fluid-io.record',
    'inpatient.glucose.record',
    'inpatient.risk-assessment.record',
    'inpatient.vital-signs.record',
  ],
  nonFinancialRegistrationAndCaseStart: [
    'patient.create',
    'registration.create',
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
    'admin.pci-case.prepare',
    'inpatient.pci-data.prepare',
  ],
}

const KNOWN_NON_CATALOG_AGENT_TOOLS = new Set([
  'batch_confirm_clinical_orders',
  'codemode',
  'emit_clinical_suggestions',
  'list_agent_capabilities',
  'macro_clinical_briefing',
  'macro_clinical_document_patch_draft',
  'macro_consultation_ask',
  'macro_outpatient_write_preflight',
  'macro_safety_completion_audit',
  'macro_search_clinical_catalog',
  'read_clinical_playbook',
  'read_imaging_reports',
  'read_lab_results',
  'read_medication_orders',
  'read_visible_case_summary',
  'read_vital_trends',
  'record_consultation_clues',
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
      expect(classifyHisOperationPermission(op), op.id).toBe(
        op.risk === 'high-risk-write' ? 'confirm' : 'allow',
      )
    }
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
      'admin.disease-packs.activate',
      'identity-quarantine.confirm-merge',
      'doctor.case.clinical-fact-verification.record',
      'inpatient.clinical-fact-verification.record',
      'doctor.case.disease-packs.toggle',
      'inpatient.disease-packs.toggle',
      'doctor.case.clinical-prompts.dismiss',
      'inpatient.clinical-prompts.dismiss',
    ]

    for (const id of requiredHighRiskIds) {
      const op = getHisOperation(id)
      expect(op.risk, id).toBe('high-risk-write')
      expect(classifyHisOperationPermission(op), id).toBe('confirm')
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

  it('locks every default-allowed non-draft/non-preview write operation to the explicit audited allowlist', () => {
    const allowlistedIds = Object.values(AUTONOMOUS_NON_DRAFT_WRITE_ALLOWLIST).flat().toSorted()
    const uniqueAllowlisted = [...new Set(allowlistedIds)]
    expect(uniqueAllowlisted).toEqual(allowlistedIds)

    const actualAllowedNonDraftWrites = hisOperationCatalog
      .filter(op => op.mode !== 'draft' && op.mode !== 'preview' && op.risk !== 'read' && classifyHisOperationPermission(op) === 'allow')
      .map(op => op.id)
      .toSorted()

    expect(actualAllowedNonDraftWrites).toEqual(allowlistedIds)
  })
})
