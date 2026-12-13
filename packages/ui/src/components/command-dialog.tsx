"use client"

import type * as React from "react"
import { Dialog, DialogContent, DialogTitle } from "#components/dialog"

export function CommandDialog({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  children: React.ReactNode
}) {
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="top-[14%] max-w-xl translate-y-0 overflow-hidden p-0"
        data-cm="command-palette"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}
