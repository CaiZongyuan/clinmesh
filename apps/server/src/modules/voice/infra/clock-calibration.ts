import { occurrenceWatermark, type RegisterClockCalibration } from '../../../kernel/clock-calibration.ts'

export const registerClockCalibration: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(recorded_at, 'subsec') * 1000)) AS latest
    FROM ambient_scribe_segment WHERE workspace_id = @workspaceId AND epoch = @epoch
  `))
}
