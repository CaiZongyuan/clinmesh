import type { SyntheticAccountEmail } from '../domain/accounts.ts'

/**
 * Native Better Auth local credential provider identifiers written by `sign-up/email`
 * and required by `sign-in/email` (`account.providerId`, `account.issuer`).
 */
export const BETTER_AUTH_CREDENTIAL_PROVIDER_ID = 'credential'
export const BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER = 'local:credential'

/**
 * Precomputed real Better Auth scrypt password hashes (`N=16384, r=16, p=1, dkLen=64`)
 * for `DEFAULT_DEMO_PASSWORD`, generated via `better-auth/crypto#hashPassword` with
 * 11 independent 16-byte random salts.
 *
 * Used strictly on cold sandbox database creation when the configured synthetic account
 * password equals `DEFAULT_DEMO_PASSWORD` and no custom password hasher is injected.
 * Keyed exhaustively by `SyntheticAccountEmail` so adding a new synthetic account
 * fails typecheck until a matching independently salted scrypt hash is provisioned.
 */
export const DEFAULT_DEMO_ACCOUNT_SCRYPT_HASHES: Readonly<Record<SyntheticAccountEmail, string>> = {
  'registrar@demo.clinmesh.local':
    '85ce099b3ebb92379327b8fd527246b6:7217acde4f49b9512160af15bf862156a6daf131cd9bdecfaa55ec97d986683dc034fbe585bcf5bcfc9538c34955e9e9bf058f58545e3525c6ece0e91c6f38a0',
  'triage@demo.clinmesh.local':
    '14e4ecbcf3aceef0d5ec1407d03d2ac3:a3aba4b509277373966530edb22949c34dadd6ff0946357823578773c41cb581b6006ec0fa5a690dd4022bec463c62f67350fe929a9d1fced2e1950e769c3076',
  'doctor@demo.clinmesh.local':
    '20b5693afbea6dad19b247029aef143a:4b3c9f8f5361cb2301ddb3600c0dc9585d81ce8354c1ad07936a8cdc9873e90bf007b9e2d6228fc73cbd48b3183ad566606e2456bcf2657fdabaa495b71d26fb',
  'cashier@demo.clinmesh.local':
    '4e316b8b5a0f85b47945218c01918add:c225b797ab1edee437960ba2e95624bee743f3e3faa923a1f598c01a0e6501492ffc121bc17b8761fd8d34df09dcb47a94813d0a8503d9adb691e99415fbcb66',
  'pharmacist@demo.clinmesh.local':
    'ef51269ff3663605e88d7966c9a02f52:2e652991a552f33f6d9a10e369cc6f4f582470b08ada336f63fda9e903e4015caace6ab29675f030d96869e990c4999f4ba7302f07ffe42c25f4924188b4bca6',
  'inpatient-doctor@demo.clinmesh.local':
    '0d070f6539966fa13cd58076aeecf974:0d3c5534893fc313a7fcab433fddfe9c2029e27b7495fdfeea58e914f92195a98af05814acd8178da763ffb333c34f53286a8963ec90e873b97490fd95a69234',
  'ward-nurse@demo.clinmesh.local':
    '10a7c89121ea95673b6c51801aea23a0:1645e45fe19be99c91564273104ceee973090f28b6ea6ae8978a617cc4cbf0036d18751dddcda38e6ec51168e3df70394ead86079164f80ff9a79b63eed22daa',
  'medical-records@demo.clinmesh.local':
    'b524da9ee2dc731caba4ac5b1b884716:e36fccefdc59edfe7d14f52122bd88e11aef1dacb31c8199b6cacff39936270f901f2c7b8c952996e05cffb96b8232b254bab58d7f1f0a0114ab0943137c914a',
  'medical-insurance@demo.clinmesh.local':
    '4bff133fb5927c160225c943c694ac09:6c368a3c601335998f10d3f765387fa50c6312ffdc6a12912208cfc49e17016721767e8783f387533d96a835579cd855d08c07235fe4e8c7a5a91b3e87d79022',
  'followup@demo.clinmesh.local':
    '4db91b40093b66727373d04eae6c8365:31e87a0aaed72198f39450728e3cdbe04b6c51433af63ed6119a0e639ff9ac4170b6d9bfaae014792c581106175352105c0cad8b56bf4362cfc3d6dde555368a',
  'admin@demo.clinmesh.local':
    '08249b6d37cf81635d191ceae8f9ba89:d424bc24c5837664f5073991976bb9709f4e174de598732d0478d93890a7164f770fdd84263edae320ab29f3a560df5f30155ff44e602d4ddbe305f0b95aff13',
} as const
