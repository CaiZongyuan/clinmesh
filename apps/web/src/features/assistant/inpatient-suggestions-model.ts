import type { InpatientStage } from '@clinmesh/contracts/agent'
import type { InpatientWardMonitoringOverview } from '@clinmesh/contracts/inpatient-monitoring'
import type { InpatientCopilotSnapshot } from './inpatient-copilot-data.ts'
import type { AssistantStarterPromptItem } from './assistant-specialty-model.ts'

export interface InpatientSafetyRedline {
  readonly askPrompt: string
  readonly evidence: string
  readonly guidance: string
  readonly id: string
  readonly severity: 'critical' | 'warning'
  readonly title: string
}

export interface InpatientSuggestionCard {
  readonly actionKind: 'ack-round' | 'open-stage' | 'select-admission' | 'ask-ai'
  readonly admissionId: string | null
  readonly askPrompt: string
  readonly category: 'rounding' | 'decision' | 'safety' | 'discharge' | 'ward'
  readonly evidence: string
  readonly hasEscalation?: boolean | undefined
  readonly hasPendingDecision?: boolean | undefined
  readonly id: string
  readonly priorityLabel?: string | undefined
  readonly rationale: string
  readonly sbarDraft?: string | undefined
  readonly severity: 'critical' | 'warning' | 'info' | 'success'
  readonly stage?: InpatientStage | undefined
  readonly status: 'pending' | 'reconciled' | 'dismissed'
  readonly title: string
}

export const INPATIENT_STARTER_PROMPTS: readonly AssistantStarterPromptItem[] = [
  {
    id: 'inpatient-sbar',
    zhLabel: '生成当前患者查房 SBAR 摘要与处置要点',
    enLabel: 'Draft SBAR rounding summary & plan',
    zhPrompt: '请结合当前在床患者的实时生命体征、MEWS 评分、24h 出入量、检验检查与护理交班，生成结构化 SBAR 查房摘要及今日重点处置建议（不直接发起高危正式签发）。',
    enPrompt: 'Generate a structured SBAR rounding summary and clinical action plan from live inpatient vitals, MEWS, 24h fluid balance, labs, and nursing handovers without auto-committing high-risk writes.',
  },
  {
    id: 'inpatient-ward-radar',
    zhLabel: '汇总全病区高危床位与今日查房优先级',
    enLabel: 'Prioritize ward beds for morning rounds',
    zhPrompt: '请读取本病区床位全景监护数据（inpatient.ward-monitoring.read），按高危预警 → 围术期/待决策 → 平稳出院评估排序，逐床列出核心风险与首要动作。',
    enPrompt: 'Read the ward monitoring overview and prioritize beds by high risk, perioperative decisions, and discharge readiness.',
  },
  {
    id: 'inpatient-safety',
    zhLabel: '核查在院医嘱安全红线与出院门禁',
    enLabel: 'Audit inpatient safety redlines & discharge gates',
    zhPrompt: '请对照当前患者的心率、血压、血氧、肾功能（肌酐/eGFR）、血钾及 24h 出入量，核查在院医嘱是否存在安全红线冲突，并盘点出院/DRG 编码前待补齐项目。',
    enPrompt: 'Audit active inpatient orders against heart rate, BP, SpO2, renal function, potassium, and fluid balance redlines, plus pending discharge/DRG gates.',
  },
]

