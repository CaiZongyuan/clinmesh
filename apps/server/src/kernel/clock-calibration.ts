import { z } from 'zod'
import type { VirtualBusinessClock } from './business-clock.ts'
import type { SqliteUnitOfWork } from './unit-of-work.ts'

// Only occurrence instants. Never include planned visits, due dates, clinical
// history, resource metadata or the real-time audit and receipt timestamps.
const latestEvent = `
  WITH scope(workspace_id, epoch) AS (VALUES (?, ?)), events(at) AS (
    SELECT json_extract(content_json, '$.issued') FROM fhir_resource JOIN scope USING(workspace_id, epoch)
      WHERE resource_type = 'DiagnosticReport'
    UNION ALL SELECT arrived_at FROM outpatient_case JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM triage_record JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM consultation_turn JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM ambient_scribe_segment JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM outpatient_advice_revision JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT confirmed_at FROM diagnosis_confirmation JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT signed_at FROM signed_clinical_document JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT signed_at FROM prescription JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT admitted_at FROM inpatient_admission JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT signed_at FROM inpatient_order JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM inpatient_record_revision JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT recorded_at FROM inpatient_vital_signs JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT virtual_time FROM inpatient_discharge_event JOIN scope USING(workspace_id, epoch)
    UNION ALL SELECT occurred_at FROM coronary_time_advance JOIN scope USING(workspace_id, epoch)
  )
  SELECT MAX(ROUND(unixepoch(at, 'subsec') * 1000)) AS latest FROM events
`

export function calibrateSandboxClocks(unit: SqliteUnitOfWork, clock: VirtualBusinessClock) {
  unit.runInTransaction(() => {
    const latest = unit.database.driver.prepare(latestEvent)
    for (const scope of unit.workspaces.listClockContexts('sandbox')) {
      const row = z.object({ latest: z.number().int().nullable() }).parse(latest.get(scope.workspaceId, scope.epoch))
      const tick = clock.calibrate(scope, row.latest ?? -Infinity)
      if (!tick?.previousNow) continue
      const minutes = Math.ceil((Date.parse(tick.now) - Date.parse(tick.previousNow)) / 60_000)
      unit.database.driver.prepare(`
        INSERT INTO coronary_time_advance (workspace_id, epoch, outpatient_case_id, revision, occurred_at, minutes, service)
        VALUES (?, ?, '*', ?, ?, ?, 'clock-calibration')
      `).run(scope.workspaceId, scope.epoch, tick.revision, tick.now, minutes)
      unit.commands.recordAuditEvent({
        ...scope, actorKind: 'system', actorId: 'system:business-clock', roleCode: 'system-background',
      }, 'scenario.clock-calibration', tick, 'success', {
        entityReference: 'ScenarioClock/' + scope.scenarioRunId,
        details: [{ type: 'from', value: tick.previousNow }, { type: 'to', value: tick.now }],
      })
    }
  })
}
