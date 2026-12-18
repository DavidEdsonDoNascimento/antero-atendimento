// Log técnico do processador de eventos do WhatsApp (E2B-2c). Uma linha JSON por
// evento processado, no stdout do servidor. Mesmo princípio de `webhook-log.ts`:
// só listas fechadas, ids técnicos (o evento), contagens inteiras e SQLSTATE no
// formato de 5 caracteres. Nunca wamid, telefone, nome, conteúdo, payload,
// token da reivindicação ou mensagem de erro do banco.
// Sem `server-only` de propósito: puro, para `node --test`.

export type ProcessorOutcome = "processed" | "rejected" | "failed" | "retry" | "deferred" | "claim_lost" | "finish_failed";

export const PROCESSOR_COUNT_KEYS = [
  "messages",
  "created",
  "duplicate",
  "held",
  "ignored",
  "rejected",
  "invalidMessages",
  "repeatedMessages",
  "statuses",
  "errors",
  "automationRuns",
  "providerUnavailable",
  "conversationBusy",
  "transientErrors",
  "permanentErrors",
  "sent",
  "failedDeliveries",
  "blockedDeliveries",
  "uncertainDeliveries",
  "suppressedReplies",
  "recoveredAttempted",
  "recoveredSent",
  "heldReplies",
] as const;

export type ProcessorCounts = Record<(typeof PROCESSOR_COUNT_KEYS)[number], number>;

export type ProcessorLogInput = {
  /** `webhook_events.id` (bigint, como texto). */
  eventId: string;
  attempts?: number;
  outcome: ProcessorOutcome;
  /** Motivo em código (o mesmo gravado no evento). */
  reason?: string | null;
  /** Estado do evento depois do encerramento. */
  status?: string | null;
  counts: ProcessorCounts;
  sqlState?: unknown;
  durationMs?: number;
};

const SQLSTATE = /^[0-9A-Z]{5}$/;
const CODE = /^[a-z0-9_]{1,60}$/;
const EVENT_ID = /^[0-9]{1,20}$/;
const STATUSES = new Set(["received", "processed", "rejected", "failed"]);
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined);

export function emptyCounts(): ProcessorCounts {
  return Object.fromEntries(PROCESSOR_COUNT_KEYS.map((key) => [key, 0])) as ProcessorCounts;
}

/** A linha de log (objeto), já filtrada. */
export function processorLogEntry(input: ProcessorLogInput, now: Date = new Date()) {
  const entry: Record<string, string | number> = {
    type: "whatsapp_processor",
    event: `event.${input.outcome}`,
    at: now.toISOString(),
  };
  if (EVENT_ID.test(input.eventId)) entry.eventId = input.eventId;
  const attempts = count(input.attempts);
  if (attempts !== undefined) entry.attempts = attempts;
  if (typeof input.reason === "string" && CODE.test(input.reason)) entry.reason = input.reason;
  if (typeof input.status === "string" && STATUSES.has(input.status)) entry.status = input.status;
  for (const key of PROCESSOR_COUNT_KEYS) {
    const value = count(input.counts[key]);
    if (value) entry[key] = value;
  }
  if (typeof input.sqlState === "string" && SQLSTATE.test(input.sqlState)) entry.sqlState = input.sqlState;
  const duration = count(input.durationMs);
  if (duration !== undefined) entry.durationMs = duration;
  return entry;
}

/** Registra no log do servidor. */
export function logProcessorEvent(input: ProcessorLogInput): void {
  const line = JSON.stringify(processorLogEntry(input));
  if (input.outcome === "processed" || input.outcome === "deferred") console.info(line);
  else if (input.outcome === "rejected" || input.outcome === "retry" || input.outcome === "claim_lost") console.warn(line);
  else console.error(line);
}
