import type { ClinicalChangesetSignPreviewResult } from '@clinmesh/contracts/clinical-proposal'
import { createContext, useContext, type ReactNode } from 'react'
import type { ClinicalChangesetController } from '../clinical-proposal/index.ts'

export interface OutpatientChangesetContextValue {
  readonly adviceCitations?: ReadonlyMap<string, string>
  readonly onPreviewSign?: (() => void) | undefined
  readonly previewSignDisabled?: boolean | undefined
  readonly controller: ClinicalChangesetController
  readonly previewResult: ClinicalChangesetSignPreviewResult | null
  readonly clinicalProposalEnabled: boolean
  readonly currentActorId: string
}

const OutpatientChangesetContext = createContext<OutpatientChangesetContextValue | null>(null)

export function OutpatientChangesetProvider({
  value,
  children,
}: {
  readonly value: OutpatientChangesetContextValue
  readonly children: ReactNode
}): React.JSX.Element {
  return (
    <OutpatientChangesetContext.Provider value={value}>
      {children}
    </OutpatientChangesetContext.Provider>
  )
}

export function useOutpatientChangeset(): OutpatientChangesetContextValue | null {
  return useContext(OutpatientChangesetContext)
}

/**
 * 将任意目录或服务标识规范化为符合 `changesetRowIdSchema` 的稳定行 ID。
 */
export function buildSafeChangesetRowId(prefix: string, seed: string): string {
  const normalized = seed.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  const candidate = `${prefix}-${normalized || 'item'}`.slice(0, 64)
  return /^[A-Za-z0-9._-]{1,64}$/.test(candidate) ? candidate : `${prefix}-${Date.now()}`
}
