import type { ClinicalEntityMention } from '@clinmesh/contracts/agent-sessions'
import type { ActorContext } from '../../../kernel/index.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type {
  VisibleCaseReader,
  VisibleClinicalScope,
  VisibleClinicalSection,
  VisibleClinicalSectionOutcome,
} from '../ports.ts'

export type { VisibleCaseReader, VisibleClinicalScope }
export type ReadableDoctorCaseDetail = ReturnType<OutpatientPort['doctorCaseDetail']>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function formatResultValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? '阳性' : '阴性'
  if (typeof value === 'number' || typeof value === 'string') return String(value)
  if (typeof value === 'object' && value !== null && 'display' in value && typeof (value as { display?: unknown }).display === 'string') {
    return (value as { display: string }).display
  }
  return JSON.stringify(value)
}

function formatLabRequestName(req: NonNullable<ReadableDoctorCaseDetail['laboratoryRequests']>['requests'][number]): string {
  return req.laboratoryService?.nameZh
    ?? req.referenceConcept?.display
    ?? req.catalogItemId
    ?? req.id
}

function formatVitalsLine(detail: ReadableDoctorCaseDetail): string {
  if (detail.triage === undefined) return '暂无分诊生命体征记录'
  const bp = detail.triage.bloodPressure
    ? `${detail.triage.bloodPressure.systolicMmHg}/${detail.triage.bloodPressure.diastolicMmHg} mmHg`
    : '-'
  return `体温 ${detail.triage.temperatureC ?? '-'}°C，脉搏 ${detail.triage.pulseBpm ?? '-'} bpm，呼吸 ${detail.triage.respirationBpm ?? '-'}/分，血压 ${bp}，SpO2 ${detail.triage.oxygenSaturationPct ?? '-'}%`
}

/**
 * Strictly clinician-visible read-only clinical data adapter for Clinician Assistant tools
 * and `@` clinical entity mentions. Delegates exclusively to L2 `OutpatientPort.doctorCaseDetail(...)`
 * and NEVER accesses hidden Case Truth, hidden diagnoses, or raw imaging/pathology pixels.
 */
