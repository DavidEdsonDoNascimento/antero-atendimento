import type { MessageType, WhatsappProvider } from "../../lib/types/database";
// Extensão .ts explícita nas importações de VALOR (ver nota em
// modules/conversations/cursor.ts).
import { ProviderUnavailableError, type MessagingProvider } from "../messaging/provider.ts";
import { toMessageRecord, type OutboundAction } from "./actions.ts";
import { parseFlowDefinition } from "./definition.ts";
import { advance, isSessionState, startSession, type EngineInput, type EngineResult, type SessionState } from "./engine.ts";

// Orquestração do executor de automações, sem I/O próprio (sem `server-only`,
// testável com `node --test`). O acesso ao banco vem de uma PORTA:
//   - simulador (`runner.ts`): `dev_automation_*` numa transação do usuário;
//   - worker (`worker-runner.ts`): `worker_automation_*` como antero_worker.
// As duas usam as mesmas funções internas do banco (0010) e o mesmo motor; a
// diferença é quem chama, como a transação é feita e o que fazer com cada erro.

/**
 * Teto de passos por chamada: mensagens pendentes processadas e lotes de
 * respostas recuperadas (até 60 por lote). Rajadas maiores seguem na próxima
 * chamada (`incomplete`).
 */
export const MAX_INPUTS_PER_RUN = 20;

/** Linha do prepare (`dev_automation_prepare` ou `worker_automation_prepare`). */
export type PreparedStep = {
  action: "none" | "start" | "advance";
  reason: string | null;
  session_id: string | null;
  session_revision: number | null;
  flow_version_id: string | null;
  definition: unknown;
  state: unknown;
  message_content: string | null;
  attendance_enabled: boolean | null;
  /** A mensagem que este passo processa (a pendente mais antiga da conversa). */
  input_message_id: string | null;
  /** Só na porta do worker: como o motor deve ler a entrada. Ausente = texto (simulador). */
  input_kind?: "text" | "selection" | "unsupported" | null;
  /** Id da opção escolhida numa lista/botão (`selection`). */
  input_reply_id?: string | null;
  /**
   * Só na porta do worker: respostas desta conversa já gravadas, `pending` e
   * nunca liberadas (queda entre o commit e a trava de envio). Entregues antes
   * de qualquer passo novo.
   */
  pending_replies?: CommittedReply[] | null;
};

/** Resposta gravada pelo commit, `pending`, na ordem de envio. */
export type CommittedReply = {
  message_id: string;
  message_type: MessageType;
  payload: OutboundAction;
  whatsapp_account_id: string;
  provider: WhatsappProvider;
  external_account_id: string | null;
  recipient_phone_number: string;
};

export type Plan = {
  status: EngineResult["status"];
  stepId: string | null;
  state: SessionState | Record<string, never>;
  reason: string | null;
  outputs: OutboundAction[];
};

export type DeliveryOutcome = { status: "sent"; externalMessageId: string } | { status: "failed" };

/** prepare e commit, ligados à forma de transação da porta. */
export type StepOperations = {
  prepare(messageId: string): Promise<PreparedStep>;
  commit(prepared: PreparedStep, plan: Plan): Promise<CommittedReply[]>;
};

/** O que fazer com um erro de um passo. */
export type StepErrorDecision =
  /** Outra execução venceu a corrida (AU005/AU006): nada gravado, a próxima mensagem relê a fila. */
  | { kind: "conflict" }
  /** Erro do motor ou do resultado: grava a sessão como falha, sem respostas. */
  | { kind: "record_failure" }
  /** Interrompe a execução com este erro (acesso, reivindicação, banco indisponível…). */
  | { kind: "throw"; error: unknown };

