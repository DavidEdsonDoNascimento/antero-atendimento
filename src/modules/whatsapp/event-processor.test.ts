import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExecutorRunResult } from "../automations/executor.ts";
import {
  classifyProcessorError,
  processClaimedEvent,
  type EventProcessorPorts,
  type ProcessorAutomationAttempt,
  type ProcessorEventStatus,
  type ProcessorIngestResult,
} from "./event-processor.ts";
import { processorLogEntry, type ProcessorLogInput } from "./processor-log.ts";

// Processador com portas em memória: decide ingestão, automação e encerramento sem banco.

class SqlError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`erro ${code}`);
    this.code = code;
  }
}
class AutomationError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`automação ${code}`);
    this.name = "WorkerAutomationError";
    this.code = code;
  }
}

const payload = (...ids: string[]) => ({
  field: "messages",
  value: { metadata: { phone_number_id: "123" }, messages: ids.map((id) => ({ id, type: "text", text: { body: "conteúdo sigiloso" } })) },
});
const event = (value: unknown = payload("w1"), attempts = 1) => ({ eventId: "42", field: "messages", payload: value, attempts });

const created = (wamid: string, conversation = "c1"): ProcessorIngestResult => ({
  outcome: "created",
  reason: null,
  conversation_id: conversation,
  message_id: `m-${wamid}`,
});
const startRun = (overrides: { sent?: number; uncertainDeliveries?: number } = {}): ExecutorRunResult => ({
  action: "start",
  status: "active",
  reason: null,
  processed: 1,
  sent: 2,
  failedDeliveries: 0,
  blockedDeliveries: 0,
  replies: [],
  uncertainDeliveries: 0,
  ...overrides,
});

type Fake = {
  ports: EventProcessorPorts;
  ingested: string[];
  automated: string[];
  closed: [string, string | null][];
  logs: ProcessorLogInput[];
};

function fake(options: {
  ingest?: (wamid: string) => ProcessorIngestResult | Error;
  automate?: (conversationId: string, messageId: string, call: number) => ProcessorAutomationAttempt | Error;
  finish?: (outcome: string, reason: string | null) => ProcessorEventStatus | Error;
  defer?: () => ProcessorEventStatus | Error;
} = {}): Fake {
  const ingested: string[] = [];
  const automated: string[] = [];
  const closed: [string, string | null][] = [];
  const logs: ProcessorLogInput[] = [];
  const settle = <T>(value: T | Error): Promise<T> => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
  return {
    ingested,
    automated,
    closed,
    logs,
    ports: {
      ingest: (wamid) => {
        ingested.push(wamid);
        return settle(options.ingest?.(wamid) ?? created(wamid));
      },
      automate: (conversationId, messageId) => {
        automated.push(messageId);
        return settle(options.automate?.(conversationId, messageId, automated.length) ?? { acquired: true, value: startRun() });
      },
      finish: (outcome, reason) => {
        closed.push([outcome, reason]);
        return settle(options.finish?.(outcome, reason) ?? (outcome === "retry" ? "received" : (outcome as ProcessorEventStatus)));
      },
      defer: () => {
        closed.push(["defer", "provider_unavailable"]);
        return settle(options.defer?.() ?? "received");
      },
    },
  };
}

const run = (f: Fake, value: unknown = payload("w1"), extra: { attempts?: number; maxAutomationPasses?: number } = {}) =>
  processClaimedEvent(event(value, extra.attempts), f.ports, { log: (entry) => f.logs.push(entry), maxAutomationPasses: extra.maxAutomationPasses });

test("uma mensagem: ingestão, automação e processed", async () => {
  const f = fake();
  const result = await run(f);
  assert.equal(result.outcome, "processed");
  assert.equal(result.status, "processed");
  assert.deepEqual(f.ingested, ["w1"]);
  assert.deepEqual(f.automated, ["m-w1"]);
  assert.deepEqual(f.closed, [["processed", null]]);
  assert.equal(result.counts.created, 1);
  assert.equal(result.counts.sent, 2);
});

