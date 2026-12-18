/**
 * E2B-2b — automação das mensagens da Cloud API pela porta do worker (0016),
 * contra o PostgreSQL de TESTES, pelo pool real do `antero_worker`:
 * notificação (0014) → ingestão (0015) → `runWorkerAutomation` (executor
 * compartilhado com o simulador, motor real) → provedor controlado.
 *
 * Aqui fica o que exige o executor e conexões simultâneas; as regras de cada
 * porta estão em db/tests/160_worker_automation_test.sql. Nenhuma chamada sai
 * para a Meta: o provedor é um objeto do teste. Rode com
 * `pnpm db:test:integration worker-automation`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { closeAppPool } from "../../src/lib/db/pool.ts";
import { closeWorkerPool, workerQuery } from "../../src/lib/db/worker-pool.ts";
import type { OutboundAction } from "../../src/modules/automations/actions.ts";
import { publishFlow, saveFlowDraft } from "../../src/modules/automations/sql-commands.ts";
import {
  WorkerAutomationError,
  runWorkerAutomation,
  type WorkerAutomationContext,
  type WorkerAutomationRunResult,
} from "../../src/modules/automations/worker-runner.ts";
import { claimConversation } from "../../src/modules/conversations/sql-commands.ts";
import { ProviderUnavailableError, type MessagingProvider, type OutboundActionMessage } from "../../src/modules/messaging/provider.ts";
import { DEMO_FLOW_DEFINITION } from "../../src/modules/simulator/demo-flow.ts";
import { ingestWebhookMessage, recordWebhookDelivery } from "../../src/modules/whatsapp/sql-commands.ts";
import { connectFixtureClient, createFixtures, dropFixtures, uniqueMetaId, type Fixtures } from "./harness.ts";

process.env.WORKER_DATABASE_POOL_MAX = "12";

const suffix = randomBytes(5).toString("hex");
let fixture: pg.Client;
let f: Fixtures;
const channel = {
  a: { id: "", phone: uniqueMetaId(), waba: uniqueMetaId() },
  b: { id: "", phone: uniqueMetaId(), waba: uniqueMetaId() },
};
let sequence = 0;
const wamid = (label: string) => `wamid.${suffix}.${label}.${(sequence += 1)}`;
let phoneSequence = 0;
const newPhone = () => `55119${String(Date.now() % 10_000).padStart(4, "0")}${String((phoneSequence += 1)).padStart(4, "0")}`;
const nowSeconds = (offsetSeconds = 0) => String(Math.floor(Date.now() / 1000) + offsetSeconds);

type MetaMessage = Record<string, unknown>;
const text = (id: string, from: string, body = "Oi", extra: MetaMessage = {}): MetaMessage => ({
  from,
  id,
  timestamp: nowSeconds(),
  type: "text",
  text: { body },
  ...extra,
});
const listReply = (id: string, from: string, optionId: string, title: string): MetaMessage => ({
  from,
  id,
  timestamp: nowSeconds(),
  type: "interactive",
  interactive: { type: "list_reply", list_reply: { id: optionId, title } },
});

async function notify(key: keyof typeof channel, messages: MetaMessage[], salt?: string) {
  const value: Record<string, unknown> = {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "15550000000", phone_number_id: channel[key].phone },
    messages,
  };
  if (salt) value.salt = salt;
  const body = { object: "whatsapp_business_account", entry: [{ id: channel[key].waba, changes: [{ field: "messages", value }] }] };
  const outcome = await recordWebhookDelivery(JSON.stringify(body));
  assert.equal(outcome.received + outcome.duplicates, 1);
}

async function latestEventWith(id: string): Promise<string> {
  const { rows } = await fixture.query<{ id: string }>(
    `SELECT e.id::text AS id FROM public.webhook_events e
     WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e.payload #> '{value,messages}', '[]')) m WHERE m ->> 'id' = $1)
     ORDER BY e.id DESC LIMIT 1`,
    [id],
  );
  return rows[0].id;
}

const tokens = new Map<string, string>();
async function contextFor(id: string): Promise<WorkerAutomationContext> {
  const eventId = await latestEventWith(id);
  if (!tokens.has(eventId)) {
    const { rows } = await workerQuery<{ event_id: string; claim_token: string }>(
      "SELECT event_id::text AS event_id, claim_token FROM public.webhook_claim_events($1, $2)",
      [100, 300],
    );
    for (const row of rows) tokens.set(row.event_id, row.claim_token);
  }
  const claimToken = tokens.get(eventId);
  assert.ok(claimToken, `evento ${eventId} não reivindicado`);
  return { eventId, claimToken };
}

/** Notificação → ingestão. Devolve a mensagem e o contexto do evento. */
async function arrive(key: keyof typeof channel, message: MetaMessage, salt?: string) {
  await notify(key, [message], salt);
  const id = String(message.id);
  const context = await contextFor(id);
  const ingested = await ingestWebhookMessage({ ...context, wamid: id });
  assert.ok(ingested.outcome === "created" || ingested.outcome === "duplicate", JSON.stringify(ingested));
  return { context, messageId: ingested.message_id!, conversationId: ingested.conversation_id!, ingested };
}

