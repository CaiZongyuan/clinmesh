import { clinicalFactLedgerSchema, type ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiGet, newIdempotencyKey, verifyClinicalFact } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { invalidateDiseasePackQueries } from './disease-pack-queries.ts'

function sourceLabel(fact: ClinicalFact, zh: boolean): string {
  const labels: Record<string, string> = zh ? {
    'clinmesh-previsit-intake': fact.value.respondent === 'family' ? '诊前家属代述' : '诊前本人陈述',
    'clinmesh-ambient-scribe': '听写陈述', 'clinmesh-followup-reply': '随访回复', 'clinmesh-external-manual-entry': '外院手工录入',
  } : {
    'clinmesh-previsit-intake': fact.value.respondent === 'family' ? 'Previsit family report' : 'Previsit self report',
    'clinmesh-ambient-scribe': 'Ambient scribe', 'clinmesh-followup-reply': 'Followup reply', 'clinmesh-external-manual-entry': 'External manual entry',
  }
  return labels[fact.provenance.sourceSystemId] ?? fact.provenance.sourceSystemId
}

export function InpatientReportedFactVerification({ admissionId, enabled, locale, scope }: {
  admissionId: string
  enabled: boolean
  locale: WorkspaceLocale
  scope: readonly unknown[]
}) {
  const zh = locale === 'zh-CN'
  const client = useQueryClient()
  const target = { kind: 'inpatient', admissionId } as const
  const queryKey = [...scope, admissionId, 'clinical-fact-ledger'] as const
  const ledger = useQuery({ queryKey, enabled,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${encodeURIComponent(admissionId)}/clinical-fact-ledger`, clinicalFactLedgerSchema, signal),
  })
  const verify = useMutation({
    mutationFn: (fact: ClinicalFact) => verifyClinicalFact(target, { factId: fact.factId, expectedSourceVersion: fact.provenance.recordVersion }, newIdempotencyKey()),
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey }), invalidateDiseasePackQueries(client, scope, target)])
    },
  })
  const facts = ledger.data?.facts.filter(fact => fact.qualityFlags.includes('reported-unverified')) ?? []
  if (!enabled || facts.length === 0) return null
  return <section aria-label={zh ? '患者自报事实采信' : 'Patient reported fact verification'} className="flex flex-col gap-2 p-3 text-xs">
    {facts.map(fact => <div className="flex flex-wrap items-center gap-2" key={fact.factId}>
      <span>{`${sourceLabel(fact, zh)} · ${fact.itemCode.display}：${fact.value.rawText} · ${fact.provenance.recordId} · ${zh ? '版本' : 'Version'} ${fact.provenance.recordVersion}`}</span>
      <Button data-agent-confirm={zh ? `采信${fact.itemCode.display}` : `Verify ${fact.itemCode.display}`} disabled={verify.isPending} onClick={() => verify.mutate(fact)} size="sm" type="button" variant="outline">
        {zh ? `采信${fact.itemCode.display}` : `Verify ${fact.itemCode.display}`}
      </Button>
      {verify.isError && verify.variables?.factId === fact.factId ? <span className="text-destructive" role="alert">{verify.error.message}</span> : null}
    </div>)}
  </section>
}
