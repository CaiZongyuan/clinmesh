import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, FileText, ShieldCheck } from 'lucide-react'
import type { z } from 'zod'
import {
  archiveDocumentResponseSchema,
  documentMetrics,
  documentReviewResponseSchema,
  externalDocumentsSchema,
  metricReviewInputSchema,
  originalMaterialSchema,
  findingReviewInputSchema,
} from '@clinmesh/contracts/external-documents'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Field, FieldError, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { Input } from '@clinmesh/ui/components/input'
import { Separator } from '@clinmesh/ui/components/separator'
import { invalidateReportedFactQueries } from '../cds/index.ts'
import { apiGet, apiGetBinary, apiMutation } from '../../shell/api-transport.ts'
import { SourceWindow, type FocusRestoreSnapshot } from './source-window.tsx'

type DocumentReview = z.infer<typeof metricReviewInputSchema>
type Item = z.infer<typeof externalDocumentsSchema>['documents'][number]
type MaterialReport = z.infer<typeof originalMaterialSchema>

function deriveDiagnosticImpression(report: MaterialReport): string {
  if (report.finding === null) return '原件缺少检查所见内容，无法形成诊断印象。'
  if (report.stenosis === 'severe') {
    return '冠状动脉局部管腔重度狭窄（详见上述检查所见，请结合临床症状与心肌缺血功能评估）。'
  }
  if (report.stenosis === 'moderate') {
    return '冠状动脉局部管腔中度狭窄（详见上述检查所见，请结合临床症状与心肌缺血功能评估）。'
  }
  if (report.stenosis === 'none-significant') {
    return '冠状动脉未见明显管腔狭窄（详见上述检查所见，请结合临床症状与危险因素综合评估）。'
  }
  const sentences = report.finding
    .split(/[。；]/)
    .map(part => part.trim())
    .filter(Boolean)
  const conclusion = sentences.length > 1 ? sentences.at(-1) : undefined
  return conclusion ? `${conclusion}（详见上述检查所见，以原件正文为准）。` : '详见上述检查所见（以原件正文为准）。'
}