test("várias mensagens, na ordem, cada uma com a sua automação", async () => {
  const f = fake({ ingest: (wamid) => created(wamid, wamid === "w2" ? "c2" : "c1") });
  const result = await run(f, payload("w1", "w2", "w3"));
  assert.deepEqual(f.ingested, ["w1", "w2", "w3"]);
  assert.deepEqual(f.automated, ["m-w1", "m-w2", "m-w3"]);
  assert.equal(result.outcome, "processed");
  assert.equal(result.counts.messages, 3);
});

test("duplicada aciona a automação (recupera queda entre ingestão e automação); retida, ignorada e recusada não", async () => {
  const outcomes: Record<string, ProcessorIngestResult> = {
    dup: { ...created("dup"), outcome: "duplicate" },
    held: { outcome: "held", reason: "identity_conflict", conversation_id: null, message_id: null },
    reaction: { outcome: "ignored", reason: "reaction", conversation_id: null, message_id: null },
    off: { outcome: "rejected", reason: "modules_disabled", conversation_id: null, message_id: null },
  };
  const f = fake({ ingest: (wamid) => outcomes[wamid] });
  const result = await run(f, payload("dup", "held", "reaction", "off"));
  assert.deepEqual(f.automated, ["m-dup"]);
  assert.equal(result.outcome, "processed");
  assert.deepEqual([result.counts.duplicate, result.counts.held, result.counts.ignored, result.counts.rejected], [1, 1, 1, 1]);
});

test("todas recusadas pela situação atual (organização suspensa): rejected com o motivo da ingestão", async () => {
  const f = fake({ ingest: () => ({ outcome: "rejected", reason: "organization_inactive", conversation_id: null, message_id: null }) });
  const result = await run(f, payload("w1", "w2"));
  assert.deepEqual(f.closed, [["rejected", "organization_inactive"]]);
  assert.equal(result.outcome, "rejected");
  assert.deepEqual(f.automated, []);
});

test("sem mensagens: status (E2C-1) e erros da Meta são encerrados com motivo identificável", async () => {
  const statuses = fake();
  await run(statuses, { field: "messages", value: { statuses: [{ id: "x", status: "read" }] } });
  assert.deepEqual(statuses.closed, [["rejected", "statuses_not_supported"]]);
  assert.deepEqual(statuses.ingested, [], "status nunca vira mensagem");

  const empty = fake();
  await run(empty, { field: "messages", value: { errors: [{ code: 1 }] } });
  assert.deepEqual(empty.closed, [["rejected", "no_messages"]]);
});

test("payload inválido e campo não suportado: rejected sem ingerir", async () => {
  const invalid = fake();
  await run(invalid, { field: "messages", value: { messages: "x" } });
  assert.deepEqual(invalid.closed, [["rejected", "invalid_payload"]]);

  const onlyBad = fake();
  await run(onlyBad, { field: "messages", value: { messages: [{ type: "text" }] } });
  assert.deepEqual(onlyBad.closed, [["rejected", "invalid_payload"]]);

  const field = fake();
  const result = await processClaimedEvent({ eventId: "1", field: "account_update", payload: {}, attempts: 1 }, field.ports);
  assert.equal(result.outcome, "rejected");
  assert.deepEqual(field.closed, [["rejected", "unsupported_field"]]);
  assert.deepEqual(field.ingested, []);
});

test("mistura de válida e elemento sem id: a válida é processada, o evento fica failed/invalid_message", async () => {
  const f = fake();
  const result = await run(f, { field: "messages", value: { messages: [{ id: "w1" }, { type: "text" }] } });
  assert.deepEqual(f.ingested, ["w1"]);
  assert.deepEqual(f.closed, [["failed", "invalid_message"]]);
  assert.equal(result.counts.invalidMessages, 1);
});

test("D5: provedor indisponível adia o evento sem gastar tentativa; passou das 24 h, failed", async () => {
  const unavailable = { acquired: true as const, value: { action: "none" as const, reason: "provider_unavailable" } };
  const f = fake({ automate: () => unavailable });
  const result = await run(f);
  assert.equal(result.outcome, "deferred");
  assert.equal(result.status, "received");
  assert.deepEqual(f.closed, [["defer", "provider_unavailable"]]);
  assert.equal(result.counts.providerUnavailable, 1);

  const expired = fake({ automate: () => unavailable, defer: () => "failed" });
  const late = await run(expired);
  assert.deepEqual([late.outcome, late.reason, late.status], ["failed", "provider_unavailable", "failed"]);
});

