import "server-only";

import { AccessDeniedError, sqlStateOf, withUserTransaction, type DbTransaction } from "@/lib/db";
import { isSimulatorEnabled } from "@/lib/dev-environment";
import type { WhatsappProvider } from "@/lib/types/database";
import { providerFor, type MessagingProvider } from "@/modules/messaging/provider";

// Extensão .ts explícita nas importações de VALOR (ver nota em cursor.ts).
import {
  outputsOf,
  runAutomation,
  type AutomationPort,
  type AutomationRunResult,
  type CommittedReply,
  type Plan,
  type PreparedStep,
} from "./executor.ts";

/**
 * Executa a automação na conversa de uma mensagem recebida, pela porta de
 * desenvolvimento (`dev_automation_*`, 0010). Cada passo:
 *
 *   transação: prepare (o banco trava a conversa e escolhe a entrada: a
 *              mensagem PENDENTE mais antiga) → motor (puro) → commit (sessão,
 *              execução e respostas `pending`)
 *   fora dela: para cada resposta, o banco confirma que ainda pode sair
 *              (organização, módulo, canal, atendente) → provedor → resultado
 *
 * Os passos se repetem enquanto houver mensagem pendente na conversa: quem
 * obtém a trava processa a fila em ordem de chegada, inclusive mensagens cujo
 * executor ainda não rodou. Assim duas mensagens seguidas nunca trocam de lugar
 * nem ficam para trás; o executor delas encontra a fila vazia (`already_processed`).
 *
 * Quem decide é o banco, na transação. Um erro no motor ou no commit vira
 * sessão `failed`, sem mensagens, com a conversa devolvida à equipe.
 *
 * Identidade: o `userId` é quem disparou a simulação (owner/admin do canal),
 * conferido pela porta do banco. Nada é gravado em nome dele: as respostas são
 * `bot` e os eventos ficam sem usuário. A execução de produção (worker, E2B-2b)
 * tem porta própria (`worker-runner.ts`); as duas usam o mesmo executor
 * (`executor.ts`), o mesmo motor e as mesmas funções internas do banco.
 */

export type { AutomationRunResult };

export class AutomationUnavailableError extends Error {
  constructor(message = "Automação simulada indisponível neste ambiente.") {
    super(message);
    this.name = "AutomationUnavailableError";
  }
}

function translate(error: unknown): unknown {
  const sqlState = sqlStateOf(error);
  if (sqlState === "42501" || sqlState === "28000") return new AccessDeniedError();
  if (sqlState === "AU009") return new AutomationUnavailableError("A automação simulada só atende canais de desenvolvimento.");
  return error;
}

async function prepare(tx: DbTransaction, messageId: string): Promise<PreparedStep> {
  const { rows } = await tx.query<PreparedStep>(
    `SELECT action, reason, session_id, session_revision, flow_version_id, definition, state,
            message_content, attendance_enabled, input_message_id
     FROM public.dev_automation_prepare($1::uuid)`,
    [messageId],
  );
  return rows[0];
}

async function commit(tx: DbTransaction, prepared: PreparedStep, result: Plan): Promise<CommittedReply[]> {
  const { rows } = await tx.query<CommittedReply>(
    `SELECT message_id, message_type, payload, whatsapp_account_id, provider, external_account_id, recipient_phone_number
     FROM public.dev_automation_commit($1::uuid, $2::uuid, $3::integer, $4::uuid,
       $5::public.automation_session_status, $6::text, $7::jsonb, $8::text, $9::jsonb)`,
    [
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
  );
  return rows;
}

/** Porta do simulador: tudo numa transação do usuário que disparou a simulação. */
function devPort(context: { userId: string }): AutomationPort {
  const endsOnAccessLoss = (error: unknown) => translate(error) instanceof AccessDeniedError;
  return {
    channelProvider: "development",
    step: (work) =>
      withUserTransaction(context.userId, (tx) =>
        work({ prepare: (messageId) => prepare(tx, messageId), commit: (prepared, result) => commit(tx, prepared, result) }),
      ),
    beginDelivery: (replyId) =>
      withUserTransaction(context.userId, async (tx) => {
        const { rows } = await tx.query<{ allowed: boolean }>(
          "SELECT public.dev_automation_begin_delivery($1::uuid) AS allowed",
          [replyId],
        );
        return rows[0].allowed;
      }),
    recordDelivery: async (replyId, outcome) => {
      await withUserTransaction(context.userId, (tx) =>
        tx.query("SELECT public.dev_automation_record_delivery($1::uuid, $2::public.message_delivery_status, $3::text)", [
          replyId,
          outcome.status,
          outcome.status === "sent" ? outcome.externalMessageId : null,
        ]),
      );
    },
    classifyStepError: (error) => {
      const translated = translate(error);
      if (translated !== error) return { kind: "throw", error: translated };
      const sqlState = sqlStateOf(error);
      if (sqlState === "AU006" || sqlState === "AU005") return { kind: "conflict" };
      return { kind: "record_failure" };
    },
    endsRun: (error) => error instanceof AccessDeniedError,
    endsDelivery: endsOnAccessLoss,
  };
}

export async function runDevAutomation(
  context: { userId: string },
  messageId: string,
  options: { providerFor?: (provider: WhatsappProvider) => MessagingProvider; engine?: (prepared: PreparedStep) => Plan } = {},
): Promise<AutomationRunResult> {
  if (!isSimulatorEnabled()) throw new AutomationUnavailableError();
  return runAutomation(devPort(context), messageId, {
    providerFor: options.providerFor ?? providerFor,
    engine: options.engine,
  });
}
