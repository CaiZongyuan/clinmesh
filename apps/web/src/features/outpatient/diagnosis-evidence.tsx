import { clinicalDocumentFieldSchema, type DiagnosisEvidence, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { FileTextIcon } from 'lucide-react'
import { useState } from 'react'
import { reportRecords } from '../../shell/outpatient-report-records.ts'
import type { getWorkspaceMessages, WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { useExternalDocuments } from './use-external-documents.ts'

export interface EvidenceOption {
  ref: DiagnosisEvidence
  label: string
  text: string
  onOpen?: () => void
}

export function evidenceKey(ref: DiagnosisEvidence) {
  switch (ref.kind) {
    case 'section': return [ref.kind, ref.compositionId, ref.field].join('/')
    case 'external': return [ref.kind, ref.documentId, ref.version, ref.factId].join('/')
    case 'report': return [ref.kind, ref.reportId, ref.version].join('/')
  }
}

export function diagnosisEvidenceOptions(
  detail: DoctorCaseDetail, locale: WorkspaceLocale, messages: ReturnType<typeof getWorkspaceMessages>,
  external: ReturnType<typeof useExternalDocuments>['data'], openReport: (id: string) => void,
): EvidenceOption[] {
  const options: EvidenceOption[] = []
  for (const { title, request } of reportRecords(detail, locale)) {
    const report = request.report
    if (!report || request.status === 'cancelled') continue
    const reportId = report.diagnosticReportId
    options.push({ label: title + ' v' + report.revisionNumber, text: '', onOpen: () => openReport(reportId),
      ref: { kind: 'report', reportId, version: report.diagnosticReportVersion } })
  }
  for (const doc of external?.documents ?? []) {
    if (!doc.available || doc.hasSupplement) continue
    for (const fact of doc.accepted ?? []) {
      options.push({ label: (doc.title ?? doc.institution ?? (locale === 'zh-CN' ? '外院资料' : 'External document')) + ' v' + (doc.edition ?? doc.version)
          + ((doc.accepted?.length ?? 0) > 1 ? ' · ' + fact.description : ''),
        text: fact.description, ref: { kind: 'external', documentId: doc.documentId, version: doc.version, factId: fact.factId } })
    }
  }
  for (const doc of detail.clinicalDocument?.signed.toReversed() ?? []) {
    for (const field of clinicalDocumentFieldSchema.options) {
      const text = doc.content[field]
      if (text?.trim()) options.push({ label: messages[field] + ' v' + doc.revisionNumber, text,
        ref: { kind: 'section', compositionId: doc.compositionId, field } })
    }
  }
  return options
}

export function DiagnosisEvidenceLinks({ evidence, options, locale }: {
  evidence: DiagnosisEvidence[] | undefined
  options: EvidenceOption[]
  locale: WorkspaceLocale
}) {
  const [opened, setOpened] = useState<EvidenceOption>()
  if (!evidence?.length) return <span className="text-muted-foreground">—</span>
  return <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1">
    {evidence.map(ref => {
      const key = evidenceKey(ref)
      const option = options.find(item => evidenceKey(item.ref) === key)
      return option
        ? <Button key={key} variant="link" size="xs" className="h-auto max-w-full justify-start gap-1 rounded bg-info/10 px-1 py-0.5 text-left whitespace-normal text-info"
            onClick={option.onOpen ?? (() => setOpened(option))}><FileTextIcon aria-hidden="true" className="size-3" />{option.label}</Button>
        : <span key={key} className="text-xs text-muted-foreground">{locale === 'zh-CN' ? '依据已失效' : 'Unavailable'}</span>
    })}
    {opened && <Dialog open onOpenChange={open => { if (!open) setOpened(undefined) }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{opened.label}</DialogTitle></DialogHeader>
        <p className="max-h-[60vh] overflow-auto text-sm whitespace-pre-wrap">{opened.text}</p>
      </DialogContent>
    </Dialog>}
  </div>
}