/** Provedor controlado: registra o que "enviou". */
function controlledProvider(onSend?: (message: OutboundActionMessage, index: number) => Promise<void> | void) {
  const sent: OutboundActionMessage[] = [];
  const provider: MessagingProvider = {
    provider: "cloud_api",
    simulated: true,
    sendText: async () => ({ ok: false, reason: "not_used" }),
    send: async (message) => {
      await onSend?.(message, sent.length);
      sent.push(message);
      return { ok: true, externalMessageId: `wamid.out.${suffix}.${sent.length}.${randomBytes(3).toString("hex")}` };
    },
  };
  return { sent, providerFor: () => provider };
}

function active(run: WorkerAutomationRunResult) {
  assert.notEqual(run.action, "none", JSON.stringify(run));
  return run as Extract<WorkerAutomationRunResult, { action: "start" | "advance" }>;
}
const types = (replies: OutboundAction[]) => replies.map((reply) => reply.type);
const row = async <T extends Record<string, unknown>>(sql: string, values: unknown[]) => (await fixture.query<T>(sql, values)).rows[0];
const count = async (sql: string, values: unknown[]) => Number((await row<{ n: string }>(sql, values)).n);
const botReplies = (conversationId: string) =>
  fixture.query<{ delivery_status: string; delivery_attempted_at: string | null; external_message_id: string | null }>(
    `SELECT delivery_status, delivery_attempted_at, external_message_id FROM public.messages
     WHERE conversation_id = $1 AND sender_type = 'bot' ORDER BY created_at, id`,
    [conversationId],
  );
const executions = (conversationId: string) =>
  count("SELECT count(*) AS n FROM public.automation_executions e JOIN public.messages m ON m.id = e.message_id WHERE m.conversation_id = $1", [
    conversationId,
  ]);
const conversationStatus = async (id: string) => (await row<{ status: string }>("SELECT status FROM public.conversations WHERE id = $1", [id])).status;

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
      [organizationId, `Automação ${key} ${suffix}`, channel[key].phone, channel[key].waba],
    );
    channel[key].id = rows[0].id;
  }
  for (const [userId, organizationId] of [[f.users.aOwner, f.orgA], [f.users.bOwner, f.orgB]] as const) {
    const saved = await saveFlowDraft({ userId, organizationId }, { slug: "entrada", name: "Entrada", definition: DEMO_FLOW_DEFINITION, isEntry: true });
    await publishFlow({ userId, organizationId }, saved.flowId);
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
    await dropFixtures(fixture, f);
  } finally {
    await fixture.end();
  }
});

