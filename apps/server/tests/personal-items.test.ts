import { expect, it } from 'vitest'
import { collectPersonalItems, type PersonalItemSource } from '../src/modules/clinical-proposal/ports.ts'

it('多来源按当前执业岗位定向、按来源和版本去重，失权或转交立即撤回，不透传患者资料', () => {
  const doctor = { workspaceId: 'demo', epoch: 'one', scenarioRunId: 'run', actorId: 'doctor', practitionerRoleId: 'doctor-role', roleCode: 'outpatient-doctor' }
  const nurse = { ...doctor, actorId: 'nurse', roleCode: 'triage-nurse', practitionerRoleId: 'triage' }
  let assignee = 'triage'
  let authorized = true
  const sources: PersonalItemSource[] = (['closure-review', 'followup-escalation', 'post-visit-return', 'previsit-red-flag'] as const).map(kind => ({
    list: () => [{ kind, practitionerRoleId: kind === 'previsit-red-flag' ? assignee : 'doctor-role',
      target: { reference: 'work-1', revision: 1 }, patientId: 'never-project' }],
    canAct: () => authorized,
  }))
  const items = collectPersonalItems(doctor, [...sources, ...sources])
  expect(items.map(item => item.kind)).toEqual(['closure-review', 'followup-escalation', 'post-visit-return'])
  expect(new Set(items.map(item => item.key)).size).toBe(3)
  expect(collectPersonalItems(nurse, sources)).toMatchObject([{ kind: 'previsit-red-flag' }])
  expect(JSON.stringify(items)).not.toContain('never-project')
  assignee = 'doctor-role'
  expect(collectPersonalItems(nurse, sources)).toEqual([])
  expect(collectPersonalItems(doctor, sources)).toHaveLength(4)
  authorized = false
  expect(collectPersonalItems(doctor, sources)).toEqual([])
  expect(collectPersonalItems(doctor, [])).toEqual([])
})