export interface AutomationPort {
  /** Provedor dos canais que a porta atende. */
  readonly channelProvider: WhatsappProvider;
  /**
   * Executa prepare → motor → commit. Simulador: uma transação. Worker: uma
   * chamada por função (autocommit); o commit refaz a decisão no banco.
   */
  step<T>(work: (operations: StepOperations) => Promise<T>): Promise<T>;
  /** Trava de envio: a resposta ainda pode sair? `false` = não sai. */
  beginDelivery(replyId: string): Promise<boolean>;
  recordDelivery(replyId: string, outcome: DeliveryOutcome): Promise<void>;
  classifyStepError(error: unknown): StepErrorDecision;
  /** Erro já traduzido, depois do primeiro passo, que encerra a execução devolvendo o que já foi feito. */
  endsRun(error: unknown): boolean;
  /** Erro na trava ou no resultado do envio que impede todo o resto de sair. */
  endsDelivery(error: unknown): boolean;
}

export type AutomationRunOptions = {
  providerFor: (provider: WhatsappProvider) => MessagingProvider;
  engine?: (prepared: PreparedStep) => Plan;
  /**
   * D5 (canal cloud_api): sem provedor disponível, um passo que precise enviar
   * NÃO é gravado — a mensagem continua pendente e nada é consumido. Exceção:
   * o encaminhamento para a equipe (`handed_off`) não depende do aviso ao
   * cliente; é gravado sem as respostas (nenhuma mensagem fictícia). O
   * simulador sempre tem provedor e não usa isto.
   */
  requireProvider?: boolean;
  /**
   * O que fazer quando o provedor LANÇA (resultado incerto: a mensagem pode ter
   * saído). `failed` (simulador, como na E3A) ou `uncertain` (worker: a
   * resposta fica `pending` e liberada, e nunca é reenviada; a conciliação é da E2C-1).
   */
  onProviderThrow?: "failed" | "uncertain";
  log?: (message: string, error: unknown) => void;
};

export type AutomationRunResult =
  | { action: "none"; reason: string }
  | {
      /** Ação do primeiro passo. */
      action: "start" | "advance";
      /** Situação da sessão depois do último passo. */
      status: EngineResult["status"];
      reason: string | null;
      /** Mensagens do cliente processadas nesta chamada (mais de uma numa rajada). */
      processed: number;
      /** Respostas enviadas pelo provedor. */
      sent: number;
      /** Respostas que o provedor recusou (ficam `failed` no histórico). */
      failedDeliveries: number;
      /** Respostas que não saíram porque a organização, o módulo, o canal ou um atendente impediu. */
      blockedDeliveries: number;
      /** O que a automação respondeu, na ordem (para o simulador mostrar ao "cliente"). */
      replies: OutboundAction[];
    };

type DeliveryTotals = { sent: number; failedDeliveries: number; blockedDeliveries: number; uncertainDeliveries: number };

/**
 * Resultado do executor. Só o worker preenche os campos opcionais:
 * `uncertainDeliveries` (o provedor lançou: pode ter saído, nunca reenviada),
 * `suppressedReplies` (D5: avisos de encaminhamento não gravados por falta de
 * provedor) e `recovered` (respostas pendentes de uma execução anterior,
 * entregues nesta chamada).
 */
export type ExecutorRunResult = AutomationRunResult & {
  uncertainDeliveries?: number;
  suppressedReplies?: number;
  recovered?: DeliveryTotals & { attempted: number };
  /**
   * A chamada parou no teto de passos (`MAX_INPUTS_PER_RUN`) e ainda pode haver
   * trabalho na conversa (mensagens pendentes ou respostas a recuperar). Quem
   * chama repete depois; nada ficou pela metade.
   */
  incomplete?: true;
  /**
   * A chamada foi cortada no meio por perda de acesso (`endsRun`/`endsDelivery`:
   * no worker, a reivindicação do evento venceu ou foi tomada). O que já foi
   * feito vale; o que não saiu continua `pending` e nunca liberado (volta pela
   * recuperação). Quem chama NÃO deve encerrar o evento com este token.
   */
  interrupted?: true;
  /**
   * Respostas de uma execução anterior que continuam pendentes porque não havia
   * provedor para recuperá-las (D5): o maior número que um prepare devolveu. O que
   * depende delas precisa do provedor; quem chama não deve dar o trabalho como
   * concluído.
   */
  heldReplies?: number;
};

