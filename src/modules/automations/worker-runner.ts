import "server-only";

import { sqlStateOf, workerQuery, type WorkerQuery } from "@/lib/db";
import type { WhatsappProvider } from "@/lib/types/database";
import { providerFor, type MessagingProvider } from "@/modules/messaging/provider";

// Extensão .ts explícita nas importações de VALOR (ver nota em cursor.ts).
import {
  outputsOf,
  runAutomation,
  type AutomationPort,
  type CommittedReply,
  type ExecutorRunResult,
  type Plan,
  type PreparedStep,
} from "./executor.ts";

/**
 * Executa a automação de uma mensagem recebida pela Cloud API, pela porta do
 * worker (`worker_automation_*`, 0016), como `antero_worker`. Mesmo executor,
 * motor e funções internas do simulador; muda a porta:
 *
 *   - cada chamada é uma função (autocommit, regra do pool do worker). O
 *     prepare trava a conversa só durante a chamada; o commit refaz no banco a
 *     decisão inteira (entrada, sessão, revisão, versão e horário) e recusa o
 *     que mudou (AU005/AU006). Nada fica pela metade;
 *   - tudo exige o evento reivindicado (`eventId` + `claimToken`): organização,
 *     canal e conversa saem do banco, nunca daqui. O resultado do envio é
 *     gravado mesmo que o prazo vença no meio;
 *   - D5: sem provedor para `cloud_api` (até a E2C-1), um passo que precisa
 *     enviar não é gravado: a mensagem continua pendente, a sessão não avança
 *     e nada é dado como enviado. Passos sem envio (mensagem atrasada,
 *     fluxo pausado, módulo desligado, falha do motor) seguem normalmente, e o
 *     encaminhamento para a equipe é gravado sem o aviso ao cliente;
 *   - recuperação: respostas de uma execução anterior que ficaram `pending`
 *     sem nunca passar pela trava de envio (queda entre o commit e o envio)
 *     voltam no prepare e saem antes de qualquer passo novo;
 *   - provedor que LANÇA (resultado incerto): a resposta fica `pending` e
 *     liberada (`delivery_attempted_at`) e nunca é reenviada.
 *
 * Quem chama: o processador de eventos (E2B-2c, `whatsapp/event-processor.ts`),
 * uma mensagem por vez, sob a trava da conversa, depois de
 * `ingestWebhookMessage` devolver `created` ou `duplicate` (a reentrega também
 * aciona: a execução tem idempotência própria, `already_processed`).
 */

export type WorkerAutomationContext = {
  /** `webhook_events.id` reivindicado (bigint, como texto). */
  eventId: string;
  claimToken: string;
};

export type WorkerAutomationRunResult = ExecutorRunResult;

/**
 * Erros do contrato da porta: não adianta repetir com os mesmos parâmetros, exceto
 * `claim_lost` (reivindicar de novo). Qualquer outro erro (banco indisponível,
 * tempo esgotado) é relançado como veio: nada foi gravado pela metade e o
 * processador pode tentar de novo.
 */
export type WorkerAutomationErrorCode =
  | "claim_lost"
  | "not_in_event"
  | "unsupported_field"
  | "provider_not_allowed"
  | "not_found"
  | "invalid_input"
  | "access_denied"
  | "delivery_not_started";

const CODES: Record<string, WorkerAutomationErrorCode> = {
  WH001: "claim_lost",
  WH002: "not_in_event",
  WH003: "unsupported_field",
  AU014: "provider_not_allowed",
  AU015: "delivery_not_started",
  P0002: "not_found",
  "22023": "invalid_input",
  "42501": "access_denied",
};

export class WorkerAutomationError extends Error {
  readonly code: WorkerAutomationErrorCode;
  constructor(code: WorkerAutomationErrorCode, options?: { cause?: unknown }) {
    super(`Automação pelo worker recusada: ${code}.`, options);
    this.name = "WorkerAutomationError";
    this.code = code;
  }
}

function translate(error: unknown): unknown {
  const code = CODES[sqlStateOf(error) ?? ""];
  return code ? new WorkerAutomationError(code, { cause: error }) : error;
}

const isClaimLost = (error: unknown) => error instanceof WorkerAutomationError && error.code === "claim_lost";

type WorkerPrepared = PreparedStep & { input_provider_message_type: string | null; input_timing: string | null };

