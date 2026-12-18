import "server-only";

/**
 * Camada PostgreSQL da aplicação (Entrega 3). Ponto de entrada ÚNICO para o
 * resto do código: importe de `@/lib/db`, nunca dos arquivos internos nem do
 * `pg` diretamente (regra `no-restricted-imports` em eslint.config.mjs).
 *
 * Usada pelas consultas `modules/<domínio>/sql-queries.ts` com o `userId` da
 * sessão validada pelo DAL (`lib/auth/dal.ts`, Entrega 5B).
 */
export { withUserTransaction } from "./transaction.ts";
export {
  withModuleTransaction,
  withOrganizationTransaction,
  type OrganizationContext,
} from "./organization.ts";
export { closeAppPool } from "./pool.ts";
// Entrada de sistema (webhook): papel antero_worker, só funções concedidas (0014).
export { closeWorkerPool, withWorkerConversationLock, workerQuery, type ConversationLockResult, type WorkerQuery } from "./worker-pool.ts";
export { pingAppDatabase } from "./health.ts";
export {
  AccessDeniedError,
  DatabaseConfigError,
  DisallowedQueryError,
  InvalidUserContextError,
  ModuleDisabledError,
  TransactionClosedError,
  sqlStateOf,
} from "./errors.ts";
export type { DbTransaction, QueryResult, QueryResultRow } from "./types";
