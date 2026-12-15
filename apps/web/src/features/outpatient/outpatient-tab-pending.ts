import type {
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionItem,
  EncounterCompletionTarget,
} from '@clinmesh/contracts/his'
import type {
  WorkspaceTabPendingDetail,
  WorkspaceTabPendingTooltip,
} from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { encounterCompletionItemLabel } from './completion-checklist.tsx'
import {
  caseInvestigationRequests,
  isAwaitingResult,
  type InvestigationCategory,
} from './doctor-case-support.tsx'

const investigationCategoryLabels: Record<WorkspaceLocale, Record<InvestigationCategory, string>> = {
  'zh-CN': {
    laboratory: '检验',
    imaging: '放射检查',
    pathology: '病理会诊',
    examination: '功能检查',
  },
  'en-US': {
    laboratory: 'Laboratory',
    imaging: 'Radiology',
    pathology: 'Pathology',
    examination: 'Examination',
  },
}

const diagnosisVerificationLabels: Record<WorkspaceLocale, Record<'unconfirmed' | 'provisional' | 'refuted', string>> = {
  'zh-CN': {
    unconfirmed: '疑似／待查',
    provisional: '初步诊断',
    refuted: '已排除',
  },
  'en-US': {
    unconfirmed: 'unconfirmed',
    provisional: 'provisional',
    refuted: 'refuted',
  },
}

function summarizeUnacknowledgedInvestigations(
  detail: DoctorCaseDetail,
  locale: WorkspaceLocale,
): string | undefined {
  const zh = locale === 'zh-CN'
  const groups = caseInvestigationRequests(detail)
  const reportedCategories = new Set<string>()
  const awaitingCategories = new Set<string>()
  const failedCategories = new Set<string>()
  let reportedCount = 0
  let awaitingCount = 0
  let failedCount = 0

  for (const category of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
    const label = investigationCategoryLabels[locale][category]
    for (const request of groups[category]) {
      if (request.status === 'cancelled' || request.status === 'acknowledged') continue
      if (request.status === 'reported') {
        reportedCount += 1
        reportedCategories.add(label)
      } else if (request.status === 'generation-failed') {
        failedCount += 1
        failedCategories.add(label)
      } else if (isAwaitingResult(request)) {
        awaitingCount += 1
        awaitingCategories.add(label)
      }
    }
  }

  const formatCategories = (categories: ReadonlySet<string>) => {
    const list = [...categories]
    if (list.length === 0) return ''
    return zh ? `（${list.join('、')}）` : ` (${list.join(', ')})`
  }

  const parts: string[] = []
  if (reportedCount > 0) {
    parts.push(
      zh
        ? `${reportedCount} 份报告已出待查阅${formatCategories(reportedCategories)}`
        : `${reportedCount} report(s) ready to review${formatCategories(reportedCategories)}`,
    )
  }
  if (awaitingCount > 0) {
    parts.push(
      zh
        ? `${awaitingCount} 项等待出报告${formatCategories(awaitingCategories)}`
        : `${awaitingCount} awaiting results${formatCategories(awaitingCategories)}`,
    )
  }
  if (failedCount > 0) {
    parts.push(
      zh
        ? `${failedCount} 项结果异常待重试或取消${formatCategories(failedCategories)}`
        : `${failedCount} failed, retry or cancel${formatCategories(failedCategories)}`,
    )
  }
  return parts.length > 0 ? parts.join(zh ? '；' : '; ') : undefined
}

function describePendingDraftTarget(
  target: EncounterCompletionTarget,
  hasSignedDocument: boolean,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  switch (target) {
    case 'clinical-document':
      if (hasSignedDocument) {
        return zh
          ? '存在未签署的病历修订草稿，请签署或放弃修改'
          : 'Unsigned record revision draft; sign or discard it'
      }
      return zh
        ? '存在未签署的病历草稿，请完成签署'
        : 'Unsigned clinical record draft; sign to submit'
    case 'diagnosis':
      return zh
        ? '存在未确认的诊断草稿，请正式确认或清空'
        : 'Unconfirmed diagnosis draft; confirm or clear it'
    case 'medication-conclusion':
      return zh
        ? '存在未开具的处方草稿，请正式开具或删除'
        : 'Unissued prescription draft; issue or delete it'
    case 'laboratory':
    case 'imaging':
    case 'pathology':
    case 'examination': {
      const category = investigationCategoryLabels[locale][target]
      return zh
        ? `存在未开具的${category}申请草稿，请正式开具或删除`
        : `Unissued ${category.toLowerCase()} draft; issue or delete it`
    }
  }
}

