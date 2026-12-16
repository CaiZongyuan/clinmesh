import { useState } from 'react'
import { ChevronDownIcon, ChevronUpIcon, AlertTriangleIcon } from 'lucide-react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { previsitSummarySchema, type PrevisitSummary as PrevisitSummaryData, type PrevisitSummaryFact } from '@clinmesh/contracts/previsit-summary'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { SessionContext } from '@clinmesh/contracts/his'
import { useQuery } from '@tanstack/react-query'
import { apiGet } from '../../shell/api-client.ts'
import { DocumentEntry } from './doctor-history-panel.tsx'
import { SourceLink } from './source-window.tsx'

type SessionItem = PrevisitSummaryData['sessions'][number]

// Remember manual compact/expanded preference per case across tab switches.
const collapsedStateByCase = new Map<string, boolean>()

interface DisplayRow {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly fullWidth?: boolean | undefined
  readonly conflict?: boolean | undefined
}

function buildStructuredRows(item: SessionItem, zh: boolean): {
  headline: string
  rows: DisplayRow[]
  compactTags: string[]
} {
  const facts = item.facts ?? []
  const byItem = (key: PrevisitSummaryFact['item']) => facts.filter(fact => fact.item === key)
  const joinValues = (list: PrevisitSummaryFact[]) => list.map(fact => fact.value).join('、')

  const complaintFact = byItem('complaint')[0]
  const onsetFact = byItem('onset')[0]
  const fallbackFirstLine = item.summary.split('\n')[0]?.replace(/^主诉\s+/, '').trim() ?? ''
  const headline = item.chiefComplaint?.trim()
    || (complaintFact ? `${complaintFact.value}${onsetFact && !complaintFact.value.includes(onsetFact.value) ? ` · ${onsetFact.value}` : ''}` : fallbackFirstLine)

  const featureParts: string[] = []
  const site = joinValues(byItem('site'))
  if (site) featureParts.push(`${zh ? '部位' : 'Site'} ${site}`)
  const radiation = joinValues(byItem('radiation'))
  if (radiation) featureParts.push(radiation)
  const trigger = joinValues(byItem('trigger'))
  if (trigger) featureParts.push(`${trigger.replace(/时$/, '')}${zh ? '诱发' : ''}`)
  const duration = joinValues(byItem('duration'))
  if (duration) featureParts.push(`${zh ? '每次约' : ''}${duration}`)
  const frequency = joinValues(byItem('frequency'))
  if (frequency) featureParts.push(frequency)
  const relief = joinValues(byItem('relief'))
  if (relief) featureParts.push(relief)
  const severity = joinValues(byItem('severity'))
  if (severity) featureParts.push(`${zh ? '程度 ' : ''}${severity}`)
  const associated = joinValues(byItem('associated'))
  if (associated) {
    featureParts.push(zh && /^(?:无|没有|否认)/.test(associated) ? associated : `${zh ? '伴随' : 'With '}${associated}`)
  }

  const rows: DisplayRow[] = []
  if (featureParts.length > 0) {
    rows.push({ key: 'features', label: zh ? '发作特点' : 'Characteristics', value: featureParts.join('，'), fullWidth: true })
  }

  const nowFacts = byItem('now')
  if (nowFacts.length > 0) {
    rows.push({ key: 'now', label: zh ? '目前情况' : 'Current status', value: joinValues(nowFacts) })
  }

  const pastFacts = byItem('pastHistory')
  if (pastFacts.length > 0) {
    rows.push({ key: 'pastHistory', label: zh ? '既往病史' : 'Past history', value: joinValues(pastFacts) })
  }

  const smokingFacts = byItem('smoking')
  if (smokingFacts.length > 0) {
    rows.push({ key: 'smoking', label: zh ? '个人史' : 'Social history', value: joinValues(smokingFacts) })
  }

  const familyFacts = byItem('familyHistory')
  if (familyFacts.length > 0) {
    rows.push({ key: 'familyHistory', label: zh ? '家族史' : 'Family history', value: joinValues(familyFacts), fullWidth: true })
  }

  const medFacts = byItem('medication')
  if (medFacts.length > 0) {
    rows.push({
      key: 'medication',
      label: zh ? '近期用药' : 'Medications',
      value: joinValues(medFacts),
      conflict: medFacts.some(fact => fact.conflict),
    })
  }

  const allergyFacts = byItem('allergy')
  if (allergyFacts.length > 0) {
    rows.push({
      key: 'allergy',
      label: zh ? '过敏史' : 'Allergies',
      value: joinValues(allergyFacts),
      conflict: allergyFacts.some(fact => fact.conflict),
    })
  }

  const reportFacts = byItem('report')
  if (reportFacts.length > 0) {
    rows.push({ key: 'report', label: zh ? '自带资料' : 'External info', value: joinValues(reportFacts), fullWidth: true })
  }

  const compactTags = [
    duration ? `${zh ? '每次' : ''}${duration}` : undefined,
    pastFacts.length > 0 ? joinValues(pastFacts) : undefined,
    smokingFacts.length > 0 ? joinValues(smokingFacts) : undefined,
  ].filter((value): value is string => Boolean(value))

  return { headline, rows, compactTags }
}

