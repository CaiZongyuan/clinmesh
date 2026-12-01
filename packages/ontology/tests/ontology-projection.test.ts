import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getHisOperation, hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import {
  CLINMESH_MODEL_VOCABULARY,
  projectClinMeshOntology,
} from '../src/index.ts'
import { loadClinMeshOntologyPackage } from '../src/node.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const OUTPATIENT_DIR = resolve(REPO_ROOT, 'docs', 'ontology', 'outpatient')

describe('ClinMesh ontology deterministic projection & Q5 terminology', () => {
  it('produces byte-identical JSON output across repeated projections', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const first = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )
    const second = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )

    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
  })

  it('enforces Q5 display vocabulary (M2 Business Action, M4 Automation, M5 Practitioner Role & Authorization Policy)', () => {
    expect(CLINMESH_MODEL_VOCABULARY.M2.displayLabelZh).toBe('业务动作')
    expect(CLINMESH_MODEL_VOCABULARY.M2.displayLabelEn).toBe('Business Action')
    expect(CLINMESH_MODEL_VOCABULARY.M4.displayLabelZh).toBe('业务联动')
    expect(CLINMESH_MODEL_VOCABULARY.M4.displayLabelEn).toBe('Automation')
    expect(CLINMESH_MODEL_VOCABULARY.M5.displayLabelZh).toBe('岗位与授权')
    expect(CLINMESH_MODEL_VOCABULARY.M5.displayLabelEn).toBe('Practitioner Role & Authorization Policy')

    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const projection = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )

    expect(projection.models.M4.automations.length).toBeGreaterThanOrEqual(3)
    for (const automation of projection.models.M4.automations) {
      expect(automation.kindLabelZh).toBe('业务联动')
      expect(automation.kindLabelEn).toBe('Automation')
    }

    expect(projection.models.M5.roles.length).toBeGreaterThanOrEqual(6)
    for (const role of projection.models.M5.roles) {
      expect(role.kindLabelZh).toBe('岗位与授权')
      expect(role.kindLabelEn).toBe('Practitioner Role & Authorization Policy')
    }
  })

  it('merges authoritative hisOperationCatalog metadata (roles, risk, mode, cliPath, handlerOwner) automatically', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const projection = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )

    const rxIssueAction = projection.models.M2.actions.find((a) => a.id === 'BEH-RX-ISSUE')
    expect(rxIssueAction).toBeDefined()
    const realRxOp = getHisOperation('encounter.prescription.issue')

    expect(rxIssueAction?.operation?.id).toBe(realRxOp.id)
    expect(rxIssueAction?.operation?.cliPath).toEqual([...realRxOp.cliPath])
    expect(rxIssueAction?.operation?.risk).toBe(realRxOp.risk)
    expect(rxIssueAction?.operation?.mode).toBe(realRxOp.mode)
    expect(rxIssueAction?.operation?.roles).toEqual([...realRxOp.roles].sort())
    expect(rxIssueAction?.operation?.handlerOwner).toBe(realRxOp.handlerOwner)
    expect(rxIssueAction?.operation?.requirements).toEqual(realRxOp.requirements)

    const regStartAction = projection.models.M2.actions.find(
      (a) => a.id === 'BEH-REG-START-SYNTHETIC-CASE',
    )
    const realRegOp = getHisOperation('registration.synthetic-case.start')
    expect(regStartAction?.operation?.handlerOwner).toBe(realRegOp.handlerOwner)
    expect(regStartAction?.operation?.roles).toEqual([...realRegOp.roles].sort())
  })

  it('projects object graph, cross-role workflow swimlanes with exception branches, and UI component bindings', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const projection = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )

    expect(projection.objectGraph.nodes.length).toBe(projection.businessObjects.length)
    expect(projection.objectGraph.edges.length).toBeGreaterThanOrEqual(14)

    const flow = projection.workflows.find((w) => w.id === 'FLOW-OUTPATIENT-WALKIN-CLOSED-LOOP')
    expect(flow).toBeDefined()
    expect(flow?.swimlanes.map((s) => s.roleCode)).toEqual(
      expect.arrayContaining([
        'registrar',
        'triage-nurse',
        'outpatient-doctor',
        'cashier',
        'pharmacist',
      ]),
    )
    expect(flow?.edges.some((e) => e.kind === 'gate-blocked')).toBe(true)
    expect(flow?.edges.some((e) => e.kind === 'exception')).toBe(true)
    expect(flow?.edges.some((e) => e.kind === 'recovery')).toBe(true)

    const doctorScreen = projection.models.MU.screens.find(
      (s) => s.screenId === 'SCR-DOCTOR-CASE-WORKBENCH',
    )
    expect(doctorScreen?.uiComponents.map((c) => c.packageExport)).toEqual(
      expect.arrayContaining([
        '@clinmesh/web/outpatient-patient-summary',
        '@clinmesh/web/outpatient-order-gate',
        '@clinmesh/web/outpatient-completion-checklist',
      ]),
    )
  })
})