function describePendingCompletionItem(
  item: EncounterCompletionItem,
  detail: DoctorCaseDetail,
  workingClinicalDocument: ClinicalDocumentContent,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const hasSignedDocument = (detail.clinicalDocument?.signed.length ?? 0) > 0

  switch (item.code) {
    case 'clinical-document-signed':
      if (detail.clinicalDocument?.draft !== undefined) {
        return zh
          ? '已保存病历草稿，尚未完成电子签名'
          : 'Clinical record draft saved, awaiting e-signature'
      }
      return zh ? item.statusText : 'Structured clinical record has not been signed yet'

    case 'disposition-complete': {
      const hasWorkingDisposition = workingClinicalDocument.disposition.trim().length >= 2
      if (hasWorkingDisposition) {
        return hasSignedDocument
          ? (zh ? '已签署病历中缺少处置内容，请修订签署使其生效' : 'Missing in signed record; sign a revision to apply')
          : (zh ? '已在编辑区填写，完成病历签署后生效' : 'Entered in editor; takes effect after signing the record')
      }
      if (hasSignedDocument) {
        return zh
          ? '已签署病历中未完善处置方案，请补充并修订签署'
          : 'Disposition is empty in signed record; add and sign a revision'
      }
      return zh ? item.statusText : 'Disposition plan has not been completed yet'
    }

    case 'follow-up-complete': {
      const hasWorkingFollowUp = workingClinicalDocument.followUp.trim().length >= 2
      if (hasWorkingFollowUp) {
        return hasSignedDocument
          ? (zh ? '已签署病历中缺少随访安排，请修订签署使其生效' : 'Missing in signed record; sign a revision to apply')
          : (zh ? '已在编辑区填写，完成病历签署后生效' : 'Entered in editor; takes effect after signing the record')
      }
      if (hasSignedDocument) {
        return zh
          ? '已签署病历中未完善随访安排，请补充并修订签署'
          : 'Follow-up plan is empty in signed record; add and sign a revision'
      }
      return zh ? item.statusText : 'Follow-up plan has not been completed yet'
    }

    case 'primary-diagnosis-confirmed': {
      const confirmedPrimary = detail.diagnosis?.confirmation?.entries.find(entry => entry.role === 'primary')
      if (confirmedPrimary !== undefined && confirmedPrimary.verificationStatus !== 'confirmed') {
        const statusLabel = diagnosisVerificationLabels[locale][confirmedPrimary.verificationStatus]
        return zh
          ? `当前主诊断（${confirmedPrimary.display}）为「${statusLabel}」，需更新为确诊`
          : `Primary diagnosis (${confirmedPrimary.display}) is ${statusLabel}; update to confirmed`
      }
      if ((detail.diagnosis?.draft?.entries.length ?? 0) > 0) {
        return zh
          ? '已有未确认的诊断草稿，请核对并将主诊断设为确诊'
          : 'Diagnosis draft pending confirmation; confirm primary diagnosis'
      }
      return zh ? item.statusText : 'Primary diagnosis has not been confirmed yet'
    }

    case 'required-reports-acknowledged': {
      const summary = summarizeUnacknowledgedInvestigations(detail, locale)
      if (summary !== undefined) return summary
      return zh ? item.statusText : 'Required investigation reports have not all been reviewed'
    }

    case 'medication-conclusion-recorded':
      if (detail.medicationConclusion?.draft !== undefined) {
        return zh
          ? '已保存处方草稿，请正式开具处方或改选「无需用药」'
          : 'Prescription draft saved; issue it or confirm no medication'
      }
      if (detail.medicationConclusion?.prescription?.status === 'withdrawn') {
        return zh
          ? '原处方已撤回，请重新开具处方或确认「无需用药」'
          : 'Previous prescription withdrawn; re-issue or confirm no medication'
      }
      return zh
        ? '尚未开具正式处方，也未确认「无需用药」'
        : 'No prescription issued and "No medication" not recorded'

    case 'no-pending-drafts':
      return describePendingDraftTarget(item.target, hasSignedDocument, locale)
  }
}

export function buildOutpatientTabPendingTooltip({
  detail,
  incompleteItems,
  isActive,
  locale,
  sectionLabel,
  workingClinicalDocument,
}: {
  detail: DoctorCaseDetail
  incompleteItems: readonly EncounterCompletionItem[]
  isActive: boolean
  locale: WorkspaceLocale
  sectionLabel: string
  workingClinicalDocument: ClinicalDocumentContent
}): WorkspaceTabPendingTooltip | undefined {
  if (incompleteItems.length === 0) return undefined
  const zh = locale === 'zh-CN'
  const items: WorkspaceTabPendingDetail[] = incompleteItems.map(item => ({
    label: encounterCompletionItemLabel(item.code, locale),
    detail: describePendingCompletionItem(item, detail, workingClinicalDocument, locale),
  }))
  return {
    title: zh ? `${sectionLabel} · 待完成` : `${sectionLabel} · Incomplete`,
    items,
    hint: isActive
      ? (zh ? '在当前页签完成以上事项后，数字提示会自动消除' : 'Badge clears automatically once completed in this tab')
      : (zh ? '点击页签前往处理，完成后数字提示会自动消除' : 'Click tab to resolve; badge clears once completed'),
  }
}
