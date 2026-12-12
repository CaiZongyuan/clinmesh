import { expect, it } from 'vitest'
import { assertClosureResolution } from '../src/modules/longitudinal-care/index.ts'

const reviewed = { reportId: 'r', reportVersion: 1, reviewed: true, contact: 'patient-confirmed', responsibility: 'resolved' } as const
const ready = { resolution: 'patient-informed-confirmed', resolvedByRoleId: 'role', contact: 'patient-confirmed',
  pendingRequestIds: [], reports: [reviewed], openResponsibilities: [] } as const

it('整环结束逐版本检查复核、告知与后续责任', () => {
  expect(() => assertClosureResolution(ready)).not.toThrow()
  for (const change of [
    { resolution: '' }, { resolvedByRoleId: '' }, { contact: 'message-sent' }, { contact: 'patient-read' },
    { pendingRequestIds: ['q'] }, { openResponsibilities: ['recall'] }, { reports: [] },
    { reports: [{ ...reviewed, reviewed: false }] }, { reports: [{ ...reviewed, contact: 'patient-read' }] },
    { reports: [{ ...reviewed, contact: 'unreachable-escalated' }] },
    { reports: [{ ...reviewed, responsibility: 'open' }] }, { resolution: 'normal-no-contact-needed' },
    { resolution: 'phone-verified-informed', contact: 'phone-verified', resolutionNote: ' ' },
  ]) expect(() => assertClosureResolution({ ...ready, ...change })).toThrow(expect.objectContaining({ code: 'CLOSURE_RESOLUTION_INVALID', status: 422 }))
})
