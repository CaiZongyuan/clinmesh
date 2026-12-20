import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalReportedFactSourceLabel } from '@clinmesh/core/clinical-fact-ledger'
import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { DiseasePackTarget } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { clinicalFactLedgerQueryOptions, invalidateReportedFactQueries, verifyLedgerFact } from './reported-fact-queries.ts'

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
  const ledger = useQuery({ ...clinicalFactLedgerQueryOptions(scope, target), enabled })
  const verify = useMutation({
    mutationFn: (fact: ClinicalFact) => {
      if (ledger.data === undefined) throw new Error('事实总账尚未就绪')
      return verifyLedgerFact(fact, ledger.data.patientId, target)
    },
    onSuccess: () => invalidateReportedFactQueries(client, scope, target),
  })
  const facts = ledger.data?.facts.filter(fact => fact.qualityFlags.includes('reported-unverified')
    && !(fact.provenance.sourceSystemId === 'clinmesh-ambient-scribe' && fact.itemCode.system === 'urn:clinmesh:ambient-scribe'
      && fact.itemCode.code === 'exam')) ?? []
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
