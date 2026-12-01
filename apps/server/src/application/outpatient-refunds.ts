import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  BillingRepository,
  OutpatientInvestigationBilling,
  OutpatientRefunds as ModuleOutpatientRefunds,
  PaymentCollection,
  PaymentLedger,
  RefundLedger,
} from '../modules/billing/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
} from './billing-context-adapter.ts'
import type { ActorContext, CommandEffect, CommandExecutor } from './command-executor.ts'

export class OutpatientRefunds extends ModuleOutpatientRefunds {
  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    commands: CommandExecutor,
    options: {
      now: () => Date
      virtualTime: (context: ActorContext) => string
      tokenSecret: string
      onFundsChanged?: (context: ActorContext) => CommandEffect[]
    },
  ) {
    const repository = new BillingRepository(database)
    const contextPort = createBillingContextAdapter(database)
    const outpatientContext = createBillingOutpatientContextAdapter(database)
    const simulator = createBillingSimulatorAdapter(database)
    super({
      repository,
      contextPort,
      outpatientContext,
      fhir,
      commands,
      ledger: new RefundLedger({ repository, simulator }),
      payments: new PaymentLedger(repository),
      collections: new PaymentCollection({ repository, contextPort, simulator }),
      investigationBilling: new OutpatientInvestigationBilling({ repository, outpatientContext }),
      now: options.now,
      virtualTime: options.virtualTime,
      tokenSecret: options.tokenSecret,
      ...(options.onFundsChanged === undefined ? {} : { onFundsChanged: options.onFundsChanged }),
    })
  }
}
