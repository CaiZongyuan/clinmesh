// @vitest-environment jsdom
import { Button } from '@clinmesh/ui/components/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from '@clinmesh/ui/components/dropdown-menu'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkspaceActionBar, WorkspaceCardLayout, WorkspaceTabs, useWorkspaceConfirmation } from './workspace-card-layout.tsx'

afterEach(cleanup)

it('后台核对切换确认可用状态时不抢走菜单焦点，Escape只关闭菜单', async () => {
  const cancel = vi.fn()
  function Content({ disabled }: { disabled: boolean }) {
    const confirmation = useWorkspaceConfirmation({ open: true, pending: false, disabled, scope: 'same-review', onCancel: cancel })
    return <>
      <DropdownMenu><DropdownMenuTrigger render={<Button />}>用户菜单</DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuGroup><DropdownMenuItem>亮色</DropdownMenuItem></DropdownMenuGroup></DropdownMenuContent>
      </DropdownMenu>
      <WorkspaceActionBar onKeyDown={confirmation.onKeyDown} action={<>
        <Button onClick={cancel}>返回修改</Button><Button ref={confirmation.confirmRef} disabled={disabled}>确认选型</Button>
      </>} />
    </>
  }
  const view = render(<Content disabled={false} />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '用户菜单' }))
  await user.keyboard('{ArrowDown}')
  const menu = screen.getByRole('menu')
  expect(menu.contains(document.activeElement)).toBe(true)
  view.rerender(<Content disabled />)
  expect(menu.contains(document.activeElement)).toBe(true)
  view.rerender(<Content disabled={false} />)
  expect(menu.contains(document.activeElement)).toBe(true)
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(cancel).not.toHaveBeenCalled()
})

it('确认条首次延迟出现时聚焦确认，后续只在条内恢复可用按钮而不打断其他输入', () => {
  function Content({ shown, disabled }: { shown: boolean; disabled: boolean }) {
    const confirmation = useWorkspaceConfirmation({ open: true, pending: false, disabled, scope: 'same-review', onCancel: () => {} })
    return <><input aria-label="患者补充" />{shown ? <WorkspaceActionBar action={<>
      <Button>返回修改</Button><Button ref={confirmation.confirmRef} disabled={disabled}>确认选型</Button>
    </>} /> : null}</>
  }
  const view = render(<Content shown={false} disabled={false} />)
  const input = screen.getByRole('textbox', { name: '患者补充' })
  input.focus()
  view.rerender(<Content shown disabled={false} />)
  const confirm = screen.getByRole('button', { name: '确认选型' })
  expect(document.activeElement).toBe(confirm)
  input.focus()
  view.rerender(<Content shown disabled />)
  expect(document.activeElement).toBe(input)
  view.rerender(<Content shown disabled={false} />)
  expect(document.activeElement).toBe(input)
  const cancel = screen.getByRole('button', { name: '返回修改' })
  cancel.focus()
  view.rerender(<Content shown disabled />)
  expect(document.activeElement).toBe(cancel)
  view.rerender(<Content shown disabled={false} />)
  expect(document.activeElement).toBe(confirm)
})

function layout(busy?: string) {
  return <WorkspaceCardLayout id="busy-contract" patient={<p>合成患者</p>}
    action={<WorkspaceActionBar reason="还差：科室" busy={busy} action={<Button>确认挂号</Button>} />}>
    <input aria-label="挂号科室" />
  </WorkspaceCardLayout>
}

it('提交中主按钮转圈并写「正在…」，内容区不可编辑，结束后恢复', () => {
  const view = render(layout('正在挂号'))
  const bar = screen.getByRole('region', { name: '当前操作' })
  expect(bar.getAttribute('aria-busy')).toBe('true')
  expect(screen.getByRole('status').textContent).toBe('正在挂号')
  const pending = screen.getByRole('button', { name: '正在挂号' })
  expect(pending.hasAttribute('disabled')).toBe(true)
  expect(pending.querySelector('svg')).not.toBeNull()
  expect(screen.queryByRole('button', { name: '确认挂号' })).toBeNull()
  // inert 让内容区和患者头同时退出焦点与输入。
  expect(view.container.querySelector('input')!.closest('[inert]')).not.toBeNull()
  expect(screen.getByText('合成患者').closest('[inert]')).not.toBeNull()
  expect(bar.closest('[inert]')).toBeNull()

  view.rerender(layout())
  expect(screen.getByRole('button', { name: '确认挂号' })).toBeTruthy()
  expect(screen.getByText('还差：科室')).toBeTruthy()
  expect(view.container.querySelector('[inert]')).toBeNull()
})

