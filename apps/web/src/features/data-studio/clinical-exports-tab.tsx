import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CircleAlertIcon,
  DownloadIcon,
  FileArchiveIcon,
  GitBranchIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  UsersIcon,
} from 'lucide-react'
import { useState } from 'react'
import { z } from 'zod'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  dataStudioQueryKeys,
  exportClinicalPatientRecord,
  exportCollaborationTrajectory,
  inspectClinicalPatientRecord,
  inspectCollaborationTrajectory,
  listClinicalRecordExports,
  listCollaborationTrajectories,
} from './api.ts'

type ExportViewMode = 'records' | 'trajectories'

function isExportViewMode(value: string | null): value is ExportViewMode {
  return value === 'records' || value === 'trajectories'
}

const hisPatientPickerResponseSchema = z.object({
  patients: z.array(z.object({
    id: z.string(),
    fullName: z.string().optional(),
    displayName: z.string().optional(),
    name: z.string().optional(),
  })).optional(),
  items: z.array(z.object({
    id: z.string(),
    fullName: z.string().optional(),
    displayName: z.string().optional(),
    name: z.string().optional(),
  })).optional(),
})

function triggerJsonDownload(filename: string, payload: unknown): void {
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  } catch {
    // Ignore download errors in non-browser environments
  }
}

