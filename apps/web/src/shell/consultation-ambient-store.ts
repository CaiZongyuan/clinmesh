import type {
  AgentSessionDetail,
  AmbientClinicalDocumentFieldKey,
  AmbientFieldProvenance,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { QueryClientContext, type QueryClient } from '@tanstack/react-query'
import { useCallback, useContext, useMemo, useRef, useSyncExternalStore, type MutableRefObject } from 'react'
import { z } from 'zod'
import { create } from 'zustand'

const AMBIENT_STORAGE_KEY = 'clinmesh.consultation.ambientEnabled.v1'
const TRANSIENT_HIGHLIGHT_MS = 2_400

const storedAmbientPreferenceSchema = z.object({
  enabled: z.boolean(),
}).strict()

function readStoredAmbientOverride(): boolean | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(AMBIENT_STORAGE_KEY)
    if (raw === null) return null
    const parsed = storedAmbientPreferenceSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data.enabled : null
  } catch {
    return null
  }
}

function persistAmbientOverride(enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(AMBIENT_STORAGE_KEY, JSON.stringify({ enabled }))
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/** Canonical TanStack Query key for a single clinician agent session detail (shared across shell & features). */
export function agentSessionDetailQueryKey(sessionId: string | null) {
  return ['agent-sessions', 'detail', sessionId] as const
}

/** Canonical TanStack Query key for an outpatient doctor case detail (shared with doctor-case-model). */
export function doctorCaseDetailQueryKey(
  actor: Pick<SessionContext['actor'], 'workspaceId' | 'epoch' | 'actorId' | 'practitionerRoleId'>,
  caseId: string | null,
) {
  return [
    'doctor-case',
    actor.workspaceId,
    actor.epoch,
    actor.actorId,
    actor.practitionerRoleId,
    caseId,
  ] as const
}

/** Shared helper for 2.4s highlight + double-rAF scrollIntoView across EMR fields and consultation turns. */
export function scheduleTransientDomHighlight(options: {
  readonly timerRef: MutableRefObject<number | null>
  readonly setActive: () => void
  readonly clearActive: () => void
  readonly resolveElement: () => HTMLElement | null | undefined
  readonly durationMs?: number | undefined
}): void {
  if (options.timerRef.current !== null && typeof window !== 'undefined') {
    window.clearTimeout(options.timerRef.current)
  }
  options.setActive()
  if (typeof window !== 'undefined') {
    options.timerRef.current = window.setTimeout(() => {
      options.timerRef.current = null
      options.clearActive()
    }, options.durationMs ?? TRANSIENT_HIGHLIGHT_MS)
  }
  const scrollToTarget = () => {
    options.resolveElement()?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  }
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.requestAnimationFrame(scrollToTarget))
  } else {
    scrollToTarget()
  }
}

/**
 * Scrolls to and briefly highlights a target confirmation button in the center workspace
 * after tab switches / action bar mounts settle.
 */
export function scheduleConfirmTargetHighlight(options: {
  readonly cleanupRef: MutableRefObject<(() => void) | null>
  readonly resolveElement: () => HTMLElement | null | undefined
  readonly durationMs?: number | undefined
}): void {
  options.cleanupRef.current?.()
  options.cleanupRef.current = null
  if (typeof window === 'undefined') return

  let cancelled = false
  let clearTimer: number | null = null
  let retryTimer: number | null = null
  let highlightedEl: HTMLElement | null = null

  const clearHighlight = () => {
    cancelled = true
    if (clearTimer !== null) {
      window.clearTimeout(clearTimer)
      clearTimer = null
    }
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer)
      retryTimer = null
    }
    if (highlightedEl !== null) {
      delete highlightedEl.dataset.clinicalConfirmHighlight
      highlightedEl = null
    }
  }
  options.cleanupRef.current = clearHighlight

  const applyHighlight = (allowRetry: boolean) => {
    if (cancelled) return
    const target = options.resolveElement()
    if (target === null || target === undefined) {
      if (allowRetry) {
        retryTimer = window.setTimeout(() => applyHighlight(false), 120)
      }
      return
    }
    highlightedEl = target
    target.dataset.clinicalConfirmHighlight = 'true'
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    if (!(target instanceof HTMLButtonElement && target.disabled)) {
      target.focus?.({ preventScroll: true })
    }
    clearTimer = window.setTimeout(() => {
      if (highlightedEl !== null) {
        delete highlightedEl.dataset.clinicalConfirmHighlight
        highlightedEl = null
      }
      clearTimer = null
    }, options.durationMs ?? 2_800)
  }

  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => applyHighlight(true)))
  } else {
    applyHighlight(true)
  }
}

