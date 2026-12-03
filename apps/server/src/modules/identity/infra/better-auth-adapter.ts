import { betterAuth } from 'better-auth'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import * as authSchema from '../../../infrastructure/auth/schema.ts'

export interface BetterAuthAdapterOptions {
  readonly authBaseUrl: string
  readonly authSecret: string
  readonly trustedOrigins: string[]
}

export function createBetterAuth(database: ClinMeshDatabase, options: BetterAuthAdapterOptions) {
  const orm = drizzle(database.driver, { schema: authSchema })
  return betterAuth({
    advanced: {
      // Better Auth otherwise skips origin validation when NODE_ENV=test.
      disableOriginCheck: false,
    },
    baseURL: options.authBaseUrl,
    database: drizzleAdapter(orm, {
      provider: 'sqlite',
      schema: authSchema,
    }),
    emailAndPassword: {
      autoSignIn: false,
      enabled: true,
    },
    secret: options.authSecret,
    trustedOrigins: options.trustedOrigins,
  })
}
