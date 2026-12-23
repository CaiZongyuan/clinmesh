// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureEditableFocusSnapshot,
  SourceWindow,
  type FocusRestoreSnapshot,
} from './source-window.tsx'

afterEach(cleanup)

describe('SourceWindow', () => {
  it('右上角使用图标 X 关闭按钮而非文字，点击窗外空白区域可关闭且不抢回焦点，点 X 或 Esc 关闭恢复光标', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [open, setOpen] = useState(false)
      const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>()
      return (
        <div>
          <textarea aria-label="主诉输入" defaultValue="活动后胸闷三周" />
          <button
            type="button"
            onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
            onClick={() => setOpen(true)}
          >
            打开来源
          </button>
          <div data-testid="outside-area">页面非弹窗区域</div>
          {open ? (
            <SourceWindow
              title="诊中原话"
              zh
              restoreTarget={restoreTarget}
              close={() => setOpen(false)}
            >
              <p>患者原话正文</p>
            </SourceWindow>
          ) : null}
        </div>
      )
    }

    render(<Harness />)

    const input = screen.getByLabelText('主诉输入') as HTMLTextAreaElement
    input.focus()
    input.setSelectionRange(2, 5)

    // 1. 打开浮窗，核验右上角关闭按钮为纯图标 X（无可见“关闭”文字，保留无障碍名称）
    await user.click(screen.getByRole('button', { name: '打开来源' }))
    const dialog = screen.getByRole('dialog', { name: '诊中原话' })
    const closeBtn = screen.getByRole('button', { name: '关闭' })
    expect(closeBtn.textContent?.trim()).toBe('')
    expect(closeBtn.querySelector('svg')).not.toBeNull()

    // 2. 点击弹窗内部正文不关闭
    await user.click(screen.getByText('患者原话正文'))
    expect(screen.queryByRole('dialog', { name: '诊中原话' })).toBe(dialog)

    // 3. 点击非弹窗区域直接关闭，且不强行抢回旧输入框焦点
    await user.click(screen.getByTestId('outside-area'))
    expect(screen.queryByRole('dialog', { name: '诊中原话' })).toBeNull()
    expect(document.activeElement).not.toBe(input)

    // 4. 再次从输入框打开后点击右上角 X 关闭，精确恢复原光标与选区
    input.focus()
    input.setSelectionRange(1, 4)
    await user.click(screen.getByRole('button', { name: '打开来源' }))
    await user.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '诊中原话' })).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(1)
    expect(input.selectionEnd).toBe(4)
  })

  it('点击叠加在 SourceWindow 之上的次级浮层或提示条时不误关主浮窗', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <div>
          {open ? (
            <SourceWindow title="诊疗回顾" zh close={() => setOpen(false)}>
              <p>诊疗回顾正文</p>
            </SourceWindow>
          ) : null}
          {createPortal(
            <div data-slot="toast-region">
              <button type="button">轻提示操作</button>
            </div>,
            document.body,
          )}
        </div>
      )
    }

    render(<Harness />)

    expect(screen.getByRole('dialog', { name: '诊疗回顾' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '轻提示操作' }))
    expect(screen.getByRole('dialog', { name: '诊疗回顾' })).toBeTruthy()
  })
})