test("D5 com outra mensagem já atendida: o evento é adiado mesmo assim (a pendente depende dele)", async () => {
  const f = fake({
    ingest: (wamid) => created(wamid, wamid),
    automate: (conversation) =>
      conversation === "w2" ? { acquired: true, value: { action: "none", reason: "provider_unavailable" } } : { acquired: true, value: startRun() },
  });
  const result = await run(f, payload("w1", "w2"));
  assert.equal(result.outcome, "deferred");
});

test("erro transitório (banco fora) para as mensagens e devolve o evento com retry", async () => {
  const f = fake({ ingest: (wamid) => (wamid === "w2" ? new SqlError("57P01") : created(wamid)) });
  const result = await run(f, payload("w1", "w2", "w3"));
  assert.deepEqual(f.ingested, ["w1", "w2"], "parou no erro de infraestrutura");
  assert.deepEqual(f.closed, [["retry", "database_interrupted"]]);
  assert.equal(result.outcome, "retry");
  assert.equal(result.status, "received");
});

test("erro sem SQLSTATE (conexão recusada) é transitório", async () => {
  const f = fake({ ingest: () => new Error("connect ECONNREFUSED") });
  await run(f);
  assert.deepEqual(f.closed, [["retry", "infrastructure_error"]]);
});

test("WH005 (corrida de identidade) repete o evento, mas as outras mensagens seguem", async () => {
  const f = fake({ ingest: (wamid) => (wamid === "w1" ? new SqlError("WH005") : created(wamid)) });
  await run(f, payload("w1", "w2"));
  assert.deepEqual(f.automated, ["m-w2"]);
  assert.deepEqual(f.closed, [["retry", "identity_race"]]);
});

test("esgotamento: retry na 10ª tentativa vira failed/max_attempts", async () => {
  const f = fake({ ingest: () => new SqlError("08006"), finish: (outcome) => (outcome === "retry" ? "failed" : "processed") });
  const result = await run(f, payload("w1"), { attempts: 10 });
  assert.deepEqual([result.outcome, result.reason, result.status], ["failed", "max_attempts", "failed"]);
});

test("erro permanente de uma mensagem: as outras seguem e o evento termina failed com o código", async () => {
  const f = fake({ ingest: (wamid) => (wamid === "w1" ? new SqlError("WH002") : created(wamid)) });
  const result = await run(f, payload("w1", "w2"));
  assert.deepEqual(f.automated, ["m-w2"]);
  assert.deepEqual(f.closed, [["failed", "message_not_in_event"]]);
  assert.equal(result.counts.permanentErrors, 1);
});

test("erro permanente do evento (canal não cloud_api) para tudo", async () => {
  const f = fake({ ingest: () => new SqlError("WH004") });
  await run(f, payload("w1", "w2"));
  assert.deepEqual(f.ingested, ["w1"]);
  assert.deepEqual(f.closed, [["failed", "unsupported_channel"]]);
});

test("reivindicação perdida: na ingestão, na automação ou no encerramento, nada é encerrado com o token antigo", async () => {
  const onIngest = fake({ ingest: () => new SqlError("WH001") });
  assert.equal((await run(onIngest)).outcome, "claim_lost");
  assert.deepEqual(onIngest.closed, []);

  const onAutomation = fake({ automate: () => new AutomationError("claim_lost") });
  assert.equal((await run(onAutomation, payload("w1", "w2"))).outcome, "claim_lost");
  assert.deepEqual(onAutomation.closed, []);
  assert.deepEqual(onAutomation.ingested, ["w1"]);

  const onFinish = fake({ finish: () => new SqlError("WH001") });
  const result = await run(onFinish);
  assert.deepEqual([result.outcome, result.status], ["claim_lost", null]);
});

test("automação interrompida pela perda da reivindicação: não encerra com o token antigo (sobrou trabalho)", async () => {
  const f = fake({ automate: () => ({ acquired: true, value: { ...startRun(), interrupted: true } }) });
  const result = await run(f, payload("w1", "w2"));
  assert.deepEqual([result.outcome, result.status], ["claim_lost", null]);
  assert.deepEqual(f.closed, [], "nem processed, nem retry");
  assert.deepEqual(f.ingested, ["w1"], "para na hora");
});