function TextOriginal({ caseId, item, path, canWrite, refresh }: {
  caseId: string; item: Item; path: string; canWrite: boolean; refresh: () => Promise<void>
}) {
  const { documentId, version, patientId } = item
  const original = useQuery({
    queryKey: ['external-original', caseId, patientId, documentId, version], retry: false, gcTime: 0, staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const bytes = await apiGetBinary(`/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/originals/${documentId}/${version}`, signal)
      if (bytes.length !== item.size) throw new Error('Size mismatch')
      const data = originalMaterialSchema.parse(JSON.parse(new TextDecoder().decode(bytes)))
      if (data.patientId !== patientId || data.date !== item.date || data.institution !== item.institution) throw new Error('Source mismatch')
      return data
    },
  })
  type Decision = Extract<z.infer<typeof findingReviewInputSchema>['decision'], 'verify-and-adopt' | 'ignore'>
  const [keys] = useState(() => new Map<Decision, string>())
  const [checks, setChecks] = useState({ identity: false, origin: false, integrity: false, finding: false })
  useEffect(() => {
    setChecks({ identity: false, origin: false, integrity: false, finding: false })
  }, [documentId, version, patientId])

  const save = useMutation({
    retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: (decision: Decision) => {
      const idempotencyKey = keys.get(decision) ?? crypto.randomUUID()
      keys.set(decision, idempotencyKey)
      return apiMutation(path + '/review', documentReviewResponseSchema, {
        input: { patientId, documentId, version, metric: 'external-report-finding', decision, page: original.data?.page },
      }, { idempotencyKey })
    },
    onSuccess: (_, decision) => keys.delete(decision),
    onSettled: refresh,
  })

  if (original.isError) return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-destructive">无法核对身份或原件，请重新打开。</p>
  const report = original.data
  if (!report) return <p role="status" className="text-muted-foreground">正在读取原件…</p>

  const missing = report.finding === null
  const allChecked = checks.identity && checks.origin && checks.integrity && checks.finding
  const adopted = (item.accepted?.length ?? 0) > 0
  const canVerifyAndAdopt = canWrite && !missing && !item.hasSupplement && !adopted

  return <div className="grid gap-4">
    {/* 仿真医院外院检查报告单纸面排版 */}
    <article
      aria-label="外院检查报告单"
      className="overflow-hidden rounded-lg border border-border bg-card shadow-sm"
    >
      <header className="space-y-1.5 border-b-2 border-border px-5 py-4 text-center">
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Badge variant="secondary">患者上传 · 外院原件</Badge>
          <Badge variant="outline">第 {item.edition ?? item.version} 版</Badge>
          <Badge variant="info">原件已查看</Badge>
          {adopted && !item.hasSupplement && <Badge variant="success">已核实采信</Badge>}
          {item.hasSupplement && <Badge variant="warning">已被替换失效</Badge>}
        </div>
        <h3 className="text-lg font-semibold tracking-wide text-foreground">{report.institution}</h3>
        <p className="text-sm font-medium tracking-widest text-muted-foreground">外院检查报告单</p>
      </header>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-border/80 bg-muted/30 px-5 py-3 text-xs sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">患者编号</dt>
          <dd className="mt-0.5 font-mono font-medium text-foreground">{patientId}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">检查项目</dt>
          <dd className="mt-0.5 font-medium text-foreground">{report.title}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">报告日期</dt>
          <dd className="mt-0.5 font-medium tabular-nums text-foreground">{report.date}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">原件页码</dt>
          <dd className="mt-0.5 font-medium tabular-nums text-foreground">第 {report.page} 页</dd>
        </div>
      </dl>

      <div className="space-y-4 px-5 py-4">
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">检查所见</h4>
            <span className="text-xs text-muted-foreground">报告所见 · 第 {report.page} 页</span>
          </div>
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
            {report.finding ?? '该原件缺少所见内容，无法核实采信。'}
          </p>
        </section>

        <Separator />

        <section className="space-y-1.5">
          <h4 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">诊断印象</h4>
          <p className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-sm font-medium leading-relaxed text-foreground">
            {deriveDiagnosticImpression(report)}
          </p>
        </section>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-muted/20 px-5 py-2.5 text-xs text-muted-foreground">
        <span>审核署名：外院报告审核医师（外院纸面原件，无本院电子签章）</span>
        <span className="font-mono">单据号 {item.documentId.slice(0, 8)}</span>
      </footer>
    </article>

    {/* 第二步：同屏核对清单 + 单次确认核实并采信 / 忽略 */}
    {canVerifyAndAdopt && <section
      aria-label="核验并采信外院所见"
      className="grid gap-3 rounded-lg border border-info/30 bg-info/5 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-foreground">
          <ShieldCheck className="size-4 text-info" aria-hidden="true" />
          <span>核对原件信息并确认采信</span>
        </div>
        <span className="text-xs text-muted-foreground">确认后在同一事务内独立留痕查看、核实与采信 3 项审计事实</span>
      </div>

      <div className="grid gap-2 text-sm">
        <label className="flex cursor-pointer items-start gap-2.5">
          <Checkbox
            checked={checks.identity}
            disabled={save.isPending}
            onCheckedChange={checked => setChecks(prev => ({ ...prev, identity: checked }))}
          />
          <span>患者身份一致（患者编号 <span className="font-mono">{patientId}</span>）</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2.5">
          <Checkbox
            checked={checks.origin}
            disabled={save.isPending}
            onCheckedChange={checked => setChecks(prev => ({ ...prev, origin: checked }))}
          />
          <span>出具机构与报告日期一致（{report.institution} · {report.date}）</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2.5">
          <Checkbox
            checked={checks.integrity}
            disabled={save.isPending}
            onCheckedChange={checked => setChecks(prev => ({ ...prev, integrity: checked }))}
          />
          <span>原件完整且页码无误（第 {report.page} 页）</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2.5">
          <Checkbox
            checked={checks.finding}
            disabled={save.isPending}
            onCheckedChange={checked => setChecks(prev => ({ ...prev, finding: checked }))}
          />
          <span>已核对关键检查所见与诊断印象，确认纳入本次临床依据</span>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          agentResponsibility
          data-agent-confirm="核实并采信外院报告所见"
          disabled={!allChecked || save.isPending}
          onClick={() => save.mutate('verify-and-adopt')}
        >
          核实并采信所见
        </Button>
        <Button
          agentResponsibility
          variant="outline"
          data-agent-confirm="忽略外院报告所见"
          disabled={save.isPending}
          onClick={() => save.mutate('ignore')}
        >
          忽略所见
        </Button>
      </div>
    </section>}

    {save.data?.data.decision === 'ignore' && <p role="status" className="text-sm text-muted-foreground">已忽略，未采信所见。</p>}
    {save.isError && <p role="alert" className="text-sm text-destructive">未确认写入，请核对最新版本后重试。</p>}
  </div>
}

