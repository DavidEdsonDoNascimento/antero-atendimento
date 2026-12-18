/**
 * E2B-2c — processador de eventos do WhatsApp, contra o PostgreSQL de TESTES,
 * pelo pool real do `antero_worker`: notificação (0014) → reivindicação →
 * `processWebhookEvent` (payload → ingestão 0015 → automação 0016/0017 sob a
 * trava da conversa → finish/retry/defer).
 *
 * Nenhuma chamada sai para a Meta: o provedor é um objeto do teste, e sem ele
 * vale o D5 (provedor indisponível). As regras de cada porta estão no pgTAP
 * (150, 160, 170); aqui fica o que exige o processador inteiro, várias conexões
 * e o tempo. Rode com `pnpm db:test:integration whatsapp-processor`.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { closeAppPool } from "../../src/lib/db/pool.ts";
import { closeWorkerPool, withWorkerConversationLock, workerQuery } from "../../src/lib/db/worker-pool.ts";
import { publishFlow, saveFlowDraft, setFlowStatus } from "../../src/modules/automations/sql-commands.ts";
import { runWorkerAutomation } from "../../src/modules/automations/worker-runner.ts";
import { claimConversation } from "../../src/modules/conversations/sql-commands.ts";
import type { MessagingProvider, OutboundActionMessage } from "../../src/modules/messaging/provider.ts";
import { DEMO_FLOW_DEFINITION } from "../../src/modules/simulator/demo-flow.ts";
import { processWebhookEvent, type ClaimedWebhookEvent, type EventProcessingResult } from "../../src/modules/whatsapp/process-event.ts";
import { claimWebhookEvents, ingestWebhookMessage, recordWebhookDelivery } from "../../src/modules/whatsapp/sql-commands.ts";
import { connectFixtureClient, createFixtures, dropFixtures, uniqueMetaId, type Fixtures } from "./harness.ts";

process.env.WORKER_DATABASE_POOL_MAX = "12";

const suffix = randomBytes(5).toString("hex");
let fixture: pg.Client;
let f: Fixtures;
const flows: Record<"a" | "b", string> = { a: "", b: "" };
const channel = {
  a: { id: "", phone: uniqueMetaId(), waba: uniqueMetaId() },
  b: { id: "", phone: uniqueMetaId(), waba: uniqueMetaId() },
};
let sequence = 0;
const wamid = (label: string) => `wamid.${suffix}.${label}.${(sequence += 1)}`;
let phoneSequence = 0;
const newPhone = () => `55118${String(Date.now() % 10_000).padStart(4, "0")}${String((phoneSequence += 1)).padStart(4, "0")}`;
const nowSeconds = () => String(Math.floor(Date.now() / 1000));

type MetaMessage = Record<string, unknown>;
const text = (id: string, from: string | null, body = "Oi", extra: MetaMessage = {}): MetaMessage => {
  const message: MetaMessage = { id, timestamp: nowSeconds(), type: "text", text: { body }, ...extra };
  if (from) message.from = from;
  return message;
};
const valueOf = (key: keyof typeof channel, content: Record<string, unknown>) => ({
  messaging_product: "whatsapp",
  metadata: { display_phone_number: "15550000000", phone_number_id: channel[key].phone },
  ...content,
});
const notification = (entries: { key: keyof typeof channel; values: Record<string, unknown>[] }[]) => ({
  object: "whatsapp_business_account",
  entry: entries.map(({ key, values }) => ({
    id: channel[key].waba,
    changes: values.map((content) => ({ field: "messages", value: valueOf(key, content) })),
  })),
});

/** Grava uma notificação com estas mensagens e devolve o id do evento. */
async function notify(key: keyof typeof channel, messages: MetaMessage[], extra: Record<string, unknown> = {}): Promise<string> {
  const outcome = await recordWebhookDelivery(JSON.stringify(notification([{ key, values: [{ messages, ...extra }] }])));
  assert.equal(outcome.received, 1, JSON.stringify(outcome));
  return eventWith(String(messages[0].id));
}

async function eventWith(id: string): Promise<string> {
  const { rows } = await fixture.query<{ id: string }>(
    `SELECT e.id::text AS id FROM public.webhook_events e
     WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e.payload #> '{value,messages}', '[]')) m WHERE m ->> 'id' = $1)
     ORDER BY e.id DESC LIMIT 1`,
    [id],
  );
  return rows[0].id;
}

/** Reivindica tudo que estiver pendente e devolve o evento pedido. */
const claimed = new Map<string, ClaimedWebhookEvent>();
async function claim(eventId: string): Promise<ClaimedWebhookEvent> {
  for (const event of await claimWebhookEvents({ limit: 100, leaseSeconds: 300 })) claimed.set(event.event_id, event);
  const event = claimed.get(eventId);
  assert.ok(event, `evento ${eventId} não reivindicado`);
  return event;
}
/** Simula o prazo vencido (processo que caiu) e a reivindicação por outra execução. */
async function reclaim(eventId: string): Promise<ClaimedWebhookEvent> {
  const before = claimed.get(eventId)?.claim_token;
  await fixture.query(
    "UPDATE public.webhook_events SET claimed_until = CASE WHEN claimed_until IS NULL THEN NULL ELSE clock_timestamp() - interval '1 second' END, next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [eventId],
  );
  const event = await claim(eventId);
  assert.notEqual(event.claim_token, before, "token novo");
  return event;
}