function PrevisitSessionCard({
  item,
  zh,
  memoryKey,
}: {
  item: SessionItem
  zh: boolean
  memoryKey: string
}) {
  const [collapsed, setCollapsed] = useState<boolean>(() => collapsedStateByCase.get(memoryKey) ?? false)
  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev
      collapsedStateByCase.set(memoryKey, next)
      return next
    })
  }

  const hasStructuredFacts = (item.facts?.length ?? 0) > 0
  const { headline, rows, compactTags } = buildStructuredRows(item, zh)
  const hasConflict = (item.facts ?? []).some(fact => fact.conflict)
  const respondentLabel = item.respondent === 'family'
    ? (zh ? '家属代填' : 'Family')
    : (zh ? '患者自述' : 'Patient')

  if (collapsed) {
    return (
      <div className="cm-previsit-compact flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5" data-previsit-collapsed="true">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 text-xs font-semibold text-muted-foreground">{zh ? '诊前小结' : 'Previsit'}</span>
          <span className="min-w-0 truncate text-sm font-semibold text-foreground">{headline || item.summary}</span>
          {compactTags.length > 0 ? (
            <span className="hidden text-xs text-muted-foreground sm:inline">
              · {compactTags.join(' · ')}
            </span>
          ) : null}
          {item.flags.length > 0 ? (
            <Badge variant="destructive" className="gap-1 px-1.5 py-0 text-[11px]">
              <AlertTriangleIcon aria-hidden="true" className="size-3" />
              <span>{item.flags.join('、')}</span>
            </Badge>
          ) : null}
          {hasConflict ? (
            <Badge variant="warning" className="px-1.5 py-0 text-[11px]">{zh ? '存在待核对冲突' : 'Conflict'}</Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {item.unresolved.length > 0 ? (
            <Badge variant="secondary" className="px-1.5 py-0 text-[11px] tabular-nums">
              {zh ? `待补问 ${item.unresolved.length} 项` : `${item.unresolved.length} to clarify`}
            </Badge>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={false}
            className="h-6 gap-0.5 px-1.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={toggleCollapsed}
          >
            <span>{zh ? '展开' : 'Expand'}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="cm-previsit-expanded space-y-2.5" data-previsit-collapsed="false">
      {/* Header strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">{zh ? '诊前小结' : 'Previsit summary'}</span>
          <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
            {respondentLabel}
          </Badge>
          {item.flags.length > 0 ? (
            <Badge variant="destructive" className="gap-1 px-1.5 py-0 text-[11px]">
              <AlertTriangleIcon aria-hidden="true" className="size-3" />
              <span>{item.flags.join('、')}</span>
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {item.sources.length > 0 ? (
            <SourceLink key={item.sessionId} zh={zh} title={zh ? '预问诊原话' : 'Original answers'} label={zh ? '预问诊原话' : 'Original answers'}>
              {item.sources.map(source => (
                <p className="mt-1.5 text-sm" key={`${source.answerId}-${source.item}`}>
                  <span className="block text-xs text-muted-foreground">#{source.turn} · v{source.version} · {source.question}</span>
                  <span>{source.quote}</span>
                </p>
              ))}
            </SourceLink>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={true}
            className="h-6 gap-0.5 px-1.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={toggleCollapsed}
          >
            <span>{zh ? '收起' : 'Collapse'}</span>
            <ChevronUpIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Main structured projection or clean legacy fallback */}
      {hasStructuredFacts && rows.length > 0 ? (
        <div className="space-y-2">
          {headline ? (
            <p className="text-[0.9375rem] leading-snug font-semibold text-foreground">{headline}</p>
          ) : null}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
            {rows.map(row => (
              <div
                key={row.key}
                className={row.fullWidth ? 'flex items-baseline gap-2 sm:col-span-2' : 'flex items-baseline gap-2'}
              >
                <dt className="w-16 shrink-0 text-xs font-medium text-muted-foreground">{row.label}</dt>
                <dd className={row.conflict ? 'min-w-0 flex-1 text-warning' : 'min-w-0 flex-1 text-foreground/90'}>
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <p className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground first-line:font-semibold first-line:text-foreground">
          {item.summary}
        </p>
      )}

      {/* Unresolved follow-up strip */}
      {item.unresolved.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">
            {zh ? `待补问 ${item.unresolved.length} 项` : `To clarify (${item.unresolved.length})`}
          </span>
          <span aria-hidden="true">·</span>
          <span>{item.unresolved.join('、')}</span>
        </div>
      ) : null}
    </div>
  )
}

export function PrevisitSummary({ session, caseId, zh, scope, patientId, canWrite, showDocumentEntry = true }: {
  session: SessionContext
  caseId: string
  zh: boolean
  scope: string
  patientId: string
  canWrite: boolean
  showDocumentEntry?: boolean | undefined
}) {
  const { workspaceId, epoch, actorId, practitionerRoleId, scenarioRunId } = session.actor
  const query = useQuery({
    queryKey: ['previsit', workspaceId, epoch, scenarioRunId, actorId, practitionerRoleId, caseId],
    queryFn: ({ signal }) => apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/previsit`, previsitSummarySchema, signal, { practitionerRoleId }),
    retry: false,
  })
  const documents = useQuery({
    queryKey: ['external-documents', scope, caseId], gcTime: 0, retry: false,
    refetchInterval: 15000,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`, externalDocumentsSchema, signal, { practitionerRoleId }),
  })
  const count = documents.isSuccess ? documents.data.documents.length : 0
  // 最后一份资料归档后隐藏入口，保留已打开的原件窗口，直到关闭或切换病例。
  const empty = !query.isError && !documents.isError && !query.data?.sessions.length && (!showDocumentEntry || !count)
  return (
    <section
      className={empty ? 'hidden' : 'flex flex-wrap items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm'}
      aria-label={zh ? '诊前小结' : 'Previsit summary'}
    >
      {documents.isError && <p role="status" className="text-xs text-warning">{zh ? '外院资料暂不可用' : 'External documents unavailable'}</p>}
      {query.isError ? (
        <p role="status" className="text-xs text-warning">{zh ? '诊前小结暂不可用，请当面核对。' : 'Previsit summary unavailable. Verify in person.'}</p>
      ) : (
        <div className="min-w-0 flex-1 basis-60 space-y-3 wrap-anywhere empty:hidden">
          {query.data?.sessions.map(item => (
            <PrevisitSessionCard
              key={`${caseId}:${item.sessionId}`}
              item={item}
              zh={zh}
              memoryKey={`${scope}:${caseId}:${item.sessionId}`}
            />
          ))}
        </div>
      )}
      {showDocumentEntry ? (
        <DocumentEntry key={JSON.stringify([scope, caseId])} canWrite={canWrite} patientId={patientId} caseId={caseId} scope={scope} zh={zh} count={count} />
      ) : null}
    </section>
  )
}
