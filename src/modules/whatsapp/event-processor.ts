// Extensão .ts explícita nas importações de VALOR (ver nota em
// modules/conversations/cursor.ts).
import type { ExecutorRunResult } from "../automations/executor.ts";
import { parseInboundChange } from "./inbound-payload.ts";
import { emptyCounts, type ProcessorCounts, type ProcessorLogInput, type ProcessorOutcome } from "./processor-log.ts";

// Lógica pura (sem I/O) — sem `import "server-only"`, testável com `node --test`.
// O acesso ao banco e à automação vem das PORTAS (`process-event.ts` liga as
// reais: 0014, 0015, 0016 e 0017, pelo `antero_worker`).

/**
 * Processador de UM evento reivindicado do webhook (E2B-2c).
 *
 *   payload → wamids (na ordem da Meta) → para cada um:
 *     ingestão (`webhook_ingest_message`) → se `created`/`duplicate`:
 *     automação da conversa (`runWorkerAutomation`, sob a trava da conversa)
 *   → encerramento do evento (finish / retry / defer), conforme o pior caso.
 *
 * Tudo é idempotente no banco (wamid único por canal, uma execução por
 * mensagem, trava de envio): reprocessar um evento parcialmente feito refaz só
 * o que faltou. Por isso o evento só é encerrado `processed` quando nada
 * recuperável depende mais dele; senão volta à fila (`retry`, ou `defer` quando
 * o que falta é o provedor de envio, D5).
 */

/** Resultado da ingestão, como o processador precisa dele. */
export type ProcessorIngestResult = {
  outcome: "created" | "duplicate" | "held" | "ignored" | "rejected";
  reason: string | null;
  conversation_id: string | null;
  message_id: string | null;
};

export type ProcessorAutomationAttempt = { acquired: false } | { acquired: true; value: ExecutorRunResult };

export type ProcessorEventStatus = "received" | "processed" | "rejected" | "failed";

export interface EventProcessorPorts {
  /** Ingere uma mensagem (wamid) do evento. */
  ingest(wamid: string): Promise<ProcessorIngestResult>;
  /** Automação da conversa a partir desta mensagem, sob a trava da conversa. */
  automate(conversationId: string, messageId: string): Promise<ProcessorAutomationAttempt>;
  finish(outcome: "processed" | "rejected" | "failed" | "retry", reason: string | null): Promise<ProcessorEventStatus>;
  /** Devolve o evento sem gastar tentativa (D5, provedor indisponível). */
  defer(): Promise<ProcessorEventStatus>;
}

export type ClaimedEventInput = {
  eventId: string;
  field: string | null;
  payload: unknown;
  attempts: number;
};

export type EventProcessingResult = {
  eventId: string;
  outcome: ProcessorOutcome;
  reason: string | null;
  /** Estado do evento depois do encerramento (`null` quando não foi encerrado). */
  status: ProcessorEventStatus | null;
  counts: ProcessorCounts;
};

export type EventProcessorOptions = {
  /**
   * Quantas chamadas da automação por mensagem quando a anterior parou no teto
   * de passos (`incomplete`: rajada ou muitas respostas a recuperar). Depois
   * disso o evento volta à fila (`automation_backlog`). Padrão 3.
   */
  maxAutomationPasses?: number;
  log?: (entry: ProcessorLogInput) => void;
  now?: () => number;
};

/** Classe de um erro de porta. */
export type ProcessorErrorClass =
  | { kind: "claim_lost" }
  /** Repetir pode resolver (banco fora, tempo esgotado, corrida de identidade). */
  | { kind: "transient"; code: string; stop: boolean }
  /** Repetir não muda nada: erro de contrato ou de programação. `event` = vale para o evento inteiro. */
  | { kind: "permanent"; code: string; scope: "event" | "message" };