function Original({ caseId, item, children }: { caseId: string; item: Item; children: React.ReactNode }) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const { documentId, version, size, mediaType } = item
  useEffect(() => {
    setUrl(undefined)
    setFailed(false)
    const controller = new AbortController()
    let objectUrl: string | undefined
    void apiGetBinary(`/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/originals/${documentId}/${version}`, controller.signal)
      .then(bytes => {
        if (controller.signal.aborted) return
        if (bytes.length !== size) throw new Error('Size mismatch')
        objectUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mediaType }))
        setUrl(objectUrl)
      }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [caseId, documentId, version, mediaType, size])
  if (failed) return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-destructive">原件不可用，请重新核对权限和版本。</p>
  if (!url) return <p role="status" className="text-muted-foreground">正在读取原件…</p>
  return <div className={item.supplements
    ? 'grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px]'
    : 'grid gap-4 lg:grid-cols-[3fr_2fr]'}>
    <div className="max-h-[61vh] overflow-auto rounded-lg border border-border bg-muted/20 p-1">
      {mediaType === 'image/jpeg'
        ? <img src={url} alt="外院资料原件" className="w-full rounded" />
        : <iframe title="外院 PDF 原件" className="h-[60vh] w-full rounded" src={url} referrerPolicy="no-referrer" />}
    </div>
    {children}
  </div>
}

function OriginalReview(props: Omit<React.ComponentProps<typeof Review>, 'origin'>) {
  const origin = useReportOrigin(props.item)
  return <Review {...props} origin={origin} />
}

function useReportOrigin(item: Item) {
  const [institution, setInstitution] = useState(item.institution ?? '')
  const [date, setDate] = useState(item.date ?? '')
  const [page, setPage] = useState('1')
  return { institution, setInstitution, date, setDate, page, setPage }
}