it('操作栏包在内容里时只让操作栏以外的部分不可编辑', () => {
  const view = render(<WorkspaceCardLayout id="busy-nested" patient={<p>合成患者</p>}>
    <input aria-label="出院说明" />
    <div><WorkspaceActionBar busy="正在提交" action={<Button>确认收款</Button>} /></div>
  </WorkspaceCardLayout>)
  const bar = screen.getByRole('region', { name: '当前操作' })
  expect(bar.closest('[inert]')).toBeNull()
  expect(view.container.querySelector('input')!.closest('[inert]')).not.toBeNull()
  expect(screen.getByText('合成患者').closest('[inert]')).not.toBeNull()
})

it('提交时焦点留在操作栏，结束后回到主按钮', () => {
  const view = render(layout())
  screen.getByRole('button', { name: '确认挂号' }).focus()
  view.rerender(layout('正在挂号'))
  expect(document.activeElement).toBe(screen.getByRole('region', { name: '当前操作' }))
  view.rerender(layout())
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '确认挂号' }))
})

it('窄屏浮层里选中患者后队列收起，焦点回到队列按钮', () => {
  const width = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 600 })
  try {
    render(<WorkspaceCardLayout id="overlay-focus" queue={<div data-workspace-queue-items=""><button>合成患者</button></div>}>
      <input aria-label="主诉" />
    </WorkspaceCardLayout>)
    fireEvent.click(screen.getByRole('button', { name: '展开队列' }))
    const row = screen.getByRole('button', { name: '合成患者' })
    row.focus()
    fireEvent.click(row)
    expect(screen.queryByRole('button', { name: '合成患者' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '展开队列' }))
  } finally {
    Object.defineProperty(Element.prototype, 'clientWidth', width)
  }
})