export function createVisibleCaseReader(
  readDoctorCaseDetail: (actor: ActorContext, caseId: string) => ReadableDoctorCaseDetail,
  getActiveScenarioRunId: (workspaceId: string, epoch: string) => string | undefined,
): VisibleCaseReader {
  const loadVisibleDetailOutcome = (scope: VisibleClinicalScope): {
    readonly ok: true
    readonly detail: ReadableDoctorCaseDetail
  } | {
    readonly ok: false
    readonly code: 'UNBOUND_CASE' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'READ_FAILED'
    readonly message: string
  } => {
    if (scope.caseId === null) {
      return {
        ok: false,
        code: 'UNBOUND_CASE',
        message: '当前未打开具体病例，无法读取医生可见临床资料。',
      }
    }
    try {
      const scenarioRunId = scope.scenarioRunId ?? getActiveScenarioRunId(scope.workspaceId, scope.epoch)
      if (scenarioRunId === undefined) {
        return {
          ok: false,
          code: 'READ_FAILED',
          message: '当前工作区缺少活跃仿真运行标识，无法读取病例资料。',
        }
      }
      const actor: ActorContext = {
        actorId: scope.actorId ?? 'clinician-assistant-read',
        ...(scope.actorKind === undefined ? {} : { actorKind: scope.actorKind }),
        ...(scope.delegatingActorId ? { delegatingActorId: scope.delegatingActorId } : {}),
        ...(scope.delegatedSessionId ? { delegatedSessionId: scope.delegatedSessionId } : {}),
        workspaceId: scope.workspaceId,
        epoch: scope.epoch,
        scenarioRunId,
        roleCode: scope.roleCode,
        ...(scope.practitionerId ? { practitionerId: scope.practitionerId } : {}),
        ...(scope.practitionerRoleId ? { practitionerRoleId: scope.practitionerRoleId } : {}),
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        ...(scope.locationId ? { locationId: scope.locationId } : {}),
      }
      return { ok: true, detail: readDoctorCaseDetail(actor, scope.caseId) }
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
        ? error.status
        : undefined
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      if (status === 401 || status === 403 || code === 'ROLE_NOT_ALLOWED' || code === 'FORBIDDEN') {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: '当前角色或委托会话无权读取该病例资料。',
        }
      }
      if (status === 404 || code === 'NOT_FOUND') {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: '未找到指定病例记录。',
        }
      }
      return {
        ok: false,
        code: 'READ_FAILED',
        message: '读取当前病例资料失败，请稍后重试或检查病例状态。',
      }
    }
  }

  const loadVisibleDetail = (scope: VisibleClinicalScope): ReadableDoctorCaseDetail | null => {
    const loaded = loadVisibleDetailOutcome(scope)
    return loaded.ok ? loaded.detail : null
  }

  const formatVisibleCaseSummaryFromDetail = (detail: ReadableDoctorCaseDetail): string => {
    const labCount = detail.laboratoryRequests?.requests.length ?? 0
    const labReported = detail.laboratoryRequests?.requests.filter(r => r.report !== undefined).length ?? 0
    const imgCount = detail.imagingRequests?.requests.length ?? 0
    const examCount = detail.examinationRequests?.requests.length ?? 0
    const pathCount = detail.pathologyRequests?.requests.length ?? 0
    const lines = [
      `- 患者：${detail.patient.name}（${detail.patient.gender}，出生日期 ${detail.patient.birthDate}）`,
      `- 就诊状态：${typeof detail.encounter.status === 'string' ? detail.encounter.status : detail.status}（Encounter ${detail.encounter.id}）`,
      ...(detail.triage === undefined ? [] : [
        `- 分诊主诉：${detail.triage.chiefComplaint}`,
        `- 生命体征：${formatVitalsLine(detail)}`,
      ]),
      `- 既往公开病史：${detail.priorFacts.length > 0 ? detail.priorFacts.map(f => f.display).join('、') : '无'}`,
      `- 过敏史：${detail.allergies.length > 0 ? detail.allergies.map(a => a.display).join('、') : '未报告'}`,
      `- 问诊轮次：${detail.consultation?.turns.length ?? 0} 条`,
      `- 可见检验/检查：检验 ${labCount} 项（已出报告 ${labReported} 项），放射 ${imgCount} 项，功能检查 ${examCount} 项，病理 ${pathCount} 项`,
    ]
    return lines.join('\n')
  }

  const formatLabResultsFromDetail = (detail: ReadableDoctorCaseDetail): string => {
    const requests = detail.laboratoryRequests?.requests ?? []
    const lines: string[] = []
    if (requests.length === 0 && detail.report === undefined) {
      return '当前病例尚未开立或收到任何医生可见的检验报告。'
    }

    for (const req of requests) {
      const name = formatLabRequestName(req)
      if (req.report === undefined) {
        lines.push(`- 【${name}】状态：${req.status}（尚未出报告）`)
        continue
      }
      lines.push(`- 【${name}】已报告（${req.report.issuedAt}）：${req.report.conclusion}`)
      for (const item of req.report.results) {
        const unitText = 'unit' in item && item.unit ? ` ${item.unit.display}` : ''
        const refText = item.referenceRange?.text ? `（参考范围：${item.referenceRange.text}）` : ''
        const flag = item.interpretation && item.interpretation !== 'normal' ? ` [${item.interpretation}]` : ''
        lines.push(`  · ${item.display}：${formatResultValue(item.value)}${unitText}${flag}${refText}`)
      }
    }

    if (detail.report !== undefined && detail.report.results.length > 0) {
      lines.push(`- 【汇总报告 ${detail.report.id}】状态：${detail.report.status}`)
      for (const row of detail.report.results) {
        const unit = row.unit ? ` ${row.unit}` : ''
        const ref = row.referenceRange ? `（参考：${row.referenceRange}）` : ''
        const interp = row.interpretation ? ` [${row.interpretation}]` : ''
        lines.push(`  · ${row.code}：${String(row.value)}${unit}${interp}${ref}`)
      }
    }

    return lines.join('\n')
  }

  const formatImagingReportsFromDetail = (detail: ReadableDoctorCaseDetail): string => {
    const lines: string[] = []
    for (const req of detail.imagingRequests?.requests ?? []) {
      const title = `${req.service.name} (${req.service.modality})`
      if (req.report === undefined) {
        lines.push(`- 【放射影像 · ${title}】状态：${req.status}（尚未出报告）`)
      } else {
        lines.push(`- 【放射影像 · ${title}】已报告（${req.report.issuedAt}）`)
        lines.push(`  · 检查技术：${req.report.technique}`)
        lines.push(`  · 影像所见：${req.report.findings}`)
        lines.push(`  · 诊断意见：${req.report.impression}`)
      }
    }
    for (const req of detail.examinationRequests?.requests ?? []) {
      const title = `${req.service.name} (${req.service.modality})`
      if (req.report === undefined) {
        lines.push(`- 【功能检查 · ${title}】状态：${req.status}（尚未出报告）`)
      } else {
        lines.push(`- 【功能检查 · ${title}】已报告（${req.report.issuedAt}）`)
        lines.push(`  · 所见：${req.report.findings}`)
        lines.push(`  · 结论：${req.report.impression}`)
      }
    }
    for (const req of detail.pathologyRequests?.requests ?? []) {
      const title = req.service.name
      if (req.report === undefined) {
        lines.push(`- 【病理会诊 · ${title}】状态：${req.status}（尚未出报告）`)
      } else {
        lines.push(`- 【病理会诊 · ${title}】已报告（${req.report.issuedAt}）`)
        lines.push(`  · 镜下所见：${req.report.microscopy}`)
        lines.push(`  · 免疫组化：${req.report.immunohistochemistry}`)
        lines.push(`  · 病理诊断：${req.report.diagnosis}`)
        lines.push(`  · 备注：${req.report.note}`)
      }
    }

    if (lines.length === 0) {
      return '当前病例尚未开立或收到任何医生可见的影像、功能检查或病理报告。'
    }
    return lines.join('\n')
  }

  const formatMedicationOrdersFromDetail = (detail: ReadableDoctorCaseDetail): string => {
    const lines: string[] = []
    lines.push(`- 过敏史：${detail.allergies.length > 0 ? detail.allergies.map(a => a.display).join('；') : '未报告过敏史'}`)

    const diagnoses = detail.diagnosis?.confirmation?.entries ?? []
    if (diagnoses.length > 0) {
      const status = { unconfirmed: '初步', provisional: '初步', confirmed: '已确认', refuted: '已排除' }
      for (const entry of diagnoses) {
        const verification = entry.verificationStatus === undefined ? '核实状态未知' : status[entry.verificationStatus]
        lines.push(`- ${entry.role === 'primary' ? '主诊断' : '次诊断'}（${verification}）：${entry.display}（${entry.code}）`)
      }
    } else if (isRecord(detail.drafts?.revisit) && isRecord(detail.drafts.revisit.diagnosis)) {
      const display = readStringField(detail.drafts.revisit.diagnosis, 'display') ?? ''
      const code = readStringField(detail.drafts.revisit.diagnosis, 'code') ?? ''
      if (display.length > 0) {
        lines.push(`- 复诊诊断草稿：${display}${code.length > 0 ? `（${code}）` : ''}`)
      }
    }

    const prescription = detail.drafts?.prescription
    if (isRecord(prescription) && Array.isArray(prescription.items) && prescription.items.length > 0) {
      const number = readStringField(prescription, 'number') ?? '草稿'
      const status = readStringField(prescription, 'status') ?? 'draft'
      lines.push(`- 处方 ${number}（状态：${status}）：`)
      for (const rawItem of prescription.items) {
        if (!isRecord(rawItem)) continue
        const med = readStringField(rawItem, 'medicationId') ?? readStringField(rawItem, 'medicationName') ?? '未知药品'
        const dose = readStringField(rawItem, 'doseText') ?? '-'
        const freq = readStringField(rawItem, 'frequencyCode') ?? '-'
        const route = readStringField(rawItem, 'routeCode') ?? '-'
        const qty = typeof rawItem.quantity === 'number' || typeof rawItem.quantity === 'string' ? String(rawItem.quantity) : '-'
        lines.push(`  · 药品 ${med} · 剂量 ${dose} · 频次 ${freq} · 途径 ${route} · 数量 ${qty}`)
      }
    } else if (detail.medicationConclusion !== undefined) {
      lines.push(`- 用药处置结论：${JSON.stringify(detail.medicationConclusion)}`)
    } else {
      lines.push('- 处方医嘱：当前暂无已开立或草稿处方。')
    }
    return lines.join('\n')
  }

  const formatVitalTrendsFromDetail = (detail: ReadableDoctorCaseDetail): string => {
    const lines: string[] = []
    if (detail.triage !== undefined) {
      lines.push(`- 分诊主诉：${detail.triage.chiefComplaint}`)
      lines.push(`- 生命体征：${formatVitalsLine(detail)}`)
    } else {
      lines.push('- 生命体征：暂无分诊记录')
    }

    const turns = detail.consultation?.turns ?? []
    if (turns.length > 0) {
      lines.push(`- 门诊问诊对话（最近 ${Math.min(turns.length, 10)} 条，共 ${turns.length} 条）：`)
      for (const turn of turns.slice(-10)) {
        const speaker = turn.speaker === 'doctor' ? '医生' : '患者'
        lines.push(`  · [${speaker}] ${turn.messageText}`)
      }
    } else {
      lines.push('- 门诊问诊对话：暂无记录')
    }

    if (isRecord(detail.drafts?.firstVisit)) {
      const hpi = readStringField(detail.drafts.firstVisit, 'historyOfPresentIllness')
      const assessment = readStringField(detail.drafts.firstVisit, 'assessment')
      if (hpi !== null) lines.push(`- 现病史草稿：${hpi}`)
      if (assessment !== null) lines.push(`- 初步评估草稿：${assessment}`)
    }
    return lines.join('\n')
  }

  const readVisibleClinicalSection = (
    section: VisibleClinicalSection,
    scope: VisibleClinicalScope,
  ): VisibleClinicalSectionOutcome => {
    const loaded = loadVisibleDetailOutcome(scope)
    if (!loaded.ok) {
      return { ok: false, code: loaded.code, text: loaded.message }
    }
    switch (section) {
      case 'summary':
        return { ok: true, text: formatVisibleCaseSummaryFromDetail(loaded.detail) }
      case 'labs':
        return { ok: true, text: formatLabResultsFromDetail(loaded.detail) }
      case 'imaging':
        return { ok: true, text: formatImagingReportsFromDetail(loaded.detail) }
      case 'medications':
        return { ok: true, text: formatMedicationOrdersFromDetail(loaded.detail) }
      case 'vitals':
        return { ok: true, text: formatVitalTrendsFromDetail(loaded.detail) }
    }
  }

  const readVisibleCaseSummary = (scope: VisibleClinicalScope): string => readVisibleClinicalSection('summary', scope).text
  const readLabResults = (scope: VisibleClinicalScope): string => readVisibleClinicalSection('labs', scope).text
  const readImagingReports = (scope: VisibleClinicalScope): string => readVisibleClinicalSection('imaging', scope).text
  const readMedicationOrders = (scope: VisibleClinicalScope): string => readVisibleClinicalSection('medications', scope).text
  const readVitalTrends = (scope: VisibleClinicalScope): string => readVisibleClinicalSection('vitals', scope).text

  const listVisibleMentions = (scope: VisibleClinicalScope): ClinicalEntityMention[] => {
    const detail = loadVisibleDetail(scope)
    if (detail === null) return []

    const entities: ClinicalEntityMention[] = []
    entities.push({
      id: 'vitals',
      kind: 'vitals',
      label: `主诉与生命体征（${detail.patient.name}）`,
      summary: detail.triage?.chiefComplaint ?? formatVitalsLine(detail),
      detailText: [
        `患者：${detail.patient.name}（${detail.patient.gender}）`,
        ...(detail.triage ? [`主诉：${detail.triage.chiefComplaint}`] : []),
        `生命体征：${formatVitalsLine(detail)}`,
      ].join('\n'),
    })

    const turns = detail.consultation?.turns ?? []
    if (turns.length > 0) {
      entities.push({
        id: 'consultation',
        kind: 'consultation',
        label: `问诊记录（${turns.length} 条）`,
        summary: turns[turns.length - 1]?.messageText.slice(0, 48) ?? '',
        detailText: turns.slice(-8).map(t => `[${t.speaker === 'doctor' ? '医生' : '患者'}] ${t.messageText}`).join('\n'),
      })
    }

    for (const req of detail.laboratoryRequests?.requests ?? []) {
      const name = formatLabRequestName(req)
      const summary = req.report ? req.report.conclusion.slice(0, 56) : `状态：${req.status}`
      const detailLines = req.report
        ? [
            `检验项目：${name}（已报告）`,
            `结论：${req.report.conclusion}`,
            ...req.report.results.slice(0, 12).map(r => `- ${r.display}: ${formatResultValue(r.value)}${r.interpretation ? ` [${r.interpretation}]` : ''}`),
          ]
        : [`检验项目：${name}，当前状态：${req.status}（尚未出报告）`]
      entities.push({
        id: `lab:${req.id}`,
        kind: 'lab',
        label: `检验：${name}`,
        summary,
        detailText: detailLines.join('\n'),
      })
    }

    for (const req of detail.imagingRequests?.requests ?? []) {
      const name = `${req.service.name} (${req.service.modality})`
      entities.push({
        id: `imaging:${req.id}`,
        kind: 'imaging',
        label: `影像：${name}`,
        summary: req.report ? req.report.impression.slice(0, 56) : `状态：${req.status}`,
        detailText: req.report
          ? `放射影像：${name}\n所见：${req.report.findings}\n诊断意见：${req.report.impression}`
          : `放射影像：${name}，当前状态：${req.status}（尚未出报告）`,
      })
    }

    for (const req of detail.examinationRequests?.requests ?? []) {
      const name = `${req.service.name} (${req.service.modality})`
      entities.push({
        id: `exam:${req.id}`,
        kind: 'exam',
        label: `检查：${name}`,
        summary: req.report ? req.report.impression.slice(0, 56) : `状态：${req.status}`,
        detailText: req.report
          ? `功能检查：${name}\n所见：${req.report.findings}\n结论：${req.report.impression}`
          : `功能检查：${name}，当前状态：${req.status}（尚未出报告）`,
      })
    }

    for (const req of detail.pathologyRequests?.requests ?? []) {
      entities.push({
        id: `pathology:${req.id}`,
        kind: 'pathology',
        label: `病理：${req.service.name}`,
        summary: req.report ? req.report.diagnosis.slice(0, 56) : `状态：${req.status}`,
        detailText: req.report
          ? `病理会诊：${req.service.name}\n病理诊断：${req.report.diagnosis}\n镜下所见：${req.report.microscopy}`
          : `病理会诊：${req.service.name}，当前状态：${req.status}（尚未出报告）`,
      })
    }

    entities.push({
      id: 'medications',
      kind: 'medications',
      label: '处方与过敏史',
      summary: detail.allergies.length > 0
        ? `过敏：${detail.allergies.map(a => a.display).join('、')}`
        : '未报告过敏史',
      detailText: readMedicationOrders(scope),
    })

    return entities
  }

  const readVisiblePatientName = (scope: VisibleClinicalScope): string | null => {
    const detail = loadVisibleDetail(scope)
    return detail?.patient.name ?? null
  }

  return {
    readVisibleCaseSummary,
    readVisiblePatientName,
    readLabResults,
    readImagingReports,
    readMedicationOrders,
    readVitalTrends,
    readVisibleClinicalSection,
    listVisibleMentions,
  }
}