/** Entrada do motor a partir do prepare: id da opção para lista/botão; mídia nunca é texto. */
export function engineInputOf(prepared: PreparedStep): EngineInput {
  switch (prepared.input_kind) {
    case "selection":
      return prepared.input_reply_id ? { type: "selection", optionId: prepared.input_reply_id } : { type: "unsupported" };
    case "unsupported":
      return { type: "unsupported" };
    default:
      return { type: "text", text: prepared.message_content ?? "" };
  }
}

/** Resultado do motor, ou falha segura se a definição/estado gravados não forem válidos. */
export function plan(prepared: PreparedStep): Plan {
  const failed = (reason: string, state: Plan["state"] = {}): Plan => ({ status: "failed", stepId: null, state, reason, outputs: [] });
  const parsed = parseFlowDefinition(prepared.definition);
  if (!parsed.ok) return failed("invalid_definition");
  const input = engineInputOf(prepared);
  const context = { humanHandoffAvailable: prepared.attendance_enabled === true };
  let result: EngineResult;
  try {
    if (prepared.action === "start") {
      result = startSession(parsed.definition, input, context);
    } else {
      if (!isSessionState(prepared.state)) return failed("invalid_state");
      result = advance(parsed.definition, prepared.state, input, context);
    }
  } catch {
    return failed("engine_error", isSessionState(prepared.state) ? prepared.state : {});
  }
  return {
    status: result.status,
    stepId: result.status === "active" ? result.state.stepId : null,
    state: result.state,
    reason: result.reason,
    outputs: result.status === "failed" ? [] : result.outputs,
  };
}

/** Corpo do commit: as respostas no formato de `automation_commit_internal`. */
export function outputsOf(result: Plan): { message_type: MessageType; content: string; payload: OutboundAction }[] {
  return result.outputs.map((action) => {
    const record = toMessageRecord(action);
    return { message_type: record.messageType, content: record.content, payload: record.payload };
  });
}

type Step =
  | { kind: "none"; reason: string }
  | { kind: "recover"; rows: CommittedReply[] }
  | {
      kind: "done";
      action: "start" | "advance";
      status: EngineResult["status"];
      reason: string | null;
      rows: CommittedReply[];
      suppressed: number;
    };

const defaultLog = (message: string, error: unknown) => console.error(message, error);

async function step(
  port: AutomationPort,
  messageId: string,
  decide: (prepared: PreparedStep) => Plan,
  canSend: boolean,
  log: NonNullable<AutomationRunOptions["log"]>,
  observed: { heldReplies: number },
): Promise<Step> {
  try {
    return await port.step(async ({ prepare, commit }): Promise<Step> => {
      const prepared = await prepare(messageId);
      // Respostas de uma execução anterior que nunca chegaram à trava de envio
      // saem antes de qualquer passo novo (a ordem da conversa se mantém).
      // Sem provedor, ficam pendentes para depois (e quem chama é avisado).
      const pendingReplies = prepared.pending_replies?.length ?? 0;
      if (pendingReplies > 0 && canSend) return { kind: "recover", rows: prepared.pending_replies ?? [] };
      observed.heldReplies = Math.max(observed.heldReplies, pendingReplies);
      if (prepared.action === "none") return { kind: "none", reason: prepared.reason ?? "not_eligible" };
      let result = decide(prepared);
      let suppressed = 0;
      if (!canSend && result.outputs.length > 0) {
        // D5: o passo só é gravado se o que ele planejou enviar puder sair. O
        // encaminhamento para a equipe não depende do aviso: grava-se sem ele.
        if (result.status !== "handed_off") return { kind: "none", reason: "provider_unavailable" };
        suppressed = result.outputs.length;
        result = { ...result, outputs: [] };
      }
      const rows = await commit(prepared, result);
      return { kind: "done", action: prepared.action, status: result.status, reason: result.reason, rows, suppressed };
    });
  } catch (error) {
    const decision = port.classifyStepError(error);
    if (decision.kind === "throw") throw decision.error;
    // Outra execução venceu a corrida pela mesma entrada: o próximo passo relê a fila.
    if (decision.kind === "conflict") return { kind: "none", reason: "not_eligible" };
    log("[automation] execução falhou; gravando a sessão como falha", error);
    return recordFailure(port, messageId, log);
  }
}