it('页签待办数用黄色标出，为 0 时不显示，读屏仍说明待办数且和助手条数分开', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  try {
    // jsdom 量不到宽度，非当前页签会收进「更多」，所以每次只断言当前页签。
    const tabs = (value: string) => <WorkspaceTabs id={`tab-counts-${value}`} value={value} onValueChange={() => {}} items={[
      { value: 'orders', label: '诊断医嘱', count: 2 }, { value: 'fees', label: '费用', count: 0, assistant: 1 }]} />
    render(tabs('orders'))
    expect(within(screen.getByRole('tab', { name: '诊断医嘱' })).getByText('2').className).toContain('text-warning')
    cleanup()
    render(tabs('fees'))
    const fees = screen.getByRole('tab', { name: '费用' })
    expect(within(fees).queryByText('0')).toBeNull()
    expect(within(fees).getByText('助手 1')).toBeTruthy()
    expect(fees.textContent).toContain('待办 0 项')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('「更多」弹出带摘要的页签菜单，选中后切换并关闭，Escape 只关闭菜单，不在行内展开', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  try {
    const change = vi.fn()
    render(<WorkspaceTabs id="tab-more-menu" value="orders" onValueChange={change} items={[
      { value: 'orders', label: '诊断医嘱', count: 2 }, { value: 'fees', label: '费用', summary: '¥1,268.00', more: true },
      { value: 'surgery', label: '手术', count: 1 }]} />)
    const user = userEvent.setup()
    const more = screen.getByRole('button', { name: '更多' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    await user.click(more)
    const menu = await screen.findByRole('menu')
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(within(menu).getByRole('menuitem', { name: /^费用/ }).textContent).toContain('¥1,268.00')
    expect(within(menu).getByRole('menuitem', { name: /^手术/ }).textContent).toContain('待办 1 项')
    expect(screen.queryByText('收起')).toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(change).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '更多' }))
    await user.click(await screen.findByRole('menuitem', { name: /^费用/ }))
    expect(change).toHaveBeenCalledWith('fees')
    expect(screen.queryByRole('menu')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('页签配置 pendingTooltip 后悬停展开待处理明细、点击正常切签，关闭态不污染 DOM', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 960 })
  try {
    const change = vi.fn()
    render(
      <WorkspaceTabs
        id="doctor-case-section"
        value="record"
        onValueChange={change}
        items={[
          {
            value: 'record',
            label: '病历',
            count: 2,
            status: 'current',
            pendingTooltip: {
              title: '病历 · 待处理',
              items: [
                { label: '门诊病历草稿待签署', detail: '已编辑：主诉、现病史，核对后正式签署' },
                { label: '评估 · 助手草稿', detail: '「考虑稳定性心绞痛」待采纳或忽略' },
              ],
              hint: '在当前页签处理并签批后，数字提示会自动消除',
            },
          },
          {
            value: 'diagnosis',
            label: '诊断',
            count: 1,
            assistant: 1,
            pendingTooltip: {
              title: '诊断 · 待处理',
              items: [
                { label: '待签署诊断草稿（1 项）', detail: '主诊断：冠心病（初步诊断）', tone: 'warning' },
                { label: '建议更新诊断 · 冠心病', detail: '建议状态改为「确诊」，待采纳或忽略', tone: 'info' },
              ],
              hint: '点击页签前往处理并签批，完成后数字提示会自动消除',
            },
          },
        ]}
      />,
    )
    const user = userEvent.setup()
    const recordTab = screen.getByRole('tab', { name: '病历' })
    const diagnosisTab = screen.getByRole('tab', { name: '诊断' })
    expect(recordTab.getAttribute('data-slot')).toBe('tabs-tab')
    expect(recordTab.textContent).toContain('门诊病历草稿待签署、评估 · 助手草稿')
    expect(screen.queryByText('已编辑：主诉、现病史，核对后正式签署')).toBeNull()

    await user.hover(diagnosisTab)
    const tooltip = screen.getByTestId('doctor-case-section-diagnosis-pending-tooltip')
    expect(await within(tooltip).findByText('诊断 · 待处理')).toBeTruthy()
    expect(within(tooltip).getByText('1 项')).toBeTruthy()
    expect(within(tooltip).getByText('助手 1')).toBeTruthy()
    expect(within(tooltip).getByText('待签署诊断草稿（1 项）')).toBeTruthy()
    expect(within(tooltip).getByText('建议更新诊断 · 冠心病')).toBeTruthy()

    await user.click(diagnosisTab)
    expect(change).toHaveBeenCalledWith('diagnosis')
  } finally {
    Object.defineProperty(Element.prototype, 'clientWidth', clientWidth)
    vi.unstubAllGlobals()
  }
})

it('pendingTooltip 从无到有切换时不卸载页签按钮，保留 DOM 节点与键盘焦点', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 960 })
  try {
    const view = render(
      <WorkspaceTabs
        id="doctor-case-section"
        value="record"
        onValueChange={() => {}}
        items={[
          { value: 'record', label: '病历', status: 'current' },
          { value: 'diagnosis', label: '诊断' },
        ]}
      />,
    )
    const tabBefore = screen.getByRole('tab', { name: '病历' })
    tabBefore.focus()
    expect(document.activeElement).toBe(tabBefore)
    expect(screen.queryByTestId('doctor-case-section-record-pending-tooltip')).toBeNull()

    view.rerender(
      <WorkspaceTabs
        id="doctor-case-section"
        value="record"
        onValueChange={() => {}}
        items={[
          {
            value: 'record',
            label: '病历',
            count: 1,
            status: 'current',
            pendingTooltip: {
              title: '病历 · 待处理',
              items: [{ label: '门诊病历草稿待签署', detail: '已编辑：主诉，核对后正式签署' }],
            },
          },
          { value: 'diagnosis', label: '诊断' },
        ]}
      />,
    )
    const tabAfter = screen.getByRole('tab', { name: '病历' })
    expect(tabAfter).toBe(tabBefore)
    expect(document.activeElement).toBe(tabBefore)
  } finally {
    Object.defineProperty(Element.prototype, 'clientWidth', clientWidth)
    vi.unstubAllGlobals()
  }
})