function Review({ item, caseId, patientId, path, refresh, checks, origin }: {
  origin: ReturnType<typeof useReportOrigin>
  checks?: DocumentReview['checks']
  item: Item; caseId: string; patientId: string; path: string; refresh: () => Promise<void>
}) {
  const [metric, setMetric] = useState<DocumentReview['metric']>('13457-7')
  const [unit, setUnit] = useState('mmol/L')
  const [value, setValue] = useState('')
  const { institution, setInstitution, date, setDate, page, setPage } = origin
  const [pending, setPending] = useState<{ input: DocumentReview; idempotencyKey: string }>()
  const [notice, notify] = useState('')
  const previous = item.accepted?.find(entry => entry.metric === metric)
  const definition = documentMetrics[metric]
  const save = useMutation({
    retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: ({ input: { caseId: _caseId, ...input }, idempotencyKey }: NonNullable<typeof pending>) =>
      apiMutation(path + '/review', documentReviewResponseSchema, { input }, { idempotencyKey }),
    onSuccess: result => {
      setPending(undefined)
      setValue('')
      notify(result.data.decision === 'ignore' ? '已忽略此次录入，原记录未改变。' : '核验完成。')
    },
    onSettled: refresh,
  })
  function prepare(decision: DocumentReview['decision']) {
    notify('')
    const parsed = metricReviewInputSchema.safeParse({
      caseId, patientId, metric, unit, checks, date: date || null, institution: institution.trim() || null,
      decision, documentId: item.documentId, version: item.version, page: Number(page), value: Number(value),
      previousFactId: previous?.factId ?? null,
    })
    if (!parsed.success) return notify('请核对页码、正数值和单位。采信需要报告日期。')
    const intent = { input: parsed.data, idempotencyKey: crypto.randomUUID() }
    setPending(intent)
    if (decision === 'ignore') save.mutate(intent)
  }
  return <section className="grid content-start gap-3 rounded-lg border border-border bg-card p-3.5">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-semibold text-foreground">对照原件逐项核对</h3>
      <Badge variant="info">原件已查看</Badge>
    </div>
    <p className="text-xs text-muted-foreground">请先核对患者身份、机构、日期与页码。确认后同事务记录查看、核实与采信。</p>
    <label className="grid gap-1 text-xs font-medium">报告机构<Input value={institution} maxLength={120} placeholder="机构不详" disabled={!!pending} onChange={e => setInstitution(e.target.value)} /></label>
    <div className="grid grid-cols-[2fr_1fr] gap-2">
      <label className="grid gap-1 text-xs font-medium">报告日期<Input type="date" value={date} disabled={!!pending} onChange={e => setDate(e.target.value)} /></label>
      <label className="grid gap-1 text-xs font-medium">原件页码<Input type="number" min={1} value={page} disabled={!!pending} onChange={e => setPage(e.target.value)} /></label>
    </div>
    <div className="flex flex-wrap gap-1" role="group" aria-label="报告指标">
      {(Object.keys(documentMetrics) as DocumentReview['metric'][]).map(code => <Button key={code} size="sm"
        variant={metric === code ? 'default' : 'outline'} disabled={!!pending} aria-pressed={metric === code}
        onClick={() => { setMetric(code); setUnit(documentMetrics[code].units[0]!); setValue(''); notify('') }}>
        {documentMetrics[code].label}</Button>)}
    </div>
    <div className="flex items-end gap-2">
      <label className="grid min-w-0 flex-1 gap-1 text-xs font-medium">指标值<Input type="number" step="any" value={value} disabled={!!pending} onChange={e => setValue(e.target.value)} /></label>
      {definition.units.map(choice => <Button key={choice} variant={unit === choice ? 'default' : 'outline'}
        disabled={!!pending} aria-pressed={unit === choice} onClick={() => setUnit(choice)}>{choice}</Button>)}
    </div>
    {pending ? <>
      <p className="rounded-md bg-muted/40 p-2.5 text-xs leading-relaxed text-foreground">第 {item.edition ?? item.version} 版 · 第 {page} 页 · {definition.label} {value} {unit}
        {pending.input.decision === 'adopt' && '。确认患者和原件一致后，此项可用于适用的临床计算。'}</p>
      <div className="flex gap-2">
        <Button agentResponsibility disabled={save.isPending} data-agent-confirm="人工核验外院指标" onClick={() => save.mutate(pending)}>
          {pending.input.decision === 'adopt' ? '确认采信' : '重试忽略'}</Button>
        <Button variant="outline" disabled={save.isPending} onClick={() => { setPending(undefined); save.reset() }}>返回修改</Button>
      </div>
    </> : <div className="flex gap-2">
      <Button agentResponsibility onClick={() => prepare('adopt')}>{previous ? '更正已采信项' : '采信此项'}</Button>
      <Button agentResponsibility variant="outline" data-agent-confirm="忽略本次录入" onClick={() => prepare('ignore')}>忽略此项</Button>
    </div>}
    {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    {save.isError && <p role="alert" className="text-xs text-destructive">未确认写入。请核对版本和日期，回执丢失可重试。</p>}
  </section>
}

const verification = [
  ['identity', '姓名、性别、年龄一致'],
  ['origin', '检查日期与机构可辨认'],
  ['finding', '结论与所见一致'],
] as const

function ReplacementReview({ item, prior, path, caseId, refresh, ignore, busy }: {
  item: Item; prior: Item | undefined; path: string; caseId: string; refresh: () => Promise<void>
  ignore: () => void; busy: boolean
}) {
  const [checked, setChecked] = useState({ identity: false, origin: false, finding: false })
  const adopted = item.accepted?.some(entry => entry.metric === 'external-report-finding')
  const [metric, setMetric] = useState(false)
  const origin = useReportOrigin(item)
  const { institution, setInstitution, date, setDate, page, setPage } = origin
  const [finding, setFinding] = useState('')
  const [keys] = useState(() => new Map<string, string>())
  const save = useMutation({
    retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: (input: z.infer<typeof findingReviewInputSchema>) => {
      const { caseId: _caseId, ...body } = input
      const key = JSON.stringify(input)
      const idempotencyKey = keys.get(key) ?? crypto.randomUUID()
      keys.set(key, idempotencyKey)
      return apiMutation(path + '/review', documentReviewResponseSchema, { input: body }, { idempotencyKey })
    },
    onSettled: refresh,
  })
  const pending = busy || save.isPending
  const checks = verification.every(([key]) => checked[key]) ? { identity: true, origin: true, finding: true } as const : undefined
  const validPage = findingReviewInputSchema.shape.page.safeParse(Number(page)).success
  const input = findingReviewInputSchema.safeParse({
    caseId, documentId: item.documentId, version: item.version, patientId: item.patientId, page: Number(page),
    metric: 'external-report-finding', decision: 'verify-and-adopt', checks,
    transcription: { institution, date, title: item.title ?? prior?.title ?? '外院报告', finding },
  })
  return <div className="grid min-w-0 content-start gap-3 border-l border-border pl-3 text-sm">
    {verification.map(([key, label]) => <label key={key} className="flex cursor-pointer items-center gap-2">
      <Checkbox checked={checked[key]} disabled={pending} onCheckedChange={value => setChecked(prev => ({ ...prev, [key]: value }))} />
      {label}
    </label>)}
    {(metric || adopted) && item.patientId && checks
      ? <Review item={item} caseId={caseId} patientId={item.patientId} path={path} refresh={refresh} checks={checks} origin={origin} />
      : !adopted && <>
        <details className="text-xs">
          <summary className="cursor-pointer font-medium text-primary">录入所见</summary>
          <FieldGroup className="mt-2 gap-2">
            <Field className="gap-1">
              <FieldLabel htmlFor={item.documentId + '-issuer'}>报告机构</FieldLabel>
              <Input id={item.documentId + '-issuer'} disabled={pending} maxLength={120} value={institution}
                aria-invalid={!institution.trim()} onChange={e => setInstitution(e.target.value)} />
              {!institution.trim() && <FieldError>请填写报告机构</FieldError>}
            </Field>
            <div className="grid grid-cols-[2fr_1fr] gap-2">
              <Field className="gap-1">
                <FieldLabel htmlFor={item.documentId + '-date'}>报告日期</FieldLabel>
                <Input id={item.documentId + '-date'} disabled={pending} type="date" value={date}
                  aria-invalid={!date} onChange={e => setDate(e.target.value)} />
                {!date && <FieldError>请选择日期</FieldError>}
              </Field>
              <Field className="gap-1">
                <FieldLabel htmlFor={item.documentId + '-page'}>页码</FieldLabel>
                <Input id={item.documentId + '-page'} disabled={pending} type="number" min={1} max={9999} value={page}
                  aria-invalid={!validPage} onChange={e => setPage(e.target.value)} />
                {!validPage && <FieldError>请核对页码</FieldError>}
              </Field>
            </div>
            <Field className="gap-1">
              <FieldLabel htmlFor={item.documentId + '-finding'}>报告所见</FieldLabel>
              <Textarea id={item.documentId + '-finding'} disabled={pending} maxLength={4000} value={finding}
                aria-invalid={!finding.trim()} onChange={e => setFinding(e.target.value)} />
              {!finding.trim() && <FieldError>请录入报告所见</FieldError>}
            </Field>
          </FieldGroup>
        </details>
        <div className="flex items-center gap-2">
          <Button size="sm" agentResponsibility data-agent-confirm="采信外院报告所见" disabled={!checks || !input.success || pending}
            onClick={() => input.success && save.mutate(input.data)}>采信</Button>
          <Button size="sm" variant="outline" data-agent-confirm="忽略归档" disabled={pending} onClick={ignore}>忽略</Button>
        </div>
      </>}
    {checks && !adopted && <Button size="xs" variant="link" disabled={pending} onClick={() => setMetric(!metric)}>{metric ? '返回所见' : '录入指标'}</Button>}
    {prior?.withdrawn && <p className="border-t border-border pt-3 text-xs text-muted-foreground">
      第 {prior.edition ?? prior.version} 版 {uploadTime(prior)} · <s>已采信</s> 已撤回
    </p>}
    {save.isError && <p role="alert" className="text-destructive">未确认写入，请刷新资料列表。</p>}
  </div>
}

function latestReplacement(items: Item[], id: string) {
  const children = new Map(items.map(row => [row.supplements, row]))
  let candidate = children.get(id)
  while (candidate?.hasSupplement && children.delete(id)) {
    id = candidate.documentId
    candidate = children.get(id)
  }
  return candidate?.available ? candidate.documentId : undefined
}

function uploadTime(item: Item) {
  return new Date(item.uploadedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

type Props = {
  caseId: string
  scope: string
  close: () => void
  patientId?: string
  zh?: boolean
  canWrite?: boolean
  restoreTarget?: FocusRestoreSnapshot | undefined
  initialDocumentId?: string | undefined
}

export default function ExternalDocuments({ caseId, patientId, scope, close, canWrite = true, zh = true, restoreTarget, initialDocumentId }: Props) {
  const path = `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`
  const client = useQueryClient()
  const [selected, select] = useState<string | undefined>(initialDocumentId)
  const list = useQuery({
    queryKey: ['external-documents', scope, caseId],
    retry: false,
    gcTime: 0,
    refetchInterval: selected ? 3000 : false,
    queryFn: ({ signal }) => apiGet(path, externalDocumentsSchema, signal),
  })
  const denied = list.isError || list.isPaused || list.data?.documents.some(item => patientId && item.patientId !== patientId)
  const items = denied ? [] : list.data?.documents ?? []
  const active = items.find(item => item.documentId === selected && item.available)

  // 切换病例或患者时立即关闭原件展示
  useEffect(() => {
    select(initialDocumentId)
  }, [caseId, patientId, initialDocumentId])

  useEffect(() => {
    const hide = () => select(undefined)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', hide)
    }
  }, [])

  async function refresh() {
    await Promise.all([
      list.refetch(),
      invalidateReportedFactQueries(client, scope, { kind: 'outpatient', caseId }),
      client.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] }),
    ])
  }

  const archive = useMutation({
    retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: ({ documentId, version }: Item) => apiMutation(`${path}/archive`, archiveDocumentResponseSchema,
      { input: { documentId, version } }, { idempotencyKey: crypto.randomUUID() }),
    onSettled: refresh,
  })

  const latest = active?.supplements && !active.hasSupplement ? active : undefined
  const prior = items.find(row => row.documentId === latest?.supplements)
  return <SourceWindow
    title={zh ? '外院资料' : 'External documents'}
    meta={latest && <Badge variant={latest.accepted?.length ? 'success' : 'warning'}>
      第 {latest.edition ?? latest.version} 版 · {latest.accepted?.length ? '已核实采信' : '待核验'}
    </Badge>}
    heading={latest ? latest.title ?? prior?.title ?? '外院资料' : zh ? '外院资料 · ' + (active ? '核对原件' : '本次挂号') : 'External documents'}
    close={close}
    back={active ? () => select(undefined) : undefined}
    zh={zh}
    wide={latest ? 'report' : true}
    restoreTarget={restoreTarget}
  >
    {archive.isError && <p role="alert" className="mx-4 mt-3 rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-sm text-destructive">归档失败，请核对最新版本。</p>}
    {denied ? <p role="alert" className="p-4 text-sm text-destructive">无法确认当前查看权限。</p>
      : list.isPending ? <p className="p-4 text-sm text-muted-foreground">正在读取…</p>
      : !items.length ? <p className="p-4 text-sm text-muted-foreground">暂无待核对资料</p>
      : latest ? <section key={latest.documentId} className="grid gap-3 p-4">
        <div className="flex gap-3 text-xs text-muted-foreground">
          {latest.institution && <span>{latest.institution}</span>}
          {latest.date && <span>{latest.date}</span>}
          <span>患者 {uploadTime(latest)} 补传</span>
        </div>
        <Original caseId={caseId} item={latest}>
          {canWrite && <ReplacementReview item={latest} prior={prior} caseId={caseId} path={path} refresh={refresh}
            ignore={() => archive.mutate(latest)} busy={archive.isPending} />}
          {latest.accepted?.map(entry => <p key={entry.factId} className="text-sm">已采信 · {entry.description}</p>)}
        </Original>
      </section>
      : (active ? [active] : items).map(item => {
        const mediaLabel = item.mediaType === 'application/json' ? '文字报告' : item.mediaType === 'image/jpeg' ? '图片' : 'PDF'
        const destination = item.hasSupplement ? latestReplacement(items, item.documentId) : undefined
        return <section key={item.documentId + ':' + item.version} className="grid gap-3 border-b border-border p-4 text-sm last:border-b-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <FileText className="size-4 text-info" aria-hidden="true" />
              <strong>患者上传 · {mediaLabel} · 第 {item.edition ?? item.version} 版</strong>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {item.hasSupplement ? <Badge variant="warning">原件已替换失效</Badge>
                : !item.available ? <Badge variant="destructive">原件已过期</Badge>
                : item.accepted?.length ? <Badge variant="success">已核实采信</Badge>
                : item.viewedByMe ? <Badge variant="info">已查看待采信</Badge>
                : <Badge variant="secondary">待核验</Badge>}
            </div>
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>患者填写 · {item.institution ?? '机构不详'} · {item.date ?? '报告日期不详'}</span>
            <span>{zh ? '上传于' : 'Uploaded'} {formatClinicalDateTime(item.uploadedAt, zh ? 'zh-CN' : 'en-US')} · {item.documentId.slice(0, 8)}{item.supplements && ` · 替换自 ${item.supplements.slice(0, 8)}`}</span>
          </div>

          {item.hasSupplement ? <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
              原件已被新版本替换，旧版采信依据已立即失效，受影响草稿与诊疗建议需重新核对。历史版本与批注已保留。
            </span>
            {active && <span role="alert">旧窗口已失效，请刷新。</span>}
            {destination && <Button size="xs" variant="outline" onClick={() => select(destination)}>{active ? '刷新' : '查看新版本'}</Button>}
          </div> : item.available && item.accepted?.map(entry => <p key={entry.factId} className="flex items-start gap-1.5 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>已采信 · {entry.description}</span>
          </p>)}

          {!active ? <div className="flex flex-wrap gap-2">
            <Button disabled={!item.available || archive.isPending} onClick={() => select(item.documentId)}>
              {item.available ? '查看原件' : '原件已过期'}
            </Button>
            <Button agentResponsibility variant="outline" data-agent-confirm="忽略归档" disabled={!canWrite || archive.isPending}
              onClick={() => archive.mutate(item)}>忽略归档</Button>
          </div> : item.mediaType === 'application/json'
            ? <TextOriginal item={item} caseId={caseId} path={path} canWrite={canWrite} refresh={refresh} />
            : <Original caseId={caseId} item={item}>
              {canWrite && !item.hasSupplement && item.patientId && <OriginalReview item={item} caseId={caseId} patientId={item.patientId} path={path} refresh={refresh} />}
            </Original>}
        </section>
      })}
  </SourceWindow>
}
