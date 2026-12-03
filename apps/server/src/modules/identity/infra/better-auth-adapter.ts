import { betterAuth } from 'better-auth'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import * as authSchema from '../../../infrastructure/auth/schema.ts'

export interface BetterAuthPasswordHasher {
  readonly hash: (password: string) => Promise<string>
  readonly verify: (data: { hash: string; password: string }) => Promise<boolean>
}

export interface BetterAuthAdapterOptions {
  readonly authBaseUrl: string
  readonly authSecret: string
  /** Test-only password hasher override; omitted in production and auth-security tests to preserve standard scrypt. */
  readonly passwordHasher?: BetterAuthPasswordHasher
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
      ...(options.passwordHasher === undefined ? {} : { password: options.passwordHasher }),
    },
    secret: options.authSecret,
    trustedOrigins: options.trustedOrigins,
  })
}
