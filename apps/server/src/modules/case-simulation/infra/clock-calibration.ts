import { occurrenceWatermark, type RegisterClockCalibration } from '../../../kernel/clock-calibration.ts'
import { HandoffRepository } from './handoff-repository.ts'

export const registerClockCalibration: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(occurred_at, 'subsec') * 1000)) AS latest
    FROM coronary_time_advance WHERE workspace_id = @workspaceId AND epoch = @epoch
  `))
  const handoffs = new HandoffRepository(database)
  registry.onCalibrationInTransaction(tick => {
    const minutes = Math.ceil((Date.parse(tick.now) - Date.parse(tick.previousNow)) / 60_000)
    handoffs.recordAdvance(tick.context, '*', tick.revision, tick.now, minutes, tick.reason)
  })
}
