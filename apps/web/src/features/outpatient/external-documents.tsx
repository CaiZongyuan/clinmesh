import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import { originalMaterialSchema, type findingReviewInputSchema, archiveDocumentResponseSchema, externalDocumentsSchema, metricReviewInputSchema, documentReviewResponseSchema, documentMetrics } from '@clinmesh/contracts/external-documents'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { SourceWindow } from './source-window.tsx'
import { invalidateReportedFactQueries } from '../cds/index.ts'
import { apiGet, apiGetBinary, apiMutation } from '../../shell/api-transport.ts'

type DocumentReview = z.infer<typeof metricReviewInputSchema>
type Item = z.infer<typeof externalDocumentsSchema>['documents'][number]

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
  type Decision = z.infer<typeof findingReviewInputSchema>['decision']
  const [keys] = useState(() => new Map<Decision, string>())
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
  if (original.isError) return <p role="alert">无法核对身份或原件，请重新打开。</p>
  const report = original.data
  if (!report) return <p role="status">正在读取原件…</p>
  const missing = report.finding === null
  return <div className="grid gap-3">
    <article className="grid gap-2 rounded-md border p-3">
      <h3 className="font-semibold">{report.title}</h3>
      <p>患者编号 {patientId} · {report.institution} · {report.date}</p>
      <p>报告所见 · 第 {report.page} 页</p>
      <p className="whitespace-pre-wrap">{report.finding ?? '缺少所见页，无法核实。请联系患者补交完整报告。'}</p>
    </article>
    {canWrite && !item.hasSupplement && !item.accepted?.length && !item.supplementOwner && <div className="flex gap-2">
      {missing ? <Button agentResponsibility data-agent-confirm="由本人负责补件" disabled={save.isPending}
        onClick={() => save.mutate('request-supplement')}>建立人工补件待办</Button>
      : !item.verifiedByMe ? <Button agentResponsibility data-agent-confirm="核实身份和原件" disabled={save.isPending}
        onClick={() => save.mutate('verify')}>核实身份和原件</Button>
      : <>
        <Button agentResponsibility data-agent-confirm="采信外院报告所见" disabled={save.isPending}
          onClick={() => save.mutate('adopt')}>采信报告所见</Button>
        <Button agentResponsibility variant="outline" data-agent-confirm="忽略外院报告所见" disabled={save.isPending}
          onClick={() => save.mutate('ignore')}>忽略所见</Button>
      </>}
    </div>}
    {save.data?.data.decision === 'ignore' && <p role="status">已忽略，未采信所见。</p>}
    {save.isError && <p role="alert">未确认写入，请核对最新版本后重试。</p>}
  </div>
}

function Original({ caseId, item, children }: { caseId: string; item: Item; children: React.ReactNode }) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const { documentId, version, size, mediaType } = item
  useEffect(() => {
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
  if (failed) return <p role="alert">原件不可用，请重新核对权限和版本。</p>
  if (!url) return <p role="status">正在读取原件…</p>
  return <div className="grid gap-3 lg:grid-cols-[3fr_2fr]">
    <div className="max-h-[61vh] overflow-auto">{mediaType === 'image/jpeg' ? <img src={url} alt="外院资料原件" className="w-full" />
    : <iframe title="外院 PDF 原件" className="h-[60vh] w-full" src={url} referrerPolicy="no-referrer" />}</div>
    {children}
  </div>
}

function Review({ item, caseId, patientId, path, refresh }: {
  item: Item; caseId: string; patientId: string; path: string; refresh: () => Promise<void>
}) {
  const [metric, setMetric] = useState<DocumentReview['metric']>('13457-7')
  const [unit, setUnit] = useState('mmol/L')
  const [value, setValue] = useState('')
  const [institution, setInstitution] = useState(item.institution ?? '')
  const [date, setDate] = useState(item.date ?? '')
  const [page, setPage] = useState('1')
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
      caseId, patientId, metric, unit, date: date || null, institution: institution.trim() || null,
      decision, documentId: item.documentId, version: item.version, page: Number(page), value: Number(value),
      previousFactId: previous?.factId ?? null,
    })
    if (!parsed.success) return notify('请核对页码、正数值和单位。采信需要报告日期。')
    const intent = { input: parsed.data, idempotencyKey: crypto.randomUUID() }
    setPending(intent)
    if (decision === 'ignore') save.mutate(intent)
  }
  return <section className="grid content-start gap-3">
    <h3 className="font-semibold">对照原件逐项核对</h3>
    <p className="text-muted-foreground">请先核对患者身份。机构和报告日期未提供时留空。</p>
    <label>报告机构<Input value={institution} maxLength={120} placeholder="机构不详" disabled={!!pending} onChange={e => setInstitution(e.target.value)} /></label>
    <div className="grid grid-cols-[2fr_1fr] gap-2">
      <label>报告日期<Input type="date" value={date} disabled={!!pending} onChange={e => setDate(e.target.value)} /></label>
      <label>原件页码<Input type="number" min={1} value={page} disabled={!!pending} onChange={e => setPage(e.target.value)} /></label>
    </div>
    <div className="flex flex-wrap gap-1" role="group" aria-label="报告指标">
      {(Object.keys(documentMetrics) as DocumentReview['metric'][]).map(code => <Button key={code} size="sm"
        variant={metric === code ? 'default' : 'outline'} disabled={!!pending} aria-pressed={metric === code}
        onClick={() => { setMetric(code); setUnit(documentMetrics[code].units[0]!); setValue(''); notify('') }}>
        {documentMetrics[code].label}</Button>)}
    </div>
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1">指标值<Input type="number" step="any" value={value} disabled={!!pending} onChange={e => setValue(e.target.value)} /></label>
      {definition.units.map(choice => <Button key={choice} variant={unit === choice ? 'default' : 'outline'}
        disabled={!!pending} aria-pressed={unit === choice} onClick={() => setUnit(choice)}>{choice}</Button>)}
    </div>
    {pending ? <>
      <p>第 {item.version} 版 · 第 {page} 页 · {definition.label} {value} {unit}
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
    {notice && <p role="status">{notice}</p>}
    {save.isError && <p role="alert">未确认写入。请核对版本和日期，回执丢失可重试。</p>}
  </section>
}

