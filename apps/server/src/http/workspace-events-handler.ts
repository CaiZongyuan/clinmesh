import { createHmac, randomBytes } from 'node:crypto'
import { workspaceCursorPosition, workspaceCursorSchema, type WorkspaceEventFrame } from '@clinmesh/contracts/his'
import type { Context } from 'hono'
import { z } from 'zod'
import type { CreateAppOptions } from '../app.ts'
import { CLINICAL_EVIDENCE_PORT } from '../modules/clinical-evidence/ports.ts'
import { CLINICAL_PROPOSAL_PORT } from '../modules/clinical-proposal/ports.ts'
import { AGENT_RUNTIME_PORT } from '../modules/agent-runtime/ports.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT } from '../modules/identity/ports.ts'
import { LONGITUDINAL_SCOPE_LOOKUP_PORT } from '../modules/longitudinal-care/ports.ts'
import { OUTPATIENT_SCOPE_LOOKUP_PORT } from '../modules/outpatient/ports.ts'
import { PHARMACY_SCOPE_LOOKUP_PORT } from '../modules/pharmacy/ports.ts'
import type { ActorContext, BusinessClock } from '../kernel/index.ts'
import { IdentityError } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import { apiErrorBody } from './http-helpers.ts'

type Invalidation = Extract<WorkspaceEventFrame, { type: 'invalidate' }>['event']
type Scope = Pick<ActorContext, 'workspaceId' | 'epoch'>

export function createWorkspaceEventsHandler(identity: IdentityPort, clock: BusinessClock, options: CreateAppOptions, shutdown: AbortSignal) {
  let handler: ReturnType<typeof subscribeToWorkspaceEvents> | undefined
  return (context: Context) => {
    if (shutdown.aborted) return context.body(null, 503)
    handler ??= subscribeToWorkspaceEvents(identity, clock, options, shutdown)
    return handler(context)
  }
}

