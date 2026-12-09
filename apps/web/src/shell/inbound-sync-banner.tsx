import type { CapabilityMatrixItem, CapabilityPortKey } from '@clinmesh/contracts/runtime-assembly'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { TriangleAlertIcon } from 'lucide-react'
import { useRuntimeCapabilities } from './runtime-capabilities.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

const PORT_DISPLAY_LABELS: Readonly<Record<CapabilityPortKey, { readonly zh: string; readonly en: string }>> = {
  'staff-identity': { zh: '职工身份与岗位', en: 'Staff Identity' },
  'patient-encounter-feed': { zh: '患者与就诊主索引流', en: 'Patient & Encounter Feed' },
  'service-request-feed': { zh: '医嘱与检查申请流', en: 'Service Request Feed' },
  'diagnostic-report-feed': { zh: '检查检验与病理报告流', en: 'Diagnostic Report Feed' },
  'critical-alert-status': { zh: '危急值状态流', en: 'Critical Alert Status' },
  'medication-list': { zh: '在用药清单', en: 'Medication List' },
  'payment-gate-policy': { zh: '收费门禁策略', en: 'Payment Gate Policy' },
  'charge-capture': { zh: '计费记账端口', en: 'Charge Capture' },
  'external-clinical-write': { zh: '外部临床写回与回执流', en: 'External Clinical Write' },
  'external-evidence-source': { zh: '外部循证证据源', en: 'External Evidence Source' },
  'patient-channel': { zh: '患者触达与回执通道', en: 'Patient Channel' },
}

export function formatInterruptedPortLabel(item: CapabilityMatrixItem, locale: WorkspaceLocale): string {
  const portLabel = PORT_DISPLAY_LABELS[item.portKey]
  if (locale === 'zh-CN') {
    const source = item.sourceLabelZh.trim()
    if (source.length > 0 && source !== portLabel.zh) {
      return `${portLabel.zh}（${source}）`
    }
    return portLabel.zh
  }
  return portLabel.en
}

export interface InboundSyncStatusBannerProps {
  readonly locale: WorkspaceLocale
  readonly isAdministrator: boolean
  readonly onOpenModulesSettings?: (() => void) | undefined
}

/**
 * 壳层全局入站状态同步健康告警横幅。
 * 订阅 `/api/assembly/v1/capabilities` 中各能力端口的 `syncStatus`；
 * 当任一入站数据流心跳超时导致 `syncStatus === 'interrupted'` 时展示“状态同步中断”告警。
 */
export function InboundSyncStatusBanner({
  locale,
  isAdministrator,
  onOpenModulesSettings,
}: InboundSyncStatusBannerProps): React.JSX.Element | null {
  const capabilitiesQuery = useRuntimeCapabilities()
  const interruptedItems = capabilitiesQuery.data?.items.filter(
    item => item.syncStatus === 'interrupted',
  ) ?? []

  if (interruptedItems.length === 0) {
    return null
  }

  const zh = locale === 'zh-CN'
  const portSummary = interruptedItems
    .map(item => formatInterruptedPortLabel(item, locale))
    .join(zh ? '、' : ', ')

  return (
    <div
      className="shrink-0 border-b border-destructive/30 bg-destructive/5 px-4 py-2"
      data-interrupted-ports={interruptedItems.map(item => item.portKey).join(',')}
      data-testid="inbound-sync-interrupted-banner"
    >
      <Alert className="border-destructive/40 bg-card py-2" variant="destructive">
        <TriangleAlertIcon aria-hidden="true" />
        <AlertTitle>{zh ? '状态同步中断' : 'Sync status interrupted'}</AlertTitle>
        <AlertDescription>
          {zh
            ? `外部数据流心跳超时，实时状态可能滞后（${portSummary}）。请核查数据源连接并在恢复后确认补拉结果。`
            : `Inbound feed heartbeat timed out; live status may lag (${portSummary}). Check source connectivity and verify backfill after recovery.`}
        </AlertDescription>
        {isAdministrator && onOpenModulesSettings !== undefined ? (
          <AlertAction>
            <Button onClick={onOpenModulesSettings} size="sm" type="button" variant="outline">
              {zh ? '查看能力矩阵' : 'View capabilities'}
            </Button>
          </AlertAction>
        ) : null}
      </Alert>
    </div>
  )
}