// Erros de contrato das portas (0015/0016/0017) e da automação (WorkerAutomationError.code).
const PERMANENT: Record<string, { code: string; scope: "event" | "message" }> = {
  WH002: { code: "message_not_in_event", scope: "message" },
  WH003: { code: "unsupported_field", scope: "event" },
  WH004: { code: "unsupported_channel", scope: "event" },
  P0002: { code: "not_found", scope: "message" },
  "22023": { code: "invalid_input", scope: "message" },
  AU014: { code: "provider_not_allowed", scope: "event" },
  AU015: { code: "delivery_not_started", scope: "message" },
  "42501": { code: "access_denied", scope: "event" },
};
const AUTOMATION_CODES: Record<string, string> = {
  not_in_event: "WH002",
  unsupported_field: "WH003",
  provider_not_allowed: "AU014",
  delivery_not_started: "AU015",
  not_found: "P0002",
  invalid_input: "22023",
  access_denied: "42501",
};
// Classes de SQLSTATE de infraestrutura: conexão, conflito de transação
// (serialização, deadlock), recursos, intervenção (tempo esgotado, banco
// desligando), erro de sistema, trava indisponível.
const TRANSIENT_CLASSES: Record<string, string> = {
  "08": "database_connection",
  "40": "database_conflict",
  "53": "database_resources",
  "57": "database_interrupted",
  "58": "database_system",
};

// Mesmo critério de `sqlStateOf` (lib/db/errors.ts), que não pode ser importado
// por um módulo puro (a camada de banco só se importa por `@/lib/db`).
function sqlStateOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/** SQLSTATE efetivo de um erro (o do `WorkerAutomationError` está na causa ou no código). */
export function processorSqlStateOf(error: unknown): string | undefined {
  const direct = sqlStateOf(error);
  if (direct) return direct;
  if (error instanceof Error && error.name === "WorkerAutomationError") {
    const code = (error as { code?: unknown }).code;
    if (code === "claim_lost") return "WH001";
    if (typeof code === "string" && AUTOMATION_CODES[code]) return AUTOMATION_CODES[code];
    return sqlStateOf((error as { cause?: unknown }).cause);
  }
  return undefined;
}

// Erros do próprio código ou da configuração (não do banco nem da rede): repetir
// não muda nada até uma correção, mas também não perde nada. Continuam
// transitórios (limitados pelas 10 tentativas da fila, depois
// `failed`/`max_attempts`, com o payload preservado) para que uma correção
// publicada dentro do prazo ainda atenda o evento; só o motivo os distingue.
const UNEXPECTED_ERRORS = new Set(["TypeError", "RangeError", "ReferenceError", "SyntaxError", "DisallowedQueryError", "DatabaseConfigError", "ZodError"]);

/**
 * Classifica um erro de porta. Não trata tudo como transitório: erro de
 * contrato (o mesmo pedido falharia de novo) é permanente; só infraestrutura e
 * a corrida de identidade da ingestão (WH005) repetem. Erro sem SQLSTATE é
 * transitório e limitado pelas 10 tentativas da fila: `infrastructure_error`
 * (conexão recusada ou cortada, pool esgotado) ou `unexpected_error` (erro de
 * programação ou de configuração, ver `UNEXPECTED_ERRORS`).
 */
export function classifyProcessorError(error: unknown): ProcessorErrorClass {
  const sqlState = processorSqlStateOf(error);
  if (sqlState === "WH001") return { kind: "claim_lost" };
  if (sqlState === "WH005") return { kind: "transient", code: "identity_race", stop: false };
  if (sqlState === undefined) {
    const unexpected = error instanceof Error && UNEXPECTED_ERRORS.has(error.name);
    return { kind: "transient", code: unexpected ? "unexpected_error" : "infrastructure_error", stop: true };
  }
  if (sqlState === "55P03") return { kind: "transient", code: "database_lock", stop: true };
  const transient = TRANSIENT_CLASSES[sqlState.slice(0, 2)];
  if (transient) return { kind: "transient", code: transient, stop: true };
  const permanent = PERMANENT[sqlState];
  if (permanent) return { kind: "permanent", ...permanent };
  return { kind: "permanent", code: `error_${sqlState.toLowerCase()}`, scope: "message" };
}

type Pending = {
  transient: string | null;
  permanent: string | null;
  eventFailure: string | null;
  providerUnavailable: boolean;
  firstSqlState: string | undefined;
};