function subscribeToWorkspaceEvents(identity: IdentityPort, clock: BusinessClock, options: CreateAppOptions, shutdown: AbortSignal) {
  const ports = options.moduleHost?.ports
  const access = ports?.tryResolve(ACCESS_JUDGMENT_PORT)
  const careTeam = ports?.tryResolve(CARE_TEAM_SERVICE_PORT)
  const outpatient = ports?.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
  const pharmacy = ports?.tryResolve(PHARMACY_SCOPE_LOOKUP_PORT)
  const clinicalEvidence = ports?.tryResolve(CLINICAL_EVIDENCE_PORT)
  const proposals = ports?.tryResolve(CLINICAL_PROPOSAL_PORT)
  const longitudinal = ports?.tryResolve(LONGITUDINAL_SCOPE_LOOKUP_PORT)
  const key = randomBytes(32)
  const history: Array<Scope & { event: Invalidation }> = []
  const waiting = new Set<() => void>()
  const streams = new Set<() => void>()
  let latest = 0
  function publish({ workspaceId, epoch }: Scope, event: Invalidation) {
    history.push({ workspaceId, epoch, event })
    latest++
    if (history.length > 256) history.shift()
    for (const wake of waiting) wake()
  }
  const stopClock = clock.onTick(({ context, revision }) => publish(context, { family: 'clock', subjectId: context.workspaceId, revision }))
  let revision = 0
  const stopCommands = options.commands?.subscribe((scope, effects) => {
    const cases = new Set<string>()
    const workItemIds = new Set<string>()
    for (const { reference } of effects) {
      const [kind, id] = reference.split('/')
      if (!id) continue
      if (kind === 'CareWorkItem') {
        workItemIds.add(id)
      } else if (kind === 'CareOutreachAttempt') {
        const workItemId = longitudinal?.findWorkItemIdByOutreachAttempt(scope, id)
        if (workItemId) workItemIds.add(workItemId)
      } else if (kind === 'Consultation') {
        const subject = outpatient?.findCaseScopeByCaseId(scope, id)
        if (subject) cases.add(subject.caseId)
      } else if (kind === 'CareTeamAssignment') {
        const caseId = careTeam?.findOutpatientCaseId(scope, id)
        if (caseId) cases.add(caseId)
      } else if (kind === 'ClinicalChangeset') {
        const subject = proposals?.readSessionReference?.(scope, { changesetId: id })
        if (subject?.subjectKind === 'outpatient') cases.add(subject.subjectId)
      } else if (kind === 'Composition') {
        const caseId = outpatient?.findCaseIdByComposition(scope, id)
        if (caseId) cases.add(caseId)
      } else if (kind === 'Prescription' || kind === 'PrescriptionReview' || kind === 'MedicationRequest') {
        const caseId = pharmacy?.findPrescriptionCaseId(scope, id, kind)
        if (caseId) cases.add(caseId)
      } else if (kind === 'Encounter' || kind === 'ServiceRequest') {
        const subject = kind === 'Encounter' ? outpatient?.findCaseScopeByEncounterId(scope, id)
          : outpatient?.findCaseScopeByServiceRequestId(scope, id)
        if (subject) cases.add(subject.caseId)
      }
    }
    for (const subjectId of cases) publish(scope, { family: 'outpatient', subjectId, revision: ++revision })
    for (const subjectId of workItemIds) publish(scope, { family: 'longitudinal', subjectId, revision: ++revision })
  })
  const payloadSchema = z.object({ caseId: z.string().min(1) })
  const stopOutbox = options.dispatcher?.onCompleted(event => {
    const payload = payloadSchema.safeParse(event.payload)
    if (!payload.success) return
    const subject = outpatient?.findCaseScopeByCaseId(event, payload.data.caseId)
    if (subject) publish(event, { family: 'queue', subjectId: subject.caseId, revision: ++revision })
  })

  const stopExternalDocuments = clinicalEvidence?.onExternalDocumentChanged?.(event => {
    if (event.caseId) publish(event.context, { family: 'outpatient', subjectId: event.caseId, revision: ++revision })
  })

  const agentRuntime = ports?.tryResolve(AGENT_RUNTIME_PORT)
  const stopAmbientRuns = agentRuntime?.ambientTrigger?.onRunUpdated?.(event => {
    if (event.scope.workspaceId && event.scope.epoch && event.caseId) {
      publish(event.scope, { family: 'outpatient', subjectId: event.caseId, revision: ++revision })
    }
  })

  shutdown.addEventListener('abort', () => {
    stopClock()
    stopCommands?.()
    stopOutbox?.()
    stopExternalDocuments?.()
    stopAmbientRuns?.()
    for (const close of streams) close()
    history.length = 0
  }, { once: true })

  return async (context: Context) => {
    const { headers, signal } = context.req.raw
    const resolve = () => identity.resolveActorContext(headers, 'workspace.events', { requirePractitionerRoleHeader: true })
    let actor: ActorContext
    try {
      actor = await resolve()
      if (actor.actorKind !== 'human') throw new IdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 'Staff session required')
    } catch (error) {
      if (error instanceof IdentityError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
      throw error
    }
    const binding = (a: ActorContext) => JSON.stringify([headers.get('cookie'), a.actorKind, a.workspaceId, a.epoch, a.actorId, a.practitionerRoleId])
    const scope = binding(actor)
    const sign = (position: number) => `${position}.${createHmac('sha256', key).update(scope).update(String(position)).digest('base64url')}`
    const previous = headers.get('last-event-id')
    const parsed = workspaceCursorSchema.safeParse(previous)
    let position = previous === null ? latest : parsed.success ? workspaceCursorPosition(parsed.data) : -1
    if (previous !== null && previous !== sign(position)) position = -1
    let initial = previous === null
    let closed = false
    let wake: (() => void) | undefined
    let abort: () => void
    const cancel = () => {
      closed = true
      wake?.()
      streams.delete(abort)
      signal.removeEventListener('abort', abort)
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        abort = () => {
          cancel()
          controller.close()
        }
        if (signal.aborted || shutdown.aborted) abort()
        else {
          streams.add(abort)
          signal.addEventListener('abort', abort, { once: true })
        }
      },
      cancel,
      async pull(controller) {
        if (!initial && position === latest && !closed) {
          await new Promise<void>((done) => {
            const resume = () => {
              waiting.delete(resume)
              clearTimeout(timer)
              wake = undefined
              done()
            }
            const timer = setTimeout(resume, 5000)
            waiting.add(resume)
            wake = resume
          })
        }
        const current = closed ? undefined : await resolve().catch(() => undefined)
        if (closed) return
        if (!current || binding(current) !== scope) {
          cancel()
          controller.close()
          return
        }
        const send = (frame: WorkspaceEventFrame) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`))
        const oldest = latest - history.length
        if (position < oldest || position > latest) {
          position = latest
          initial = false
          return send({ type: 'gap', cursor: sign(position) })
        }
        if (initial) {
          initial = false
          return send({ type: 'ready', cursor: sign(position) })
        }
        while (position < latest) {
          const item = history[position++ - oldest]!
          if (item.workspaceId !== current.workspaceId || item.epoch !== current.epoch) continue
          if (item.event.family === 'longitudinal') {
            if (!['outpatient-doctor', 'followup-nurse'].includes(current.roleCode)) continue
            const subject = longitudinal?.findWorkItemSubject(current, item.event.subjectId)
            if (!subject || !access?.evaluateSubjectAccess(current, subject).canRead) continue
          } else if (item.event.family !== 'clock' && !access?.evaluateSubjectAccess(current, {
            subjectKind: 'outpatient', subjectId: item.event.subjectId,
          }).canRead) continue
          return send({ type: 'invalidate', cursor: sign(position), event: item.event })
        }
        send({ type: 'heartbeat', cursor: sign(position) })
      },
    }, { highWaterMark: 0 })
    return new Response(stream, { headers: {
      'content-type': 'application/x-ndjson', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no',
    } })
  }
}
