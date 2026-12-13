import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import type { SessionContext } from '@clinmesh/contracts/his'
import { useQuery } from '@tanstack/react-query'
import { apiGet } from '../../shell/api-client.ts'

export function PrevisitSummary({ session, caseId, zh }: { session: SessionContext; caseId: string; zh: boolean }) {
  const { workspaceId, epoch, actorId, practitionerRoleId, scenarioRunId } = session.actor
  const query = useQuery({
    queryKey: ['previsit', workspaceId, epoch, scenarioRunId, actorId, practitionerRoleId, caseId],
    queryFn: ({ signal }) => apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/previsit`, previsitSummarySchema, signal, { practitionerRoleId }),
    retry: false,
  })
  if (query.isError) return <p role="status">{zh ? '诊前小结暂不可用，请当面核对。' : 'Previsit summary unavailable. Verify in person.'}</p>
  if (!query.data?.sessions.length) return null
  return <section className="max-h-36 shrink-0 overflow-auto border-b px-3 py-2 text-sm" aria-label={zh ? '诊前小结' : 'Previsit summary'}>
    {query.data.sessions.map(item => <details key={item.sessionId} open={!!item.flags.length}>
      <summary className="cursor-pointer wrap-anywhere">{zh ? '诊前小结 · 待采信' : 'Previsit · unverified'} · {item.respondent === 'family'
        ? (zh ? '家属代填' : 'Family') : (zh ? '本人填写' : 'Patient')} {item.flags.join('、')} {item.summary.slice(0, 48)}</summary>
      <p className="wrap-anywhere">{item.summary}</p>
      {item.unresolved.length > 0 && <p>{zh ? '待补问' : 'To clarify'} · {item.unresolved.join('、')}</p>}
      {item.sources.map(source => <p className="wrap-anywhere text-muted-foreground" key={`${source.answerId}-${source.item}`}>
        #{source.turn} · v{source.version} · {source.item} · {source.question} {source.quote}</p>)}
    </details>)}
  </section>
}
