import { clinicalFactLedgerSchema, type ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalReportedFactSourceLabel } from '@clinmesh/core/clinical-fact-ledger'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiGet, newIdempotencyKey, verifyClinicalFact, type DiseasePackTarget } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { invalidateDiseasePackQueries } from './disease-pack-queries.ts'

export function OutpatientReportedFactVerification({ caseId, enabled, locale, scope }: {
  caseId: string
  enabled: boolean
  locale: WorkspaceLocale
  scope: string
}) {
  return <ReportedFactVerification enabled={enabled} locale={locale} scope={scope} target={{ kind: 'outpatient', caseId }} />
}

export function InpatientReportedFactVerification({ admissionId, enabled, locale, scope }: {
  admissionId: string
  enabled: boolean
  locale: WorkspaceLocale
  scope: readonly unknown[]
}) {
  return <ReportedFactVerification enabled={enabled} locale={locale} scope={scope} target={{ kind: 'inpatient', admissionId }} />
}

function ReportedFactVerification({ enabled, locale, scope, target }: {
  enabled: boolean
  locale: WorkspaceLocale
  scope: unknown
  target: DiseasePackTarget
}) {
  const zh = locale === 'zh-CN'
  const client = useQueryClient()
  const id = target.kind === 'outpatient' ? target.caseId : target.admissionId
  const queryKey = target.kind === 'inpatient' && Array.isArray(scope)
    ? [...scope, id, 'clinical-fact-ledger']
    : ['clinical-fact-ledger', scope, target.kind, id]
  const ledger = useQuery({ queryKey, enabled,
    queryFn: ({ signal }) => apiGet(target.kind === 'outpatient'
      ? `/api/his/v1/outpatient/cases/${encodeURIComponent(id)}/clinical-fact-ledger`
      : `/api/his/v1/inpatient/admissions/${encodeURIComponent(id)}/clinical-fact-ledger`, clinicalFactLedgerSchema, signal),
  })
  const verify = useMutation({
    mutationFn: (fact: ClinicalFact) => {
      const subject = fact.provenance.reportedFact
      const body = { factId: fact.factId, expectedSourceVersion: fact.provenance.recordVersion }
      const key = newIdempotencyKey()
      if (subject === undefined) return verifyClinicalFact(target, body, key)
      if (subject.subjectKind === 'outpatient') return verifyClinicalFact({ kind: 'outpatient', caseId: subject.subjectId }, body, key)
      if (subject.subjectKind === 'inpatient') return verifyClinicalFact({ kind: 'inpatient', admissionId: subject.subjectId }, body, key)
      if (ledger.data === undefined) throw new Error('事实总账尚未就绪')
      return verifyClinicalFact({ kind: subject.subjectKind, subjectId: subject.subjectId, patientId: ledger.data.patientId }, body, key)
    },
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey }), invalidateDiseasePackQueries(client, scope, target)])
    },
  })
  const facts = ledger.data?.facts.filter(fact => fact.qualityFlags.includes('reported-unverified')) ?? []
  if (!enabled || facts.length === 0) return null
  return <section aria-label={zh ? '患者自报事实采信' : 'Patient reported fact verification'} className="flex flex-col gap-2 p-3 text-xs">
    {facts.map(fact => <div className="flex flex-wrap items-center gap-2" key={fact.factId}>
      <span>{`${clinicalReportedFactSourceLabel(fact.provenance.sourceSystemId, fact.value.respondent, locale)} · ${fact.itemCode.display}：${fact.value.rawText} · ${fact.provenance.recordId} · ${zh ? '版本' : 'Version'} ${fact.provenance.recordVersion}`}</span>
      <Button data-agent-confirm={zh ? `采信${fact.itemCode.display}` : `Verify ${fact.itemCode.display}`} disabled={verify.isPending} onClick={() => verify.mutate(fact)} size="sm" type="button" variant="outline">
        {zh ? `采信${fact.itemCode.display}` : `Verify ${fact.itemCode.display}`}
      </Button>
      {verify.isError && verify.variables?.factId === fact.factId ? <span className="text-destructive" role="alert">{verify.error.message}</span> : null}
    </div>)}
  </section>
}