type EventRow = { status: string; reason: string | null; last_error: string | null; attempts: number; next_in: number; claimed: boolean };
const eventRow = async (eventId: string) =>
  (
    await fixture.query<EventRow>(
      `SELECT status::text, reason, last_error, attempts, extract(epoch FROM next_attempt_at - clock_timestamp())::int AS next_in,
              claimed_until IS NOT NULL AS claimed
       FROM public.webhook_events WHERE id = $1`,
      [eventId],
    )
  ).rows[0];

/** Provedor controlado: registra o que "enviou", com gancho antes de cada envio. */
function controlledProvider(onSend?: (message: OutboundActionMessage, index: number) => Promise<void> | void) {
  const sent: OutboundActionMessage[] = [];
  let index = 0;
  const provider: MessagingProvider = {
    provider: "cloud_api",
    simulated: true,
    sendText: async () => ({ ok: false, reason: "not_used" }),
    send: async (message) => {
      await onSend?.(message, index++);
      sent.push(message);
      return { ok: true, externalMessageId: `wamid.out.${suffix}.${randomBytes(4).toString("hex")}` };
    },
  };
  return { sent, providerFor: () => provider };
}

const row = async <T extends Record<string, unknown>>(sql: string, values: unknown[]) => (await fixture.query<T>(sql, values)).rows[0];
const count = async (sql: string, values: unknown[]) => Number((await row<{ n: string }>(sql, values)).n);
const messageByWamid = (id: string) =>
  row<{ id: string; conversation_id: string }>("SELECT id, conversation_id FROM public.messages WHERE external_message_id = $1 AND direction = 'inbound'", [id]);
const botStatuses = async (conversationId: string) =>
  (
    await fixture.query<{ delivery_status: string; attempted: boolean }>(
      `SELECT delivery_status, delivery_attempted_at IS NOT NULL AS attempted FROM public.messages
       WHERE conversation_id = $1 AND sender_type = 'bot' ORDER BY created_at, id`,
      [conversationId],
    )
  ).rows.map((reply) => `${reply.delivery_status}${reply.attempted ? "+" : ""}`);
const executionsOf = (conversationId: string) =>
  count("SELECT count(*) AS n FROM public.automation_executions e JOIN public.messages m ON m.id = e.message_id WHERE m.conversation_id = $1", [conversationId]);

before(async () => {
  fixture = await connectFixtureClient();
  f = await createFixtures(fixture);
  await fixture.query(
    "INSERT INTO public.organization_modules (organization_id, module, enabled) VALUES ($1, 'automacoes', true), ($2, 'automacoes', true)",
    [f.orgA, f.orgB],
  );
  for (const [key, organizationId] of [["a", f.orgA], ["b", f.orgB]] as const) {
    const { rows } = await fixture.query<{ id: string }>(
      `INSERT INTO public.whatsapp_accounts (organization_id, provider, status, display_name, external_account_id, external_business_account_id)
       VALUES ($1, 'cloud_api', 'connected', $2, $3, $4) RETURNING id`,
      [organizationId, `Processador ${key} ${suffix}`, channel[key].phone, channel[key].waba],
    );
    channel[key].id = rows[0].id;
  }
  for (const [key, userId, organizationId] of [["a", f.users.aOwner, f.orgA], ["b", f.users.bOwner, f.orgB]] as const) {
    const saved = await saveFlowDraft({ userId, organizationId }, { slug: "entrada", name: "Entrada", definition: DEMO_FLOW_DEFINITION, isEntry: true });
    await publishFlow({ userId, organizationId }, saved.flowId);
    flows[key] = saved.flowId;
  }
});

after(async () => {
  try {
    await closeWorkerPool();
    await closeAppPool();
    for (const org of [f.orgA, f.orgB]) {
      await fixture.query("DELETE FROM public.webhook_message_holds WHERE organization_id = $1", [org]);
      await fixture.query("DELETE FROM public.webhook_events WHERE organization_id = $1", [org]);
      await fixture.query("DELETE FROM public.messages WHERE organization_id = $1", [org]);
      await fixture.query("DELETE FROM public.conversations WHERE organization_id = $1", [org]);
      await fixture.query("DELETE FROM public.automation_flows WHERE organization_id = $1", [org]);
    }
    await fixture.query("DELETE FROM public.webhook_events WHERE organization_id IS NULL AND payload::text LIKE $1", [`%${suffix}%`]);
    await dropFixtures(fixture, f);
  } finally {
    await fixture.end();
  }
});

// ---------------------------------------------------------------------------
// Fluxo completo e interpretação do evento
// ---------------------------------------------------------------------------

test("evento com uma mensagem: ingestão, automação, envio controlado e processed", async () => {
  const id = wamid("full");
  const event = await claim(await notify("a", [text(id, newPhone())]));
  const provider = controlledProvider();
  const result = await processWebhookEvent(event, { providerFor: provider.providerFor });
  assert.equal(result.outcome, "processed", JSON.stringify(result));
  assert.equal(result.status, "processed");
  assert.deepEqual([result.counts.created, result.counts.automationRuns, result.counts.sent], [1, 1, 2]);
  assert.deepEqual(provider.sent.map((message) => message.action.type), ["image", "list"], "boas-vindas e menu do fluxo de demonstração");
  const message = await messageByWamid(id);
  assert.deepEqual(await botStatuses(message.conversation_id), ["sent+", "sent+"]);
  const stored = await eventRow(event.event_id);
  assert.deepEqual([stored.status, stored.reason, stored.claimed], ["processed", null, false]);
});

