// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from './alert-dialog.tsx'
import { Button } from './button.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs.tsx'

const originalInertDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'inert',
)

// jsdom 26+ does not reflect `el.inert = true` onto the `inert` content attribute,
// whereas browsers reflect `[CEReactions, Reflect]` so `@ui-sdk/core`'s `animateOut`
// reads `el.hasAttribute('inert') === true` while a modal is active.
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'inert', {
    configurable: true,
    enumerable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('inert')
    },
    set(this: HTMLElement, value: boolean) {
      this.toggleAttribute('inert', Boolean(value))
    },
  })
})

afterEach(() => {
  cleanup()
  if (originalInertDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'inert', originalInertDescriptor)
  } else {
    delete (HTMLElement.prototype as { inert?: boolean }).inert
  }
})

describe('@clinmesh/ui Tabs', () => {
  it('does not leave stale inert on a keepMounted tab panel when a modal closes and switches tabs in the same click', async () => {
    const user = userEvent.setup()
    const onRecordCapsuleClick = vi.fn()

    function Harness() {
      const [tab, setTab] = useState<'record' | 'diagnosis'>('record')
      const [open, setOpen] = useState(false)
      return (
        <div>
          <Tabs
            onValueChange={next => {
              if (next === 'record' || next === 'diagnosis') setTab(next)
            }}
            value={tab}
          >
            <TabsList>
              <TabsTrigger value="record">病历记录</TabsTrigger>
              <TabsTrigger value="diagnosis">诊断</TabsTrigger>
            </TabsList>
            <span role="status" />
            <TabsContent keepMounted value="record">
              <Button onClick={onRecordCapsuleClick} type="button">
                诊中事实胶囊
              </Button>
            </TabsContent>
            <TabsContent keepMounted value="diagnosis">
              <p>诊断页内容</p>
            </TabsContent>
          </Tabs>
          <Button onClick={() => setOpen(true)} type="button">
            核对 1 项诊断
          </Button>
          <AlertDialog onOpenChange={setOpen} open={open}>
            <AlertDialogContent>
              <AlertDialogTitle>签署前核对</AlertDialogTitle>
              <Button
                onClick={() => {
                  setOpen(false)
                  setTab('diagnosis')
                }}
                type="button"
              >
                核对主诊断
              </Button>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )
    }

    render(<Harness />)

    // 1. Open AlertDialog (modal.js marks the active keepMounted record tabpanel as inert after paint)
    await user.click(screen.getByRole('button', { name: '核对 1 项诊断' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const recordPanel = screen.getByRole('tabpanel', { name: '病历记录', hidden: true })
    await waitFor(() => expect(recordPanel.hasAttribute('inert')).toBe(true))

    // 2. Click button inside AlertDialog that closes dialog AND switches tab in the same tick
    await user.click(screen.getByRole('button', { name: '核对主诊断' }))
    await waitFor(() => expect(dialog.isConnected).toBe(false))
    expect(screen.getByText('诊断页内容')).toBeTruthy()

    // 3. Switch back to 病历记录: tabpanel MUST NOT retain stale inert, and buttons inside must work
    await user.click(screen.getByRole('tab', { name: '病历记录' }))
    await waitFor(() => expect(recordPanel.hasAttribute('hidden')).toBe(false))
    await waitFor(() => expect(recordPanel.hasAttribute('inert')).toBe(false))
    expect(recordPanel.inert).toBe(false)

    await user.click(screen.getByRole('button', { name: '诊中事实胶囊' }))
    expect(onRecordCapsuleClick).toHaveBeenCalledTimes(1)
  })

  it('preserves inert on an active tab panel while an external modal dialog remains open', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [tab, setTab] = useState<'record' | 'diagnosis'>('record')
      const [open, setOpen] = useState(false)
      return (
        <div>
          <Tabs
            onValueChange={next => {
              if (next === 'record' || next === 'diagnosis') setTab(next)
            }}
            value={tab}
          >
            <TabsList>
              <TabsTrigger value="record">病历记录</TabsTrigger>
              <TabsTrigger value="diagnosis">诊断</TabsTrigger>
            </TabsList>
            <span role="status" />
            <TabsContent keepMounted value="record">
              <p>病历内容</p>
            </TabsContent>
            <TabsContent keepMounted value="diagnosis">
              <p>诊断内容</p>
            </TabsContent>
          </Tabs>
          <Button onClick={() => setOpen(true)} type="button">
            打开模态框
          </Button>
          <AlertDialog onOpenChange={setOpen} open={open}>
            <AlertDialogContent>
              <AlertDialogTitle>保持打开</AlertDialogTitle>
              <Button onClick={() => setTab('diagnosis')} type="button">
                后台切页签
              </Button>
              <Button onClick={() => setTab('record')} type="button">
                切回病历
              </Button>
              <Button onClick={() => setOpen(false)} type="button">
                关闭模态框
              </Button>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )
    }

    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '打开模态框' }))
    await screen.findByRole('alertdialog', { name: '保持打开' })
    const recordPanel = screen.getByRole('tabpanel', { name: '病历记录', hidden: true })
    await waitFor(() => expect(recordPanel.hasAttribute('inert')).toBe(true))

    // Even if tabs switch while the modal is STILL open, the active tabpanel stays inert
    await user.click(screen.getByRole('button', { name: '后台切页签' }))
    await user.click(screen.getByRole('button', { name: '切回病历' }))
    expect(recordPanel.hasAttribute('inert')).toBe(true)

    // Once the modal closes, inert is released cleanly
    await user.click(screen.getByRole('button', { name: '关闭模态框' }))
    await waitFor(() => expect(recordPanel.hasAttribute('inert')).toBe(false))
  })

  it('preserves explicit inert prop and forwards ref on TabsContent', async () => {
    const user = userEvent.setup()
    let capturedNode: HTMLDivElement | null = null

    function Harness() {
      const [tab, setTab] = useState<'record' | 'diagnosis'>('record')
      return (
        <Tabs
          onValueChange={next => {
            if (next === 'record' || next === 'diagnosis') setTab(next)
          }}
          value={tab}
        >
          <TabsList>
            <TabsTrigger value="record">病历记录</TabsTrigger>
            <TabsTrigger value="diagnosis">诊断</TabsTrigger>
          </TabsList>
          <TabsContent
            inert
            keepMounted
            ref={node => {
              capturedNode = node
            }}
            value="record"
          >
            <p>只读锁定</p>
          </TabsContent>
          <TabsContent keepMounted value="diagnosis">
            <p>诊断内容</p>
          </TabsContent>
        </Tabs>
      )
    }

    render(<Harness />)

    const recordPanel = screen.getByRole('tabpanel', { name: '病历记录', hidden: true })
    expect(capturedNode).toBe(recordPanel)
    expect(recordPanel.hasAttribute('inert')).toBe(true)

    await user.click(screen.getByRole('tab', { name: '诊断' }))
    await user.click(screen.getByRole('tab', { name: '病历记录' }))
    await waitFor(() => expect(recordPanel.hasAttribute('hidden')).toBe(false))
    expect(recordPanel.hasAttribute('inert')).toBe(true)
  })
})