function workerPort(context: WorkerAutomationContext, query: WorkerQuery): AutomationPort {
  const call = async <R extends object>(text: string, values: unknown[]): Promise<R[]> => {
    try {
      return (await query<R & Record<string, unknown>>(text, values)).rows;
    } catch (error) {
      throw translate(error);
    }
  };
  return {
    channelProvider: "cloud_api",
    step: (work) =>
      work({
        prepare: async (messageId) =>
          (
            await call<WorkerPrepared>(
              `SELECT action, reason, session_id, session_revision, flow_version_id, definition, state,
                      message_content, attendance_enabled, input_message_id, input_kind, input_reply_id,
                      input_provider_message_type, input_timing, pending_replies
               FROM public.worker_automation_prepare($1::bigint, $2::uuid, $3::uuid)`,
              [context.eventId, context.claimToken, messageId],
            )
          )[0],
        commit: (prepared: PreparedStep, result: Plan) =>
          call<CommittedReply>(
            `SELECT message_id, message_type, payload, whatsapp_account_id, provider, external_account_id, recipient_phone_number
             FROM public.worker_automation_commit($1::bigint, $2::uuid, $3::uuid, $4::uuid, $5::integer, $6::uuid,
               $7::public.automation_session_status, $8::text, $9::jsonb, $10::text, $11::jsonb)`,
            [
              context.eventId,
              context.claimToken,
              prepared.input_message_id,
              prepared.session_id,
              prepared.session_revision,
              prepared.flow_version_id,
              result.status,
              result.stepId,
              JSON.stringify(result.state),
              result.reason,
              JSON.stringify(outputsOf(result)),
            ],
          ),
      }),
    beginDelivery: async (replyId) =>
      (
        await call<{ allowed: boolean }>(
          "SELECT allowed FROM public.worker_automation_begin_delivery($1::bigint, $2::uuid, $3::uuid) AS allowed",
          [context.eventId, context.claimToken, replyId],
        )
      )[0].allowed,
    recordDelivery: async (replyId, outcome) => {
      await call(
        "SELECT status FROM public.worker_automation_record_delivery($1::uuid, $2::public.message_delivery_status, $3::text) AS status",
        [replyId, outcome.status, outcome.status === "sent" ? outcome.externalMessageId : null],
      );
    },
    classifyStepError: (error) => {
      const sqlState = sqlStateOf(error);
      // Outra execução venceu, a decisão mudou entre o prepare e o commit
      // (inclusive o módulo Atendimento desligado no meio: AU008), ou a entrada
      // ficou fora da tolerância de horário: nada gravado, relê depois.
      if (sqlState === "AU005" || sqlState === "AU006" || sqlState === "AU008") return { kind: "conflict" };
      // Resultado do motor malformado: a sessão vira falha, como no simulador.
      if (sqlState === "AU007") return { kind: "record_failure" };
      // Contrato (reivindicação, escopo, canal) ou infraestrutura: sobe.
      return { kind: "throw", error };
    },
    endsRun: isClaimLost,
    endsDelivery: isClaimLost,
  };
}

/**
 * Automação de uma mensagem do evento reivindicado. `providerFor` e `engine`
 * existem para os testes (provedor controlado, motor que falha); em produção,
 * até a E2C-1, `providerFor("cloud_api")` lança `ProviderUnavailableError` e
 * nenhum passo que envie é gravado (D5).
 */
export async function runWorkerAutomation(
  context: WorkerAutomationContext,
  messageId: string,
  options: {
    providerFor?: (provider: WhatsappProvider) => MessagingProvider;
    engine?: (prepared: PreparedStep) => Plan;
    /**
     * Conexão para as chamadas (padrão: o pool do worker). O processador (E2B-2c)
     * passa a da trava da conversa (`withWorkerConversationLock`).
     */
    query?: WorkerQuery;
  } = {},
): Promise<WorkerAutomationRunResult> {
  return runAutomation(workerPort(context, options.query ?? workerQuery), messageId, {
    providerFor: options.providerFor ?? providerFor,
    engine: options.engine,
    requireProvider: true,
    onProviderThrow: "uncertain",
    log: (message, error) =>
      // Só o código: nada de conteúdo, telefone ou payload no log do worker.
      console.error(message, { sqlState: sqlStateOf(error) ?? null, name: error instanceof Error ? error.name : typeof error }),
  });
}