test("várias mensagens no mesmo evento, resposta de lista pelo id e vários entries/changes viram eventos separados", async () => {
  const phone = newPhone();
  const first = wamid("multi-1");
  const second = wamid("multi-2");
  const listReply = {
    id: second,
    from: phone,
    timestamp: nowSeconds(),
    type: "interactive",
    interactive: { type: "list_reply", list_reply: { id: "reservas", title: "Título que o motor não lê" } },
  };
  const event = await claim(await notify("a", [text(first, phone), listReply]));
  const provider = controlledProvider();
  const result = await processWebhookEvent(event, { providerFor: provider.providerFor });
  assert.equal(result.outcome, "processed", JSON.stringify(result));
  assert.equal(result.counts.messages, 2);
  const conversation = (await messageByWamid(first)).conversation_id;
  assert.equal(await executionsOf(conversation), 2, "as duas mensagens processadas, na ordem");
  const steps = await fixture.query<{ step_after: string }>(
    `SELECT e.step_after FROM public.automation_executions e JOIN public.messages m ON m.id = e.message_id
     WHERE m.conversation_id = $1 ORDER BY m.arrival_order`,
    [conversation],
  );
  assert.deepEqual(steps.rows.map((step) => step.step_after), ["menu-principal", "menu-reservas"], "seleção pelo id da opção");

  // Uma notificação com duas WABAs (organizações) e duas alterações na mesma entry.
  const ids = [wamid("entry-a1"), wamid("entry-a2"), wamid("entry-b")];
  const outcome = await recordWebhookDelivery(
    JSON.stringify(
      notification([
        { key: "a", values: [{ messages: [text(ids[0], newPhone())] }, { messages: [text(ids[1], newPhone())] }] },
        { key: "b", values: [{ messages: [text(ids[2], newPhone())] }] },
      ]),
    ),
  );
  assert.equal(outcome.received, 3);
  for (const id of ids) {
    const separate = await claim(await eventWith(id));
    assert.equal((await processWebhookEvent(separate, { providerFor: controlledProvider().providerFor })).outcome, "processed");
  }
  const organizations = await fixture.query<{ organization_id: string }>(
    "SELECT organization_id FROM public.messages WHERE external_message_id = ANY($1) ORDER BY external_message_id",
    [ids],
  );
  assert.deepEqual(
    organizations.rows.map((message) => message.organization_id).sort(),
    [f.orgA, f.orgA, f.orgB].sort(),
    "cada mensagem na organização do seu canal",
  );
});

test("status de entrega não vira mensagem: evento encerrado como statuses_not_supported", async () => {
  const marker = `wamid.out.${suffix}.status`;
  const outcome = await recordWebhookDelivery(
    JSON.stringify(notification([{ key: "a", values: [{ statuses: [{ id: marker, status: "delivered", recipient_id: "5511999990000", timestamp: nowSeconds() }] }] }])),
  );
  assert.equal(outcome.received, 1);
  const { rows } = await fixture.query<{ id: string }>("SELECT id::text AS id FROM public.webhook_events WHERE payload::text LIKE $1", [`%${marker}%`]);
  const event = await claim(rows[0].id);
  const result = await processWebhookEvent(event);
  assert.deepEqual([result.outcome, result.reason, result.counts.statuses], ["rejected", "statuses_not_supported", 1]);
  assert.equal(await count("SELECT count(*) AS n FROM public.messages WHERE external_message_id = $1", [marker]), 0);
  assert.deepEqual([(await eventRow(event.event_id)).status, (await eventRow(event.event_id)).reason], ["rejected", "statuses_not_supported"]);
});

test("retida (sem telefone) e conflito de identidade: não acionam a automação; o evento é processado", async () => {
  const phone = newPhone();
  const noPhone = wamid("held");
  const firstBsuid = wamid("bsuid-1");
  const conflict = wamid("bsuid-2");
  const event = await claim(
    await notify("a", [
      text(noPhone, null, "Oi", { from_user_id: `BR.${suffix}held` }),
      text(firstBsuid, phone, "Oi", { from_user_id: `BR.${suffix}one` }),
    ]),
  );
  const result = await processWebhookEvent(event, { providerFor: controlledProvider().providerFor });
  assert.equal(result.outcome, "processed", JSON.stringify(result));
  assert.deepEqual([result.counts.held, result.counts.created, result.counts.automationRuns], [1, 1, 1]);

  const second = await claim(await notify("a", [text(conflict, phone, "Oi", { from_user_id: `BR.${suffix}two` })]));
  const held = await processWebhookEvent(second, { providerFor: controlledProvider().providerFor });
  assert.deepEqual([held.outcome, held.counts.held, held.counts.automationRuns], ["processed", 1, 0]);
  assert.equal(await count("SELECT count(*) AS n FROM public.messages WHERE external_message_id = $1", [conflict]), 0);
  assert.equal(
    await count("SELECT count(*) AS n FROM public.webhook_message_holds WHERE wamid = ANY($1)", [[noPhone, conflict]]),
    2,
    "as duas retidas, com o motivo",
  );
});

