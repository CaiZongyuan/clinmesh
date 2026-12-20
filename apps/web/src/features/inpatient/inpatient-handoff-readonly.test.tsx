// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SessionContext } from '@clinmesh/contracts/his'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { InpatientWorkspace } from './inpatient-workspace.tsx'

const doctorSession: SessionContext = {
  actor: {
    actorId: 'actor-doctor',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'scenario-run-1',
    practitionerRoleId: 'role-inpatient-doctor',
    roleCode: 'inpatient-doctor',
  },
  user: {
    id: 'user-doctor',
    name: '合成住院医生',
    email: 'inpatient-doctor@demo.clinmesh.local',
  },
  availableRoles: [],
}

const handoffAdmission = {
  id: 'admission-handoff-1',
  patientId: 'patient-handoff-1',
  patientName: '合成转科交班患者',
  inpatientNumber: 'ZY-2026-0099',
  admissionRoute: 'direct',
  wardId: 'ward-general',
  organizationId: 'organization-inpatient',
  status: 'admitted',
  financialStatus: 'open',
  recordStatus: 'open',
  registeredAt: '2026-08-24T09:00:00+08:00',
  admittedAt: '2026-08-24T09:30:00+08:00',
  depositFen: 50000,
  chargesFen: 12000,
  outstandingFen: 0,
  versionId: '5',
  careTeamAccess: {
    canWrite: false,
    handoffReadonly: true,
    readonlyUntil: '2026-08-27T02:30:00Z',
  },
}

const clients: QueryClient[] = []

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

