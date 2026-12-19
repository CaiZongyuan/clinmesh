import { occurrenceWatermark, type RegisterClockCalibration } from '../../../kernel/clock-calibration.ts'

export const registerClockCalibration: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(at, 'subsec') * 1000)) AS latest FROM (
      SELECT signed_at AS at FROM prescription WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT signed_at FROM inpatient_order WHERE workspace_id = @workspaceId AND epoch = @epoch
    )
  `))
}
