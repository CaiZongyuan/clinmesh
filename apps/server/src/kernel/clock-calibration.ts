import { z } from 'zod'
import type { BusinessClockContext, BusinessClockTickEvent, VirtualBusinessClock } from './business-clock.ts'
import type { ClinMeshDatabase, UnitOfWork } from './unit-of-work.ts'

type OccurrenceWatermark = (scope: BusinessClockContext) => number | null
type CalibrationTick = BusinessClockTickEvent & { readonly reason: 'clock-calibration'; readonly previousNow: string }
type CalibrationListener = (tick: CalibrationTick) => undefined

export interface ClockCalibrationRegistry {
  /** Latest occurred instant in epoch milliseconds. Exclude plans, appointments and audit wall time. */
  registerOccurrenceWatermark(read: OccurrenceWatermark): void
  /** Synchronous. A failure rolls back the advance and every other listener's writes. */
  onCalibrationInTransaction(listener: CalibrationListener): void
}

export type RegisterClockCalibration = (registry: ClockCalibrationRegistry, database: ClinMeshDatabase) => undefined

const watermarkRow = z.object({ latest: z.number().int().nullable() })

export function occurrenceWatermark(database: ClinMeshDatabase, sql: string): OccurrenceWatermark {
  const statement = database.driver.prepare(sql)
  return scope => watermarkRow.parse(statement.get({ workspaceId: scope.workspaceId, epoch: scope.epoch })).latest
}

const registerFhirWatermark: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(json_extract(content_json, '$.issued'), 'subsec') * 1000)) AS latest
    FROM fhir_resource WHERE workspace_id = @workspaceId AND epoch = @epoch AND resource_type = 'DiagnosticReport'
  `))
}

export function calibrateSandboxClocks(
  unit: UnitOfWork,
  clock: VirtualBusinessClock,
  modules: readonly { readonly registerClockCalibration?: RegisterClockCalibration }[],
) {
  const readers: OccurrenceWatermark[] = []
  const listeners: CalibrationListener[] = []
  const registry: ClockCalibrationRegistry = {
    registerOccurrenceWatermark(read) { readers.push(read) },
    onCalibrationInTransaction(listener) { listeners.push(listener) },
  }
  registerFhirWatermark(registry, unit.database)
  for (const module of modules) module.registerClockCalibration?.(registry, unit.database)

  unit.runInTransaction(() => {
    for (const scope of unit.workspaces.listClockContexts('sandbox')) {
      const latest = Math.max(...readers.map(read => read(scope) ?? -Infinity))
      const tick = clock.calibrate(scope, latest)
      if (!tick?.previousNow) continue
      for (const listener of listeners) {
        listener({ ...tick, previousNow: tick.previousNow, reason: 'clock-calibration' })
      }
      unit.commands.recordAuditEvent({
        ...scope, actorKind: 'system', actorId: 'system:business-clock', roleCode: 'system-background',
      }, 'scenario.clock-calibration', tick, 'success', {
        entityReference: 'ScenarioClock/' + scope.scenarioRunId,
        details: [{ type: 'from', value: tick.previousNow }, { type: 'to', value: tick.now }],
      })
    }
  })
}
