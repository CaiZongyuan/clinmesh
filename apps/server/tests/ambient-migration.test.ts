import { expect, it } from 'vitest'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'

it('0170 rejects duplicate open sessions, false acoustic provenance and invalid decline states', () => {
  const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5000 })
  try {
    applyMigrations(db)
    const sql = db.driver
    sql.exec('BEGIN; PRAGMA defer_foreign_keys=ON')
    const session = sql.prepare(`INSERT INTO ambient_scribe_session VALUES ('w','e',?,'c','2026-12-01',?,0,NULL,?,1,'now')`)
    expect(() => session.run('s','declined',0)).toThrow(/CHECK/)
    expect(() => session.run('s','paused',1)).toThrow(/CHECK/)
    session.run('s','recording',0)
    expect(() => session.run('x','paused',0)).toThrow(/UNIQUE/)
    const segment = sql.prepare(`INSERT INTO ambient_scribe_segment VALUES ('w','e','s',0,'stream','id','合成',NULL,?,?,?,?,?,?,NULL)`)
    expect(() => segment.run(0,'unknown',0,0,0,'[]')).toThrow(/CHECK/)
    expect(() => segment.run(1,'known',2,1,0,'[]')).toThrow(/CHECK/)
    expect(() => segment.run(1,'unknown',null,null,1,'[]')).toThrow(/CHECK/)
    expect(() => segment.run(0,'known',0,1,0,'[1]')).toThrow(/CHECK/)
    segment.run(0,'unknown',null,null,0,'[]')
    sql.exec('ROLLBACK')
  } finally { db.close() }
})