test("D5: sem provedor da Cloud API, nada é gravado nem dado como enviado; com o provedor, a mesma mensagem segue", async () => {
  const { context, messageId, conversationId } = await arrive("a", text(wamid("d5"), newPhone()));
  const before = await runWorkerAutomation(context, messageId);
  assert.deepEqual(before, { action: "none", reason: "provider_unavailable" });
  assert.equal(await executions(conversationId), 0, "nenhuma execução consumida");
  assert.equal((await botReplies(conversationId)).rowCount, 0, "nenhuma resposta fictícia");
  assert.equal(await conversationStatus(conversationId), "waiting");
  assert.equal(await count("SELECT count(*) AS n FROM public.automation_sessions WHERE conversation_id = $1", [conversationId]), 0);

  // Repetir sem provedor continua idempotente.
  assert.deepEqual(await runWorkerAutomation(context, messageId), { action: "none", reason: "provider_unavailable" });

  const provider = controlledProvider();
  const run = active(await runWorkerAutomation(context, messageId, { providerFor: provider.providerFor }));
  assert.equal(run.action, "start");
  assert.deepEqual(types(run.replies), ["image", "list"]);
  assert.equal(run.sent, 2);
  assert.equal(run.uncertainDeliveries, 0);
  assert.deepEqual(
    provider.sent.map((message) => [message.channel.provider, message.channel.externalAccountId, message.to]),
    provider.sent.map(() => ["cloud_api", channel.a.phone, provider.sent[0].to]),
  );
  const replies = (await botReplies(conversationId)).rows;
  assert.deepEqual(replies.map((reply) => reply.delivery_status), ["sent", "sent"]);
  assert.ok(replies.every((reply) => reply.delivery_attempted_at !== null && reply.external_message_id?.startsWith("wamid.out.")));
});

test("o canal development continua com o simulador; o executor do worker não o alcança", async () => {
  const { rows } = await fixture.query<{ id: string }>(
    "INSERT INTO public.messages (organization_id, conversation_id, whatsapp_account_id, direction, sender_type, content) VALUES ($1, $2, $3, 'inbound', 'contact', 'dev') RETURNING id",
    [f.orgA, f.conversationA, f.accountA],
  );
  const { context } = await arrive("a", text(wamid("dev-ctx"), newPhone()));
  await assert.rejects(
    runWorkerAutomation(context, rows[0].id, { providerFor: controlledProvider().providerFor }),
    (error: unknown) => error instanceof WorkerAutomationError && error.code === "provider_not_allowed",
  );
});

test("menu pela lista: o id da opção decide, não o título; mídia vai para a equipe com a mensagem de encaminhamento", async () => {
  const phone = newPhone();
  const provider = controlledProvider();
  const first = await arrive("a", text(wamid("menu"), phone));
  active(await runWorkerAutomation(first.context, first.messageId, { providerFor: provider.providerFor }));

  const choice = await arrive("a", listReply(wamid("menu-choice"), phone, "informacoes", "Um título qualquer"));
  const advanced = active(await runWorkerAutomation(choice.context, choice.messageId, { providerFor: provider.providerFor }));
  assert.equal(advanced.action, "advance");
  const list = advanced.replies.at(-1);
  assert.equal(list?.type, "list");
  assert.ok(list?.type === "list" && list.body.startsWith("Sobre o que você quer saber?"));

  const audio = await arrive("a", { from: phone, id: wamid("menu-audio"), timestamp: nowSeconds(), type: "audio", audio: { id: "m" } });
  const handed = active(await runWorkerAutomation(audio.context, audio.messageId, { providerFor: provider.providerFor }));
  assert.equal(handed.status, "handed_off");
  assert.equal(handed.reason, "unsupported_content");
  assert.deepEqual(handed.replies, [{ type: "text", text: DEMO_FLOW_DEFINITION.settings.handoffMessage }]);
  assert.equal(await conversationStatus(audio.conversationId), "waiting");
});