export interface PendingAmbientAskRequest {
  readonly caseId: string
  readonly question: string
  readonly nonce: number
}

export interface LocateTurnRequest {
  readonly caseId: string
  readonly turnId: string
  readonly nonce: number
}

export interface LocateTargetRequest {
  readonly caseId: string
  readonly target:
    | 'record'
    | 'diagnosis'
    | 'laboratory'
    | 'prescription'
    | 'inpatient-referral'
    | 'complete-encounter'
    | 'guidelines'
  readonly field?: AmbientClinicalDocumentFieldKey | undefined
  readonly highlightConfirm?: boolean | undefined
  readonly nonce: number
}

export interface PendingAmbientProvenanceAction {
  readonly caseId: string
  readonly field: AmbientClinicalDocumentFieldKey
  readonly action: 'accept' | 'revert' | 'restore'
  readonly previousValue?: string | undefined
  readonly updatedAt?: string | undefined
  readonly nonce: number
}

interface OptimisticProvenanceOverride {
  readonly status: 'active' | 'accepted' | 'reverted'
  readonly updatedAt: string | null
}

/**
 * Pure client UI store bridging `features/assistant` and `features/outpatient`.
 *
 * Server state (`DoctorCaseDetail`, `AgentSessionDetail.ambientState`) remains solely owned by
 * TanStack Query caches and is read via `useCaseAmbientState`; this store holds ONLY client view
 * preferences, active session pointer, unsaved dirty form fields, optimistic in-flight overrides,
 * and transient cross-pane UI navigation / highlight signals.
 */
interface ConsultationAmbientStore {
  ambientOverride: boolean | null
  activeSessionIdByCaseId: Record<string, string>
  localSyncingByCaseId: Record<string, boolean>
  humanEditedFieldsByCaseId: Record<string, AmbientClinicalDocumentFieldKey[]>
  unsavedPreviewsByCaseId: Record<string, Record<string, string>>
  optimisticProvenanceByCaseId: Record<string, Partial<Record<AmbientClinicalDocumentFieldKey, OptimisticProvenanceOverride>>>
  pendingAskRequest: PendingAmbientAskRequest | null
  pendingProvenanceAction: PendingAmbientProvenanceAction | null
  locateTurnRequest: LocateTurnRequest | null
  locateTargetRequest: LocateTargetRequest | null
  flashingFieldByCaseId: Record<string, AmbientClinicalDocumentFieldKey | null>
  flashingTurnByCaseId: Record<string, string | null>

  setAmbientEnabled: (enabled: boolean) => void
  resetAmbientOverride: () => void
  setActiveSessionForCase: (caseId: string, sessionId: string) => void
  setCaseLocalSyncing: (caseId: string, syncing: boolean) => void
  markHumanEditedField: (caseId: string, field: AmbientClinicalDocumentFieldKey, preview: string) => void
  clearHumanEditedFields: (caseId: string) => void
  clearOptimisticProvenanceOverride: (caseId: string, field: AmbientClinicalDocumentFieldKey) => void
  requestAskPatient: (caseId: string, question: string) => void
  consumeAskPatientRequest: (nonce: number) => void
  requestResolveProvenance: (
    caseId: string,
    field: AmbientClinicalDocumentFieldKey,
    action: 'accept' | 'revert' | 'restore',
    previousValue?: string,
    updatedAt?: string,
  ) => void
  consumeResolveProvenance: (nonce: number) => void
  requestLocateTurn: (caseId: string, turnId: string) => void
  clearLocateTurnRequest: (nonce: number) => void
  requestLocateTarget: (
    caseId: string,
    target: LocateTargetRequest['target'],
    field?: AmbientClinicalDocumentFieldKey,
    options?: { readonly highlightConfirm?: boolean | undefined },
  ) => void
  clearLocateTargetRequest: (nonce: number) => void
  setFlashingField: (caseId: string, field: AmbientClinicalDocumentFieldKey | null) => void
  setFlashingTurn: (caseId: string, turnId: string | null) => void
}

