export type BusinessClockMode = 'virtual' | 'wall'

export interface BusinessClockContext {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId?: string
}

export interface BusinessClockTickEvent {
  readonly mode: BusinessClockMode
  readonly context: BusinessClockContext
  readonly now: string
  readonly revision: number
  readonly previousNow?: string
}