test("sem o módulo Atendimento, mídia é resposta inválida e não avança o menu", async () => {
  await fixture.query("UPDATE public.organization_modules SET enabled = false WHERE organization_id = $1 AND module = 'atendimento'", [f.orgB]);
  try {
    const phone = newPhone();
    const provider = controlledProvider();
    const first = await arrive("b", text(wamid("b-menu"), phone));
    active(await runWorkerAutomation(first.context, first.messageId, { providerFor: provider.providerFor }));
    const sticker = await arrive("b", { from: phone, id: wamid("b-sticker"), timestamp: nowSeconds(), type: "sticker", sticker: { id: "s" } });
    const run = active(await runWorkerAutomation(sticker.context, sticker.messageId, { providerFor: provider.providerFor }));
    assert.equal(run.status, "active");
    assert.deepEqual(types(run.replies), ["text", "list"], "aviso de opção inválida e o menu de novo");
    const session = await row<{ current_step_id: string }>(
      "SELECT current_step_id FROM public.automation_sessions WHERE conversation_id = $1 AND status = 'active'",
      [sticker.conversationId],
    );
    assert.equal(session.current_step_id, "menu-principal");
  } finally {
    await fixture.query("UPDATE public.organization_modules SET enabled = true WHERE organization_id = $1 AND module = 'atendimento'", [f.orgB]);
  }
});

test("N8: mensagem atrasada não inicia nem chama o provedor; fica com a equipe", async () => {
  const provider = controlledProvider();
  const late = await arrive("a", text(wamid("late"), newPhone(), "Oi", { timestamp: nowSeconds(-20 * 60) }));
  assert.deepEqual(await runWorkerAutomation(late.context, late.messageId, { providerFor: provider.providerFor }), {
    action: "none",
    reason: "late_message",
  });
  assert.equal(provider.sent.length, 0);
  assert.equal(await conversationStatus(late.conversationId), "waiting");
  const session = await row<{ status: string; end_reason: string }>(
    "SELECT status, end_reason FROM public.automation_sessions WHERE conversation_id = $1",
    [late.conversationId],
  );
  assert.deepEqual([session.status, session.end_reason], ["interrupted", "late_message"], "motivo identificável");
  // Reprocessar (mesmo sem provedor) não decide de novo nem duplica.
  assert.deepEqual(await runWorkerAutomation(late.context, late.messageId), { action: "none", reason: "already_processed" });
});

test("a mesma mensagem processada várias vezes ao mesmo tempo produz uma execução e um conjunto de respostas", async () => {
  const provider = controlledProvider();
  const { context, messageId, conversationId } = await arrive("a", text(wamid("parallel"), newPhone()));
  const runs = await Promise.all(Array.from({ length: 6 }, () => runWorkerAutomation(context, messageId, { providerFor: provider.providerFor })));
  assert.equal(runs.filter((run) => run.action === "start").length, 1, JSON.stringify(runs));
  assert.equal(await executions(conversationId), 1);
  assert.equal((await botReplies(conversationId)).rowCount, 2);
  assert.equal(provider.sent.length, 2, "nenhuma resposta enviada duas vezes");
});

test("rajada: duas mensagens executadas ao mesmo tempo avançam a sessão uma vez cada, em ordem", async () => {
  const phone = newPhone();
  const provider = controlledProvider();
  const first = await arrive("a", text(wamid("burst-0"), phone));
  active(await runWorkerAutomation(first.context, first.messageId, { providerFor: provider.providerFor }));
  const a = await arrive("a", text(wamid("burst-1"), phone, "1"));
  const b = await arrive("a", text(wamid("burst-2"), phone, "voltar"));
  const runs = await Promise.all([b, a].map((item) => runWorkerAutomation(item.context, item.messageId, { providerFor: provider.providerFor })));
  assert.equal(runs.reduce((sum, run) => sum + (run.action === "none" ? 0 : run.processed), 0), 2, JSON.stringify(runs));
  assert.equal(await executions(first.conversationId), 3);
  const { rows } = await fixture.query<{ outcome: string; step_before: string; step_after: string }>(
    `SELECT e.outcome, e.step_before, e.step_after FROM public.automation_executions e
     JOIN public.messages m ON m.id = e.message_id WHERE m.conversation_id = $1 ORDER BY m.arrival_order`,
    [first.conversationId],
  );
  assert.deepEqual(
    rows.map((execution) => [execution.step_before, execution.step_after]),
    [[null, "menu-principal"], ["menu-principal", "menu-reservas"], ["menu-reservas", "menu-principal"]],
  );
});