/** Segunda tentativa depois de um erro: encerra como falha (sem respostas), se ainda couber. */
async function recordFailure(port: AutomationPort, messageId: string, log: NonNullable<AutomationRunOptions["log"]>): Promise<Step> {
  try {
    return await port.step(async ({ prepare, commit }): Promise<Step> => {
      const prepared = await prepare(messageId);
      if (prepared.action === "none") return { kind: "none", reason: prepared.reason ?? "not_eligible" };
      const state = isSessionState(prepared.state) ? prepared.state : {};
      await commit(prepared, { status: "failed", stepId: null, state, reason: "execution_error", outputs: [] });
      return { kind: "done", action: prepared.action, status: "failed", reason: "execution_error", rows: [], suppressed: 0 };
    });
  } catch (error) {
    // A mensagem continua gravada e sem execução: a próxima mensagem (ou reentrega) tenta de novo.
    log("[automation] não foi possível registrar a falha", error);
    return { kind: "none", reason: "execution_error" };
  }
}

/**
 * Executa a automação na conversa de uma mensagem recebida. Cada passo:
 *
 *   prepare (o banco trava a conversa e escolhe a entrada: a mensagem
 *   PENDENTE mais antiga) → motor (puro) → commit (sessão, execução e
 *   respostas `pending`, conferindo tudo de novo)
 *   depois: para cada resposta, a trava de envio → provedor → resultado
 *
 * Os passos se repetem enquanto houver mensagem pendente na conversa: quem
 * processa a fila o faz em ordem de chegada; o executor das outras mensagens
 * encontra a fila vazia (`already_processed`).
 */
export async function runAutomation(port: AutomationPort, messageId: string, options: AutomationRunOptions): Promise<ExecutorRunResult> {
  const decide = options.engine ?? plan;
  const log = options.log ?? defaultLog;
  let canSend = true;
  if (options.requireProvider) {
    try {
      options.providerFor(port.channelProvider);
    } catch (error) {
      if (!(error instanceof ProviderUnavailableError)) throw error;
      canSend = false;
    }
  }

  let first: Extract<Step, { kind: "done" }> | null = null;
  let last: Extract<Step, { kind: "done" }> | null = null;
  let noneReason = "not_eligible";
  const totals = { processed: 0, sent: 0, failedDeliveries: 0, blockedDeliveries: 0, uncertainDeliveries: 0, replies: [] as OutboundAction[] };
  const recovered = { attempted: 0, sent: 0, failedDeliveries: 0, blockedDeliveries: 0, uncertainDeliveries: 0 };
  let suppressedReplies = 0;

  let interrupted = false;
  const observed = { heldReplies: 0 };
  let index = 0;
  for (; index < MAX_INPUTS_PER_RUN; index += 1) {
    let done: Step;
    try {
      done = await step(port, messageId, decide, canSend, log, observed);
    } catch (error) {
      // Acesso perdido no meio da fila (organização suspensa, reivindicação vencida): para aqui e devolve o que já foi feito.
      if (first && port.endsRun(error)) {
        interrupted = true;
        break;
      }
      throw error;
    }
    if (done.kind === "none") {
      noneReason = done.reason;
      break;
    }
    if (done.kind === "recover") {
      // Cada resposta sai da lista depois de passar pela trava (liberada ou
      // barrada), então a próxima volta não a vê de novo.
      const delivery = await deliver(port, done.rows, options);
      recovered.attempted += done.rows.length;
      recovered.sent += delivery.sent;
      recovered.failedDeliveries += delivery.failedDeliveries;
      recovered.blockedDeliveries += delivery.blockedDeliveries;
      recovered.uncertainDeliveries += delivery.uncertainDeliveries;
      if (delivery.stopped) {
        interrupted = true;
        break;
      }
      continue;
    }
    first ??= done;
    suppressedReplies += done.suppressed;
    last = done;
    totals.processed += 1;
    const delivery = await deliver(port, done.rows, options);
    totals.sent += delivery.sent;
    totals.failedDeliveries += delivery.failedDeliveries;
    totals.blockedDeliveries += delivery.blockedDeliveries;
    totals.uncertainDeliveries += delivery.uncertainDeliveries;
    totals.replies.push(...done.rows.map((row) => row.payload));
    if (delivery.stopped) interrupted = true;
    if (done.status === "failed" || delivery.stopped) break;
  }

  // Saiu pelo teto, não por um `break`: pode sobrar trabalho (conservador: a
  // última volta pode ter esvaziado a fila, e a próxima chamada só confirma).
  const incomplete = index >= MAX_INPUTS_PER_RUN;
  const workerFields = (result: ExecutorRunResult): ExecutorRunResult => {
    if (suppressedReplies > 0) result.suppressedReplies = suppressedReplies;
    if (recovered.attempted > 0) result.recovered = recovered;
    if (incomplete) result.incomplete = true;
    if (interrupted) result.interrupted = true;
    if (observed.heldReplies > 0) result.heldReplies = observed.heldReplies;
    return result;
  };
  if (!first || !last) return workerFields({ action: "none", reason: noneReason });
  const { uncertainDeliveries, ...counts } = totals;
  const result: ExecutorRunResult = { action: first.action, status: last.status, reason: last.reason, ...counts };
  if (options.onProviderThrow === "uncertain") result.uncertainDeliveries = uncertainDeliveries;
  return workerFields(result);
}

