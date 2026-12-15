import { SparklesIcon } from 'lucide-react'
import { SourceLink } from './source-window.tsx'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type { SessionContext } from '@clinmesh/contracts/his'
import { useQuery } from '@tanstack/react-query'
import { apiGet } from '../../shell/api-client.ts'
import { DocumentEntry } from './doctor-history-panel.tsx'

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
  return <section className={empty ? 'hidden' : "flex flex-wrap items-start gap-2 rounded-xl border border-info/20 bg-info/5 px-4 py-3 text-sm"} aria-label={zh ? '诊前小结' : 'Previsit summary'}>
    {documents.isError && <p role="status">{zh ? '外院资料暂不可用' : 'External documents unavailable'}</p>}
    {query.isError ? <p role="status">{zh ? '诊前小结暂不可用，请当面核对。' : 'Previsit summary unavailable. Verify in person.'}</p> :
    <div className="min-w-0 flex-1 basis-60 wrap-anywhere empty:hidden">
      {query.data?.sessions.map(item => <div key={item.sessionId}>
        <div>
          <span className="inline-flex items-center gap-1.5 font-semibold text-info"><SparklesIcon className="size-4" aria-hidden="true" />{zh ? '诊前小结 · 待采信' : 'Previsit · unverified'}</span>
          <span className="text-muted-foreground"> · {item.roleplayMode === 'simulated-agent' ? (item.rounds === 1 ? (zh ? '合成人设' : 'Synthetic persona') : (zh ? 'AI 患者 · 合成原答' : 'Simulated patient')) : item.respondent === 'family'
            ? (zh ? '家属代填' : 'Family') : (zh ? '本人填写' : 'Patient')}</span>
          {item.flags.length > 0 && <strong className="text-destructive"> · {item.flags.join('、')}</strong>}
        </div>
        <p className="my-1.5 whitespace-pre-line leading-relaxed text-muted-foreground first-line:font-semibold first-line:text-foreground">{item.summary}</p>
        {item.unresolved.length > 0 && <p className="mb-1 text-xs text-muted-foreground">{zh ? `待补问 ${item.unresolved.length} 项` : 'To clarify'} · {item.unresolved.join('、')}</p>}
        {!!item.sources.length && <SourceLink key={item.sessionId} zh={zh} title={zh ? '预问诊原话' : 'Original answers'} label={zh ? '预问诊原话' : 'Original answers'}>
          {item.sources.map(source => <p className="mt-1" key={`${source.answerId}-${source.item}`}>
            <span className="text-muted-foreground" >#{source.turn} · v{source.version} · {source.question}</span><br />{source.quote}</p>)}
        </SourceLink>}
      </div>)}
    </div>}
    {showDocumentEntry ? <DocumentEntry key={JSON.stringify([scope, caseId])} canWrite={canWrite} patientId={patientId} caseId={caseId} scope={scope} zh={zh} count={count} /> : null}
  </section>
}