export function deriveInpatientRedlines(
  snapshot: InpatientCopilotSnapshot | null,
  zh: boolean,
): readonly InpatientSafetyRedline[] {
  if (!snapshot) return []
  const t = (cn: string, en: string) => (zh ? cn : en)
  const items: InpatientSafetyRedline[] = []

  const hr = snapshot.latestVital?.pulseBpm
  if (hr !== undefined && hr < 55) {
    items.push({
      id: `redline-brady-${snapshot.admissionId}`,
      severity: hr < 45 ? 'critical' : 'warning',
      title: t('拦截/慎用 β 受体阻滞剂与负性变时药物', 'Hold β-blockers & negative chronotropes'),
      evidence: t(`最新心率 ${hr} 次/分（窦性心动过缓红线 < 55 次/分）`, `Latest HR ${hr} bpm (bradycardia threshold < 55 bpm)`),
      guidance: t('避免新开或加量美托洛尔/比索洛尔/地尔硫䓬；复核 12 导联心电图 PR 间期与传导阻滞。', 'Avoid starting or up-titrating β-blockers/diltiazem; review ECG PR interval & conduction.'),
      askPrompt: t(
        `患者 ${snapshot.patientName} 当前心率偏缓（${hr} 次/分），请核查当前在院用药清单中是否存在加重窦缓的药物，并给出心率管理与二级预防替代建议。`,
        `Patient ${snapshot.patientName} has bradycardia (HR ${hr} bpm). Audit active orders for negative chronotropes and suggest safe alternatives.`,
      ),
    })
  }

  const spo2 = snapshot.latestVital?.oxygenSaturationPct
  if (spo2 !== undefined && spo2 < 94) {
    items.push({
      id: `redline-hypoxia-${snapshot.admissionId}`,
      severity: 'critical',
      title: t('低氧血症警示 · 立即评估氧疗与心肺负荷', 'Hypoxemia alert — evaluate O₂ & pulmonary congestion'),
      evidence: t(`最新 SpO₂ ${spo2}%（警戒阈值 < 94%）`, `Latest SpO₂ ${spo2}% (threshold < 94%)`),
      guidance: t('核对吸氧流量与氧合反应，排查急性肺水肿、肺栓塞或胸腔积液，必要时复查动脉血气与床旁胸片。', 'Verify oxygen titration, assess for pulmonary congestion/PE, and consider ABG/CXR.'),
      askPrompt: t(
        `患者 ${snapshot.patientName} 出现血氧下降至 ${spo2}%（呼吸 ${snapshot.latestVital?.respirationBpm ?? '—'} 次/分），请结合当前体征与 24h 出入量分析低氧归因并给出急诊处置核查清单。`,
        `Patient ${snapshot.patientName} has SpO2 ${spo2}%. Analyze likely causes with vitals and fluid balance and outline immediate workup.`,
      ),
    })
  }

  const fluid = snapshot.todayFluidBalance
  if (fluid && (fluid.oliguriaAlert || fluid.balanceAlert === 'positive-overload')) {
    items.push({
      id: `redline-fluid-${snapshot.admissionId}`,
      severity: 'critical',
      title: t('容量正平衡 / 少尿红线 · 限制入量并评估利尿', 'Fluid overload / oliguria redline'),
      evidence: t(
        `24h 入量 ${fluid.totalIntakeMl} mL / 出量 ${fluid.totalOutputMl} mL（尿量 ${fluid.urineMl} mL，净平衡 ${fluid.netBalanceMl >= 0 ? '+' : ''}${fluid.netBalanceMl} mL）`,
        `24h intake ${fluid.totalIntakeMl} mL / output ${fluid.totalOutputMl} mL (urine ${fluid.urineMl} mL, net ${fluid.netBalanceMl >= 0 ? '+' : ''}${fluid.netBalanceMl} mL)`,
      ),
      guidance: t('立即核查静脉补液流速，避免无指征扩容；结合肌酐与血钾评估静脉袢利尿剂反应及导尿管通畅性。', 'Restrict excess IV fluid, check catheter patency, and evaluate loop diuretic response alongside renal panel.'),
      askPrompt: t(
        `患者 ${snapshot.patientName} 24h 尿量 ${fluid.urineMl} mL、净平衡 +${fluid.netBalanceMl} mL，请结合心功能与肾功能评估是否属于心肾综合征/急性容量超负荷，并给出限液与利尿方案参考。`,
        `Patient ${snapshot.patientName} has 24h urine ${fluid.urineMl} mL and net +${fluid.netBalanceMl} mL. Evaluate cardiorenal fluid overload and suggest diuretic/fluid strategy.`,
      ),
    })
  }

  if (
    (snapshot.egfrValue !== null && snapshot.egfrValue < 45)
    || (snapshot.creatinineUmolL !== null && snapshot.creatinineUmolL >= 150)
  ) {
    const crPart = snapshot.creatinineUmolL !== null ? `Scr ${snapshot.creatinineUmolL} μmol/L` : ''
    const egfrPart = snapshot.egfrValue !== null ? `eGFR ${snapshot.egfrValue} mL/min` : ''
    items.push({
      id: `redline-renal-${snapshot.admissionId}`,
      severity: 'critical',
      title: t('中重度肾功能不全（CKD 3b+）造影剂与肾毒性红线', 'CKD 3b+ contrast & nephrotoxin redline'),
      evidence: [crPart, egfrPart].filter(Boolean).join(' · '),
      guidance: t('严控冠脉造影/PCI 对比剂总量（推荐 < 3×eGFR mL），避用 NSAIDs 与肾排泄蓄积药物，围术期严格监测 48–72h 肌酐。', 'Limit contrast volume (< 3×eGFR mL), avoid NSAIDs, adjust renally cleared drugs, and track 48–72h Cr.'),
      askPrompt: t(
        `患者 ${snapshot.patientName} 存在肾功能受损（${[crPart, egfrPart].filter(Boolean).join('，')}），请核查当前医嘱剂量调整需求与造影剂肾病（CIN）个体化水化/限量方案。`,
        `Patient ${snapshot.patientName} has impaired renal function (${[crPart, egfrPart].filter(Boolean).join(', ')}). Audit dose adjustments and contrast-induced AKI prevention.`,
      ),
    })
  }

  if (snapshot.potassiumMmolL !== null && snapshot.potassiumMmolL >= 5.3) {
    items.push({
      id: `redline-hyperk-${snapshot.admissionId}`,
      severity: 'critical',
      title: t('高钾血症红线 · 拦截补钾并复核 RAASi/螺内酯', 'Hyperkalemia redline — block K⁺ & review RAASi/MRA'),
      evidence: t(`最新血钾 ${snapshot.potassiumMmolL.toFixed(2)} mmol/L（≥ 5.3 mmol/L）`, `Latest K⁺ ${snapshot.potassiumMmolL.toFixed(2)} mmol/L (≥ 5.3)`),
      guidance: t('停用口服/静脉补钾，慎用 ACEI/ARB/ARNI/螺内酯，急查心电图排查 T 波高尖。', 'Hold K⁺ supplements, review RAASi/MRA, and obtain stat ECG for peaked T waves.'),
      askPrompt: t(
        `患者 ${snapshot.patientName} 血钾升高至 ${snapshot.potassiumMmolL.toFixed(2)} mmol/L，请给出高钾血症分级处理与降钾监护方案。`,
        `Patient ${snapshot.patientName} has K+ ${snapshot.potassiumMmolL.toFixed(2)} mmol/L. Outline hyperkalemia management and ECG monitoring.`,
      ),
    })
  }

  return items
}

