import { describe, expect, it } from 'vitest'
import {
  LAUNCH_DISPLAY_MODES,
  LAUNCH_SIGNATURE_MODES,
  launchContextExchangeRequestSchema,
  launchDisplayModeSchema,
  launchRoleSelectionCandidateSchema,
  launchRoleSelectionResponseSchema,
  launchSignatureModeSchema,
  launchTicketPayloadSchema,
  launchableRoleCodeSchema,
} from '../src/launch.ts'

describe('launch contracts (SMART App Launch 2.2.0 aligned)', () => {
  it('defines canonical signature modes and display modes', () => {
    expect(LAUNCH_SIGNATURE_MODES).toEqual(['disabled', 'asymmetric', 'hmac-degraded'])
    expect(launchSignatureModeSchema.options).toEqual(['disabled', 'asymmetric', 'hmac-degraded'])
    expect(LAUNCH_DISPLAY_MODES).toEqual(['new-tab', 'embed'])
    expect(launchDisplayModeSchema.options).toEqual(['new-tab', 'embed'])
  })

  it('excludes administrator while allowing followup-nurse in launchable roles and role-selection candidates', () => {
    expect(launchableRoleCodeSchema.safeParse('outpatient-doctor').success).toBe(true)
    expect(launchableRoleCodeSchema.safeParse('inpatient-doctor').success).toBe(true)
    expect(launchableRoleCodeSchema.safeParse('ward-nurse').success).toBe(true)
    expect(launchableRoleCodeSchema.safeParse('administrator').success).toBe(false)
    expect(launchableRoleCodeSchema.safeParse('followup-nurse').success).toBe(true)

    expect(launchRoleSelectionCandidateSchema.safeParse({
      practitionerRoleId: 'practitioner-role-administrator',
      roleCode: 'administrator',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
      departmentId: 'organization-clinmesh',
      wardId: 'location-administrator',
    }).success).toBe(false)

    expect(launchRoleSelectionCandidateSchema.safeParse({
      practitionerRoleId: 'practitioner-role-followup-nurse',
      roleCode: 'followup-nurse',
      practitionerId: 'practitioner-followup-nurse',
      practitionerName: '随访护士',
      departmentId: 'organization-clinmesh',
      wardId: 'location-followup-nurse',
    }).success).toBe(true)
  })

  it('validates SMART App Launch 2.2.0 ticket payload and context-exchange requests', () => {
    const payload = launchTicketPayloadSchema.parse({
      iss: 'https://his.hospital.local',
      aud: 'https://clinmesh.hospital.local',
      sub: 'HIS-DOC-001',
      iat: 1_765_000_000,
      exp: 1_765_000_060,
      jti: 'ticket-jti-001',
      patient: 'patient-001',
      encounter: 'encounter-001',
      fhirUser: 'Practitioner/practitioner-outpatient-doctor',
      intent: 'outpatient-consultation',
      fhirContext: [
        { reference: 'Organization/organization-clinmesh', role: 'department' },
        'Location/location-outpatient-doctor',
      ],
      need_patient_banner: true,
    })
    expect(payload.patient).toBe('patient-001')
    expect(payload.fhirUser).toBe('Practitioner/practitioner-outpatient-doctor')
    expect(payload.intent).toBe('outpatient-consultation')

    expect(launchContextExchangeRequestSchema.parse({
      ticket: 'eyJ.eyJ.sig',
      displayMode: 'embed',
    })).toEqual({
      ticket: 'eyJ.eyJ.sig',
      displayMode: 'embed',
    })

    expect(launchContextExchangeRequestSchema.parse({
      selectionToken: 'sel-token-1',
      selectedPractitionerRoleId: 'practitioner-role-inpatient-doctor',
    })).toEqual({
      selectionToken: 'sel-token-1',
      selectedPractitionerRoleId: 'practitioner-role-inpatient-doctor',
    })

    expect(launchRoleSelectionResponseSchema.safeParse({
      status: 'role-selection-required',
      selectionToken: 'sel-token-1',
      expiresAt: '2026-12-08T10:02:00.000Z',
      displayMode: 'new-tab',
      candidates: [
        {
          practitionerRoleId: 'role-1',
          roleCode: 'outpatient-doctor',
          practitionerId: 'prac-1',
          practitionerName: '张医生',
          departmentId: 'org-1',
          wardId: 'loc-1',
        },
        {
          practitionerRoleId: 'role-2',
          roleCode: 'inpatient-doctor',
          practitionerId: 'prac-1',
          practitionerName: '张医生',
          departmentId: 'org-1',
          wardId: 'ward-1',
        },
      ],
    }).success).toBe(true)
  })
})
