import "server-only";

import type pg from "pg";
import type { QueryConfig } from "pg";

// Extensão .ts explícita nas importações de VALOR (ver nota em
// modules/conversations/cursor.ts).
import { WORKER_DATABASE_ROLE, parseWorkerDatabaseConfig } from "./config.ts";
import { DisallowedQueryError } from "./errors.ts";
import { createVerifiedPool } from "./pool.ts";
import type { QueryResult, QueryResultRow } from "./types";

/**
 * Pool da ENTRADA DE SISTEMA — sempre `antero_worker` (E2B-1).
 *
 * Usado só pelo código do servidor que não tem usuário humano: o webhook da
 * Meta e, na E2B-2, a varredura. O papel não tem privilégio de tabela e só
 * executa funções `SECURITY DEFINER` que a migration lhe concede; é nelas que
 * a organização é derivada do canal registrado e conferida. Por isso esta
 * camada expõe uma única operação: chamar UMA função por comando.
 *
 * Mesmo ciclo de vida do pool da aplicação: criado no primeiro uso (não no
 * import) a partir de `WORKER_DATABASE_*`, papel conferido em cada conexão
 * nova, guardado em `globalThis` para o hot reload, fechado no encerramento.
 * Sem configuração, o uso falha com `DatabaseConfigError` (sem segredos) e
 * quem chama decide a resposta; o resto da aplicação não depende dele.
 */

type WorkerPoolState = { pool: pg.Pool };

const GLOBAL_KEY = "__anteroWorkerDatabasePool";
const holder = globalThis as typeof globalThis & { [GLOBAL_KEY]?: WorkerPoolState };

const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const CONTEXT_SWITCH = /\b(?:set_user_context|set_config)\s*\(/i;

function getState(): WorkerPoolState {
  holder[GLOBAL_KEY] ??= {
    pool: createVerifiedPool(parseWorkerDatabaseConfig(process.env), {
      role: WORKER_DATABASE_ROLE,
      applicationName: "antero-atendimentos-worker",
      label: "worker-db",
    }),
  };
  return holder[GLOBAL_KEY];
}

/**
 * Executa um único `SELECT … FROM public.<função>(…)` parametrizado como
 * `antero_worker`, fora de transação explícita (a função é atômica). Proteção
 * contra erro de programação, não a fronteira de segurança (essa são os
 * GRANTs): recusa outro comando, mais de um comando e troca de contexto.
 */
export async function workerQuery<R extends QueryResultRow = QueryResultRow>(
  text: string,
  values: readonly unknown[] = [],
): Promise<QueryResult<R>> {
  return getState().pool.query<R>(workerStatement(text, values));
}

/** Uma chamada de função do worker (mesma regra de `workerQuery`), em qualquer conexão. */
export type WorkerQuery = <R extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => Promise<QueryResult<R>>;

function workerStatement(text: string, values: readonly unknown[]): QueryConfig & { queryMode: "extended" } {
  const statement = text.replace(LEADING_COMMENTS, "");
  if (!/^select\b/i.test(statement) || text.includes(";") || CONTEXT_SWITCH.test(text)) {
    throw new DisallowedQueryError("O pool do worker só chama uma função por comando (SELECT … FROM public.<função>(…)).");
  }
  return { text, values: [...values], queryMode: "extended" };
}

// Trava consultiva de SESSÃO por conversa (E2B-2c). Forma (int4, int4): outro
// espaço de chaves que o das travas transacionais (bigint) das migrations, que
// nunca colidem com estas. Duas conversas com o mesmo hashtext esperam uma pela
// outra (raro, sem efeito na correção).
const LOCK_SQL = "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtext('antero_worker_conversation'), pg_catalog.hashtext($1::text)) AS locked";
const UNLOCK_SQL = "SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtext('antero_worker_conversation'), pg_catalog.hashtext($1::text)) AS unlocked";

export type ConversationLockResult<T> = { acquired: true; value: T } | { acquired: false };

/**
 * Serializa o processamento de UMA conversa entre execuções e processos
 * diferentes (E2B-2c): trava consultiva de sessão, numa conexão dedicada do pool
 * do worker, sem transação aberta. `work` recebe uma `WorkerQuery` ligada a essa
 * conexão (cada comando continua sendo uma função em autocommit), para que as
 * chamadas da conversa não disputem outra conexão do pool.
 *
 * Quem não obtém a trava em `waitMs` recebe `{ acquired: false }` (nada foi
 * feito). A trava é liberada no fim; se a liberação falhar, a conexão é
 * descartada (o PostgreSQL solta a trava ao fechar a sessão). Um processo que
 * morre também a solta. Não é trava global: conversas diferentes não se esperam.
 *
 * Conexão cortada enquanto está separada do pool (o pg-pool tira o ouvinte de
 * erro durante o empréstimo; sem ouvinte, o `error` do cliente derrubaria o
 * processo): o erro é absorvido aqui, a próxima chamada de `work` falha (sem
 * SQLSTATE: transitório para o processador) e a conexão é descartada. A trava
 * some com a sessão: a partir daí outra execução pode entrar na conversa; as
 * garantias do banco (prepare trava a conversa, commit confere a revisão,
 * trava de envio "no máximo uma vez") continuam valendo.
 */
export async function withWorkerConversationLock<T>(
  conversationId: string,
  work: (query: WorkerQuery) => Promise<T>,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<ConversationLockResult<T>> {
  const waitMs = options.waitMs ?? 5_000;
  const pollMs = options.pollMs ?? 100;
  const client = await getState().pool.connect();
  // Conexão com estado incerto (erro ao travar, trava não confirmada como solta, conexão cortada): descartada.
  let discard = true;
  let broken = false;
  const onError = () => {
    broken = true;
  };
  client.on("error", onError);
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { rows } = await client.query<{ locked: boolean }>(LOCK_SQL, [conversationId]);
      if (rows[0]?.locked) break;
      if (Date.now() >= deadline) {
        discard = false;
        return { acquired: false };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    try {
      const query: WorkerQuery = (text, values = []) => client.query(workerStatement(text, values));
      return { acquired: true, value: await work(query) };
    } finally {
      try {
        const { rows } = await client.query<{ unlocked: boolean }>(UNLOCK_SQL, [conversationId]);
        discard = rows[0]?.unlocked !== true;
      } catch {
        discard = true;
      }
    }
  } finally {
    client.removeListener("error", onError);
    client.release(discard || broken);
  }
}

/** Encerra o pool do worker (shutdown controlado / testes). Um uso posterior cria outro. */
export async function closeWorkerPool(): Promise<void> {
  const state = holder[GLOBAL_KEY];
  if (!state) return;
  delete holder[GLOBAL_KEY];
  await state.pool.end();
}