test("reentrega depois da ingestão: duplicate não duplica; uma falha entre a ingestão e a automação é recuperada", async () => {
  const provider = controlledProvider();
  const id = wamid("redelivery");
  const first = await arrive("a", text(id, newPhone()));
  // A automação não rodou (queda do processo): a reentrega da Meta é outro evento com a mesma mensagem.
  const again = await arrive("a", text(id, (await row<{ phone_number: string }>(
    "SELECT ct.phone_number FROM public.contacts ct JOIN public.conversations c ON c.contact_id = ct.id WHERE c.id = $1",
    [first.conversationId],
  )).phone_number.slice(1)), "redelivery");
  assert.equal(again.ingested.outcome, "duplicate");
  assert.notEqual(again.context.eventId, first.context.eventId);
  const recovered = active(await runWorkerAutomation(again.context, again.messageId, { providerFor: provider.providerFor }));
  assert.equal(recovered.action, "start");
  assert.deepEqual(await runWorkerAutomation(first.context, first.messageId, { providerFor: provider.providerFor }), {
    action: "none",
    reason: "already_processed",
  });
  assert.equal(provider.sent.length, 2);
});

test("atendente assume durante o envio: o que ainda não saiu não sai, e o robô para", async () => {
  const phone = newPhone();
  let conversationId = "";
  const provider = controlledProvider(async (_message, index) => {
    if (index === 0) await claimConversation({ userId: f.users.aAttendant, organizationId: f.orgA }, conversationId);
  });
  const start = await arrive("a", text(wamid("takeover"), phone));
  conversationId = start.conversationId;
  const run = active(await runWorkerAutomation(start.context, start.messageId, { providerFor: provider.providerFor }));
  assert.deepEqual([run.sent, run.blockedDeliveries], [1, 1]);
  assert.deepEqual((await botReplies(conversationId)).rows.map((reply) => reply.delivery_status), ["sent", "failed"]);
  const next = await arrive("a", text(wamid("takeover-next"), phone, "1"));
  assert.deepEqual(await runWorkerAutomation(next.context, next.messageId, { providerFor: provider.providerFor }), {
    action: "none",
    reason: "not_eligible",
  });
});

test("provedor que lança no meio: resposta incerta fica pendente e nunca é reenviada", async () => {
  const throwing: MessagingProvider = {
    provider: "cloud_api",
    simulated: true,
    sendText: async () => ({ ok: false, reason: "not_used" }),
    send: async () => {
      throw new Error("tempo esgotado");
    },
  };
  const { context, messageId, conversationId } = await arrive("a", text(wamid("uncertain"), newPhone()));
  const run = active(await runWorkerAutomation(context, messageId, { providerFor: () => throwing }));
  assert.deepEqual([run.sent, run.failedDeliveries, run.uncertainDeliveries], [0, 0, 2]);
  const replies = (await botReplies(conversationId)).rows;
  assert.deepEqual(replies.map((reply) => reply.delivery_status), ["pending", "pending"]);
  assert.ok(replies.every((reply) => reply.delivery_attempted_at !== null));
  // Uma nova liberação das mesmas respostas é recusada pelo banco.
  const { rows } = await fixture.query<{ id: string }>(
    "SELECT id FROM public.messages WHERE conversation_id = $1 AND sender_type = 'bot' ORDER BY created_at LIMIT 1",
    [conversationId],
  );
  const gate = await workerQuery<{ allowed: boolean }>(
    "SELECT allowed FROM public.worker_automation_begin_delivery($1::bigint, $2::uuid, $3::uuid) AS allowed",
    [context.eventId, context.claimToken, rows[0].id],
  );
  assert.equal(gate.rows[0].allowed, false);
});

test("reivindicação vencida no meio do envio: o resto não sai e fica pendente, sem liberação", async () => {
  let eventId = "";
  const provider = controlledProvider(async (_message, index) => {
    if (index === 0) await fixture.query("UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1", [eventId]);
  });
  const start = await arrive("a", text(wamid("claim-lost"), newPhone()));
  eventId = start.context.eventId;
  const run = active(await runWorkerAutomation(start.context, start.messageId, { providerFor: provider.providerFor }));
  assert.deepEqual([run.sent, run.blockedDeliveries], [1, 1]);
  const replies = (await botReplies(start.conversationId)).rows;
  assert.deepEqual(replies.map((reply) => [reply.delivery_status, reply.delivery_attempted_at !== null]), [["sent", true], ["pending", false]]);
  await assert.rejects(
    runWorkerAutomation(start.context, start.messageId, { providerFor: provider.providerFor }),
    (error: unknown) => error instanceof WorkerAutomationError && error.code === "claim_lost",
  );
});