export function deriveInpatientSuggestions(input: {
  adoptedMap: Readonly<Record<string, boolean>>
  dismissedMap: Readonly<Record<string, boolean>>
  snapshot: InpatientCopilotSnapshot | null
  wardOverview: InpatientWardMonitoringOverview | null
  zh: boolean
}): readonly InpatientSuggestionCard[] {
  const { adoptedMap, dismissedMap, snapshot, wardOverview, zh } = input
  const t = (cn: string, en: string) => (zh ? cn : en)
  const cards: InpatientSuggestionCard[] = []

  if (snapshot !== null) {
    const idRound = `round-ack:${snapshot.admissionId}`
    const mewsTotal = snapshot.latestMews?.total ?? 0
    const hr = snapshot.latestVital?.pulseBpm
    const bp = snapshot.latestVital
      ? `${snapshot.latestVital.bloodPressure.systolicMmHg}/${snapshot.latestVital.bloodPressure.diastolicMmHg}`
      : '—'
    const spo2 = snapshot.latestVital?.oxygenSaturationPct

    const sbarDraft = zh
      ? `S：医生床旁查房已阅护理上报（${snapshot.bedName} ${snapshot.patientName}）。B：当前体征 BP ${bp} mmHg、HR ${hr ?? '—'} 次/分、SpO₂ ${spo2 ?? '—'}%，MEWS ${mewsTotal} 分${snapshot.todayFluidBalance ? `，24h 净平衡 ${snapshot.todayFluidBalance.netBalanceMl >= 0 ? '+' : ''}${snapshot.todayFluidBalance.netBalanceMl} mL` : ''}。A：已结合最新监测曲线与安全红线复核风险。R：继续动态监护体征与出入量，按医嘱/手术决策路径推进，病情变化随时汇报。`
      : `S: Doctor bedside round reviewed escalation (${snapshot.bedName} ${snapshot.patientName}). B: BP ${bp}, HR ${hr ?? '—'}, SpO2 ${spo2 ?? '—'}%, MEWS ${mewsTotal}. A: Reviewed trends and clinical safety redlines. R: Continue monitoring vitals/fluid balance and follow clinical pathway.`

    const hasEscalation = snapshot.unacknowledgedEscalationCount > 0
    const roundAdopted = Boolean(adoptedMap[idRound])
    if (hasEscalation || roundAdopted) {
      cards.push({
        id: idRound,
        category: 'rounding',
        severity: mewsTotal >= 4 ? 'critical' : 'warning',
        title: t('一键采纳查房 SBAR 回应建议', 'Adopt SBAR bedside round response'),
        rationale: t(
          hasEscalation
            ? `当前有 ${snapshot.unacknowledgedEscalationCount} 条护理上报待管床医生回应，采纳后将调用真实查房记录写入并解除未回应提醒。`
            : '已写入本班次查房回应记录，护理上报提醒已清零。',
          hasEscalation
            ? `${snapshot.unacknowledgedEscalationCount} unacknowledged nursing escalation(s). Adopting writes a doctor-round entry and clears the alert.`
            : 'Doctor round entry recorded; escalation alert reconciled.',
        ),
        evidence: snapshot.latestEscalationSummary ?? t(`最新 MEWS ${mewsTotal} 分 · BP ${bp} mmHg`, `Latest MEWS ${mewsTotal} · BP ${bp} mmHg`),
        actionKind: 'ack-round',
        admissionId: snapshot.admissionId,
        sbarDraft,
        askPrompt: t(
          `请为 ${snapshot.bedName} ${snapshot.patientName} 起草一份更详尽的主任/管床医生查房病程 SBAR 记录，包含体征演变、护理上报回应与今日医嘱/检查计划。`,
          `Draft a detailed SBAR doctor rounding note for ${snapshot.bedName} ${snapshot.patientName} addressing nursing escalations and today's care plan.`,
        ),
        status: dismissedMap[idRound]
          ? 'dismissed'
          : !hasEscalation
            ? 'reconciled'
            : 'pending',
      })
    }

    if (snapshot.hasStandbyPciDecision) {
      const idPci = `standby-pci:${snapshot.admissionId}`
      cards.push({
        id: idPci,
        category: 'decision',
        severity: 'warning',
        title: t('造影后同台 PCI 决策核查', 'Review Ad-hoc PCI conversion decision'),
        rationale: t(
          snapshot.pciPreparedReadyCount > 0
            ? `造影已完成且处于「备选同台 PCI」节点，临床助手已准备 ${snapshot.pciPreparedReadyCount} 项选型/耗材/费用参考，请前往手术页确认同台转行或结束手术。`
            : '当前处于冠脉造影后「备选同台 PCI」决策节点，请结合 FFR 与狭窄程度在手术页完成最终确认。',
          'Coronary angiography is at the standby-PCI decision point. Review FFR/stenosis on the Surgery tab.',
        ),
        evidence: snapshot.standbyPciLabel ?? t('备选同台介入治疗待确认', 'Standby Ad-hoc PCI pending confirmation'),
        actionKind: 'open-stage',
        admissionId: snapshot.admissionId,
        stage: 'surgery',
        askPrompt: t(
          `请结合 ${snapshot.patientName} 的冠脉造影、FFR 生理学指标及当前心率/肾功能，分析是否应同台转行 PCI 或采取优化药物治疗（GDMT）。`,
          `Analyze whether ${snapshot.patientName} should convert to Ad-hoc PCI or proceed with GDMT based on CAG/FFR and clinical risks.`,
        ),
        status: dismissedMap[idPci] ? 'dismissed' : 'pending',
      })
    }

    if (mewsTotal >= 4 || snapshot.todayFluidBalance?.oliguriaAlert || (spo2 !== undefined && spo2 < 94)) {
      const idEsc = `high-risk-orders:${snapshot.admissionId}`
      cards.push({
        id: idEsc,
        category: 'safety',
        severity: 'critical',
        title: t('高危失代偿干预 · 前往医嘱核查调整', 'High-risk deterioration — review active orders'),
        rationale: t(
          '监测到高危预警（MEWS ≥ 4 / 低氧 / 少尿或容量正负荷），建议立即前往「诊断医嘱」核对氧疗、限液利尿及血管活性药物医嘱（所有正式医嘱变更须由医生确认）。',
          'High-risk telemetry detected. Review oxygen, fluid restriction, and diuretic orders on Diagnoses & orders.',
        ),
        evidence: t(
          `MEWS ${mewsTotal} · HR ${hr ?? '—'} · SpO₂ ${spo2 ?? '—'}%${snapshot.todayFluidBalance ? ` · 净平衡 ${snapshot.todayFluidBalance.netBalanceMl >= 0 ? '+' : ''}${snapshot.todayFluidBalance.netBalanceMl} mL` : ''}`,
          `MEWS ${mewsTotal} · HR ${hr ?? '—'} · SpO₂ ${spo2 ?? '—'}%`,
        ),
        actionKind: 'open-stage',
        admissionId: snapshot.admissionId,
        stage: 'orders',
        askPrompt: t(
          `患者 ${snapshot.patientName} 当前处于高危状态（MEWS ${mewsTotal}，HR ${hr ?? '—'}，SpO₂ ${spo2 ?? '—'}%），请逐条审查当前在院医嘱并给出下一步临时医嘱与监护升级建议。`,
          `Patient ${snapshot.patientName} is high risk (MEWS ${mewsTotal}). Review active orders and propose urgent interventions.`,
        ),
        status: dismissedMap[idEsc] ? 'dismissed' : 'pending',
      })
    }

    if (snapshot.abnormalLabs.length > 0) {
      const idLabs = `abnormal-labs:${snapshot.admissionId}`
      const topLabs = snapshot.abnormalLabs
        .slice(0, 3)
        .map(lab => `${lab.display} ${lab.valueText}${lab.unit ? ` ${lab.unit}` : ''}`)
        .join(' · ')
      cards.push({
        id: idLabs,
        category: 'decision',
        severity: 'info',
        title: t(`复核 ${snapshot.abnormalLabs.length} 项异常检验指标`, `Review ${snapshot.abnormalLabs.length} abnormal lab results`),
        rationale: t('检测到已回报检验指标超出参考范围，建议结合用药与围术期路径核对复查频次。', 'Reported labs outside reference range; verify follow-up frequency and drug dosing.'),
        evidence: topLabs,
        actionKind: 'open-stage',
        admissionId: snapshot.admissionId,
        stage: 'investigations',
        askPrompt: t(
          `请综合解读 ${snapshot.patientName} 的异常检验结果（${topLabs}），说明临床意义与下一步需要追踪或复查的项目。`,
          `Interpret abnormal labs (${topLabs}) for ${snapshot.patientName} and recommend follow-up tests.`,
        ),
        status: dismissedMap[idLabs] ? 'dismissed' : 'pending',
      })
    }

    if (
      snapshot.admissionStatus === 'admitted'
      && mewsTotal <= 1
      && !hasEscalation
      && !snapshot.hasStandbyPciDecision
      && !(snapshot.todayFluidBalance?.oliguriaAlert)
    ) {
      const idDisch = `discharge-ready:${snapshot.admissionId}`
      cards.push({
        id: idDisch,
        category: 'discharge',
        severity: 'success',
        title: t('病情平稳 · 评估出院门禁与二级预防', 'Clinically stable — evaluate discharge readiness'),
        rationale: t(
          '当前生命体征平稳（MEWS 0–1）且无未回应护理预警，可前往「出院结算」核查带药、随访与停嘱准备情况。',
          'Vitals stable (MEWS 0–1) with no open escalations. Review discharge orders and secondary prevention.',
        ),
        evidence: t(`MEWS ${mewsTotal} · BP ${bp} mmHg · SpO₂ ${spo2 ?? '—'}%`, `MEWS ${mewsTotal} · BP ${bp} · SpO₂ ${spo2 ?? '—'}%`),
        actionKind: 'open-stage',
        admissionId: snapshot.admissionId,
        stage: 'discharge',
        askPrompt: t(
          `患者 ${snapshot.patientName} 目前体征平稳，请帮我核查是否满足出院条件，并列出冠心病/专科二级预防带药与出院宣教清单。`,
          `Patient ${snapshot.patientName} appears stable. Audit discharge readiness criteria and outline secondary prevention medications.`,
        ),
        status: dismissedMap[idDisch] ? 'dismissed' : 'pending',
      })
    }

    return cards
  }

  // Ward-level board mode (no individual patient opened yet):
  // Unify all occupied beds in deterministic clinical priority order:
  // High-risk (P1) -> Pending decision / escalation / bradycardia watch (P2) -> Stable discharge-ready (P3)
  if (wardOverview) {
    const occupied = wardOverview.beds.filter(
      (bed): bed is InpatientWardMonitoringOverview['beds'][number] & { admissionId: string } =>
        bed.occupied && bed.admissionId !== null,
    )

    const ranked = occupied
      .map((bed) => {
        const mews = bed.latestMews?.total ?? 0
        const hasOliguria = bed.todayFluidBalance?.oliguriaAlert === true
        const hasOverload = bed.todayFluidBalance?.balanceAlert === 'positive-overload'
        const lowSpo2 = (bed.latestVital?.oxygenSaturationPct ?? 100) < 94
        const brady = (bed.latestVital?.pulseBpm ?? 70) < 55

        let score = 0
        if (bed.riskTier === 'high' || mews >= 4) score += 100
        if (bed.hasStandbyPciDecision) score += 60
        if (hasOliguria || hasOverload) score += 40
        if (bed.unacknowledgedEscalationCount > 0) score += 35
        if (lowSpo2) score += 30
        if (bed.riskTier === 'medium' || bed.riskTier === 'watch') score += 25
        if (brady) score += 20

        const isCritical = bed.riskTier === 'high' || mews >= 4 || hasOliguria || lowSpo2
        const isWarning = !isCritical && (
          bed.hasStandbyPciDecision
          || bed.unacknowledgedEscalationCount > 0
          || brady
          || bed.riskTier === 'medium'
          || bed.riskTier === 'watch'
        )
        const severity: InpatientSuggestionCard['severity'] = isCritical
          ? 'critical'
          : isWarning
            ? 'warning'
            : 'success'

        const targetStage: InpatientStage = bed.hasStandbyPciDecision && !isCritical
          ? 'surgery'
          : severity === 'success'
            ? 'discharge'
            : 'monitoring'

        const category: InpatientSuggestionCard['category'] = isCritical
          ? 'safety'
          : bed.hasStandbyPciDecision
            ? 'decision'
            : severity === 'success'
              ? 'discharge'
              : 'ward'

        const reasons: string[] = []
        if (mews >= 4) reasons.push(t(`MEWS ${mews} 分高危`, `MEWS ${mews} high risk`))
        if (hasOliguria && bed.todayFluidBalance) {
          reasons.push(t(`24h 少尿 ${bed.todayFluidBalance.urineMl} mL`, `Oliguria ${bed.todayFluidBalance.urineMl} mL`))
        }
        if (hasOverload && bed.todayFluidBalance) {
          reasons.push(t(`净入超负荷 +${bed.todayFluidBalance.netBalanceMl} mL`, `Fluid overload +${bed.todayFluidBalance.netBalanceMl} mL`))
        }
        if (lowSpo2 && bed.latestVital) {
          reasons.push(`SpO₂ ${bed.latestVital.oxygenSaturationPct}%`)
        }
        if (bed.hasStandbyPciDecision) {
          reasons.push(t('造影后待同台 PCI 决策', 'Ad-hoc PCI decision pending'))
        }
        if (brady && bed.latestVital) {
          reasons.push(t(`窦缓 HR ${bed.latestVital.pulseBpm}（慎用 β 阻滞剂）`, `Bradycardia HR ${bed.latestVital.pulseBpm} (hold β-blocker)`))
        }
        if (bed.unacknowledgedEscalationCount > 0) {
          reasons.push(t(`${bed.unacknowledgedEscalationCount} 条护理上报待查房回应`, `${bed.unacknowledgedEscalationCount} unacknowledged escalation(s)`))
        }
        const rationale = reasons.length > 0
          ? reasons.join(' · ')
          : bed.watchFlags.map(f => (zh ? f.labelZh : f.labelEn)).join(' · ')
            || t('体征平稳无预警，可评估二级预防带药及出院准备。', 'Stable vitals with no alerts; evaluate secondary prevention and discharge readiness.')

        const actionHeadline = isCritical
          ? t('需优先床旁查房', 'Priority bedside round')
          : bed.hasStandbyPciDecision
            ? t('待同台 PCI 决策', 'Ad-hoc PCI decision')
            : isWarning
              ? t('待医生查房回应', 'Physician review needed')
              : t('可评估出院准备', 'Evaluate discharge readiness')

        const evidenceParts = [
          `MEWS ${mews}`,
          `HR ${bed.latestVital?.pulseBpm ?? '—'}`,
          `SpO₂ ${bed.latestVital?.oxygenSaturationPct ?? '—'}%`,
        ]
        if (bed.todayFluidBalance) {
          const sign = bed.todayFluidBalance.netBalanceMl >= 0 ? '+' : ''
          evidenceParts.push(
            t(
              `24h 净平衡 ${sign}${bed.todayFluidBalance.netBalanceMl} mL`,
              `24h net ${sign}${bed.todayFluidBalance.netBalanceMl} mL`,
            ),
          )
        }

        const askPrompt = severity === 'success'
          ? t(
              `患者 ${bed.bedName} ${bed.patientName ?? ''}（${bed.primaryDiagnosisDisplay ?? '在院患者'}）目前体征平稳（${evidenceParts.join('，')}），请核查是否满足出院条件并列出二级预防带药与出院宣教要点。`,
              `Patient ${bed.bedName} ${bed.patientName ?? ''} (${evidenceParts.join(', ')}) is stable. Audit discharge readiness and secondary prevention plan.`,
            )
          : t(
              `请针对 ${bed.bedName} ${bed.patientName ?? ''}（${bed.primaryDiagnosisDisplay ?? '在院患者'}；${evidenceParts.join('，')}）生成结构化查房研判：1）当前首要风险归因；2）今日必须核查的用药与容量/安全红线；3）可直接用于查房记录的 SBAR 摘要与下一步动作建议。`,
              `Generate a structured rounding assessment for ${bed.bedName} ${bed.patientName ?? ''} (${evidenceParts.join(', ')}): 1) top risk drivers; 2) medication/fluid safety redlines; 3) SBAR round note & next actions.`,
            )

        return {
          actionHeadline,
          askPrompt,
          bed,
          category,
          evidence: evidenceParts.join(' · '),
          rationale,
          score,
          severity,
          targetStage,
        }
      })
      .sort((a, b) => b.score - a.score || a.bed.bedName.localeCompare(b.bed.bedName, 'zh-CN'))

    for (let idx = 0; idx < ranked.length; idx += 1) {
      const item = ranked[idx]!
      const idWard = `ward-bed:${item.bed.admissionId}`
      cards.push({
        id: idWard,
        priorityLabel: `P${idx + 1}`,
        category: item.category,
        hasEscalation: item.bed.unacknowledgedEscalationCount > 0,
        hasPendingDecision: item.bed.hasStandbyPciDecision || item.bed.unacknowledgedReportCount > 0 || item.bed.pendingSurgeryCount > 0,
        severity: item.severity,
        title: `${item.bed.bedName} ${item.bed.patientName ?? ''} · ${item.actionHeadline}`,
        rationale: item.rationale,
        evidence: item.evidence,
        actionKind: 'select-admission',
        admissionId: item.bed.admissionId,
        stage: item.targetStage,
        askPrompt: item.askPrompt,
        status: dismissedMap[idWard] ? 'dismissed' : 'pending',
      })
    }
  }

  return cards
}