test("referências incompatíveis: payload adulterado pelo chamador não alcança outra organização", async () => {
  const fromB = wamid("iso-b");
  const eventB = await claim(await notify("b", [text(fromB, newPhone())]));
  const eventA = await claim(await notify("a", [text(wamid("iso-a"), newPhone())]));
  // O chamador mente: diz que o evento de A contém a mensagem de B.
  const tampered = { ...eventA, payload: { field: "messages", value: valueOf("b", { messages: [text(fromB, newPhone())] }) } };
  const result = await processWebhookEvent(tampered, { providerFor: controlledProvider().providerFor });
  assert.deepEqual([result.outcome, result.reason], ["failed", "message_not_in_event"]);
  assert.equal(await count("SELECT count(*) AS n FROM public.messages WHERE external_message_id = $1", [fromB]), 0, "nada criado");
  assert.equal(await count("SELECT count(*) AS n FROM public.messages WHERE organization_id = $1 AND external_message_id = $2", [f.orgA, fromB]), 0);
  // O evento de B continua intacto para o processamento dele.
  assert.equal((await processWebhookEvent(eventB, { providerFor: controlledProvider().providerFor })).outcome, "processed");
});

// ---------------------------------------------------------------------------
// D5, retry e recuperação
// ---------------------------------------------------------------------------

test("D5: sem provedor, o evento é adiado sem gastar tentativa; com provedor, a mesma mensagem é atendida uma vez", async () => {
  const id = wamid("d5");
  const event = await claim(await notify("a", [text(id, newPhone())]));
  const deferred = await processWebhookEvent(event);
  assert.deepEqual([deferred.outcome, deferred.reason, deferred.status], ["deferred", "provider_unavailable", "received"]);
  const stored = await eventRow(event.event_id);
  assert.equal(stored.attempts, 0, "tentativa devolvida");
  assert.equal(stored.last_error, "provider_unavailable");
  assert.ok(stored.next_in > 13 * 60 && stored.next_in <= 15 * 60, `volta em ~15 min (${stored.next_in}s)`);
  const message = await messageByWamid(id);
  assert.equal(await executionsOf(message.conversation_id), 0, "nada consumido");
  assert.deepEqual(await botStatuses(message.conversation_id), [], "nenhuma resposta fictícia");

  // Mais uma volta sem provedor: continua sem gastar tentativa.
  const again = await processWebhookEvent(await reclaim(event.event_id));
  assert.equal(again.outcome, "deferred");
  assert.equal((await eventRow(event.event_id)).attempts, 0);

  const provider = controlledProvider();
  const served = await processWebhookEvent(await reclaim(event.event_id), { providerFor: provider.providerFor });
  assert.deepEqual([served.outcome, served.counts.duplicate, served.counts.sent], ["processed", 1, 2]);
  assert.deepEqual(await botStatuses(message.conversation_id), ["sent+", "sent+"]);
});

test("falha entre a ingestão e a automação: a duplicata aciona a automação", async () => {
  const id = wamid("crash-ingest");
  const event = await claim(await notify("a", [text(id, newPhone())]));
  // O processo anterior ingeriu e caiu antes da automação.
  assert.equal((await ingestWebhookMessage({ eventId: event.event_id, claimToken: event.claim_token, wamid: id })).outcome, "created");
  const retried = await reclaim(event.event_id);
  const provider = controlledProvider();
  const result = await processWebhookEvent(retried, { providerFor: provider.providerFor });
  assert.deepEqual([result.outcome, result.counts.duplicate, result.counts.sent], ["processed", 1, 2]);
});

test("evento parcialmente processado e falha antes do encerramento: reprocessar não repete nada", async () => {
  const ids = [wamid("partial-1"), wamid("partial-2")];
  const event = await claim(await notify("a", [text(ids[0], newPhone()), text(ids[1], newPhone())]));
  const provider = controlledProvider();
  // O processo anterior fez a 1ª mensagem inteira e caiu.
  const ingested = await ingestWebhookMessage({ eventId: event.event_id, claimToken: event.claim_token, wamid: ids[0] });
  await runWorkerAutomation({ eventId: event.event_id, claimToken: event.claim_token }, ingested.message_id!, { providerFor: provider.providerFor });
  assert.equal(provider.sent.length, 2);

  const result = await processWebhookEvent(await reclaim(event.event_id), { providerFor: provider.providerFor });
  assert.deepEqual([result.outcome, result.counts.duplicate, result.counts.created], ["processed", 1, 1]);
  assert.equal(provider.sent.length, 4, "só a 2ª mensagem respondida agora");

  // Tudo feito, mas o encerramento não foi gravado (queda): a próxima volta só encerra.
  const id = wamid("before-finish");
  const second = await claim(await notify("a", [text(id, newPhone())]));
  const done = await ingestWebhookMessage({ eventId: second.event_id, claimToken: second.claim_token, wamid: id });
  await runWorkerAutomation({ eventId: second.event_id, claimToken: second.claim_token }, done.message_id!, { providerFor: provider.providerFor });
  const before = provider.sent.length;
  const finish = await processWebhookEvent(await reclaim(second.event_id), { providerFor: provider.providerFor });
  assert.deepEqual([finish.outcome, finish.counts.sent], ["processed", 0]);
  assert.equal(provider.sent.length, before);
});

test("reivindicação perdida: quem perdeu não encerra o evento de outro", async () => {
  const event = await claim(await notify("a", [text(wamid("stale"), newPhone())]));
  const current = await reclaim(event.event_id);
  const stale = await processWebhookEvent(event, { providerFor: controlledProvider().providerFor });
  assert.deepEqual([stale.outcome, stale.status], ["claim_lost", null]);
  const stored = await eventRow(event.event_id);
  assert.deepEqual([stored.status, stored.claimed], ["received", true], "continua com a reivindicação nova");
  assert.equal((await processWebhookEvent(current, { providerFor: controlledProvider().providerFor })).outcome, "processed");
});

