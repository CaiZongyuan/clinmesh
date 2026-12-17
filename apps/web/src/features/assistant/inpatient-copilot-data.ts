import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission, inpatientCatalogSchema, inpatientListSchema } from '@clinmesh/contracts/inpatient'
import type { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientDailyFluidBalance,
  InpatientMewsScore,
  InpatientMonitoringBundle,
  InpatientMonitoringWatchFlag,
  InpatientVitalSignsHistoryItem,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { useMemo } from 'react'
import type { z } from 'zod'
import { useCachedQueryData } from '../../shell/consultation-ambient-store.ts'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import { diseasePackKeys } from '../cds/index.ts'

export interface InpatientCopilotLabSummary {
  readonly code: string
  readonly display: string
  readonly interpretation: string
  readonly numericValue: number | null
  readonly refText: string
  readonly unit: string
  readonly valueText: string
}

export interface InpatientCopilotSnapshot {
  readonly activeOrderDisplays: readonly string[]
  readonly admissionId: string
  readonly admissionStatus: InpatientAdmission['status']
  readonly abnormalLabs: readonly InpatientCopilotLabSummary[]
  readonly bedName: string
  readonly creatinineUmolL: number | null
  readonly egfrValue: number | null
  readonly encounterVersion: string
  readonly hasStandbyPciDecision: boolean
  readonly latestEscalationSummary: string | null
  readonly latestMews: InpatientMewsScore | null
  readonly latestVital: InpatientVitalSignsHistoryItem | null
  readonly patientName: string
  readonly pciPreparedReadyCount: number
  readonly potassiumMmolL: number | null
  readonly primaryDiagnosisDisplay: string | null
  readonly readOnly: boolean
  readonly standbyPciLabel: string | null
  readonly todayFluidBalance: InpatientDailyFluidBalance | null
  readonly unacknowledgedEscalationCount: number
  readonly wardName: string
  readonly watchFlags: readonly InpatientMonitoringWatchFlag[]
}

function isPotassiumItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return (
    code === '2823-3'
    || code === '1400605A'
    || lower.includes('potassium')
    || lower.includes('血钾')
    || lower.includes('血清钾')
    || lower.includes('钾测定')
    || /^钾\b/.test(display.trim())
  )
}

function isCreatinineItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return (
    code === '2160-0'
    || lower.includes('creatinine')
    || lower.includes('肌酐')
  )
}

function isEgfrItem(code: string, display: string): boolean {
  const lower = `${code} ${display}`.toLowerCase()
  return lower.includes('egfr') || lower.includes('肾小球滤过率')
}

function extractNumericEgfrFromScores(bundle: ClinicalScoreBundle | undefined): number | null {
  if (!bundle) return null
  for (const score of bundle.scores) {
    if (score.status !== 'complete') continue
    if (
      score.id === 'ckd-epi-2021-egfr'
      || score.id.toLowerCase().includes('egfr')
      || score.titleZh.toLowerCase().includes('egfr')
    ) {
      if (typeof score.value === 'number' && Number.isFinite(score.value)) {
        return score.value
      }
    }
  }
  return null
}

/**
 * Derives live inpatient ward & active-bed clinical snapshots directly from the TanStack Query
 * cache owned by the inpatient workspace (zero server-state duplication in Zustand).
 */
