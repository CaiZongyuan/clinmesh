import type { RetrievalProviderId } from '@clinmesh/contracts/retrieval'
import type { GuidelineCorpusAdapter, RetrievalProvider } from '../types.ts'
import {
  ClinicalTrialsProvider,
  CrossrefProvider,
  EuropePmcProvider,
  MeshProvider,
  OpenAlexProvider,
  PreprintsProvider,
  PubMedProvider,
  UnpaywallProvider,
} from './academic-providers.ts'
import {
  DailyMedProvider,
  MedlinePlusProvider,
  OpenFdaProvider,
  RssFeedProvider,
} from './clinical-open-providers.ts'
import {
  DEFAULT_SEARCH_SOURCE_CATALOG,
  FirecrawlWebProvider,
  LocalGuidelinesProvider,
  LocalLibraryProvider,
  ZoteroLocalProvider,
} from './local-providers.ts'

export {
  ClinicalTrialsProvider,
  CrossrefProvider,
  DailyMedProvider,
  DEFAULT_SEARCH_SOURCE_CATALOG,
  EuropePmcProvider,
  FirecrawlWebProvider,
  LocalGuidelinesProvider,
  LocalLibraryProvider,
  MedlinePlusProvider,
  MeshProvider,
  OpenAlexProvider,
  OpenFdaProvider,
  PreprintsProvider,
  PubMedProvider,
  RssFeedProvider,
  UnpaywallProvider,
  ZoteroLocalProvider,
}

export function createDefaultRetrievalProviders(options: {
  readonly guidelineCorpus?: GuidelineCorpusAdapter | undefined
} = {}): Map<RetrievalProviderId, RetrievalProvider> {
  const list: RetrievalProvider[] = [
    new LocalGuidelinesProvider(options.guidelineCorpus),
    new LocalLibraryProvider(),
    new PubMedProvider(),
    new EuropePmcProvider(),
    new CrossrefProvider(),
    new OpenAlexProvider(),
    new ClinicalTrialsProvider(),
    new PreprintsProvider(),
    new UnpaywallProvider(),
    new MeshProvider(),
    new OpenFdaProvider(),
    new DailyMedProvider(),
    new MedlinePlusProvider(),
    new RssFeedProvider(),
    new ZoteroLocalProvider(),
    new FirecrawlWebProvider(),
  ]
  return new Map(list.map(provider => [provider.id, provider]))
}