/** Processa um evento reivindicado e o encerra. Nunca lança: o resultado diz o que houve. */
export async function processClaimedEvent(
  event: ClaimedEventInput,
  ports: EventProcessorPorts,
  options: EventProcessorOptions = {},
): Promise<EventProcessingResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const counts = emptyCounts();
  const maxPasses = Math.max(1, options.maxAutomationPasses ?? 3);
  const pending: Pending = { transient: null, permanent: null, eventFailure: null, providerUnavailable: false, firstSqlState: undefined };

  const done = (outcome: ProcessorOutcome, reason: string | null, status: ProcessorEventStatus | null): EventProcessingResult => {
    const result = { eventId: event.eventId, outcome, reason, status, counts };
    options.log?.({
      eventId: event.eventId,
      attempts: event.attempts,
      outcome,
      reason,
      status,
      counts,
      sqlState: pending.firstSqlState,
      durationMs: Math.max(0, Math.round(now() - started)),
    });
    return result;
  };

  /** Registra um erro de porta; devolve true quando o processamento das mensagens deve parar. */
  const noteError = (error: unknown): "claim_lost" | "stop" | "continue" => {
    pending.firstSqlState ??= processorSqlStateOf(error);
    const kind = classifyProcessorError(error);
    if (kind.kind === "claim_lost") return "claim_lost";
    if (kind.kind === "transient") {
      counts.transientErrors += 1;
      pending.transient ??= kind.code;
      return kind.stop ? "stop" : "continue";
    }
    counts.permanentErrors += 1;
    if (kind.scope === "event") {
      pending.eventFailure ??= kind.code;
      return "stop";
    }
    pending.permanent ??= kind.code;
    return "continue";
  };

  // 1. O que há no evento.
  const change = parseInboundChange(event.payload, event.field);
  if (!change.ok) return close(change.reason === "unsupported_field" ? ["rejected", "unsupported_field"] : ["rejected", "invalid_payload"]);
  counts.messages = change.messages.length;
  counts.invalidMessages = change.invalidMessages;
  counts.repeatedMessages = change.repeatedMessages;
  counts.statuses = change.statuses;
  counts.errors = change.errors;
  if (change.invalidMessages > 0) pending.permanent = "invalid_message";

  if (change.messages.length === 0) {
    if (change.invalidMessages > 0) return close(["rejected", "invalid_payload"]);
    // Só status (E2C-1, D7) ou só erros da Meta: nada para ingerir. Encerrado com
    // motivo identificável; o evento bruto fica pelos 30 dias da retenção.
    return close(["rejected", change.statuses > 0 ? "statuses_not_supported" : "no_messages"]);
  }

  // 2. Cada mensagem: ingestão e automação, uma chamada por vez.
  const busyConversations = new Set<string>();
  let rejectedReason: string | null = null;
  messages: for (const message of change.messages) {
    let ingested: ProcessorIngestResult;
    try {
      ingested = await ports.ingest(message.wamid);
    } catch (error) {
      const next = noteError(error);
      if (next === "claim_lost") return done("claim_lost", null, null);
      if (next === "stop") break;
      continue;
    }
    counts[ingested.outcome] += 1;
    if (ingested.outcome === "rejected") rejectedReason ??= ingested.reason;
    // Retida, ignorada ou recusada: não é mensagem da conversa, a automação não roda.
    if (ingested.outcome !== "created" && ingested.outcome !== "duplicate") continue;
    // Duplicada também aciona: recupera uma queda entre a ingestão e a automação.
    if (!ingested.conversation_id || !ingested.message_id) {
      pending.permanent ??= "ingest_without_message";
      counts.permanentErrors += 1;
      continue;
    }
    if (busyConversations.has(ingested.conversation_id)) continue;

    for (let pass = 1; pass <= maxPasses; pass += 1) {
      let attempt: ProcessorAutomationAttempt;
      try {
        attempt = await ports.automate(ingested.conversation_id, ingested.message_id);
      } catch (error) {
        const next = noteError(error);
        if (next === "claim_lost") return done("claim_lost", null, null);
        if (next === "stop") break messages;
        break;
      }
      if (!attempt.acquired) {
        // Outra execução está nesta conversa: ela processa a fila em ordem; o
        // que sobrar volta com o evento.
        counts.conversationBusy += 1;
        busyConversations.add(ingested.conversation_id);
        pending.transient ??= "conversation_busy";
        break;
      }
      const run = attempt.value;
      counts.automationRuns += 1;
      addRunCounts(counts, run);
      // A automação parou no meio porque a reivindicação venceu ou foi tomada:
      // o que não saiu continua pendente e depende do evento. Quem perdeu não
      // encerra (o `webhook_finish_event` aceitaria o token antigo enquanto
      // ninguém reivindicar de novo): o evento volta à fila pelo prazo vencido.
      if (run.interrupted) return done("claim_lost", null, null);
      // Respostas anteriores ainda pendentes por falta de provedor: dependem do
      // evento (adiado), mesmo que o passo desta mensagem não precise enviar.
      if (run.heldReplies) {
        counts.heldReplies += run.heldReplies;
        pending.providerUnavailable = true;
      }
      if (run.action === "none" && run.reason === "provider_unavailable") {
        counts.providerUnavailable += 1;
        pending.providerUnavailable = true;
        break;
      }
      if (run.action === "none" && run.reason === "execution_error") {
        counts.transientErrors += 1;
        pending.transient ??= "execution_error";
        break;
      }
      if (!run.incomplete) break;
      if (pass === maxPasses) pending.transient ??= "automation_backlog";
    }
  }

  // 3. Encerramento, do mais urgente ao mais simples.
  if (pending.eventFailure) return close(["failed", pending.eventFailure]);
  if (pending.transient) return close(["retry", pending.transient]);
  if (pending.providerUnavailable) return close("defer");
  if (pending.permanent) return close(["failed", pending.permanent]);
  const accepted = counts.created + counts.duplicate + counts.held + counts.ignored;
  if (accepted === 0 && rejectedReason) return close(["rejected", rejectedReason]);
  return close(["processed", null]);

  async function close(decision: ["processed" | "rejected" | "failed" | "retry", string | null] | "defer"): Promise<EventProcessingResult> {
    try {
      if (decision === "defer") {
        const status = await ports.defer();
        // Passou das 24 h desde a chegada: o banco encerra `failed`.
        return done(status === "received" ? "deferred" : "failed", "provider_unavailable", status);
      }
      const [outcome, reason] = decision;
      const status = await ports.finish(outcome, reason);
      // O banco devolve o estado já gravado quando o evento foi encerrado antes
      // (com o mesmo token: a varredura de `max_attempts` da 0014 depois de o
      // prazo vencer). Este encerramento não foi aplicado.
      if (status !== (outcome === "retry" ? "received" : outcome) && !(outcome === "retry" && status === "failed")) {
        return done("claim_lost", "already_closed", status);
      }
      // `retry` na 10ª tentativa: o banco encerra `failed` (max_attempts).
      const effective: ProcessorOutcome = outcome === "retry" && status === "failed" ? "failed" : outcome;
      return done(effective, outcome === "retry" && status === "failed" ? "max_attempts" : reason, status);
    } catch (error) {
      pending.firstSqlState ??= processorSqlStateOf(error);
      if (classifyProcessorError(error).kind === "claim_lost") return done("claim_lost", null, null);
      // Encerramento não gravado: o prazo da reivindicação vence e o evento volta
      // à fila; reprocessar é idempotente.
      return done("finish_failed", classifyProcessorError(error).kind === "transient" ? "infrastructure_error" : "finish_rejected", null);
    }
  }
}

function addRunCounts(counts: ProcessorCounts, run: ExecutorRunResult): void {
  if (run.action !== "none") {
    counts.sent += run.sent;
    counts.failedDeliveries += run.failedDeliveries;
    counts.blockedDeliveries += run.blockedDeliveries;
  }
  counts.uncertainDeliveries += run.uncertainDeliveries ?? 0;
  counts.suppressedReplies += run.suppressedReplies ?? 0;
  if (run.recovered) {
    counts.recoveredAttempted += run.recovered.attempted;
    counts.recoveredSent += run.recovered.sent;
    counts.failedDeliveries += run.recovered.failedDeliveries;
    counts.blockedDeliveries += run.recovered.blockedDeliveries;
    counts.uncertainDeliveries += run.recovered.uncertainDeliveries;
  }
}