/**
 * Envia na ordem gravada. Antes de cada resposta o banco confirma que ela ainda
 * pode sair; se não puder, ela vira `failed` sem ir ao provedor. Acesso perdido
 * (organização suspensa, reivindicação vencida): nada mais sai.
 */
async function deliver(
  port: AutomationPort,
  rows: CommittedReply[],
  options: AutomationRunOptions,
): Promise<DeliveryTotals & { stopped: boolean }> {
  let stopped = false;
  let sent = 0;
  let failedDeliveries = 0;
  let blockedDeliveries = 0;
  let uncertainDeliveries = 0;
  for (const [index, row] of rows.entries()) {
    let allowed: boolean;
    try {
      allowed = await port.beginDelivery(row.message_id);
    } catch (error) {
      if (!port.endsDelivery(error)) throw error;
      blockedDeliveries += rows.length - index;
      stopped = true;
      break;
    }
    if (!allowed) {
      blockedDeliveries += 1;
      continue;
    }

    let outcome: DeliveryOutcome | { status: "uncertain" };
    try {
      const result = await options.providerFor(row.provider).send({
        channel: { id: row.whatsapp_account_id, provider: row.provider, externalAccountId: row.external_account_id },
        to: row.recipient_phone_number,
        action: row.payload,
        idempotencyKey: row.message_id,
      });
      outcome = result.ok ? { status: "sent", externalMessageId: result.externalMessageId } : { status: "failed" };
    } catch {
      outcome = options.onProviderThrow === "uncertain" ? { status: "uncertain" } : { status: "failed" };
    }
    if (outcome.status === "uncertain") {
      // Pode ter saído: fica `pending` e liberada; a trava recusa um segundo envio.
      uncertainDeliveries += 1;
      continue;
    }
    if (outcome.status === "sent") sent += 1;
    else failedDeliveries += 1;
    // Se esta gravação falhar, a resposta fica `pending`: a conciliação é do worker (E2C-1).
    try {
      await port.recordDelivery(row.message_id, outcome);
    } catch (error) {
      if (!port.endsDelivery(error)) throw error;
      blockedDeliveries += rows.length - index - 1;
      stopped = true;
      break;
    }
  }
  return { sent, failedDeliveries, blockedDeliveries, uncertainDeliveries, stopped };
}