let requestNonce = 0
const nextNonce = () => {
  requestNonce += 1
  return requestNonce
}

export function resolveConsultationAmbientEnabled(
  ambientOverride: boolean | null,
  previewMode: boolean | undefined,
): boolean {
  return ambientOverride ?? Boolean(previewMode)
}

export const useConsultationAmbientStore = create<ConsultationAmbientStore>((set) => ({
  ambientOverride: readStoredAmbientOverride(),
  activeSessionIdByCaseId: {},
  localSyncingByCaseId: {},
  humanEditedFieldsByCaseId: {},
  unsavedPreviewsByCaseId: {},
  optimisticProvenanceByCaseId: {},
  pendingAskRequest: null,
  pendingProvenanceAction: null,
  locateTurnRequest: null,
  locateTargetRequest: null,
  flashingFieldByCaseId: {},
  flashingTurnByCaseId: {},

  setAmbientEnabled: (enabled) => {
    persistAmbientOverride(enabled)
    set({ ambientOverride: enabled })
  },

  resetAmbientOverride: () => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(AMBIENT_STORAGE_KEY)
      } catch {
        // Ignore storage failures.
      }
    }
    set({ ambientOverride: null })
  },

  setActiveSessionForCase: (caseId, sessionId) => set((state) => {
    if (state.activeSessionIdByCaseId[caseId] === sessionId) return state
    return {
      activeSessionIdByCaseId: {
        ...state.activeSessionIdByCaseId,
        [caseId]: sessionId,
      },
    }
  }),

  setCaseLocalSyncing: (caseId, syncing) => set((state) => {
    if ((state.localSyncingByCaseId[caseId] ?? false) === syncing) return state
    return {
      localSyncingByCaseId: {
        ...state.localSyncingByCaseId,
        [caseId]: syncing,
      },
    }
  }),

  markHumanEditedField: (caseId, field, preview) => set((state) => {
    const existingFields = state.humanEditedFieldsByCaseId[caseId] ?? []
    const nextFields = existingFields.includes(field) ? existingFields : [...existingFields, field]
    const existingPreviews = state.unsavedPreviewsByCaseId[caseId] ?? {}
    return {
      humanEditedFieldsByCaseId: {
        ...state.humanEditedFieldsByCaseId,
        [caseId]: nextFields,
      },
      unsavedPreviewsByCaseId: {
        ...state.unsavedPreviewsByCaseId,
        [caseId]: {
          ...existingPreviews,
          [field]: preview,
        },
      },
    }
  }),

  clearHumanEditedFields: (caseId) => set((state) => {
    if (!(caseId in state.humanEditedFieldsByCaseId) && !(caseId in state.unsavedPreviewsByCaseId)) {
      return state
    }
    const { [caseId]: _f, ...restFields } = state.humanEditedFieldsByCaseId
    const { [caseId]: _p, ...restPreviews } = state.unsavedPreviewsByCaseId
    return {
      humanEditedFieldsByCaseId: restFields,
      unsavedPreviewsByCaseId: restPreviews,
    }
  }),

  clearOptimisticProvenanceOverride: (caseId, field) => set((state) => {
    const existing = state.optimisticProvenanceByCaseId[caseId]
    if (existing?.[field] === undefined) return state
    const { [field]: _removed, ...rest } = existing
    return {
      optimisticProvenanceByCaseId: {
        ...state.optimisticProvenanceByCaseId,
        [caseId]: rest,
      },
    }
  }),

  requestAskPatient: (caseId, question) => set({
    pendingAskRequest: { caseId, question, nonce: nextNonce() },
  }),

  consumeAskPatientRequest: (nonce) => set((state) => (
    state.pendingAskRequest?.nonce === nonce ? { pendingAskRequest: null } : state
  )),

  requestResolveProvenance: (caseId, field, action, previousValue, updatedAt) => set((state) => {
    const nextStatus = action === 'accept'
      ? 'accepted'
      : action === 'restore'
        ? 'active'
        : 'reverted'
    return {
      pendingProvenanceAction: {
        caseId,
        field,
        action,
        ...(previousValue !== undefined ? { previousValue } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        nonce: nextNonce(),
      },
      optimisticProvenanceByCaseId: {
        ...state.optimisticProvenanceByCaseId,
        [caseId]: {
          ...state.optimisticProvenanceByCaseId[caseId],
          [field]: {
            status: nextStatus,
            updatedAt: updatedAt ?? null,
          },
        },
      },
    }
  }),

  consumeResolveProvenance: (nonce) => set((state) => (
    state.pendingProvenanceAction?.nonce === nonce ? { pendingProvenanceAction: null } : state
  )),

  requestLocateTurn: (caseId, turnId) => set({
    locateTurnRequest: { caseId, turnId, nonce: nextNonce() },
  }),

  clearLocateTurnRequest: (nonce) => set((state) => (
    state.locateTurnRequest?.nonce === nonce ? { locateTurnRequest: null } : state
  )),

  requestLocateTarget: (caseId, target, field, options) => set({
    locateTargetRequest: {
      caseId,
      target,
      field,
      ...(options?.highlightConfirm !== undefined ? { highlightConfirm: options.highlightConfirm } : {}),
      nonce: nextNonce(),
    },
  }),

  clearLocateTargetRequest: (nonce) => set((state) => (
    state.locateTargetRequest?.nonce === nonce ? { locateTargetRequest: null } : state
  )),

  setFlashingField: (caseId, field) => set((state) => ({
    flashingFieldByCaseId: {
      ...state.flashingFieldByCaseId,
      [caseId]: field,
    },
  })),

  setFlashingTurn: (caseId, turnId) => set((state) => ({
    flashingTurnByCaseId: {
      ...state.flashingTurnByCaseId,
      [caseId]: turnId,
    },
  })),
}))