type Props = { caseId: string; scope: string; close: () => void; patientId?: string; zh?: boolean; canWrite?: boolean }

export default function ExternalDocuments({ caseId, patientId, scope, close, canWrite = true, zh = true }: Props) {
  const path = `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`
  const client = useQueryClient()
  const [selected, select] = useState<string>()
  const list = useQuery({ queryKey: ['external-documents', scope, caseId], retry: false, gcTime: 0,
    refetchInterval: selected ? 3000 : false, queryFn: ({ signal }) => apiGet(path, externalDocumentsSchema, signal) })
  const denied = list.isError || list.isPaused || list.data?.documents.some(item => patientId && item.patientId !== patientId)
  const items = denied ? [] : list.data?.documents ?? []
  const active = items.find(item => item.documentId === selected && item.available)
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
    await Promise.all([list.refetch(), invalidateReportedFactQueries(client, scope, { kind: 'outpatient', caseId })])
  }
  const archive = useMutation({ retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: ({ documentId, version }: Item) => apiMutation(`${path}/archive`, archiveDocumentResponseSchema,
      { input: { documentId, version } }, { idempotencyKey: crypto.randomUUID() }),
    onSettled: refresh,
  })
  return <SourceWindow title={zh ? '外院资料' : 'External documents'} heading={zh ? '外院资料 · ' + (active ? '核对原件' : '本次挂号') : 'External documents'}
    close={close} back={active ? () => select(undefined) : undefined} zh={zh} wide>
    {archive.isError && <p role="alert">归档失败，请核对最新版本。</p>}
    {denied ? <p role="alert">无法确认当前查看权限。</p> : list.isPending ? <p>正在读取…</p>
      : !items.length ? <p className="p-4">暂无待核对资料</p> : (active ? [active] : items).map(item =>
        <section key={item.documentId + ':' + item.version} className="grid gap-2 border-b p-4 text-sm">
          <strong>患者上传 · {item.mediaType === 'application/json' ? '文字报告' : item.mediaType === 'image/jpeg' ? '图片' : 'PDF'} · 第 {item.version} 版</strong>
          <p>患者填写 · {item.institution ?? '机构不详'} · {item.date ?? '报告日期不详'}</p>
          <p>上传于 {new Date(item.uploadedAt).toLocaleString()} · {item.documentId.slice(0, 8)}{item.supplements && ` · 补件关联 ${item.supplements.slice(0, 8)}`}</p>
          {item.supplementOwner && !item.hasSupplement && <p>待人工补件 · 责任人 {item.supplementOwner} · 请联系患者核对所见页。</p>}
          {item.hasSupplement ? <p>已有补件，原采信项失效，请核对完整报告和相关草稿。</p> : item.available &&
            item.accepted?.map(entry => <p key={entry.factId}>已采信 · {entry.description}</p>)}
          {!active ? <div className="flex gap-2">
            <Button disabled={!item.available || archive.isPending} onClick={() => select(item.documentId)}>
              {item.available ? '查看原件' : '原件已过期'}</Button>
            <Button agentResponsibility variant="outline" data-agent-confirm="忽略归档" disabled={!canWrite || archive.isPending || (!!item.supplementOwner && !item.hasSupplement)}
              onClick={() => archive.mutate(item)}>忽略归档</Button>
          </div> : item.mediaType === 'application/json'
            ? <TextOriginal item={item} caseId={caseId} path={path} canWrite={canWrite} refresh={refresh} />
            : <Original caseId={caseId} item={item}>
            {canWrite && !item.hasSupplement && item.patientId && <Review item={item} caseId={caseId} patientId={item.patientId} path={path} refresh={refresh} />}
          </Original>}
        </section>)}
  </SourceWindow>
}