test("resultado malformado do motor: sessão falha sem respostas e a conversa vai para a equipe", async () => {
  const { context, messageId, conversationId } = await arrive("a", text(wamid("bad-engine"), newPhone()));
  const run = await runWorkerAutomation(context, messageId, {
    providerFor: controlledProvider().providerFor,
    engine: () => ({ status: "active", stepId: null, state: {}, reason: null, outputs: [] }),
  });
  assert.ok(run.action === "start", JSON.stringify(run));
  assert.equal(run.status, "failed");
  assert.equal((await botReplies(conversationId)).rowCount, 0);
  assert.equal(await conversationStatus(conversationId), "waiting");
});

test("isolamento: o evento de uma organização não alcança mensagens de outra", async () => {
  const a = await arrive("a", text(wamid("iso-a"), newPhone()));
  const b = await arrive("b", text(wamid("iso-b"), newPhone()));
  for (const [context, messageId] of [[a.context, b.messageId], [b.context, a.messageId]] as const) {
    await assert.rejects(
      runWorkerAutomation(context, messageId, { providerFor: controlledProvider().providerFor }),
      (error: unknown) => error instanceof WorkerAutomationError && error.code === "not_in_event",
    );
  }
  assert.equal(await executions(a.conversationId), 0);
  assert.equal(await executions(b.conversationId), 0);
});

test("D5: o provedor é consultado uma vez, antes de qualquer gravação", async () => {
  const { context, messageId } = await arrive("a", text(wamid("d5-port"), newPhone()));
  let calls = 0;
  const result = await runWorkerAutomation(context, messageId, {
    providerFor: () => {
      calls += 1;
      throw new ProviderUnavailableError("cloud_api");
    },
  });
  assert.deepEqual(result, { action: "none", reason: "provider_unavailable" });
  assert.equal(calls, 1, "consultado uma vez, antes de qualquer gravação");
});

test("P1: queda depois do commit e antes da trava de envio: reprocessar a mensagem entrega as respostas, uma vez", async () => {
  const { context, messageId, conversationId } = await arrive("a", text(wamid("recover"), newPhone()));
  // O processador gravou o passo e caiu antes de liberar qualquer resposta.
  const prepared = (
    await workerQuery<Record<string, unknown>>(
      "SELECT input_message_id, flow_version_id FROM public.worker_automation_prepare($1::bigint, $2::uuid, $3::uuid)",
      [context.eventId, context.claimToken, messageId],
    )
  ).rows[0];
  const outputs = [
    { message_type: "text", content: "Olá!", payload: { type: "text", text: "Olá!" } },
    { message_type: "text", content: "Tudo bem?", payload: { type: "text", text: "Tudo bem?" } },
  ];
  await workerQuery(
    `SELECT message_id FROM public.worker_automation_commit($1::bigint, $2::uuid, $3::uuid, NULL, NULL, $4::uuid,
       'active', 'menu-principal', $5::jsonb, NULL, $6::jsonb)`,
    [context.eventId, context.claimToken, prepared.input_message_id, prepared.flow_version_id,
     JSON.stringify({ stepId: "menu-principal", currentMenuId: "menu-principal", menuStack: [], invalidAttempts: 0, turns: 1, answers: [] }),
     JSON.stringify(outputs)],
  );
  assert.deepEqual((await botReplies(conversationId)).rows.map((reply) => reply.delivery_status), ["pending", "pending"]);

  // Sem provedor, continuam pendentes (nada liberado, nada falso) e quem chama é
  // avisado de que elas dependem do provedor (E2B-2c: o evento é adiado, não encerrado).
  assert.deepEqual(await runWorkerAutomation(context, messageId), { action: "none", reason: "already_processed", heldReplies: 2 });
  assert.ok((await botReplies(conversationId)).rows.every((reply) => reply.delivery_attempted_at === null));

  const provider = controlledProvider();
  const runs = await Promise.all([1, 2, 3].map(() => runWorkerAutomation(context, messageId, { providerFor: provider.providerFor })));
  assert.equal(runs.reduce((sum, run) => sum + (run.recovered?.sent ?? 0), 0), 2, JSON.stringify(runs));
  assert.equal(provider.sent.length, 2, "cada resposta sai uma vez, mesmo com três reprocessamentos simultâneos");
  // Ordem entre reprocessamentos SIMULTÂNEOS é melhor esforço (docs/WHATSAPP.md); o conteúdo, não.
  const texts = (items: { type: string; text?: string }[]) => items.map((item) => item.text ?? "").sort();
  assert.deepEqual(texts(provider.sent.map((message) => message.action as { type: string; text?: string })), texts(outputs.map((output) => output.payload)));
  assert.deepEqual((await botReplies(conversationId)).rows.map((reply) => reply.delivery_status), ["sent", "sent"]);
  assert.equal(await executions(conversationId), 1, "nenhuma execução nova");
});