export function useInpatientCopilotData(
  session: SessionContext,
  enabled: boolean,
  activeAdmissionId: string | null,
): {
  readonly snapshot: InpatientCopilotSnapshot | null
  readonly wardOverview: InpatientWardMonitoringOverview | null
} {
  const scope = useMemo(
    () => inpatientScopeKey(session),
    [session.actor.epoch, session.actor.practitionerRoleId, session.actor.workspaceId],
  )
  const effectiveAdmissionId = enabled ? activeAdmissionId : null

  const wardOverview = useCachedQueryData<InpatientWardMonitoringOverview>(
    enabled ? [...scope, 'ward-monitoring'] : null,
  ) ?? null
  const admissions = useCachedQueryData<z.infer<typeof inpatientListSchema>>(
    enabled ? [...scope, 'admissions'] : null,
  )
  const catalog = useCachedQueryData<z.infer<typeof inpatientCatalogSchema>>(
    enabled ? [...scope, 'catalog'] : null,
  )
  const monitoring = useCachedQueryData<InpatientMonitoringBundle>(
    effectiveAdmissionId !== null ? [...scope, effectiveAdmissionId, 'monitoring'] : null,
  )
  const clinical = useCachedQueryData<z.infer<typeof inpatientFullClinicalSchema>>(
    effectiveAdmissionId !== null ? [...scope, effectiveAdmissionId, 'clinical'] : null,
  )
  const investigations = useCachedQueryData<z.infer<typeof inpatientInvestigationsSchema>>(
    effectiveAdmissionId !== null ? [...scope, effectiveAdmissionId, 'investigations'] : null,
  )
  const surgery = useCachedQueryData<z.infer<typeof inpatientSurgerySchema>>(
    effectiveAdmissionId !== null ? [...scope, effectiveAdmissionId, 'surgeries'] : null,
  )
  const monitoringScores = useCachedQueryData<ClinicalScoreBundle>(
    effectiveAdmissionId !== null ? [...scope, effectiveAdmissionId, 'clinical-scores-monitoring'] : null,
  )
  const subjectScoresKey = useMemo(
    () => (
      effectiveAdmissionId !== null
        ? [...diseasePackKeys.subject(scope, { admissionId: effectiveAdmissionId, kind: 'inpatient' }), 'clinical-scores'] as const
        : null
    ),
    [effectiveAdmissionId, scope],
  )
  const subjectScores = useCachedQueryData<ClinicalScoreBundle>(subjectScoresKey)
  const pciPreparedReadyCount = useInpatientCopilotBridgeStore(
    state => (effectiveAdmissionId !== null ? (state.pciPreparedCountByAdmission[effectiveAdmissionId] ?? 0) : 0),
  )

  const snapshot = useMemo<InpatientCopilotSnapshot | null>(() => {
    if (!enabled || effectiveAdmissionId === null) return null
    const admission = admissions?.items.find(item => item.id === effectiveAdmissionId)
    const wardBed = wardOverview?.beds.find(bed => bed.admissionId === effectiveAdmissionId)
    if (!admission && !wardBed) return null

    const abnormalLabs: InpatientCopilotLabSummary[] = []
    let egfrValue: number | null = extractNumericEgfrFromScores(monitoringScores ?? subjectScores)
    let creatinineUmolL: number | null = null
    let potassiumMmolL: number | null = null

    const sortedLabReqs = [...(investigations?.laboratoryRequests ?? [])]
      .filter(req => req.status !== 'cancelled' && req.report !== undefined)
      .sort((a, b) => Date.parse(a.report?.issuedAt ?? '') - Date.parse(b.report?.issuedAt ?? ''))

    const abnormalByCode = new Map<string, InpatientCopilotLabSummary>()
    for (const req of sortedLabReqs) {
      for (const item of req.report?.results ?? []) {
        const numericValue = typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null
        if (numericValue !== null) {
          if (isEgfrItem(item.code, item.display)) {
            egfrValue = numericValue
          } else if (isCreatinineItem(item.code, item.display)) {
            creatinineUmolL = numericValue
          } else if (isPotassiumItem(item.code, item.display)) {
            potassiumMmolL = numericValue
          }
        }
        if (item.interpretation !== 'normal') {
          const valueText = numericValue !== null
            ? String(Number(numericValue.toFixed(2)))
            : typeof item.value === 'object' && item.value !== null && 'display' in item.value
              ? String(item.value.display)
              : String(item.value)
          abnormalByCode.set(item.code || item.display, {
            code: item.code,
            display: item.display || item.code,
            interpretation: item.interpretation,
            numericValue,
            refText: item.referenceRange?.text ?? '',
            unit: 'unit' in item ? (item.unit?.display ?? '') : '',
            valueText,
          })
        } else {
          abnormalByCode.delete(item.code || item.display)
        }
      }
    }
    abnormalLabs.push(...abnormalByCode.values())

    const primaryDiagnosis = clinical?.diagnosis.entries.find(e => e.role === 'primary') ?? clinical?.diagnosis.entries[0]
    const standbyRequest = surgery?.requests.find(r => r.status === 'standby-pci' && r.adHocPci === undefined)
    const latestEscalation = monitoring?.dailyCareEntries
      .slice()
      .reverse()
      .find(entry => entry.escalateToDoctor || entry.entryKind === 'escalation')

    const bedCatalogItem = catalog?.beds.find(b => b.id === (admission?.bedId ?? admission?.lastBedId))
    const wardCatalogItem = catalog?.wards.find(w => w.id === admission?.wardId)

    return {
      abnormalLabs: abnormalLabs.slice(0, 8),
      activeOrderDisplays: (clinical?.orders ?? [])
        .filter(o => o.state === 'signed' || o.state === 'verified')
        .map(o => o.display)
        .slice(0, 12),
      admissionId: effectiveAdmissionId,
      admissionStatus: admission?.status ?? wardBed?.admissionStatus ?? 'admitted',
      bedName: bedCatalogItem?.name ?? wardBed?.bedName ?? '—',
      creatinineUmolL,
      egfrValue,
      encounterVersion: monitoring?.encounterVersion ?? admission?.versionId ?? '1',
      hasStandbyPciDecision: standbyRequest !== undefined || (surgery === undefined && wardBed?.hasStandbyPciDecision === true),
      latestEscalationSummary: latestEscalation?.sbarSummary ?? wardBed?.latestCareEntry?.sbarSummary ?? null,
      latestMews: monitoring?.summary.latestMews ?? wardBed?.latestMews ?? null,
      latestVital: monitoring?.summary.latestVital ?? wardBed?.latestVital ?? null,
      patientName: admission?.patientName ?? wardBed?.patientName ?? '',
      pciPreparedReadyCount,
      potassiumMmolL,
      primaryDiagnosisDisplay: primaryDiagnosis?.coding.display ?? wardBed?.primaryDiagnosisDisplay ?? admission?.referralReason ?? null,
      readOnly: monitoring?.readOnly ?? admission?.recordStatus === 'archived',
      standbyPciLabel: standbyRequest?.plannedProcedure.coding.display ?? null,
      todayFluidBalance: monitoring?.summary.todayFluidBalance ?? wardBed?.todayFluidBalance ?? null,
      unacknowledgedEscalationCount: monitoring?.summary.unacknowledgedEscalationCount ?? wardBed?.unacknowledgedEscalationCount ?? 0,
      wardName: wardCatalogItem?.name ?? wardBed?.wardName ?? '',
      watchFlags: monitoring?.summary.watchFlags ?? wardBed?.watchFlags ?? [],
    }
  }, [
    admissions?.items,
    catalog?.beds,
    catalog?.wards,
    clinical?.diagnosis.entries,
    clinical?.orders,
    effectiveAdmissionId,
    enabled,
    investigations?.laboratoryRequests,
    monitoring?.dailyCareEntries,
    monitoring?.encounterVersion,
    monitoring?.readOnly,
    monitoring?.summary,
    monitoringScores,
    pciPreparedReadyCount,
    subjectScores,
    surgery,
    wardOverview?.beds,
  ])

  return { snapshot, wardOverview }
}