/** Reads the latest cached `DoctorCaseDetail` matching the prefix `['doctor-case', ...scope, caseId]`. */
export function readCachedDoctorCaseDetail(
  queryClient: QueryClient,
  actor: Pick<SessionContext['actor'], 'workspaceId' | 'epoch' | 'actorId' | 'practitionerRoleId'>,
  caseId: string,
): DoctorCaseDetail | undefined {
  const prefix = doctorCaseDetailQueryKey(actor, caseId)
  let best: { data: DoctorCaseDetail; updatedAt: number } | undefined
  for (const [key, value] of queryClient.getQueriesData<DoctorCaseDetail>({ queryKey: prefix })) {
    if (value === undefined || value.caseId !== caseId) continue
    const updatedAt = queryClient.getQueryState(key)?.dataUpdatedAt ?? 0
    if (best === undefined || updatedAt >= best.updatedAt) {
      best = { data: value, updatedAt }
    }
  }
  return best?.data
}

function queryKeyMatches(
  candidate: readonly unknown[],
  target: readonly unknown[],
  prefix: boolean,
): boolean {
  if (prefix ? candidate.length < target.length : candidate.length !== target.length) {
    return false
  }
  for (let i = 0; i < target.length; i += 1) {
    if (candidate[i] !== target[i]) return false
  }
  return true
}

/**
 * Subscribes reactively to an existing TanStack Query cache entry (exact or prefix match)
 * without creating extra fetches or throwing in standalone unit tests without a `QueryClientProvider`.
 */
