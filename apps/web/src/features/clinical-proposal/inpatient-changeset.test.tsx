// @vitest-environment jsdom
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createMockChangesetGroup } from '../../shell/role-workspaces.fixture.ts'
import { InpatientChangesetBoundary, InpatientDraftFields } from './inpatient-changeset.tsx'

const adopt = vi.hoisted(() => vi.fn())
vi.mock('./use-clinical-changeset.ts', () => ({
  useClinicalChangeset: () => ({
    registerBeforeSignFlush: vi.fn(), changesetQuery: {}, signMutation: {}, recoverMutation: {}, editMutation: {}, dismissMutation: {},
    adoptMutation: { mutate: adopt }, previewResult: null,
  }),
}))

it('住院全部采纳只提交表单上可直接采纳的最新预填稿', () => {
  const session: SessionContext = {
    actor: { actorId: 'doctor', workspaceId: 'workspace', epoch: 'epoch', scenarioRunId: 'run', practitionerRoleId: 'role', roleCode: 'inpatient-doctor' },
    user: { id: 'account', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
  }
  const now = '2026-11-03T09:00:00+08:00'
  const admission = inpatientAdmissionSchema.parse({
    id: 'admission', patientId: 'patient', patientName: '合成患者', inpatientNumber: 'ZY-1', admissionRoute: 'direct',
    wardId: 'ward', organizationId: 'org', status: 'admitted', financialStatus: 'open', recordStatus: 'open',
    registeredAt: now, depositFen: 0, chargesFen: 0, versionId: '1',
  })
  const draft = {
    draftId: 'visible', fieldPath: 'inpatientDischarge.reason', kind: 'fill' as const, value: '合成原因',
    turnId: 'turn', proposedByActorId: 'agent', proposedByPractitionerRoleId: null, proposedAt: now,
    sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null,
    precheck: { status: 'passed' as const, cdsEvaluated: false, checkedAt: now, issues: [] },
  }
  const group = { ...createMockChangesetGroup({ groupKind: 'inpatient-discharge' }), agentDrafts: [
    { ...draft, draftId: 'older', value: '旧原因' }, draft,
    { ...draft, draftId: 'hidden', fieldPath: 'inpatientDischarge.instructions' },
  ] }
  const client = new QueryClient()
  const mounted = render(<QueryClientProvider client={client}>
    <InpatientChangesetBoundary admission={admission} session={session}>
      <InpatientDraftFields group={group} fields={[{ key: 'reason', label: '原因' }]} locale="zh-CN" />
    </InpatientChangesetBoundary>
  </QueryClientProvider>)
  expect(screen.getByDisplayValue('合成原因')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '全部采纳' }))
  expect(adopt).toHaveBeenCalledExactlyOnceWith({ scope: 'section', groupId: group.groupId, draftIds: ['visible'] })
  mounted.unmount()
  client.clear()
})
