import { describe, expect, it } from 'vitest'
import { scanUiConsistencySource } from './lint-ui-consistency.ts'

describe('lint-ui-consistency core rules', () => {
  it('不再用中文文案黑名单阻断临床业务文本，仅校验真实写回调责任声明', () => {
    const path = 'apps/web/src/features/diagnostics/inpatient-investigation-list.tsx'
    for (const source of [
      '<Button onClick={() => mutation.mutate()}>取消申请</Button>',
      '<Button agentResponsibility={false} onClick={() => submitMutation.mutate()}>提交</Button>',
      '<Button data-agent-responsibility={undefined} onClick={onSign}>签署</Button>',
      '<Button aria-haspopup="dialog" onClick={() => submitMutation.mutate()}>提交</Button>',
      '<DropdownMenuItem onSelect={onSave}>发送</DropdownMenuItem>',
    ]) expect(scanUiConsistencySource(path, source).map(v => v.rule)).toContain('missing-agent-responsibility')
    for (const source of [
      '<Button agentResponsibility onClick={() => mutation.mutate()}>取消申请</Button>',
      '<Button type="submit">确认</Button>',
      '<Button data-agent-confirm="签署" onClick={onSign}>签署</Button>',
      '<Button onClick={open}>确认查看</Button>',
      '<p>未核实 · 仿真环境 · 仅供辅助分析</p>',
    ]) expect(scanUiConsistencySource(path, source)).toEqual([])
  })

  it('根据写入副作用检出草稿丢弃和处置动作，不依赖按钮文案', () => {
    const path = 'apps/web/src/features/clinical-proposal/actions.tsx'
    for (const source of [
      '<Button onClick={() => controller.editMutation.mutate({ edits: [{ action: "discard-group" }] })}>丢弃草稿</Button>',
      '<Button onClick={() => { void act(todo.id, "recheck") }}>复查最新业务记录</Button>',
      '<Button onClick={() => { void act(todo.id, "in-progress") }}>需要跟进</Button>',
      '<Button onClick={() => saveMutation.mutate(input)}>继续</Button>',
    ]) expect(scanUiConsistencySource(path, source).map(v => v.rule)).toContain('missing-agent-responsibility')
    for (const source of [
      '<Button onClick={() => setShowUnavailable(true)}>另有项目暂不能开立 · 查看原因</Button>',
      '<Button onClick={() => search.onSearch(query, page)}>重试目录</Button>',
      '<Button onClick={() => void query.refetch()}>重试</Button>',
    ]) expect(scanUiConsistencySource(path, source)).toEqual([])
  })

  it.each([
    '() => { void handleRejectOne(proposal.proposalId) }',
    'onRejectActionProposal',
    '() => controller.rejectActionProposalMutation.mutateAsync(id)',
    '() => { void run(() => onResubmit(resubmissionEdit(group, groups))) }',
    'onResubmit',
  ])('拒绝提议与修改后重签回调必须声明人工责任：%s', handler => {
    const path = 'apps/web/src/features/clinical-proposal/actions.tsx'
    const source = `<Button onClick={${handler}}>继续</Button>`
    expect(scanUiConsistencySource(path, source).map(v => v.rule)).toEqual(['missing-agent-responsibility'])
    expect(scanUiConsistencySource(path, source.replace('<Button', '<Button agentResponsibility'))).toEqual([])
  })

  it('回调式采纳、替换、追加、丢弃和撤销本轮必须声明人工责任，纯建议展开与查询重读保留', () => {
    const path = 'apps/web/src/features/clinical-proposal/inline-draft-controls.tsx'
    for (const handler of [
      'onAdoptAll', '() => onAdoptFill(draft, false)', '() => onUndoTurn(turnId)',
      '() => onReplaceWithSuggestion(draft, text)', '() => onAppendSuggestion(draft, text)',
      '() => onDismissDraft(draft.draftId)', 'onDismiss',
    ]) {
      expect(scanUiConsistencySource(path, `<Button onClick={${handler}}>继续</Button>`).map(v => v.rule)).toContain('missing-agent-responsibility')
      expect(scanUiConsistencySource(path, `<Button agentResponsibility onClick={${handler}}>继续</Button>`)).toEqual([])
    }
    for (const handler of ['onReloadScores', 'onReloadCatalog', 'onReloadSurgeryRecords', 'resolvedReferences.retry']) {
      expect(scanUiConsistencySource(path, `<Button onClick={${handler}}>重试</Button>`)).toEqual([])
    }
    expect(scanUiConsistencySource(path, '<Button onClick={() => setComparisonOpen(true)}>有补充建议 · 查看</Button>')).toEqual([])
  })

  it('检出间接写回调、通用 mutate、条件高危确认漏兜底与单轨属性值漂移，纯读取和已标控件通过', () => {
    const path = 'apps/web/src/features/outpatient/doctor-case-detail.tsx'
    for (const source of [
      '<Button onClick={onSign}>{messages.confirmClinicalSign}</Button>',
      '<Button onClick={onPreviewSign}>{messages.previewClinicalSign}</Button>',
      '<Button onClick={() => start.mutate({ caseId })}>{messages.startFirstVisit}</Button>',
      '<Button onClick={() => beginRevisit.mutate({ caseId })}>{messages.startRevisit}</Button>',
      '<Button onClick={() => { void migrate() }}>迁入</Button>',
      '<Button onClick={() => { clearOutpatientLegacyDrafts(keys) }}>丢弃</Button>',
      '<Button onClick={() => removeEntry(rowId)}>移除</Button>',
      '<Button onClick={() => removeMedicationRow(rowId)}>移除</Button>',
      '<Button onClick={() => onRemoveAdoptedRow(rowId)}>移除</Button>',
      '<Button onClick={() => run.mutate({ id, key })}>套用专病组套</Button>',
      '<Button onClick={() => write.mutation.mutate({ operation: "inpatient.material-estimate.cancel", input })}>取消本次预计</Button>',
      '<Button onClick={() => preview.mutate(submission)}>预览收款</Button>',
      '<Button data-agent-confirm={highRisk ? "恢复原住院操作" : undefined} onClick={() => write.mutation.mutate(undefined)}>恢复原住院操作</Button>',
      'function View() { const save = async () => write.mutation.mutateAsync(input); return <Button onClick={() => { void save() }}>继续</Button> }',
      'function View() { const add = async (items: unknown[]) => controller.enqueueEdit(items); return <OrderCatalogCandidate onSelect={() => { void add([item]) }}>候选</OrderCatalogCandidate> }',
      'function View() { const add = async (pick: unknown) => controller.enqueueEdit([pick]); return <InpatientOrderPicker onPick={pick => { void add(pick) }} /> }',
    ]) expect(scanUiConsistencySource(path, source).map(v => v.rule), source).toContain('missing-agent-responsibility')

    expect(
      scanUiConsistencySource(
        'apps/web/src/features/inpatient/inpatient-discharge-draft.tsx',
        '<section data-agent-single-track="inpatient-discharge" />',
      ).map(v => v.rule),
    ).toEqual(['invalid-single-track-attr'])

    for (const source of [
      '<section data-agent-single-track="true" />',
      '<Button agentResponsibility onClick={onSign}>{messages.confirmClinicalSign}</Button>',
      '<Button data-agent-confirm={messages.confirmClinicalSign} onClick={onSign}>{messages.confirmClinicalSign}</Button>',
      '<Button agentResponsibility data-agent-confirm={highRisk ? "恢复原住院操作" : undefined} onClick={() => write.mutation.mutate(undefined)}>恢复原住院操作</Button>',
      'function View() { const add = async (items: unknown[]) => controller.enqueueEdit(items); return <OrderCatalogCandidate agentResponsibility onSelect={() => { void add([item]) }}>候选</OrderCatalogCandidate> }',
      'function View() { const add = async (pick: unknown) => controller.enqueueEdit([pick]); return <InpatientOrderPicker agentResponsibility onPick={pick => { void add(pick) }} /> }',
      '<OrderCatalogCandidate onSelect={() => select(item)}>纯本地选择</OrderCatalogCandidate>',
      '<Button onClick={() => void estimate.recalculate()}>重新预计</Button>',
    ]) expect(scanUiConsistencySource(path, source), source).toEqual([])
  })

  it('检出写型 Switch/Checkbox、prop 写回调与 messages.save，放行纯本地表单控件', () => {
    const path = 'apps/web/src/features/assistant/assistant-preferences-menu.tsx'
    for (const source of [
      '<Switch onCheckedChange={checked => updateMemoryMutation.mutate({ id, status: checked })} />',
      '<Switch agentResponsibility onCheckedChange={checked => updateMemoryMutation.mutate({ id, status: checked })} />',
      '<Checkbox onCheckedChange={checked => updateFlag.mutate(checked)} />',
      '<Switch onCheckedChange={checked => onSaveSessionSettings({ autoCompact: checked })} />',
      '<Switch onCheckedChange={onToggleAutoCompact} />',
      '<Button onClick={() => onSave(identity)}>{messages.save}</Button>',
      '<Button onClick={() => onSaveSessionSettings({ customInstructions: null })}>清除</Button>',
      '<Button onClick={() => onForkAtEntry(entryId)}>分支</Button>',
      '<Button onClick={onCompact}>压缩</Button>',
      '<Button onClick={onReset}>重置</Button>',
      '<Button onClick={() => onAction(id, "save")}>记录到反思队列</Button>',
      '<Button onClick={() => onAction(id, "dismiss")}>忽略</Button>',
      '<Button onClick={() => onRecallQueuedInput(id)}>撤回</Button>',
      'function View({ onSubmitInlineEdit }: { onSubmitInlineEdit: (v: string) => void }) { const submitInline = () => onSubmitInlineEdit("x"); return <Button onClick={submitInline}>保存并分支</Button> }',
    ]) expect(scanUiConsistencySource(path, source).map(v => v.rule), source).toContain('missing-agent-responsibility')

    for (const source of [
      '<Switch data-agent-responsibility="" onCheckedChange={checked => updateMemoryMutation.mutate({ id, status: checked })} />',
      '<Checkbox data-agent-responsibility="" onCheckedChange={checked => updateFlag.mutate(checked)} />',
      '<Switch data-agent-responsibility="" onCheckedChange={onToggleAutoCompact} />',
      '<Switch onCheckedChange={checked => setDraft(checked)} />',
      '<Checkbox onCheckedChange={checked => select(row, checked)} />',
      '<Button agentResponsibility onClick={() => onSave(identity)}>{messages.save}</Button>',
      '<Button agentResponsibility onClick={() => onForkAtEntry(entryId)}>分支</Button>',
      '<Button agentResponsibility onClick={onCompact}>压缩</Button>',
      '<Button agentResponsibility onClick={onReset}>重置</Button>',
      '<Button agentResponsibility onClick={() => onAction(id, "save")}>记录到反思队列</Button>',
    ]) expect(scanUiConsistencySource(path, source), source).toEqual([])
  })

  it('局部写助手按组件作用域解析并识别 React.useCallback，跨组件同名不覆盖；条件标记仅认恒真字面量', () => {
    const path = 'apps/web/src/features/outpatient/doctor-case-detail.tsx'

    const writerThenReader = [
      'function Writer() {',
      '  const save = () => mutation.mutate()',
      '  return <Button onClick={save}>继续</Button>',
      '}',
      'function Reader() {',
      '  const save = () => setOpen(true)',
      '  return <Button onClick={save}>继续</Button>',
      '}',
    ].join('\n')
    expect(scanUiConsistencySource(path, writerThenReader).map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 3, rule: 'missing-agent-responsibility' },
    ])

    const readerThenWriter = [
      'function Reader() {',
      '  const save = () => setOpen(true)',
      '  return <Button onClick={save}>继续</Button>',
      '}',
      'function Writer() {',
      '  const save = () => mutation.mutate()',
      '  return <Button onClick={save}>继续</Button>',
      '}',
    ].join('\n')
    expect(scanUiConsistencySource(path, readerThenWriter).map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 7, rule: 'missing-agent-responsibility' },
    ])

    const writerMarkedThenReader = [
      'function Writer() {',
      '  const save = () => mutation.mutate()',
      '  return <Button agentResponsibility onClick={save}>继续</Button>',
      '}',
      'function Reader() {',
      '  const save = () => setOpen(true)',
      '  return <Button onClick={save}>继续</Button>',
      '}',
    ].join('\n')
    expect(scanUiConsistencySource(path, writerMarkedThenReader)).toEqual([])

    const reactUseCallbackSource = [
      'function View() {',
      '  const save = React.useCallback(() => { mutation.mutate() }, [mutation])',
      '  return <Button onClick={save}>继续</Button>',
      '}',
    ].join('\n')
    expect(scanUiConsistencySource(path, reactUseCallbackSource).map(v => v.rule)).toEqual(['missing-agent-responsibility'])

    for (const source of [
      '<Button agentResponsibility={cond && true} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-responsibility={cond && ""} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-confirm={cond && "确认"} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button agentResponsibility={flag} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-responsibility={flag} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-confirm={flag} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button agentResponsibility={a ? (b ? true : false) : true} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-responsibility={a ? (b ? "" : undefined) : ""} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-confirm={a ? (b ? "确认" : undefined) : "确认"} onClick={() => mutation.mutate()}>继续</Button>',
      'function View({ agentResponsibility }: { agentResponsibility?: boolean }) { return <Button agentResponsibility={agentResponsibility} onClick={() => mutation.mutate()}>继续</Button> }',
    ]) expect(scanUiConsistencySource(path, source).map(v => v.rule), source).toContain('missing-agent-responsibility')

    for (const source of [
      '<Button agentResponsibility={true} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button agentResponsibility={a ? (b ? true : true) : true} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-responsibility={a ? "" : "true"} onClick={() => mutation.mutate()}>继续</Button>',
      '<Button data-agent-confirm={a ? (b ? "确认A" : "确认B") : messages.confirmClinicalSign} onClick={() => mutation.mutate()}>继续</Button>',
    ]) expect(scanUiConsistencySource(path, source), source).toEqual([])

    expect(
      scanUiConsistencySource(
        'apps/web/src/shell/order-composer-layout.tsx',
        'export function OrderCatalogCandidate({ agentResponsibility, onSelect }: { agentResponsibility?: boolean; onSelect(): void }) { return <Button agentResponsibility={agentResponsibility} onClick={onSelect}>候选</Button> }',
      ),
    ).toEqual([])
  })

  it('flags bare HTML controls, disallowed @ui-sdk imports, raw Tailwind colors, and magic hex in tsx', () => {
    const source = [
      `import { Button } from '@ui-sdk/react'`,
      `export function Bad() {`,
      `  return <button className="bg-blue-500" style={{ color: '#ff0000' }}>Save</button>`,
      `}`,
    ].join('\n')

    const violations = scanUiConsistencySource('apps/web/src/app/bad.tsx', source)
    expect(violations.map(v => v.rule)).toEqual(
      expect.arrayContaining([
        'no-direct-ui-sdk-import',
        'no-bare-html-control',
        'no-hardcoded-color',
      ]),
    )
    expect(violations.filter(v => v.rule === 'no-hardcoded-color')).toHaveLength(2)
  })

  it('allows @clinmesh/ui controls, @ui-sdk/react/agent, semantic tokens, and comments', () => {
    const source = [
      `import { Button } from '@clinmesh/ui'`,
      `import { useAgentAction } from '@ui-sdk/react/agent'`,
      `// <button className="bg-red-500">#ff0000</button>`,
      `/* <input className="text-slate-600" /> */`,
      `export function Good() {`,
      `  void useAgentAction`,
      `  return <Button className="bg-surface text-foreground">Save</Button>`,
      `}`,
    ].join('\n')

    expect(scanUiConsistencySource('apps/web/src/app/good.tsx', source)).toEqual([])
  })

  it('does not flag TSX-only bare tags or hex colors in non-tsx files while still catching raw Tailwind palette classes', () => {
    const source = [
      `export const sample = '<button>#123456</button>'`,
      `export const cls = 'text-emerald-600'`,
    ].join('\n')

    const violations = scanUiConsistencySource('apps/web/src/app/helper.ts', source)
    expect(violations).toHaveLength(1)
    expect(violations[0]?.rule).toBe('no-hardcoded-color')
  })
})
