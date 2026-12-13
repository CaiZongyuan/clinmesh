import type { PlanCandidate } from '@clinmesh/contracts/care-plan'
import { useId } from 'react'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { followUpAbnormalitySeveritySchema } from '@clinmesh/contracts/disease-pack-declarations'

type Protocol = PlanCandidate['protocol']
const levels = { 'urgent-red-flag': '紧急红旗', 'same-day-manual': '当日人工复核', routine: '常规' }

type Condition = Protocol['exitConditions'][number]['condition']

function ConditionFields({ protocol, label, condition, disabled, change }: {
  protocol: Protocol; label: string; condition: Condition; disabled: boolean; change: (next: Condition) => void
}) {
  const id = useId()
  const items = new Map(protocol.candidateTimepoints.flatMap(point => point.collectionItems.map(item => [item.conceptCode, item] as const)))
  if (condition && condition.kind !== 'fact') return <p>沿用方案复合条件</p>
  const selected = condition?.itemCodes?.[0]
  const item = selected && items.get(selected)
  return <div className="grid gap-2">
    <WorkspaceSelect id={id} ariaLabel={`${label}采集项`} disabled={disabled} value={selected ?? 'none'}
      items={[{ label: '仅按文字条件判断', value: 'none' }, ...Array.from(items, ([value, entry]) => ({ value, label: entry.labelZh }))]}
      onValueChange={value => {
        if (!value) return
        const entry = items.get(value)
        change(entry ? { kind: 'fact', presence: 'present', requireEligible: true, itemCodes: [entry.conceptCode],
          ...(entry.unit && { unit: entry.unit }) } : undefined)
      }} />
    {condition && item && <>
      <label>最少出现次数<Input type="number" min={1} value={condition.minCount ?? ''} placeholder="1"
        onChange={event => change({ ...condition, minCount: event.target.value ? Number(event.target.value) : undefined })} /></label>
      {item.kind === 'measurement' && (['minValue', 'maxValue'] as const).map(field => <label key={field}>
        {field === 'minValue' ? '下限' : '上限'} · {item.unit}<Input type="number" step="any" value={condition[field] ?? ''}
          onChange={event => change({ ...condition, [field]: event.target.value ? Number(event.target.value) : undefined })} /></label>)}
    </>}
  </div>
}

export function ProtocolFields({ protocol, update }: { protocol: Protocol; update?: (value: Protocol) => void }) {
  const required = protocol.mandatoryInPersonTimepointIds
  const prefix = useId()
  return <fieldset className="grid min-w-0 gap-2" disabled={!update}>
    <details><summary>日程、采集项及面对面要求</summary>
      {protocol.candidateTimepoints.map((point, index) => {
        const change = (fields: Partial<typeof point>) => update?.({ ...protocol,
          candidateTimepoints: protocol.candidateTimepoints.with(index, { ...point, ...fields }) })
        return <section key={point.id} className="grid gap-2 border-t py-2">
          <label>日程名称<Input value={point.labelZh} onChange={event => change({ labelZh: event.target.value })} /></label>
          <label>生效后天数<Input type="number" min={0} value={point.offsetDays} onChange={event => change({ offsetDays: Number(event.target.value) })} /></label>
          <Button variant="outline" aria-pressed={required.includes(point.id)} onClick={() => update?.({ ...protocol,
            mandatoryInPersonTimepointIds: required.includes(point.id) ? required.filter(id => id !== point.id) : [...required, point.id] })}>
            {required.includes(point.id) ? '必须面对面' : '可远程随访'}</Button>
          {point.collectionItems.map((item, position) => <div key={item.id} className="flex gap-2">
            <Input aria-label={`采集项 ${item.conceptCode}`} value={item.labelZh} onChange={event => change({
              collectionItems: point.collectionItems.with(position, { ...item, labelZh: event.target.value }),
            })} />
            <Button variant="outline" aria-pressed={item.required} onClick={() => change({
              collectionItems: point.collectionItems.with(position, { ...item, required: !item.required }),
            })}>{item.required ? '必填' : '选填'}</Button>
          </div>)}
        </section>
      })}
    </details>
    <details><summary>宣教内容</summary>
      {protocol.educationNodes.map((node, index) => <label key={node.id}>{node.titleZh}<Textarea value={node.summaryZh}
        onChange={event => update?.({ ...protocol, educationNodes: protocol.educationNodes.with(index, { ...node, summaryZh: event.target.value }) })} /></label>)}
    </details>
    <details><summary>异常分档与升级</summary>
      {protocol.abnormalityRules.map((rule, index) => <section key={rule.id} className="grid gap-2 border-t py-2">
        <p>{rule.rationaleZh}</p>
        <WorkspaceSelect id={`${prefix}-${rule.id}`} ariaLabel={rule.conceptCode} value={rule.severity} disabled={!update}
          items={followUpAbnormalitySeveritySchema.options.map(value => ({ value, label: levels[value] }))}
          onValueChange={value => value && update?.({ ...protocol, abnormalityRules: protocol.abnormalityRules.with(index,
            { ...rule, severity: followUpAbnormalitySeveritySchema.parse(value) }) })} />
        {typeof rule.thresholdValue === 'number' && <label>{rule.operator} {rule.unit}<Input type="number" value={rule.thresholdValue}
          onChange={event => update?.({ ...protocol, abnormalityRules: protocol.abnormalityRules.with(index, { ...rule, thresholdValue: Number(event.target.value) }) })} /></label>}
      </section>)}
      {protocol.escalationThresholds.map((rule, index) => <label key={rule.id}>{levels[rule.triggerSeverity]} · 连续触发次数
        <Input type="number" min={1} value={rule.consecutiveCount} onChange={event => update?.({ ...protocol,
          escalationThresholds: protocol.escalationThresholds.with(index, { ...rule, consecutiveCount: Number(event.target.value) }) })} />
      </label>)}
    </details>
    <details><summary>退出与转介条件</summary>
      {protocol.exitConditions.map((rule, index) => <section key={rule.id}><label>退出条件<Textarea value={rule.descriptionZh}
        onChange={event => update?.({ ...protocol, exitConditions: protocol.exitConditions.with(index, { ...rule, descriptionZh: event.target.value }) })} /></label>
        <ConditionFields protocol={protocol} label={`退出条件 ${index + 1}`} condition={rule.condition} disabled={!update}
          change={condition => update?.({ ...protocol, exitConditions: protocol.exitConditions.with(index, { ...rule, condition }) })} /></section>)}
      {protocol.referralConditions.map((rule, index) => <section key={rule.id}><label>转介条件 · {rule.targetSpecialty}<Textarea value={rule.descriptionZh}
        onChange={event => update?.({ ...protocol, referralConditions: protocol.referralConditions.with(index, { ...rule, descriptionZh: event.target.value }) })} /></label>
        <ConditionFields protocol={protocol} label={`转介条件 ${index + 1}`} condition={rule.condition} disabled={!update}
          change={condition => update?.({ ...protocol, referralConditions: protocol.referralConditions.with(index, { ...rule, condition }) })} /></section>)}
    </details>
  </fieldset>
}