export function useCachedQueryData<T>(
  queryKey: readonly unknown[] | null,
  options?: { readonly prefix?: boolean | undefined },
): T | undefined {
  const queryClient = useContext(QueryClientContext)
  const prefix = options?.prefix === true
  const serializedKey = queryKey === null ? '' : JSON.stringify(queryKey)
  const queryKeyRef = useRef(queryKey)
  queryKeyRef.current = queryKey

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const currentKey = queryKeyRef.current
      if (queryClient === undefined || currentKey === null || serializedKey.length === 0) return () => {}
      return queryClient.getQueryCache().subscribe((event) => {
        if (queryKeyMatches(event.query.queryKey, currentKey, prefix)) {
          onStoreChange()
        }
      })
    },
    [prefix, queryClient, serializedKey],
  )
  const getSnapshot = useCallback(
    (): T | undefined => {
      const currentKey = queryKeyRef.current
      if (queryClient === undefined || currentKey === null || serializedKey.length === 0) return undefined
      if (!prefix) {
        return queryClient.getQueryData<T>(currentKey)
      }
      let best: { data: T; updatedAt: number } | undefined
      for (const [key, value] of queryClient.getQueriesData<T>({ queryKey: currentKey })) {
        if (value === undefined) continue
        const updatedAt = queryClient.getQueryState(key)?.dataUpdatedAt ?? 0
        if (best === undefined || updatedAt >= best.updatedAt) {
          best = { data: value, updatedAt }
        }
      }
      return best?.data
    },
    [prefix, queryClient, serializedKey],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => undefined)
}

/**
 * Reads live server-owned `ambientState` directly from TanStack Query's `agent-sessions` detail cache
 * (zero server-state duplication in Zustand) and overlays any transient optimistic provenance action.
 * Safe when rendered inside standalone presentational unit tests without a `QueryClientProvider`.
 */
export function useCaseAmbientState(caseId: string | undefined): {
  readonly sessionId: string | null
  readonly ambientSyncing: boolean
  readonly fieldProvenance: Readonly<Record<string, AmbientFieldProvenance>>
} {
  const sessionId = useConsultationAmbientStore(
    state => (caseId !== undefined ? (state.activeSessionIdByCaseId[caseId] ?? null) : null),
  )
  const localSyncing = useConsultationAmbientStore(
    state => (caseId !== undefined ? (state.localSyncingByCaseId[caseId] ?? false) : false),
  )
  const optimisticOverrides = useConsultationAmbientStore(
    state => (caseId !== undefined ? state.optimisticProvenanceByCaseId[caseId] : undefined),
  )

  const detail = useCachedQueryData<AgentSessionDetail>(
    sessionId !== null ? agentSessionDetailQueryKey(sessionId) : null,
  )
  const matchesCase = detail !== undefined && (
    detail.session.scope.caseId === null || detail.session.scope.caseId === caseId
  )
  const serverAmbientState = matchesCase ? detail.ambientState : undefined

  const fieldProvenance = useMemo<Readonly<Record<string, AmbientFieldProvenance>>>(() => {
    const raw = serverAmbientState?.fieldProvenance
    if (raw === undefined) return {}
    if (optimisticOverrides === undefined) return raw
    let changed = false
    const merged: Record<string, AmbientFieldProvenance> = { ...raw }
    for (const [key, entry] of Object.entries(raw)) {
      const override = optimisticOverrides[key as AmbientClinicalDocumentFieldKey]
      if (
        override !== undefined
        && entry.status === 'active'
        && (override.updatedAt === null || override.updatedAt === entry.updatedAt)
      ) {
        merged[key] = { ...entry, status: override.status }
        changed = true
      }
    }
    return changed ? merged : raw
  }, [optimisticOverrides, serverAmbientState?.fieldProvenance])

  const latestMessage = matchesCase ? detail.messages.at(-1) : undefined
  const isRunningAmbient = Boolean(
    matchesCase
    && detail.session.status === 'running'
    && (
      serverAmbientState?.active === true
      || (latestMessage?.role === 'user' && latestMessage.triggerMeta !== undefined)
    ),
  )
  const ambientSyncing = Boolean(localSyncing || serverAmbientState?.active || isRunningAmbient)

  return {
    sessionId,
    ambientSyncing,
    fieldProvenance,
  }
}