test("conversa ocupada: retry com backoff; na 10ª tentativa, failed/max_attempts", async () => {
  const phone = newPhone();
  const first = await claim(await notify("a", [text(wamid("busy-1"), phone)]));
  await processWebhookEvent(first, { providerFor: controlledProvider().providerFor });
  const conversationId = (await row<{ conversation_id: string }>(
    "SELECT conversation_id FROM public.messages WHERE whatsapp_account_id = $1 AND external_message_id LIKE $2 LIMIT 1",
    [channel.a.id, `%busy-1%`],
  )).conversation_id;

  // Outra execução (outra conexão, outro processo) segura a conversa.
  const lockKey = "SELECT pg_advisory_lock(hashtext('antero_worker_conversation'), hashtext($1::text))";
  await fixture.query(lockKey, [conversationId]);
  try {
    const id = wamid("busy-2");
    const second = await claim(await notify("a", [text(id, phone, "1")]));
    const busy = await processWebhookEvent(second, { providerFor: controlledProvider().providerFor, lockWaitMs: 200 });
    assert.deepEqual([busy.outcome, busy.reason, busy.status], ["retry", "conversation_busy", "received"]);
    const stored = await eventRow(second.event_id);
    assert.deepEqual([stored.attempts, stored.last_error], [1, "conversation_busy"]);
    assert.ok(stored.next_in > 20 && stored.next_in <= 30, `backoff de 30 s (${stored.next_in}s)`);
    assert.equal((await messageByWamid(id)).conversation_id, conversationId, "a mensagem foi ingerida; só a automação espera");

    await fixture.query("UPDATE public.webhook_events SET attempts = 9 WHERE id = $1", [second.event_id]);
    const last = await processWebhookEvent(await reclaim(second.event_id), { providerFor: controlledProvider().providerFor, lockWaitMs: 200 });
    assert.deepEqual([last.outcome, last.reason, last.status], ["failed", "max_attempts", "failed"]);
    assert.deepEqual([(await eventRow(second.event_id)).status, (await eventRow(second.event_id)).reason], ["failed", "max_attempts"]);
  } finally {
    await fixture.query("SELECT pg_advisory_unlock(hashtext('antero_worker_conversation'), hashtext($1::text))", [conversationId]);
  }
});

test("resultado incerto: contado, nunca reenviado, evento processado", async () => {
  const throwing: MessagingProvider = {
    provider: "cloud_api",
    simulated: true,
    sendText: async () => ({ ok: false, reason: "not_used" }),
    send: async () => {
      throw new Error("tempo esgotado");
    },
  };
  const id = wamid("uncertain");
  const event = await claim(await notify("a", [text(id, newPhone())]));
  const result = await processWebhookEvent(event, { providerFor: () => throwing });
  assert.deepEqual([result.outcome, result.counts.uncertainDeliveries, result.counts.sent], ["processed", 2, 0]);
  assert.deepEqual(await botStatuses((await messageByWamid(id)).conversation_id), ["pending+", "pending+"]);
});

test("backlog acima de 60 respostas pendentes: recuperação ordenada, limitada e retomável depois da perda da reivindicação", async () => {
  const phone = newPhone();
  const first = await claim(await notify("a", [text(wamid("backlog-1"), phone)]));
  await processWebhookEvent(first, { providerFor: controlledProvider().providerFor });
  const start = await messageByWamid(String(((first.payload as { value: { messages: { id: string }[] } }).value.messages[0]).id));
  const execution = await row<{ id: string }>("SELECT id FROM public.automation_executions WHERE message_id = $1", [start.id]);
  // Respostas da última execução gravadas e nunca liberadas (queda entre o commit e o envio).
  await fixture.query(
    `INSERT INTO public.messages (organization_id, conversation_id, whatsapp_account_id, direction, sender_type, message_type,
                                  content, delivery_status, payload, automation_execution_id, created_at)
     SELECT $1, $2, $3, 'outbound', 'bot', 'text', 'Pendente ' || i, 'pending',
            jsonb_build_object('type', 'text', 'text', 'Pendente ' || i), $4, clock_timestamp() + i * interval '1 millisecond'
     FROM generate_series(1, 130) AS i`,
    [f.orgA, start.conversation_id, channel.a.id, execution.id],
  );

  let eventId = "";
  const sent: string[] = [];
  const provider = controlledProvider(async (message, index) => {
    if (message.action.type === "text") sent.push(message.action.text);
    // A reivindicação vence no meio da recuperação.
    if (index === 69) await fixture.query("UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1", [eventId]);
  });
  const next = await claim(await notify("a", [text(wamid("backlog-2"), phone, "1")]));
  eventId = next.event_id;
  const interrupted = await processWebhookEvent(next, { providerFor: provider.providerFor });
  assert.equal(interrupted.outcome, "claim_lost", JSON.stringify(interrupted));
  assert.equal(sent.length, 70, "parou onde a reivindicação venceu");

  const resumed = await processWebhookEvent(await reclaim(next.event_id), { providerFor: provider.providerFor });
  assert.equal(resumed.outcome, "processed", JSON.stringify(resumed));
  assert.equal(resumed.counts.recoveredSent, 60, "o resto do backlog, em mais de um lote");
  const backlog = sent.filter((body) => body.startsWith("Pendente "));
  assert.deepEqual(backlog, Array.from({ length: 130 }, (_, i) => `Pendente ${i + 1}`), "cada uma uma vez, na ordem gravada");
  const statuses = await botStatuses(start.conversation_id);
  assert.equal(statuses.filter((status) => status === "sent+").length, statuses.length, "tudo enviado, nada barrado nem repetido");
  assert.equal(await executionsOf(start.conversation_id), 2, "o passo novo só depois do backlog");
});

