import { occurrenceWatermark, type RegisterClockCalibration } from '../../../kernel/clock-calibration.ts'

export const registerClockCalibration: RegisterClockCalibration = (registry, database) => {
  registry.registerOccurrenceWatermark(occurrenceWatermark(database, `
    SELECT MAX(ROUND(unixepoch(at, 'subsec') * 1000)) AS latest FROM (
      SELECT arrived_at AS at FROM outpatient_case WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT recorded_at FROM triage_record WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT recorded_at FROM consultation_turn WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT confirmed_at FROM diagnosis_confirmation WHERE workspace_id = @workspaceId AND epoch = @epoch
      UNION ALL SELECT signed_at FROM signed_clinical_document WHERE workspace_id = @workspaceId AND epoch = @epoch
    )
  `))
}
