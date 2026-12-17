import type { InpatientStage } from '@clinmesh/contracts/agent'
import type {
  InpatientWardBedMonitoringItem,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  ShieldAlertIcon,
  SparklesIcon,
} from 'lucide-react'
import { useMemo } from 'react'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

interface RankedWardRadarItem {
  readonly admissionId: string
  readonly bed: InpatientWardBedMonitoringItem
  readonly priorityRank: number
  readonly reason: string
  readonly stage: InpatientStage
  readonly tone: 'critical' | 'warning' | 'success'
}

function buildRadarPrompt(bed: InpatientWardBedMonitoringItem, zh: boolean): string {
  const mewsText = bed.latestMews ? `MEWS ${bed.latestMews.total}` : (zh ? 'MEWS 暂无' : 'MEWS N/A')
  const hrText = bed.latestVital ? `HR ${bed.latestVital.pulseBpm} bpm` : ''
  const spo2Text = bed.latestVital ? `SpO2 ${bed.latestVital.oxygenSaturationPct}%` : ''
  const fluidText = bed.todayFluidBalance
    ? (zh
        ? `24h 尿量 ${bed.todayFluidBalance.urineMl} mL / 净平衡 ${bed.todayFluidBalance.netBalanceMl >= 0 ? '+' : ''}${bed.todayFluidBalance.netBalanceMl} mL`
        : `24h urine ${bed.todayFluidBalance.urineMl} mL / net ${bed.todayFluidBalance.netBalanceMl >= 0 ? '+' : ''}${bed.todayFluidBalance.netBalanceMl} mL`)
    : ''
  const facts = [mewsText, hrText, spo2Text, fluidText].filter(Boolean).join('，')
  return zh
    ? `请针对 ${bed.bedName} ${bed.patientName ?? ''}（${bed.primaryDiagnosisDisplay ?? '在院患者'}；${facts}）生成结构化查房研判：1）当前首要风险归因；2）今日必须核查的用药与容量/安全红线；3）可直接用于查房记录的 SBAR 摘要与下一步动作建议。`
    : `Generate a structured rounding assessment for ${bed.bedName} ${bed.patientName ?? ''} (${bed.primaryDiagnosisDisplay ?? 'inpatient'}; ${facts}): 1) top risk drivers; 2) safety redlines for medications/fluid balance; 3) SBAR round draft and next actions.`
}

function buildFullWardPrompt(overview: InpatientWardMonitoringOverview, zh: boolean): string {
  const occupied = overview.beds.filter(b => b.occupied && b.admissionId !== null)
  const lines = occupied.map((bed) => {
    const mews = bed.latestMews ? `MEWS ${bed.latestMews.total}` : 'MEWS -'
    const hr = bed.latestVital ? `HR ${bed.latestVital.pulseBpm}` : ''
    const spo2 = bed.latestVital ? `SpO2 ${bed.latestVital.oxygenSaturationPct}%` : ''
    const flags = bed.watchFlags.map(f => (zh ? f.labelZh : f.labelEn)).join('、')
    return `- ${bed.bedName} ${bed.patientName ?? ''}（${bed.primaryDiagnosisDisplay ?? '待诊断'}）：${mews} ${hr} ${spo2}${flags ? `；关注：${flags}` : ''}${bed.hasStandbyPciDecision ? (zh ? '；待同台 PCI 决策' : '; pending Ad-hoc PCI decision') : ''}`
  })
  return zh
    ? `请结合以下当前病区实时床位监护摘要，直接输出一份精炼的「全病区查房巡检简报」（严禁寒暄，控制在 300 字以内），固定按三段 Markdown 归纳：\n1. **病区整体态势**（一句话总结在床/高危/待决策/待回应上报情况）\n2. **查房优先级清单**（按 P1→P2→P3 逐床列出床号姓名、核心异常指标与 1 句首要动作）\n3. **今日必查安全红线**（合并列举全病区需重点拦截的药物、容量或肾功能风险）\n\n实时床位摘要：\n${lines.join('\n')}`
    : `Using the live ward telemetry below, output a concise "Ward Rounding Brief" (under 200 words, no preamble) in 3 Markdown sections: 1) **Ward Status**, 2) **Priority Bed List** (P1->P3 with core alert & first action), 3) **Key Safety Redlines**:\n${lines.join('\n')}`
}