// ---------------------------------------------------------------------------
// Concorrência
// ---------------------------------------------------------------------------

test("duas execuções do mesmo evento (prazo vencido no meio): cada resposta sai uma vez", async () => {
  const id = wamid("double");
  const event = await claim(await notify("a", [text(id, newPhone())]));
  const pending: { second?: Promise<EventProcessingResult> } = {};
  const provider = controlledProvider(async (_message, index) => {
    if (index === 0) {
      const retaken = await reclaim(event.event_id);
      pending.second = processWebhookEvent(retaken, { providerFor: provider.providerFor });
    }
  });
  const first = await processWebhookEvent(event, { providerFor: provider.providerFor });
  assert.ok(pending.second);
  const other = await pending.second;
  assert.equal(first.outcome, "claim_lost");
  assert.equal(other.outcome, "processed", JSON.stringify(other));
  assert.equal(provider.sent.length, 2, "duas respostas, nenhuma duplicada");
  assert.deepEqual(await botStatuses((await messageByWamid(id)).conversation_id), ["sent+", "sent+"]);
});

test("eventos distintos da mesma conversa em paralelo: serializados, na ordem de chegada, sem envio simultâneo", async () => {
  const phone = newPhone();
  const ids = [wamid("serial-1"), wamid("serial-2")];
  const events = [await notify("a", [text(ids[0], phone)]), await notify("a", [text(ids[1], phone, "1")])];
  const claimedEvents = [await claim(events[0]), await claim(events[1])];
  // A ordem da conversa é a da INGESTÃO (arrival_order), não a da trava: as duas
  // mensagens chegam em ordem e a 2ª é ingerida antes de a 1ª ser automatizada.
  // Depois os dois eventos disputam a trava (o mais novo pede primeiro).
  for (const [index, event] of claimedEvents.entries()) {
    assert.equal((await ingestWebhookMessage({ eventId: event.event_id, claimToken: event.claim_token, wamid: ids[index] })).outcome, "created");
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const provider = controlledProvider(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 40));
    inFlight -= 1;
  });
  const results = await Promise.all(claimedEvents.reverse().map((event) => processWebhookEvent(event, { providerFor: provider.providerFor })));
  assert.ok(results.every((result) => result.outcome === "processed"), JSON.stringify(results));
  assert.equal(maxInFlight, 1, "uma conversa, um envio por vez");
  assert.deepEqual(
    provider.sent.map((message) => message.action.type),
    ["image", "list", "list"],
    "boas-vindas e menu principal (1ª mensagem), depois o menu de reservas (2ª)",
  );
  assert.notDeepEqual(provider.sent[1].action, provider.sent[2].action, "menu principal, depois o de reservas");
  const conversation = (await messageByWamid(ids[0])).conversation_id;
  const steps = await fixture.query<{ step_after: string }>(
    `SELECT e.step_after FROM public.automation_executions e JOIN public.messages m ON m.id = e.message_id
     WHERE m.conversation_id = $1 ORDER BY m.arrival_order`,
    [conversation],
  );
  assert.deepEqual(steps.rows.map((step) => step.step_after), ["menu-principal", "menu-reservas"]);
});

