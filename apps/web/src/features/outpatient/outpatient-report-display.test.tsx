// @vitest-environment jsdom
import { imagingRequestSchema, pathologyRequestSchema, type SessionContext } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { PluginRegistryProvider, type ImagingViewerSlotProps } from '../../shell/plugin-registry.tsx'
import { ImagingRequestList, useImagingViewState } from './imaging-page.tsx'
import { PathologyRequestList } from './pathology-page.tsx'

const session: SessionContext = {
  actor: { actorId: 'doctor', workspaceId: 'workspace', epoch: 'epoch', scenarioRunId: 'run', practitionerRoleId: 'doctor-role',
    practitionerId: 'doctor', organizationId: 'hospital', locationId: 'clinic', roleCode: 'outpatient-doctor' },
  user: { id: 'doctor', name: '合成医生', email: 'doctor@example.test' }, availableRoles: [],
}
const context = { session, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成患者', onChanged: () => undefined }
const base = { id: 'request-1', serviceRequestId: 'service-request-1', serviceRequestVersion: '1', taskId: 'task-1', taskVersion: '1', version: 1, status: 'reported', previousReports: [] }
const service = { id: 'service-1', code: 'SYN-1', name: '合成检查', version: 1, department: '医技科', bodySite: '胸部', applicability: '成人评估', reportSections: ['findings', 'impression'] }
const report = { diagnosticReportId: 'report-1', diagnosticReportVersion: '1', revisionNumber: 1, status: 'final', studyId: 'study-1', issuedAt: '2026-10-10T10:00:00+08:00' }
const procedure = { code: '392021009', display: '乳房肿块切除术', performedAt: '2022-04-01T08:00:00+08:00', sourceReference: 'urn:uuid:procedure-1' }
const imaging = imagingRequestSchema.parse({ ...base, indication: '胸部评估', service: { ...service, examCode: 'chest-ct-plain', method: '平扫', modality: 'CT' }, report: { ...report, examinedAt: report.issuedAt, technique: '平扫', findings: '合成所见', impression: '合成结论' } })
const pathology = pathologyRequestSchema.parse({ ...base, purpose: '切片复核', sourceProcedure: procedure,
  service: { ...service, examCode: 'breast-slide-consultation', specimenType: '石蜡切片', stain: 'HE', reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'] },
  report: { ...report, receivedAt: report.issuedAt, microscopy: '合成镜下所见', diagnosis: '合成诊断', immunohistochemistry: '无', note: '无', specimen: { procedure, slideCount: 1, specimenId: 'specimen-1', stain: 'HE' } } })
const clients: QueryClient[] = []
const callbacks: Array<() => void> = []
function ControlledViewer({ onFrameShown, source }: ImagingViewerSlotProps) {
  useEffect(() => { if (onFrameShown) callbacks.push(onFrameShown) }, [onFrameShown])
  return source.study.available ? <Button onClick={onFrameShown}>当前实例显示成功</Button> : <p>素材不可用</p>
}
vi.mock('../../plugins/imaging-viewer/imaging-viewer.tsx', () => ({ ImagingViewer: ControlledViewer }))
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); callbacks.length = 0; sessionStorage.clear(); vi.unstubAllGlobals() })

it.each(['imaging', 'pathology'] as const)('%s：读取失败或素材不可用后，当前阅片器必须重新显示成功，旧实例回调无效', async kind => {
  sessionStorage.clear()
  let state: 'available' | 'error' | 'unavailable' = 'available'
  vi.stubGlobal('fetch', vi.fn(async () => state === 'error'
    ? Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: 'Synthetic study failure' } }, { status: 409 })
    : Response.json({ available: state === 'available', examCode: kind === 'imaging' ? 'chest-ct-plain' : 'breast-slide-consultation', studyId: 'study-1', series: [] })))
  function Page({ version = '1' }: { version?: string }) {
    const view = useImagingViewState('case-1')
    const actions = { canCorrect: false, onChanged: () => undefined, view }
    return kind === 'imaging'
      ? <ImagingRequestList actionContext={context} actions={actions} locale="zh-CN" readOnly={false} requests={[{ ...imaging, report: { ...imaging.report!, diagnosticReportVersion: version } }]} />
      : <PathologyRequestList actionContext={context} actions={actions} locale="zh-CN" readOnly={false} requests={[{ ...pathology, report: { ...pathology.report!, diagnosticReportVersion: version } }]} />
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const content = (version = '1') => <QueryClientProvider client={client}><PluginRegistryProvider enabledModules={['imaging-viewer']}><Page version={version} /></PluginRegistryProvider></QueryClientProvider>
  const rendered = render(content())
  const user = userEvent.setup()
  const acknowledge = screen.getByRole('button', { name: '确认已阅' })
  expect(acknowledge).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: kind === 'imaging' ? '打开影像' : '打开切片' }))
  await screen.findByRole('button', { name: '当前实例显示成功' })
  expect(acknowledge).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: '当前实例显示成功' }))
  expect(acknowledge).toHaveProperty('disabled', false)
  const firstCallback = callbacks.at(-1)!

  for (const failure of ['error', 'unavailable'] as const) {
    state = failure
    await act(async () => { await client.invalidateQueries({ queryKey: ['imaging-study', 'study-1'] }) })
    await screen.findByText(failure === 'error' ? (kind === 'imaging' ? '无法打开影像' : '无法打开切片') : '素材不可用')
    expect(acknowledge).toHaveProperty('disabled', true)
    state = 'available'
    await act(async () => { await client.invalidateQueries({ queryKey: ['imaging-study', 'study-1'] }) })
    await screen.findByRole('button', { name: '当前实例显示成功' })
    expect(acknowledge).toHaveProperty('disabled', true)
    act(() => firstCallback())
    expect(acknowledge).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: '当前实例显示成功' }))
    expect(acknowledge).toHaveProperty('disabled', false)
  }
  const hide = kind === 'imaging' ? '收起影像' : '收起切片'
  await user.click(screen.getByRole('button', { name: hide }))
  expect(acknowledge).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: kind === 'imaging' ? '打开影像' : '打开切片' }))
  await screen.findByRole('button', { name: '当前实例显示成功' })
  act(() => firstCallback())
  expect(acknowledge).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: '当前实例显示成功' }))
  expect(acknowledge).toHaveProperty('disabled', false)
  const previousVersionCallback = callbacks.at(-1)!
  rendered.rerender(content('2'))
  await screen.findByRole('button', { name: '当前实例显示成功' })
  expect(acknowledge).toHaveProperty('disabled', true)
  act(() => previousVersionCallback())
  expect(acknowledge).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: '当前实例显示成功' }))
  expect(acknowledge).toHaveProperty('disabled', false)
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
})