export function InpatientWardAiRadar({
  locale,
  onSelectAdmission,
  wardMonitoring,
}: {
  locale: WorkspaceLocale
  onSelectAdmission: (admissionId: string, stage?: InpatientStage) => void
  wardMonitoring: InpatientWardMonitoringOverview | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)

  const rankedItems = useMemo<RankedWardRadarItem[]>(() => {
    if (!wardMonitoring) return []
    const occupied = wardMonitoring.beds.filter(
      (bed): bed is InpatientWardBedMonitoringItem & { admissionId: string } =>
        bed.occupied && bed.admissionId !== null,
    )
    const scored = occupied.map((bed) => {
      const mews = bed.latestMews?.total ?? 0
      const hasOliguria = bed.todayFluidBalance?.oliguriaAlert === true
      const hasOverload = bed.todayFluidBalance?.balanceAlert === 'positive-overload'
      const lowSpo2 = (bed.latestVital?.oxygenSaturationPct ?? 100) < 94
      const brady = (bed.latestVital?.pulseBpm ?? 70) < 55

      let score = 0
      if (bed.riskTier === 'high' || mews >= 4) score += 100
      if (hasOliguria || hasOverload) score += 40
      if (lowSpo2) score += 30
      if (bed.hasStandbyPciDecision) score += 60
      if (bed.unacknowledgedEscalationCount > 0) score += 35
      if (brady) score += 20
      if (bed.riskTier === 'medium' || bed.riskTier === 'watch') score += 25

      const reasons: string[] = []
      if (mews >= 4) reasons.push(zh ? `MEWS ${mews} 分高危` : `MEWS ${mews} high risk`)
      if (hasOliguria && bed.todayFluidBalance) {
        reasons.push(zh ? `24h 少尿 ${bed.todayFluidBalance.urineMl} mL` : `Oliguria ${bed.todayFluidBalance.urineMl} mL`)
      }
      if (hasOverload && bed.todayFluidBalance) {
        reasons.push(zh ? `净入超负荷 +${bed.todayFluidBalance.netBalanceMl} mL` : `Overload +${bed.todayFluidBalance.netBalanceMl} mL`)
      }
      if (lowSpo2 && bed.latestVital) {
        reasons.push(`SpO₂ ${bed.latestVital.oxygenSaturationPct}%`)
      }
      if (bed.hasStandbyPciDecision) {
        reasons.push(zh ? '造影后待同台 PCI 决策' : 'Ad-hoc PCI decision pending')
      }
      if (brady && bed.latestVital) {
        reasons.push(zh ? `窦缓 HR ${bed.latestVital.pulseBpm}（慎用 β 阻滞剂）` : `Bradycardia ${bed.latestVital.pulseBpm} (hold β-blocker)`)
      }
      if (bed.unacknowledgedEscalationCount > 0) {
        reasons.push(zh ? `${bed.unacknowledgedEscalationCount} 条护理上报待查房回应` : `${bed.unacknowledgedEscalationCount} unack escalation(s)`)
      }
      if (reasons.length === 0) {
        reasons.push(zh ? '体征平稳无预警，可评估二级预防及出院准备' : 'Stable vitals; evaluate secondary prevention & discharge readiness')
      }

      const tone: RankedWardRadarItem['tone'] =
        bed.riskTier === 'high' || mews >= 4 || hasOliguria || lowSpo2
          ? 'critical'
          : bed.hasStandbyPciDecision || bed.unacknowledgedEscalationCount > 0 || brady
            ? 'warning'
            : 'success'

      const stage: InpatientStage =
        bed.hasStandbyPciDecision && bed.riskTier !== 'high'
          ? 'surgery'
          : tone === 'success'
            ? 'discharge'
            : 'monitoring'

      return {
        admissionId: bed.admissionId,
        bed,
        priorityRank: score,
        reason: reasons.slice(0, 3).join(' · '),
        stage,
        tone,
      }
    })
    scored.sort((a, b) => b.priorityRank - a.priorityRank || a.bed.bedName.localeCompare(b.bed.bedName, 'zh-CN'))
    return scored
  }, [wardMonitoring, zh])

  if (!wardMonitoring || rankedItems.length === 0) return null

  return (
    <Card className="border-info/35 bg-info/5" data-testid="inpatient-ward-ai-radar">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2.5">
        <div className="min-w-0">
          <CardTitle className="flex items-center gap-1.5 text-sm">
            <SparklesIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
            <span>{t('AI 全病区查房巡检雷达', 'AI Ward Rounding Radar')}</span>
            <Badge className="text-[10px] tabular-nums" variant="info">
              {t(`实时扫描 ${rankedItems.length} 床`, `${rankedItems.length} active beds`)}
            </Badge>
          </CardTitle>
          <CardDescription className="text-xs">
            {t('基于实时 MEWS、24h 出入量、围术期节点与护理上报自动排序今日查房优先级', 'Deterministically prioritizes rounding order from live MEWS, 24h fluid balance, procedures, and escalations')}
          </CardDescription>
        </div>
        <Button
          className="h-7 gap-1.5 border-info/40 bg-card text-xs text-info hover:bg-info/10"
          data-testid="ward-radar-brief-btn"
          size="xs"
          type="button"
          variant="outline"
          onClick={() => {
            useInpatientCopilotBridgeStore.getState().requestOpenCopilot({
              admissionId: null,
              inPlaceBrief: true,
              openTab: 'suggestions',
              prompt: buildFullWardPrompt(wardMonitoring, zh),
            })
          }}
        >
          <SparklesIcon aria-hidden="true" className="size-3.5" />
          <span>{t('生成全病区查房简报', 'Generate ward brief')}</span>
        </Button>
      </CardHeader>
      <CardContent className="space-y-1.5 pt-0">
        {rankedItems.map((item, idx) => (
          <div
            key={item.admissionId}
            className={cn(
              'flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-2.5 py-2 text-xs',
              item.tone === 'critical'
                ? 'border-destructive/40'
                : item.tone === 'warning'
                  ? 'border-warning/45'
                  : 'border-border/80',
            )}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge
                className={cn(
                  'shrink-0 px-1.5 text-[10px] tabular-nums',
                  item.tone === 'critical'
                    ? 'border-destructive/50 bg-destructive/15 text-destructive'
                    : item.tone === 'warning'
                      ? 'border-warning/50 bg-warning/15 text-warning'
                      : 'border-success/40 bg-success/10 text-success',
                )}
                variant="outline"
              >
                {item.tone === 'critical' ? <ShieldAlertIcon aria-hidden="true" className="mr-0.5 size-2.5" /> : null}
                P{idx + 1}
              </Badge>
              <span className="shrink-0 font-semibold text-foreground">
                {item.bed.bedName} {item.bed.patientName}
              </span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground" title={item.reason}>
                {item.reason}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                className="h-6 gap-1 border-info/40 bg-info/10 px-2 text-[11px] text-info hover:bg-info/20"
                size="xs"
                type="button"
                variant="outline"
                onClick={() => {
                  onSelectAdmission(item.admissionId, 'monitoring')
                  useInpatientCopilotBridgeStore.getState().requestOpenCopilot({
                    admissionId: item.admissionId,
                    openTab: 'chat',
                    prompt: buildRadarPrompt(item.bed, zh),
                  })
                }}
              >
                <SparklesIcon aria-hidden="true" className="size-3" />
                <span>{t('AI 研判', 'AI review')}</span>
              </Button>
              <Button
                className="h-6 gap-1 px-2 text-[11px]"
                size="xs"
                type="button"
                variant="outline"
                onClick={() => onSelectAdmission(item.admissionId, item.stage)}
              >
                <span>
                  {item.stage === 'surgery'
                    ? t('去手术决策', 'Surgery')
                    : item.stage === 'discharge'
                      ? t('去出院评估', 'Discharge')
                      : t('床旁监护', 'Bedside')}
                </span>
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