test("conversas e organizações independentes processam em paralelo (sem trava global)", async () => {
  const ids = [wamid("par-a"), wamid("par-b")];
  const events = [await claim(await notify("a", [text(ids[0], newPhone())])), await claim(await notify("b", [text(ids[1], newPhone())]))];
  const started = new Set<string>();
  let overlapped = false;
  const waitForOther = (mine: string, other: string) => async () => {
    started.add(mine);
    const deadline = Date.now() + 3_000;
    while (!started.has(other) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    if (started.has(other)) overlapped = true;
  };
  const providerA = controlledProvider(waitForOther("a", "b"));
  const providerB = controlledProvider(waitForOther("b", "a"));
  const results = await Promise.all([
    processWebhookEvent(events[0], { providerFor: providerA.providerFor }),
    processWebhookEvent(events[1], { providerFor: providerB.providerFor }),
  ]);
  assert.ok(results.every((result) => result.outcome === "processed"), JSON.stringify(results));
  assert.equal(overlapped, true, "o envio de uma organização não esperou o da outra");
});

test("ordem invertida da trava: o evento mais novo entra primeiro, não pula a fila; o mais antigo atende as duas na ordem de chegada", async () => {
  const phone = newPhone();
  const ids = [wamid("inv-1"), wamid("inv-2")];
  const older = await claim(await notify("a", [text(ids[0], phone)]));
  const newer = await claim(await notify("a", [text(ids[1], phone, "1")]));
  // O mais antigo ingeriu e demorou para pedir a trava (ainda não pediu).
  assert.equal((await ingestWebhookMessage({ eventId: older.event_id, claimToken: older.claim_token, wamid: ids[0] })).outcome, "created");
  const provider = controlledProvider();
  const first = await processWebhookEvent(newer, { providerFor: provider.providerFor });
  // Sem sessão, a 2ª mensagem do ciclo não começa a automação (0010: not_eligible);
  // ela fica pendente na fila da conversa, que é do evento da 1ª.
  assert.deepEqual([first.outcome, first.counts.created, first.counts.sent], ["processed", 1, 0], JSON.stringify(first));
  const conversation = (await messageByWamid(ids[0])).conversation_id;
  assert.equal(await executionsOf(conversation), 0, "nada fora de ordem");
  const second = await processWebhookEvent(older, { providerFor: provider.providerFor });
  assert.deepEqual([second.outcome, second.counts.duplicate, second.counts.sent], ["processed", 1, 3], JSON.stringify(second));
  const steps = await fixture.query<{ step_after: string }>(
    `SELECT e.step_after FROM public.automation_executions e JOIN public.messages m ON m.id = e.message_id
     WHERE m.conversation_id = $1 ORDER BY e.created_at`,
    [conversation],
  );
  assert.deepEqual(steps.rows.map((step) => step.step_after), ["menu-principal", "menu-reservas"], "a 1ª mensagem antes da 2ª");
  assert.equal(provider.sent.length, 3, "cada resposta uma vez");
});

test("sem FIFO estrito pela Meta: mensagem anterior processada depois de uma posterior é N8 (out_of_order), sem resposta", async () => {
  const phone = newPhone();
  const ids = [wamid("ooo-old"), wamid("ooo-new")];
  const earlier = String(Math.floor(Date.now() / 1000) - 60);
  const newer = await claim(await notify("a", [text(ids[1], phone)]));
  const provider = controlledProvider();
  assert.equal((await processWebhookEvent(newer, { providerFor: provider.providerFor })).outcome, "processed");
  const sentBefore = provider.sent.length;
  const older = await claim(await notify("a", [text(ids[0], phone, "1", { timestamp: earlier })]));
  const result = await processWebhookEvent(older, { providerFor: provider.providerFor });
  assert.deepEqual([result.outcome, result.counts.sent], ["processed", 0]);
  assert.equal(provider.sent.length, sentBefore, "a mensagem fora de ordem não gera resposta");
  const late = await messageByWamid(ids[0]);
  const execution = await row<{ outcome: string; reason: string }>(
    "SELECT outcome::text AS outcome, reason FROM public.automation_executions WHERE message_id = $1",
    [late.id],
  );
  assert.equal(execution.reason, "out_of_order", JSON.stringify(execution));
});

test("respostas anteriores retidas sem provedor: o evento é adiado (não processed); com provedor, as que não são mais atuais são barradas", async () => {
  const phone = newPhone();
  const first = await claim(await notify("a", [text(wamid("held-1"), phone)]));
  await processWebhookEvent(first, { providerFor: controlledProvider().providerFor });
  const start = await messageByWamid(String(((first.payload as { value: { messages: { id: string }[] } }).value.messages[0]).id));
  const execution = await row<{ id: string }>("SELECT id FROM public.automation_executions WHERE message_id = $1", [start.id]);
  await fixture.query(
    `INSERT INTO public.messages (organization_id, conversation_id, whatsapp_account_id, direction, sender_type, message_type,
                                  content, delivery_status, payload, automation_execution_id, created_at)
     SELECT $1, $2, $3, 'outbound', 'bot', 'text', 'Retida ' || i, 'pending',
            jsonb_build_object('type', 'text', 'text', 'Retida ' || i), $4, clock_timestamp() + i * interval '1 millisecond'
     FROM generate_series(1, 2) AS i`,
    [f.orgA, start.conversation_id, channel.a.id, execution.id],
  );
  // Mensagem atrasada (N8): o passo não envia nada, mas as retidas dependem do provedor.
  const lateId = wamid("held-late");
  const late = await claim(await notify("a", [text(lateId, phone, "Oi", { timestamp: String(Math.floor(Date.now() / 1000) - 20 * 60) })]));
  const deferred = await processWebhookEvent(late);
  assert.deepEqual([deferred.outcome, deferred.reason, deferred.counts.heldReplies], ["deferred", "provider_unavailable", 2], JSON.stringify(deferred));
  assert.equal((await eventRow(late.event_id)).attempts, 0);

  const provider = controlledProvider();
  const served = await processWebhookEvent(await reclaim(late.event_id), { providerFor: provider.providerFor });
  assert.deepEqual([served.outcome, served.counts.recoveredAttempted, served.counts.recoveredSent, served.counts.blockedDeliveries], ["processed", 2, 0, 2]);
  assert.equal(provider.sent.length, 0, "nenhuma chamada ao provedor para respostas barradas");
  const retained = await fixture.query<{ status: string; attempted: boolean }>(
    `SELECT delivery_status::text AS status, delivery_attempted_at IS NOT NULL AS attempted FROM public.messages
     WHERE conversation_id = $1 AND content LIKE 'Retida %' ORDER BY created_at`,
    [start.conversation_id],
  );
  assert.deepEqual(retained.rows, [{ status: "failed", attempted: false }, { status: "failed", attempted: false }], "barradas: failed, nunca liberadas");
});

test("evento misto real: válida, repetida, retida, sem id e status no mesmo change; a válida é atendida e o diagnóstico fica", async () => {
  const ok = wamid("mixed-ok");
  const held = wamid("mixed-held");
  const event = await claim(
    await notify("a", [text(ok, newPhone()), text(ok, newPhone()), text(held, null), { type: "text", text: { body: "sem id" } }], {
      statuses: [{ id: `wamid.out.${suffix}.mixed`, status: "read", timestamp: nowSeconds(), recipient_id: newPhone() }],
    }),
  );
  const provider = controlledProvider();
  const result = await processWebhookEvent(event, { providerFor: provider.providerFor });
  assert.deepEqual([result.outcome, result.reason, result.status], ["failed", "invalid_message", "failed"]);
  assert.deepEqual(
    [result.counts.created, result.counts.held, result.counts.repeatedMessages, result.counts.invalidMessages, result.counts.statuses, result.counts.sent],
    [1, 1, 1, 1, 1, 2],
  );
  assert.equal(await count("SELECT count(*) AS n FROM public.messages WHERE external_message_id = $1", [ok]), 1);
});

test("trava da conversa: liberada depois de exceção; conexão cortada no meio não derruba o processo e não volta ao pool", async () => {
  // A trava é só por id (não lê a conversa): um id qualquer basta.
  const conversation = randomUUID();
  await assert.rejects(
    withWorkerConversationLock(conversation, async () => {
      throw new Error("falha no meio");
    }),
    /falha no meio/,
  );
  assert.deepEqual(await withWorkerConversationLock(conversation, async () => "livre", { waitMs: 0 }), { acquired: true, value: "livre" });

  let pid = 0;
  await assert.rejects(
    withWorkerConversationLock(conversation, async (query) => {
      pid = (await query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0].pid;
      // Outra conexão do worker (mesmo papel) corta esta, como uma queda de rede.
      await workerQuery("SELECT pg_catalog.pg_terminate_backend($1::integer) AS ok", [pid]);
      // Ociosa e emprestada: o `error` do cliente chega aqui (sem ouvinte, derrubaria o processo).
      await new Promise((resolve) => setTimeout(resolve, 300));
      await query("SELECT 1 AS one");
    }),
  );
  assert.ok(pid > 0);
  const reused = await withWorkerConversationLock(conversation, async (query) => (await query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0].pid, { waitMs: 1_000 });
  assert.ok(reused.acquired, "a trava sumiu com a sessão cortada");
  assert.notEqual(reused.value, pid, "a conexão cortada não voltou ao pool");
});

test("atendente assume e fluxo pausado durante o processamento: o que não saiu não sai", async () => {
  const takeover = wamid("takeover");
  const event = await claim(await notify("a", [text(takeover, newPhone())]));
  let conversationId = "";
  const provider = controlledProvider(async (_message, index) => {
    if (index === 0) {
      conversationId = (await messageByWamid(takeover)).conversation_id;
      await claimConversation({ userId: f.users.aAttendant, organizationId: f.orgA }, conversationId);
    }
  });
  const result = await processWebhookEvent(event, { providerFor: provider.providerFor });
  assert.deepEqual([result.outcome, result.counts.sent, result.counts.blockedDeliveries], ["processed", 1, 1]);
  assert.deepEqual(await botStatuses(conversationId), ["sent+", "failed"]);

  const paused = wamid("paused");
  const second = await claim(await notify("b", [text(paused, newPhone())]));
  const pausing = controlledProvider(async (_message, index) => {
    if (index === 0) await setFlowStatus({ userId: f.users.bOwner, organizationId: f.orgB }, flows.b, "paused");
  });
  try {
    const pausedResult = await processWebhookEvent(second, { providerFor: pausing.providerFor });
    assert.deepEqual([pausedResult.outcome, pausedResult.counts.sent, pausedResult.counts.blockedDeliveries], ["processed", 1, 1]);
    assert.deepEqual(await botStatuses((await messageByWamid(paused)).conversation_id), ["sent+", "failed"]);
  } finally {
    await setFlowStatus({ userId: f.users.bOwner, organizationId: f.orgB }, flows.b, "active");
  }
});

// ---------------------------------------------------------------------------
// Segurança e observabilidade
// ---------------------------------------------------------------------------

test("worker sem privilégio de tabela e log sem conteúdo, telefone ou wamid", async () => {
  assert.equal(await count("SELECT count(*) AS n FROM information_schema.role_table_grants WHERE grantee = 'antero_worker'", []), 0);
  assert.equal(
    await count(
      `SELECT count(*) AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'app', 'auth') AND has_function_privilege('antero_worker', p.oid, 'EXECUTE')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
      [],
    ),
    9,
  );

  const phone = newPhone();
  const id = wamid("log");
  const secret = `Conteúdo sigiloso ${suffix}`;
  const event = await claim(await notify("a", [text(id, phone, secret), text(wamid("log-bad"), phone)]));
  const lines: string[] = [];
  const original = { info: console.info, warn: console.warn, error: console.error };
  for (const level of ["info", "warn", "error"] as const) console[level] = (...args: unknown[]) => void lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  try {
    await processWebhookEvent(event);
  } finally {
    Object.assign(console, original);
  }
  const output = lines.join("\n");
  assert.match(output, /"type":"whatsapp_processor"/);
  assert.match(output, new RegExp(`"eventId":"${event.event_id}"`));
  for (const forbidden of [phone, id, secret, suffix, event.claim_token]) assert.equal(output.includes(forbidden), false, `log contém ${forbidden}`);
});