test("falha ao encerrar: o prazo vence e o evento volta (reprocessar é idempotente)", async () => {
  const f = fake({ finish: () => new Error("Connection terminated") });
  const result = await run(f);
  assert.deepEqual([result.outcome, result.reason, result.status], ["finish_failed", "infrastructure_error", null]);
});

test("conversa ocupada por outra execução: as mensagens dela esperam, as outras seguem, retry", async () => {
  const f = fake({
    ingest: (wamid) => created(wamid, wamid === "w3" ? "c2" : "c1"),
    automate: (conversation) => (conversation === "c1" ? { acquired: false } : { acquired: true, value: startRun() }),
  });
  const result = await run(f, payload("w1", "w2", "w3"));
  assert.deepEqual(f.automated, ["m-w1", "m-w3"], "a 2ª da conversa ocupada nem tenta de novo");
  assert.deepEqual(f.closed, [["retry", "conversation_busy"]]);
  assert.equal(result.counts.conversationBusy, 1);
});

test("falha do motor não registrada (execution_error): retry", async () => {
  const f = fake({ automate: () => ({ acquired: true, value: { action: "none", reason: "execution_error" } }) });
  await run(f);
  assert.deepEqual(f.closed, [["retry", "execution_error"]]);
});

test("backlog: a automação é repetida enquanto incompleta, até o limite; depois retry", async () => {
  const always = fake({ automate: () => ({ acquired: true, value: { ...startRun(), incomplete: true } }) });
  await run(always, payload("w1"), { maxAutomationPasses: 3 });
  assert.equal(always.automated.length, 3);
  assert.deepEqual(always.closed, [["retry", "automation_backlog"]]);

  const drains = fake({
    automate: (_c, _m, call) => ({
      acquired: true,
      value: call < 2 ? { action: "none", reason: "already_processed", recovered: { attempted: 60, sent: 60, failedDeliveries: 0, blockedDeliveries: 0, uncertainDeliveries: 0 }, incomplete: true } : { action: "none", reason: "already_processed" },
    }),
  });
  const result = await run(drains, payload("w1"), { maxAutomationPasses: 3 });
  assert.equal(drains.automated.length, 2);
  assert.deepEqual(drains.closed, [["processed", null]]);
  assert.equal(result.counts.recoveredSent, 60);
});

test("resultado incerto: contado, nunca repetido nem tratado como falha do evento", async () => {
  const f = fake({ automate: () => ({ acquired: true, value: startRun({ sent: 0, uncertainDeliveries: 2 }) }) });
  const result = await run(f);
  assert.equal(result.outcome, "processed");
  assert.equal(result.counts.uncertainDeliveries, 2);
  assert.equal(f.automated.length, 1);
});

test("classificação: contrato é permanente, infraestrutura é transitória", () => {
  assert.deepEqual(classifyProcessorError(new SqlError("WH001")), { kind: "claim_lost" });
  assert.deepEqual(classifyProcessorError(new AutomationError("claim_lost")), { kind: "claim_lost" });
  assert.deepEqual(classifyProcessorError(new SqlError("40P01")), { kind: "transient", code: "database_conflict", stop: true });
  assert.deepEqual(classifyProcessorError(new SqlError("57014")), { kind: "transient", code: "database_interrupted", stop: true });
  assert.deepEqual(classifyProcessorError(new SqlError("55P03")), { kind: "transient", code: "database_lock", stop: true });
  assert.deepEqual(classifyProcessorError(new SqlError("42501")), { kind: "permanent", code: "access_denied", scope: "event" });
  assert.deepEqual(classifyProcessorError(new AutomationError("delivery_not_started")), { kind: "permanent", code: "delivery_not_started", scope: "message" });
  assert.deepEqual(classifyProcessorError(new SqlError("23505")), { kind: "permanent", code: "error_23505", scope: "message" });
  assert.deepEqual(classifyProcessorError(new SqlError("XX000")), { kind: "permanent", code: "error_xx000", scope: "message" });
});

