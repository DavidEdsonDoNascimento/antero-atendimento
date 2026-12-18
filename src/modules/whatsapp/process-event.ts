import "server-only";

import { withWorkerConversationLock } from "@/lib/db";
import type { WhatsappProvider } from "@/lib/types/database";
import type { Plan, PreparedStep } from "@/modules/automations/executor";
import { runWorkerAutomation } from "@/modules/automations/worker-runner";
import type { MessagingProvider } from "@/modules/messaging/provider";

// Extensão .ts explícita nas importações de VALOR (ver nota em cursor.ts).
import { processClaimedEvent, type EventProcessingResult } from "./event-processor.ts";
import { logProcessorEvent } from "./processor-log.ts";
import {
  claimWebhookEvents,
  deferWebhookEvent,
  finishWebhookEvent,
  ingestWebhookMessage,
  type ClaimedWebhookEvent,
} from "./sql-commands.ts";

/**
 * Processador de eventos do WhatsApp (E2B-2c), ligado às portas reais, como
 * `antero_worker`:
 *
 *   - fila (0014): `webhook_claim_events`, `webhook_finish_event`;
 *   - adiamento sem tentativa (0017): `webhook_defer_event` (D5);
 *   - ingestão (0015): `webhook_ingest_message`, uma mensagem por chamada;
 *   - automação (0016/0017): `runWorkerAutomation`, sob a trava consultiva da
 *     conversa (`withWorkerConversationLock`), todas as chamadas da conversa na
 *     conexão da trava.
 *
 * Só processa o que já foi reivindicado: quem decide QUANDO reivindicar e
 * processar (gatilho `after()`, varredura, encerramento) é a E2B-2d. Nada aqui
 * roda sozinho. Uso:
 *
 *   for (const event of await claimWebhookEvents({ limit, leaseSeconds })) {
 *     await processWebhookEvent(event);   // um por vez ou em paralelo
 *   }
 *
 * Organização, canal e conversa nunca vêm daqui: as portas os leem do evento
 * persistido e conferem a reivindicação (token + prazo) em cada chamada.
 */

export { claimWebhookEvents, type ClaimedWebhookEvent };
export type { EventProcessingResult };

export type ProcessWebhookEventOptions = {
  /** Provedor de envio (testes). Em produção, até a E2C-1, `cloud_api` não tem provedor (D5). */
  providerFor?: (provider: WhatsappProvider) => MessagingProvider;
  /** Motor (testes). */
  engine?: (prepared: PreparedStep) => Plan;
  /** Espera pela trava da conversa antes de devolver o evento (`conversation_busy`). Padrão 5 s. */
  lockWaitMs?: number;
  maxAutomationPasses?: number;
};

export async function processWebhookEvent(event: ClaimedWebhookEvent, options: ProcessWebhookEventOptions = {}): Promise<EventProcessingResult> {
  const context = { eventId: event.event_id, claimToken: event.claim_token };
  return processClaimedEvent(
    { eventId: event.event_id, field: event.field, payload: event.payload, attempts: event.attempts },
    {
      ingest: (wamid) => ingestWebhookMessage({ ...context, wamid }),
      automate: (conversationId, messageId) =>
        withWorkerConversationLock(
          conversationId,
          (query) => runWorkerAutomation(context, messageId, { providerFor: options.providerFor, engine: options.engine, query }),
          { waitMs: options.lockWaitMs },
        ),
      finish: (outcome, reason) => finishWebhookEvent({ ...context, outcome, reason }),
      defer: () => deferWebhookEvent(context),
    },
    { maxAutomationPasses: options.maxAutomationPasses, log: logProcessorEvent },
  );
}