it('住院交班只读期仅在患者头部显示一枚交班只读标记（悬停示截止时间），隐藏写入控件且不在页签重复说明', async () => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/inpatient/catalog')) {
      return Response.json({
        wards: [{ id: 'ward-general', name: '心内科一病区', organizationId: 'organization-inpatient', acceptingAdmissions: true }],
        beds: [{ id: 'bed-1', wardId: 'ward-general', roomId: 'room-1', name: '101床', dailyPriceFen: 6000, admissionId: handoffAdmission.id }],
      })
    }
    if (path.endsWith('/inpatient/transfer-catalog')) {
      return Response.json({
        wards: [
          { id: 'ward-general', name: '心内科一病区', organizationId: 'organization-inpatient' },
          { id: 'ward-ccu', name: '冠心病监护病区', organizationId: 'organization-inpatient' },
        ],
        beds: [],
      })
    }
    if (path.endsWith('/inpatient/admissions')) {
      return Response.json({ items: [handoffAdmission] })
    }
    if (path.endsWith('/clinical')) {
      return Response.json({
        admissionId: handoffAdmission.id,
        encounterVersion: '5',
        diagnosis: { revision: 0, entries: [] },
        orders: [],
        executions: [],
        dispenses: [],
        charges: [],
        chargesFen: 12000,
      })
    }
    if (path.endsWith('/investigations')) {
      return Response.json({
        admissionId: handoffAdmission.id,
        encounterVersion: '5',
        laboratoryRequests: [],
        examinationRequests: [],
        imagingRequests: [],
        sent: [],
      })
    }
    if (path.endsWith('/surgeries')) {
      return Response.json({
        admissionId: handoffAdmission.id,
        encounterVersion: '5',
        virtualTime: '2026-08-24T10:30:00+08:00',
        requests: [],
        executions: [],
        inProgress: [],
      })
    }
    if (path.endsWith('/transfers')) {
      return Response.json({
        admissionId: handoffAdmission.id,
        encounterVersion: '5',
        transfers: [],
      })
    }
    if (path.endsWith('/record')) {
      const coding = {
        system: 'urn:clinmesh:classification:icd-9-cm-3-clinical' as const,
        version: '3.0' as const,
        code: '36.0700',
        display: '药物洗脱冠状动脉支架置入术',
        category: '介入治疗' as const,
        releaseId: 'clinmesh-surgery-subset-2026-10-20' as const,
        sourceUrl: 'https://example.test/source',
        sourceSha256: 'c'.repeat(64),
        sourceLocator: 'row-1',
      }
      return Response.json({
        admissionId: handoffAdmission.id,
        recordNumber: 'BA-HANDOFF-1',
        sourcesHash: 'a'.repeat(64),
        reviewCurrent: false,
        snapshot: {
          patient: {
            patientId: handoffAdmission.patientId,
            patientVersion: '1',
            identifier: 'SYN-HANDOFF-1',
            name: handoffAdmission.patientName,
            gender: 'male',
            birthDate: '1970-01-01',
            recordNumber: 'BA-HANDOFF-1',
            admissionCount: 1,
          },
          stay: {
            admissionId: handoffAdmission.id,
            inpatientNumber: handoffAdmission.inpatientNumber,
            admissionRoute: 'direct',
            registeredAt: handoffAdmission.registeredAt,
            admittedAt: handoffAdmission.admittedAt,
            initialWardId: handoffAdmission.wardId,
            initialOrganizationId: handoffAdmission.organizationId,
            dischargeWardId: handoffAdmission.wardId,
            dischargeOrganizationId: handoffAdmission.organizationId,
            transfers: [],
            events: [],
          },
          clinical: {
            diagnosis: { revision: 0, entries: [] },
            mainProcedureExecutionId: null,
            operations: [{
              id: 'exec-handoff-1',
              admissionId: handoffAdmission.id,
              requestId: 'req-handoff-1',
              procedureVersion: '1',
              primary: false,
              actualProcedure: {
                id: 'proc-pci',
                version: 1,
                coding,
                chargeDefinition: { id: 'chg-proc-pci', priceFen: 100000, unit: '次', synthetic: true, trigger: 'execution' },
              },
              performedAt: '2026-08-24T10:00:00+08:00',
              performedBy: 'doctor',
              practitionerRoleId: 'role-inpatient-doctor',
              organizationId: handoffAdmission.organizationId,
              note: '合成手术记录',
              materials: [],
            }],
          },
          fees: {
            admissionId: handoffAdmission.id,
            encounterVersion: '5',
            status: 'admitted',
            financialStatus: 'open',
            charges: [],
            chargesFen: 12000,
            depositFen: 100000,
            balanceFen: -88000,
            fingerprint: 'b'.repeat(64),
            transactions: [],
            categoryNetFen: {},
          },
        },
        reviews: [],
      })
    }
    if (path.endsWith('/clock')) {
      return Response.json({ now: '2026-08-24T10:30:00+08:00' })
    }
    return Response.json({ error: { code: 'UNAVAILABLE', message: '合成非本次读取' } }, { status: 503 })
  }))

  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  const user = userEvent.setup()

  render(
    <QueryClientProvider client={client}>
      <InpatientWorkspace session={doctorSession} locale="zh-CN" />
    </QueryClientProvider>,
  )

  await user.click(await screen.findByRole('button', { name: '查看合成转科交班患者' }))
  const banner = await screen.findByRole('region', { name: '当前住院患者' })

  // 患者头部仅有一枚「交班只读」徽章，且悬停提示包含截止时间（UTC 02:30 -> 北京时间 10:30）。
  const badge = within(banner).getByText('交班只读')
  expect(badge.getAttribute('title')).toContain('2026-08-27 10:30')
  expect(screen.getAllByText('交班只读')).toHaveLength(1)

  // 诊断与医嘱页签隐藏写入按钮，不在页签上重复交班只读说明。
  expect(screen.queryByRole('button', { name: '添加诊断' })).toBeNull()
  expect(screen.queryByRole('button', { name: '修改诊断' })).toBeNull()
  expect(screen.queryByRole('button', { name: '开立医嘱' })).toBeNull()

  // 切换到转科与检查检验页签，写入控件隐藏且仍仅患者头部保留一枚标记。
  const transferTab = screen.queryByRole('tab', { name: /转科/ })
  if (transferTab !== null) {
    await user.click(transferTab)
    expect(screen.queryByRole('button', { name: '申请转科' })).toBeNull()
    expect(screen.getAllByText('交班只读')).toHaveLength(1)
  }

  const invTab = screen.queryByRole('tab', { name: /检查检验/ })
  if (invTab !== null) {
    await user.click(invTab)
    expect(screen.queryByRole('button', { name: '开立住院检查' })).toBeNull()
    expect(screen.getAllByText('交班只读')).toHaveLength(1)
  }

  // 切换到手术与病案页签（窄屏/jsdom 下收进「更多」菜单），手术申请与病案首页写入控件均隐藏而非仅禁用，且仍仅患者头部保留一枚标记。
  const openStage = async (pattern: RegExp) => {
    const directTab = screen.queryByRole('tab', { name: pattern })
    if (directTab !== null) {
      await user.click(directTab)
      return
    }
    await user.click(screen.getByRole('button', { name: '更多' }))
    await user.click(await screen.findByRole('menuitem', { name: pattern }))
  }

  await openStage(/手术/)
  await screen.findByText('本次住院暂无手术申请。')
  expect(screen.queryByRole('button', { name: '申请手术' })).toBeNull()
  expect(screen.getAllByText('交班只读')).toHaveLength(1)

  await openStage(/病案/)
  await screen.findByText(/患者在院中/)
  expect(screen.queryByRole('button', { name: '保存主操作，更新预分组' })).toBeNull()
  expect(screen.queryByRole('button', { name: '提交病案首页' })).toBeNull()
  expect(screen.queryByRole('button', { name: '重新提交病案首页' })).toBeNull()
  expect(screen.queryByRole('radiogroup', { name: '本次主操作' })).toBeNull()
  expect(screen.getAllByText('交班只读')).toHaveLength(1)
})
