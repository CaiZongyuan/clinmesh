import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { findOpenDraftGroup, hasAdoptedGroupContent } from '../clinical-proposal/index.ts'

export const MILD_OBSERVATION_CLOSURE_TEMPLATE: Record<
  WorkspaceLocale,
  { readonly disposition: string; readonly followUp: string }
> = {
  'zh-CN': {
    disposition: '暂无需药物治疗；建议居家观察、清淡饮食、注意休息与多饮温水，避免自行滥用抗菌药或复方退热药。',
    followUp: '如症状在 3–5 天内无缓解或反复加重，建议门诊复诊；如出现持续高热（≥38.5℃）、呼吸困难、胸痛、意识改变或其他红旗预警症状，请立即返院或急诊就医。',
  },
  'en-US': {
    disposition: 'No medication indicated at this visit; advise home observation, rest, hydration, and avoiding empirical antibiotics or duplicate antipyretics.',
    followUp: 'Return to clinic if symptoms fail to improve within 3–5 days; seek immediate medical care for persistent high fever (>=38.5°C), dyspnea, chest pain, altered mental status, or other red-flag symptoms.',
  },
}

export type MildObservationMergeMode = 'keep' | 'append' | 'replace'

export function resolveMildObservationFieldValue(
  existing: string,
  templateValue: string,
  mode: MildObservationMergeMode,
): string {
  const trimmed = existing.trim()
  if (trimmed.length === 0) return templateValue
  if (mode === 'keep') return existing
  if (mode === 'append') return `${trimmed}\n${templateValue}`
  return templateValue
}

export function hasOpenPrescriptionChangesetDraft(
  changeset: ClinicalChangesetView | null | undefined,
): boolean {
  const openPrescriptionGroup = findOpenDraftGroup(changeset, 'prescription-sheet')
  return openPrescriptionGroup !== undefined
    && hasAdoptedGroupContent('prescription-sheet', openPrescriptionGroup.payload)
}
