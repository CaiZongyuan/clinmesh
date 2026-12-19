import { occurrenceWatermark, type RegisterClockCalibration } from '../../../kernel/clock-calibration.ts'

export const registerClockCalibration: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(at, 'subsec') * 1000)) AS latest FROM (
      SELECT admitted_at AS at FROM inpatient_admission WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT recorded_at FROM inpatient_record_revision WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT recorded_at FROM inpatient_vital_signs WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT virtual_time FROM inpatient_discharge_event WHERE workspace_id = @workspaceId AND epoch = @epoch
    )
  `))
}