export function ClinicalExportsTab({
  locale,
  session,
}: {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()

  const [viewMode, setViewMode] = useState<ExportViewMode>('records')
  const [patientIdInput, setPatientIdInput] = useState('')
  const [encounterIdInput, setEncounterIdInput] = useState('')
  const [runIdInput, setRunIdInput] = useState('')
  const [selectedRecordExportId, setSelectedRecordExportId] = useState<string | null>(null)
  const [selectedTrajectoryExportId, setSelectedTrajectoryExportId] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [hisPatients, setHisPatients] = useState<readonly { readonly id: string; readonly label: string }[]>([])
  const [hisPatientsNotice, setHisPatientsNotice] = useState<string | null>(null)
  const [loadingPatients, setLoadingPatients] = useState(false)

  const handleLoadHisPatients = async () => {
    setLoadingPatients(true)
    setHisPatientsNotice(null)
    try {
      const res = await fetch('/api/his/v1/patients?pageSize=12', { credentials: 'include' })
      if (!res.ok) {
        setHisPatientsNotice(
          zh
            ? '当前岗位无法直接浏览门诊患者花名册，请切换临床医生岗位选取，或在上方手动输入 Patient ID。'
            : 'Switch to a clinician role to browse outpatient records, or enter a Patient ID directly.',
        )
        return
      }
      const json: unknown = await res.json()
      const parsed = hisPatientPickerResponseSchema.safeParse(json)
      if (!parsed.success) return
      const list = parsed.data.patients ?? parsed.data.items ?? []
      if (list.length === 0) {
        setHisPatientsNotice(
          zh
            ? '当前空间尚无在诊 HIS 患者，可在「虚拟患者与合成」物化一例患者或前往门诊接诊后导出。'
            : 'No active HIS patients yet; materialize a virtual patient or start an outpatient visit first.',
        )
        return
      }
      setHisPatients(list.map(p => ({ id: p.id, label: p.fullName ?? p.displayName ?? p.name ?? p.id })))
    } catch {
      setHisPatientsNotice(zh ? '加载患者列表失败，可直接手动输入 Patient ID。' : 'Unable to load patients.')
    } finally {
      setLoadingPatients(false)
    }
  }

  const recordsQuery = useQuery({
    queryKey: dataStudioQueryKeys.clinicalRecords(session.actor.workspaceId),
    queryFn: ({ signal }) => listClinicalRecordExports(signal),
  })

  const trajectoriesQuery = useQuery({
    queryKey: dataStudioQueryKeys.trajectories(session.actor.workspaceId),
    queryFn: ({ signal }) => listCollaborationTrajectories(signal),
  })

  const effectiveRecordId = selectedRecordExportId ?? recordsQuery.data?.items[0]?.exportId ?? null
  const effectiveTrajectoryId = selectedTrajectoryExportId ?? trajectoriesQuery.data?.items[0]?.exportId ?? null

  const recordDetailQuery = useQuery({
    enabled: viewMode === 'records' && effectiveRecordId !== null,
    queryKey: dataStudioQueryKeys.clinicalRecordDetail(effectiveRecordId ?? 'none'),
    queryFn: ({ signal }) => inspectClinicalPatientRecord(effectiveRecordId!, signal),
  })

  const trajectoryDetailQuery = useQuery({
    enabled: viewMode === 'trajectories' && effectiveTrajectoryId !== null,
    queryKey: dataStudioQueryKeys.trajectoryDetail(effectiveTrajectoryId ?? 'none'),
    queryFn: ({ signal }) => inspectCollaborationTrajectory(effectiveTrajectoryId!, signal),
  })

  const exportRecordMutation = useMutation({
    mutationFn: () =>
      exportClinicalPatientRecord({
        patientId: patientIdInput.trim(),
        ...(encounterIdInput.trim().length > 0 ? { encounterId: encounterIdInput.trim() } : {}),
      }),
    onSuccess: async detail => {
      setFormError(null)
      setSelectedRecordExportId(detail.exportId)
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.clinicalRecords(session.actor.workspaceId),
      })
    },
    onError: err => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const exportTrajectoryMutation = useMutation({
    mutationFn: () =>
      exportCollaborationTrajectory({
        ...(runIdInput.trim().length > 0 ? { runId: runIdInput.trim() } : {}),
        ...(patientIdInput.trim().length > 0 ? { patientId: patientIdInput.trim() } : {}),
        ...(encounterIdInput.trim().length > 0 ? { encounterId: encounterIdInput.trim() } : {}),
      }),
    onSuccess: async detail => {
      setFormError(null)
      setSelectedTrajectoryExportId(detail.exportId)
      await queryClient.invalidateQueries({
        queryKey: dataStudioQueryKeys.trajectories(session.actor.workspaceId),
      })
    },
    onError: err => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const handleTriggerExport = () => {
    setFormError(null)
    if (viewMode === 'records') {
      if (patientIdInput.trim().length === 0) {
        setFormError(zh ? '导出 Patient Record Snapshot 需要填写 patientId。' : 'patientId is required to export a Patient Record Snapshot.')
        return
      }
      exportRecordMutation.mutate()
      return
    }
    if (
      runIdInput.trim().length === 0
      && patientIdInput.trim().length === 0
      && encounterIdInput.trim().length === 0
    ) {
      setFormError(zh ? '导出 Collaboration Trajectory 至少需填写 runId / patientId / encounterId 之一。' : 'Provide at least one of runId, patientId, or encounterId.')
      return
    }
    exportTrajectoryMutation.mutate()
  }

  const recordItems = recordsQuery.data?.items ?? []
  const trajectoryItems = trajectoriesQuery.data?.items ?? []

  return (
    <div className="flex flex-col gap-4" data-testid="data-studio-clinical-exports-tab">
      {/* Header & Export Trigger */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileArchiveIcon aria-hidden="true" className="size-4 text-info" />
              <CardTitle className="text-sm">
                {zh ? '跨 Epoch 临床数据与协作轨迹导出' : 'Cross-Epoch Clinical Data & Trajectory Exports'}
              </CardTitle>
            </div>
            <SegmentedControl
              aria-label={zh ? '导出数据类型切换' : 'Clinical export kind'}
              onValueChange={val => {
                if (isExportViewMode(val)) {
                  setViewMode(val)
                  setFormError(null)
                }
              }}
              value={viewMode}
            >
              <SegmentedControlItem data-testid="exports-mode-records" value="records">
                Patient Record Snapshot v1 ({recordItems.length})
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="exports-mode-trajectories" value="trajectories">
                Collaboration Trajectory v1 ({trajectoryItems.length})
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
          <CardDescription className="text-xs">
            {zh
              ? '导出包以不可变 Parquet + NDJSON/JSONL + Manifest SHA-256 跨 Epoch 归档，硬剥离 Case Truth、私有 CoT 与凭据。'
              : 'Immutable cross-epoch Parquet + NDJSON/JSONL + Manifest SHA-256 packages with mandatory Case Truth, CoT, and credential redaction.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <FieldGroup className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <Field>
              <FieldLabel htmlFor="export-patient-id">Patient ID</FieldLabel>
              <Input
                className="h-8 font-mono text-xs"
                id="export-patient-id"
                onChange={e => setPatientIdInput(e.currentTarget.value)}
                placeholder="patient-001"
                value={patientIdInput}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-encounter-id">Encounter ID ({zh ? '可选' : 'Optional'})</FieldLabel>
              <Input
                className="h-8 font-mono text-xs"
                id="export-encounter-id"
                onChange={e => setEncounterIdInput(e.currentTarget.value)}
                placeholder="enc-001"
                value={encounterIdInput}
              />
            </Field>
            {viewMode === 'trajectories' ? (
              <Field>
                <FieldLabel htmlFor="export-run-id">Run ID ({zh ? '可选' : 'Optional'})</FieldLabel>
                <Input
                  className="h-8 font-mono text-xs"
                  id="export-run-id"
                  onChange={e => setRunIdInput(e.currentTarget.value)}
                  placeholder="run-001"
                  value={runIdInput}
                />
              </Field>
            ) : null}
            <div className="flex items-end gap-2">
              <Button
                data-agent-confirm=""
                data-testid="trigger-clinical-export-btn"
                disabled={exportRecordMutation.isPending || exportTrajectoryMutation.isPending}
                onClick={handleTriggerExport}
                size="sm"
                type="button"
              >
                <DownloadIcon aria-hidden="true" className="size-3.5" />
                <span>
                  {viewMode === 'records'
                    ? (zh ? '导出患者记录快照' : 'Export Record Snapshot')
                    : (zh ? '导出协作轨迹包' : 'Export Trajectory')}
                </span>
              </Button>
              <Button
                aria-label={zh ? '刷新列表' : 'Refresh'}
                data-testid="clinical-exports-refresh-btn"
                onClick={() => {
                  void recordsQuery.refetch()
                  void trajectoriesQuery.refetch()
                }}
                size="icon-sm"
                title={zh ? '刷新列表' : 'Refresh'}
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </FieldGroup>

          {/* Visual Quick-Select Patient Bar (eliminates hand-typing patient-001) */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Button
              disabled={loadingPatients}
              onClick={() => void handleLoadHisPatients()}
              size="xs"
              type="button"
              variant="outline"
            >
              <UsersIcon aria-hidden="true" className="size-3" />
              <span>{loadingPatients ? (zh ? '加载本院患者…' : 'Loading…') : (zh ? '从本院患者列表选取' : 'Pick from HIS Patients')}</span>
            </Button>
            {hisPatients.map(p => (
              <Button
                key={p.id}
                onClick={() => setPatientIdInput(p.id)}
                size="xs"
                type="button"
                variant={patientIdInput === p.id ? 'secondary' : 'ghost'}
              >
                {p.label} ({p.id})
              </Button>
            ))}
            {hisPatients.length === 0 && recordItems.length > 0 ? (
              <>
                <span className="text-[11px] text-muted-foreground">{zh ? '快速填入已有患者：' : 'Recent patients:'}</span>
                {Array.from(new Set(recordItems.map(r => r.patientId))).slice(0, 4).map(pid => (
                  <Button
                    key={pid}
                    onClick={() => setPatientIdInput(pid)}
                    size="xs"
                    type="button"
                    variant={patientIdInput === pid ? 'secondary' : 'ghost'}
                  >
                    {pid}
                  </Button>
                ))}
              </>
            ) : null}
            {hisPatientsNotice ? (
              <span className="text-[11px] text-muted-foreground">{hisPatientsNotice}</span>
            ) : null}
          </div>

          {formError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '导出失败' : 'Export Failed'}</AlertTitle>
              <AlertDescription className="text-xs">{formError}</AlertDescription>
            </Alert>
          ) : null}

          {recordsQuery.isError ? (
            <Alert data-testid="clinical-records-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '患者记录快照列表加载失败' : 'Failed to Load Patient Record Snapshots'}</AlertTitle>
              <AlertDescription className="text-xs">
                {recordsQuery.error instanceof Error ? recordsQuery.error.message : String(recordsQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}

          {trajectoriesQuery.isError ? (
            <Alert data-testid="clinical-trajectories-error" variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '协作轨迹列表加载失败' : 'Failed to Load Collaboration Trajectories'}</AlertTitle>
              <AlertDescription className="text-xs">
                {trajectoriesQuery.error instanceof Error ? trajectoriesQuery.error.message : String(trajectoriesQuery.error)}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      {/* Split Browser & Manifest Inspector */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Card className="lg:col-span-6">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              {viewMode === 'records'
                ? (zh ? '已归档 Patient Record Snapshot' : 'Exported Patient Record Snapshots')
                : (zh ? '已归档 Collaboration Trajectory' : 'Exported Collaboration Trajectories')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto rounded-lg border">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow className="bg-muted/40">
                    <TableHead>{zh ? '导出包 / 资产' : 'Export / Asset'}</TableHead>
                    <TableHead>Epoch</TableHead>
                    <TableHead>{zh ? '内容摘要' : 'Counts'}</TableHead>
                    <TableHead className="text-right">{zh ? '检查' : 'Inspect'}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {viewMode === 'records' ? (
                    recordItems.length === 0 ? (
                      <TableRow>
                        <TableCell className="py-8 text-center whitespace-normal leading-relaxed text-muted-foreground" colSpan={4}>
                          {zh
                            ? '暂无已导出的患者纵览快照。点击上方「从本院患者列表选取」选择患者，或输入 Patient ID 一键生成脱敏归档包。'
                            : 'No patient record exports yet. Click "Pick from HIS Patients" above or enter a Patient ID to export.'}
                        </TableCell>
                      </TableRow>
                    ) : (
                      recordItems.map(item => (
                        <TableRow
                          className={effectiveRecordId === item.exportId ? 'bg-accent/40' : undefined}
                          key={item.exportId}
                        >
                          <TableCell>
                            <div className="font-mono text-[11px] font-medium text-foreground">
                              {item.assetId}@{item.assetVersion}
                            </div>
                            <div className="font-mono text-[10px] text-muted-foreground">
                              patient={item.patientId} · hash={item.contentHash.slice(0, 10)}…
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-[11px]">{item.sourceEpoch}</TableCell>
                          <TableCell className="font-mono text-[11px] tabular-nums">
                            {item.counts.timelineEvents} ev / {item.counts.fhirResources} FHIR
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              onClick={() => setSelectedRecordExportId(item.exportId)}
                              size="xs"
                              type="button"
                              variant={effectiveRecordId === item.exportId ? 'secondary' : 'outline'}
                            >
                              {zh ? '详情' : 'Inspect'}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    )
                  ) : trajectoryItems.length === 0 ? (
                    <TableRow>
                      <TableCell className="py-8 text-center whitespace-normal leading-relaxed text-muted-foreground" colSpan={4}>
                        {zh ? '暂无 Collaboration Trajectory 导出记录。' : 'No trajectory exports yet.'}
                      </TableCell>
                    </TableRow>
                  ) : (
                    trajectoryItems.map(item => (
                      <TableRow
                        className={effectiveTrajectoryId === item.exportId ? 'bg-accent/40' : undefined}
                        key={item.exportId}
                      >
                        <TableCell>
                          <div className="font-mono text-[11px] font-medium text-foreground">
                            {item.assetId}@{item.assetVersion}
                          </div>
                          <div className="font-mono text-[10px] text-muted-foreground">
                            run={item.runId} · hash={item.contentHash.slice(0, 10)}…
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-[11px]">{item.sourceEpoch}</TableCell>
                        <TableCell className="font-mono text-[11px] tabular-nums">
                          {item.counts.totalEvents} ev / {item.counts.draftEditDiffs} diff
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            onClick={() => setSelectedTrajectoryExportId(item.exportId)}
                            size="xs"
                            type="button"
                            variant={effectiveTrajectoryId === item.exportId ? 'secondary' : 'outline'}
                          >
                            {zh ? '详情' : 'Inspect'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        {/* Manifest, Payload Files & Redaction Inspector */}
        <Card className="lg:col-span-6">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <GitBranchIcon aria-hidden="true" className="size-4 text-info" />
                <CardTitle className="text-sm">
                  {zh ? 'Manifest 校验、归档文件清单与脱敏审计' : 'Manifest, Payload Files & Redaction Audit'}
                </CardTitle>
              </div>
              {viewMode === 'records' && recordDetailQuery.data ? (
                <Button
                  data-testid="download-export-manifest-btn"
                  onClick={() => triggerJsonDownload(`${recordDetailQuery.data.assetId}-${recordDetailQuery.data.assetVersion}.manifest.json`, recordDetailQuery.data)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <DownloadIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '下载脱敏归档 (.json)' : 'Download JSON'}</span>
                </Button>
              ) : viewMode === 'trajectories' && trajectoryDetailQuery.data ? (
                <Button
                  data-testid="download-export-manifest-btn"
                  onClick={() => triggerJsonDownload(`${trajectoryDetailQuery.data.assetId}-${trajectoryDetailQuery.data.assetVersion}.trajectory.json`, trajectoryDetailQuery.data)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <DownloadIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '下载轨迹归档 (.json)' : 'Download JSON'}</span>
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-xs">
            {viewMode === 'records' && recordDetailQuery.data ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{recordDetailQuery.data.manifest.schemaVersion}</Badge>
                  <Badge variant="secondary">{recordDetailQuery.data.manifest.nature}</Badge>
                  <Badge className="font-mono text-[10px]" variant="outline">
                    {recordDetailQuery.data.manifest.classification}
                  </Badge>
                </div>
                <div className="rounded-md border bg-muted/20 p-2.5 font-mono text-[11px]">
                  <div className="break-all">contentHash: {recordDetailQuery.data.manifest.contentHash}</div>
                  <div>blobKey: {recordDetailQuery.data.blobKey}</div>
                  <div>stages: {recordDetailQuery.data.manifest.coverage.stages.join(', ') || '—'}</div>
                </div>
                {recordDetailQuery.data.manifest.redactionReport ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2.5">
                    <ShieldCheckIcon aria-hidden="true" className="size-4 text-success" />
                    <span className="font-medium text-foreground">{zh ? '脱敏硬门禁审计：' : 'Redaction Audit:'}</span>
                    <Badge variant="secondary">CaseTruth stripped</Badge>
                    <Badge variant="secondary">PrivateMedia stripped</Badge>
                    <Badge variant="secondary">
                      strippedKeys={recordDetailQuery.data.manifest.redactionReport.strippedKeyCount}
                    </Badge>
                    <Badge variant="secondary">
                      redactedSecrets={recordDetailQuery.data.manifest.redactionReport.redactedSecretCount}
                    </Badge>
                  </div>
                ) : null}
                <div>
                  <div className="mb-1 font-medium text-foreground">
                    {zh ? '归档文件清单（Parquet / NDJSON / JSONL）' : 'Archived Payload Files'}
                  </div>
                  <div className="space-y-1">
                    {recordDetailQuery.data.manifest.files.map(file => (
                      <div className="flex items-center justify-between gap-2 rounded border px-2 py-1 font-mono text-[11px]" key={file.path}>
                        <span className="truncate">{file.path}</span>
                        <span className="shrink-0 text-muted-foreground tabular-nums">
                          {file.format ?? 'file'} · {file.byteLength.toLocaleString()} B · {file.sha256.slice(0, 8)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : viewMode === 'trajectories' && trajectoryDetailQuery.data ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{trajectoryDetailQuery.data.manifest.schemaVersion}</Badge>
                  <Badge variant="secondary">{trajectoryDetailQuery.data.manifest.nature}</Badge>
                  <Badge className="font-mono text-[10px]" variant="outline">
                    {trajectoryDetailQuery.data.manifest.classification}
                  </Badge>
                </div>
                <div className="rounded-md border bg-muted/20 p-2.5 font-mono text-[11px]">
                  <div className="break-all">contentHash: {trajectoryDetailQuery.data.manifest.contentHash}</div>
                  <div>runId: {trajectoryDetailQuery.data.manifest.runId}</div>
                  <div>
                    events={trajectoryDetailQuery.data.manifest.counts.totalEvents} ·
                    draftEdits={trajectoryDetailQuery.data.manifest.counts.draftEditDiffs} ·
                    causalLinks={trajectoryDetailQuery.data.manifest.counts.causalLinks}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2.5">
                  <ShieldCheckIcon aria-hidden="true" className="size-4 text-success" />
                  <span className="font-medium text-foreground">{zh ? '轨迹脱敏审计：' : 'Trajectory Redaction:'}</span>
                  <Badge variant="secondary">
                    CoT stripped ({trajectoryDetailQuery.data.manifest.redactionReport.strippedCoTFieldCount})
                  </Badge>
                  <Badge variant="secondary">
                    CaseTruth stripped ({trajectoryDetailQuery.data.manifest.redactionReport.strippedCaseTruthCount})
                  </Badge>
                  <Badge variant="secondary">
                    Secrets redacted ({trajectoryDetailQuery.data.manifest.redactionReport.redactedSecretCount})
                  </Badge>
                </div>
                <div>
                  <div className="mb-1 font-medium text-foreground">
                    {zh ? '归档文件清单（Parquet / JSONL）' : 'Archived Payload Files'}
                  </div>
                  <div className="space-y-1">
                    {trajectoryDetailQuery.data.manifest.files.map(file => (
                      <div className="flex items-center justify-between gap-2 rounded border px-2 py-1 font-mono text-[11px]" key={file.path}>
                        <span className="truncate">{file.path}</span>
                        <span className="shrink-0 text-muted-foreground tabular-nums">
                          {file.format ?? 'file'} · {file.byteLength.toLocaleString()} B · {file.sha256.slice(0, 8)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="space-y-2.5 rounded-lg border border-dashed border-border bg-muted/20 p-5 text-xs text-muted-foreground">
                <div className="font-medium text-foreground">
                  {zh ? '脱敏归档导出的 3 个步骤' : 'How to Export a De-identified Package'}
                </div>
                <ol className="list-decimal space-y-1 pl-4 leading-relaxed">
                  <li>{zh ? '点击上方「从本院患者列表选取」一键填入本院在诊/历史患者 ID' : 'Click "Pick from HIS Patients" above to choose a patient'}</li>
                  <li>{zh ? '点击「导出患者记录快照」或切换至协作轨迹包，系统自动剥离 Case Truth 与密钥' : 'Export snapshot or trajectory — Case Truth and secrets are stripped automatically'}</li>
                  <li>{zh ? '导出完成后在此核验 SHA-256 清单、Parquet/NDJSON 文件清单并一键下载归档' : 'Inspect SHA-256 manifest, Parquet/NDJSON payloads, and download here'}</li>
                </ol>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
