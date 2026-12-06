import type { ResearchSecretsPort } from '../ports.ts'

export function createEnvResearchSecretsPort(): ResearchSecretsPort {
  return {
    getPubmedApiKey(): string | undefined {
      const val = process.env.NCBI_API_KEY?.trim()
      return val && val.length > 0 ? val : undefined
    },
    getFirecrawlApiKey(): string | undefined {
      const val = process.env.FIRECRAWL_API_KEY?.trim()
      return val && val.length > 0 ? val : undefined
    },
  }
}