test("P2: sem provedor, o encaminhamento para a equipe acontece sem aviso e sem mensagem fictícia", async () => {
  const phone = newPhone();
  const first = await arrive("a", text(wamid("handoff-d5"), phone));
  active(await runWorkerAutomation(first.context, first.messageId, { providerFor: controlledProvider().providerFor }));
  const before = (await botReplies(first.conversationId)).rowCount;
  const audio = await arrive("a", { from: phone, id: wamid("handoff-d5-audio"), timestamp: nowSeconds(), type: "audio", audio: { id: "m" } });
  const run = active(await runWorkerAutomation(audio.context, audio.messageId));
  assert.equal(run.status, "handed_off");
  assert.equal(run.reason, "unsupported_content");
  assert.equal(run.suppressedReplies, 1);
  assert.equal(await conversationStatus(audio.conversationId), "waiting");
  assert.equal((await botReplies(audio.conversationId)).rowCount, before, "nenhuma resposta nova");
  // Pedido de atendente por texto também não depende do aviso.
  const phone2 = newPhone();
  const start2 = await arrive("a", text(wamid("handoff-d5-2"), phone2));
  active(await runWorkerAutomation(start2.context, start2.messageId, { providerFor: controlledProvider().providerFor }));
  const ask = await arrive("a", text(wamid("handoff-d5-2-ask"), phone2, "quero falar com um atendente"));
  const asked = active(await runWorkerAutomation(ask.context, ask.messageId));
  assert.deepEqual([asked.status, asked.reason], ["handed_off", "human_requested"]);
  assert.equal(await conversationStatus(ask.conversationId), "waiting");
});

test("N8 sem Atendimento: conversa resolvida sem resposta e a próxima mensagem reabre e recomeça o fluxo", async () => {
  await fixture.query("UPDATE public.organization_modules SET enabled = false WHERE organization_id = $1 AND module = 'atendimento'", [f.orgB]);
  try {
    const phone = newPhone();
    const late = await arrive("b", text(wamid("b-late"), phone, "Oi", { timestamp: nowSeconds(-30 * 60) }));
    assert.deepEqual(await runWorkerAutomation(late.context, late.messageId, { providerFor: controlledProvider().providerFor }), {
      action: "none",
      reason: "late_message",
    });
    assert.equal(await conversationStatus(late.conversationId), "resolved");
    assert.equal((await botReplies(late.conversationId)).rowCount, 0);
    const again = await arrive("b", text(wamid("b-late-next"), phone));
    assert.equal(again.ingested.reopened, true);
    const run = active(await runWorkerAutomation(again.context, again.messageId, { providerFor: controlledProvider().providerFor }));
    assert.equal(run.action, "start");
    assert.equal(await conversationStatus(again.conversationId), "bot");
  } finally {
    await fixture.query("UPDATE public.organization_modules SET enabled = true WHERE organization_id = $1 AND module = 'atendimento'", [f.orgB]);
  }
});