test("log: só códigos, contagens e o id do evento; nunca wamid, conteúdo ou telefone", async () => {
  const f = fake({ ingest: () => new SqlError("WH002") });
  await run(f, payload("wamid.HBgNNTUxMTk5OTk5MDAwMBUCABIYFjNFQjBDMEE3"));
  assert.equal(f.logs.length, 1);
  const line = JSON.stringify(processorLogEntry(f.logs[0]));
  assert.match(line, /"eventId":"42"/);
  assert.match(line, /"sqlState":"WH002"/);
  assert.match(line, /"reason":"message_not_in_event"/);
  for (const secret of ["wamid", "HBgN", "sigiloso", "5511"]) assert.equal(line.includes(secret), false, secret);
  // Entradas fora do formato são descartadas.
  const filtered = processorLogEntry({ eventId: "abc", outcome: "processed", reason: "Texto Livre", counts: f.logs[0].counts, sqlState: "texto" });
  assert.equal("eventId" in filtered || "reason" in filtered || "sqlState" in filtered, false);
});

test("respostas anteriores retidas por falta de provedor: o evento é adiado mesmo sem passo novo (P4)", async () => {
  const held = { acquired: true as const, value: { action: "none" as const, reason: "already_processed", heldReplies: 2 } };
  const f = fake({ automate: () => held });
  const result = await run(f);
  assert.deepEqual([result.outcome, result.reason, result.status], ["deferred", "provider_unavailable", "received"]);
  assert.equal(result.counts.heldReplies, 2);

  // O encaminhamento foi gravado (D5), mas as antigas continuam pendentes: adiado também.
  const handoff = fake({ automate: () => ({ acquired: true, value: { ...startRun({ sent: 0 }), status: "handed_off", heldReplies: 1 } }) });
  assert.equal((await run(handoff)).outcome, "deferred");
});

test("encerramento não aplicado: o banco devolve o estado gravado antes (varredura de max_attempts) e o resultado diz isso", async () => {
  const swept = fake({ finish: () => "failed" });
  const result = await run(swept);
  assert.deepEqual([result.outcome, result.reason, result.status], ["claim_lost", "already_closed", "failed"]);

  // retry na 10ª tentativa continua sendo failed/max_attempts (aplicado por este encerramento).
  const exhausted = fake({ ingest: () => new SqlError("08006"), finish: () => "failed" });
  assert.deepEqual((await run(exhausted, payload("w1"), { attempts: 10 })).reason, "max_attempts");
});

test("erro de programação ou configuração sem SQLSTATE: repete (limitado), mas com motivo próprio", () => {
  assert.deepEqual(classifyProcessorError(new TypeError("x is undefined")), { kind: "transient", code: "unexpected_error", stop: true });
  const config = new Error("sem WORKER_DATABASE_URL");
  config.name = "DatabaseConfigError";
  assert.deepEqual(classifyProcessorError(config), { kind: "transient", code: "unexpected_error", stop: true });
  const cut = new Error("Connection terminated unexpectedly");
  assert.deepEqual(classifyProcessorError(cut), { kind: "transient", code: "infrastructure_error", stop: true });
});

test("evento misto: válida, repetida, retida, sem id, status, falha permanente e transitória; o pior caso decide e as contagens ficam", async () => {
  const value = {
    field: "messages",
    value: {
      metadata: { phone_number_id: "123" },
      messages: [{ id: "ok", type: "text" }, { id: "ok", type: "text" }, { id: "held", type: "text" }, { type: "text" }, { id: "bad", type: "text" }, { id: "race", type: "text" }],
      statuses: [{ id: "out", status: "read" }],
    },
  };
  const f = fake({
    ingest: (wamid) =>
      wamid === "held"
        ? { outcome: "held", reason: "missing_phone", conversation_id: null, message_id: null }
        : wamid === "bad"
          ? new SqlError("WH002")
          : wamid === "race"
            ? new SqlError("WH005")
            : created(wamid),
  });
  const result = await run(f, value);
  assert.deepEqual(f.ingested, ["ok", "held", "bad", "race"], "nenhuma mensagem válida abandonada");
  assert.deepEqual(f.automated, ["m-ok"]);
  assert.deepEqual([result.outcome, result.reason], ["retry", "identity_race"], "transitório antes do permanente");
  assert.deepEqual(
    [result.counts.created, result.counts.held, result.counts.repeatedMessages, result.counts.invalidMessages, result.counts.statuses, result.counts.permanentErrors, result.counts.transientErrors],
    [1, 1, 1, 1, 1, 1, 1],
  );
});
