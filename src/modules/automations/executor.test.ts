import assert from "node:assert/strict";
import { test } from "node:test";

import { ProviderUnavailableError, type MessagingProvider } from "../messaging/provider.ts";
import { DEMO_FLOW_DEFINITION } from "../simulator/demo-flow.ts";
import {
  MAX_INPUTS_PER_RUN,
  engineInputOf,
  plan,
  runAutomation,
  type AutomationPort,
  type CommittedReply,
  type DeliveryOutcome,
  type Plan,
  type PreparedStep,
} from "./executor.ts";

// Executor com uma porta em memória: o que é gravado, liberado e enviado, sem banco.

const prepared = (overrides: Partial<PreparedStep> = {}): PreparedStep => ({
  action: "start",
  reason: null,
  session_id: null,
  session_revision: null,
  flow_version_id: "00000000-0000-4000-8000-000000000001",
  definition: DEMO_FLOW_DEFINITION,
  state: null,
  message_content: "Olá",
  attendance_enabled: true,
  input_message_id: "00000000-0000-4000-8000-0000000000aa",
  ...overrides,
});

class ClaimLost extends Error {}

type Fake = {
  port: AutomationPort;
  commits: Plan[];
  begun: string[];
  recorded: [string, DeliveryOutcome][];
};

function fakePort(steps: PreparedStep[], options: { allow?: (replyId: string) => boolean | Error } = {}): Fake {
  const commits: Plan[] = [];
  const begun: string[] = [];
  const recorded: [string, DeliveryOutcome][] = [];
  let index = 0;
  const port: AutomationPort = {
    channelProvider: "cloud_api",
    step: (work) =>
      work({
        prepare: async () => steps[Math.min(index, steps.length - 1)],
        commit: async (_prepared, result): Promise<CommittedReply[]> => {
          index += 1;
          commits.push(result);
          return result.outputs.map((payload, position) => ({
            message_id: `reply-${commits.length}-${position}`,
            message_type: payload.type === "list" ? "interactive" : payload.type,
            payload,
            whatsapp_account_id: "channel",
            provider: "cloud_api",
            external_account_id: "123",
            recipient_phone_number: "+5511999990000",
          }));
        },
      }),
    beginDelivery: async (replyId) => {
      const decision = options.allow?.(replyId) ?? true;
      if (decision instanceof Error) throw decision;
      if (decision) begun.push(replyId);
      return decision;
    },
    recordDelivery: async (replyId, outcome) => {
      recorded.push([replyId, outcome]);
    },
    classifyStepError: (error) => ({ kind: "throw", error }),
    endsRun: (error) => error instanceof ClaimLost,
    endsDelivery: (error) => error instanceof ClaimLost,
  };
  return { port, commits, begun, recorded };
}

const unavailable = () => {
  throw new ProviderUnavailableError("cloud_api");
};
const accepting: MessagingProvider = {
  provider: "cloud_api",
  simulated: true,
  sendText: async () => ({ ok: true, externalMessageId: "wamid.out" }),
  send: async () => ({ ok: true, externalMessageId: "wamid.out" }),
};
const none = prepared({ action: "none", reason: "already_processed", input_message_id: null });

test("entrada do motor: texto, seleção pelo id e conteúdo não suportado", () => {
  assert.deepEqual(engineInputOf(prepared()), { type: "text", text: "Olá" });
  assert.deepEqual(engineInputOf(prepared({ input_kind: "text" })), { type: "text", text: "Olá" });
  assert.deepEqual(engineInputOf(prepared({ input_kind: "selection", input_reply_id: "reservas", message_content: "Outro título" })), {
    type: "selection",
    optionId: "reservas",
  });
  assert.deepEqual(engineInputOf(prepared({ input_kind: "selection", input_reply_id: null })), { type: "unsupported" });
  assert.deepEqual(engineInputOf(prepared({ input_kind: "unsupported", message_content: "[Áudio recebido]\nmenu" })), { type: "unsupported" });
});

test("plano: mídia com equipe encaminha; definição inválida falha sem respostas", () => {
  const media = plan(prepared({ input_kind: "unsupported" }));
  assert.equal(media.status, "handed_off");
  assert.equal(media.reason, "unsupported_content");
  const broken = plan(prepared({ definition: { schemaVersion: 1 } }));
  assert.deepEqual([broken.status, broken.reason, broken.outputs], ["failed", "invalid_definition", []]);
});

test("D5: sem provedor, o passo que precisa enviar não é gravado nem liberado", async () => {
  const fake = fakePort([prepared(), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: unavailable, requireProvider: true, onProviderThrow: "uncertain" });
  assert.deepEqual(result, { action: "none", reason: "provider_unavailable" });
  assert.equal(fake.commits.length, 0);
  assert.equal(fake.begun.length, 0);
  assert.equal(fake.recorded.length, 0);
});

test("D5: sem provedor, um passo sem envio (falha do motor) é gravado", async () => {
  const fake = fakePort([prepared({ definition: {} }), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: unavailable, requireProvider: true });
  assert.equal(result.action, "start");
  assert.equal(fake.commits.length, 1);
  assert.equal(fake.commits[0].status, "failed");
  assert.equal(fake.begun.length, 0);
});

test("provedor controlado: libera, envia e grava cada resposta na ordem", async () => {
  const fake = fakePort([prepared(), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(result.action === "start", JSON.stringify(result));
  assert.equal(result.sent, 2);
  assert.equal(result.uncertainDeliveries, 0);
  assert.deepEqual(fake.begun, ["reply-1-0", "reply-1-1"]);
  assert.deepEqual(
    fake.recorded.map(([id, outcome]) => [id, outcome.status]),
    [["reply-1-0", "sent"], ["reply-1-1", "sent"]],
  );
});

test("provedor que lança: resultado incerto não é gravado como enviado nem como falha (worker)", async () => {
  const throwing: MessagingProvider = { ...accepting, send: async () => Promise.reject(new Error("timeout")) };
  const fake = fakePort([prepared(), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: () => throwing, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(result.action !== "none");
  assert.equal(result.sent, 0);
  assert.equal(result.uncertainDeliveries, 2);
  assert.equal(fake.recorded.length, 0);
});

test("provedor que recusa: falha registrada, nunca enviada", async () => {
  const refusing: MessagingProvider = { ...accepting, send: async () => ({ ok: false, reason: "rejected" }) };
  const fake = fakePort([prepared(), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: () => refusing, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(result.action !== "none");
  assert.equal(result.failedDeliveries, 2);
  assert.deepEqual(fake.recorded.map(([, outcome]) => outcome.status), ["failed", "failed"]);
});

test("simulador: provedor que lança continua virando falha (comportamento da E3A)", async () => {
  const throwing: MessagingProvider = { ...accepting, send: async () => Promise.reject(new Error("x")) };
  const fake = fakePort([prepared(), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: () => throwing });
  assert.ok(result.action !== "none");
  assert.equal(result.failedDeliveries, 2);
  assert.equal("uncertainDeliveries" in result, false);
});

test("trava de envio recusada e reivindicação perdida no meio: o resto não sai", async () => {
  const blocked = fakePort([prepared(), none], { allow: () => false });
  const one = await runAutomation(blocked.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(one.action !== "none");
  assert.deepEqual([one.sent, one.blockedDeliveries], [0, 2]);

  const lost = fakePort([prepared(), none], { allow: (id) => (id.endsWith("-1") ? new ClaimLost() : true) });
  const two = await runAutomation(lost.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(two.action !== "none");
  assert.deepEqual([two.sent, two.blockedDeliveries], [1, 1]);
});

test("D5: sem provedor, o encaminhamento para a equipe é gravado sem o aviso (nenhuma mensagem fictícia)", async () => {
  const fake = fakePort([prepared({ input_kind: "unsupported" }), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: unavailable, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(result.action === "start", JSON.stringify(result));
  assert.equal(result.status, "handed_off");
  assert.equal(result.suppressedReplies, 1);
  assert.equal(fake.commits.length, 1);
  assert.deepEqual(fake.commits[0].outputs, []);
  assert.equal(fake.begun.length, 0);
});

test("recuperação: respostas pendentes nunca liberadas saem antes de qualquer passo novo, sem duplicar", async () => {
  const pending: CommittedReply[] = ["old-1", "old-2"].map((id) => ({
    message_id: id,
    message_type: "text",
    payload: { type: "text", text: id },
    whatsapp_account_id: "channel",
    provider: "cloud_api",
    external_account_id: "123",
    recipient_phone_number: "+5511999990000",
  }));
  const fake = fakePort([prepared({ action: "none", reason: "already_processed", pending_replies: pending }), none]);
  // Depois da primeira volta, o banco não devolve mais as que passaram pela trava.
  let calls = 0;
  const step = fake.port.step;
  fake.port.step = (work) =>
    step(async (operations) =>
      work({ ...operations, prepare: async (id) => ((calls += 1) === 1 ? operations.prepare(id) : none) }),
    );
  const result = await runAutomation(fake.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.equal(result.action, "none");
  assert.deepEqual(result.recovered, { attempted: 2, sent: 2, failedDeliveries: 0, blockedDeliveries: 0, uncertainDeliveries: 0 });
  assert.deepEqual(fake.begun, ["old-1", "old-2"]);
  assert.equal(fake.commits.length, 0);
});

test("recuperação sem provedor: as pendentes ficam para depois e não bloqueiam o encaminhamento", async () => {
  const pending: CommittedReply[] = [
    { message_id: "old-1", message_type: "text", payload: { type: "text", text: "x" }, whatsapp_account_id: "c", provider: "cloud_api", external_account_id: "1", recipient_phone_number: "+5511999990000" },
  ];
  const fake = fakePort([prepared({ input_kind: "unsupported", pending_replies: pending }), none]);
  const result = await runAutomation(fake.port, "m", { providerFor: unavailable, requireProvider: true, onProviderThrow: "uncertain" });
  assert.ok(result.action === "start" && result.status === "handed_off", JSON.stringify(result));
  assert.equal(fake.begun.length, 0);
  assert.equal(result.recovered, undefined);
  assert.equal(result.heldReplies, 1, "quem chama é avisado de que as antigas continuam pendentes");
});

test("sem provedor e sem passo novo: as pendentes retidas são informadas; com provedor, nada fica retido", async () => {
  const pending: CommittedReply[] = [
    { message_id: "old-1", message_type: "text", payload: { type: "text", text: "x" }, whatsapp_account_id: "c", provider: "cloud_api", external_account_id: "1", recipient_phone_number: "+5511999990000" },
  ];
  const stuck = fakePort([prepared({ action: "none", reason: "already_processed", pending_replies: pending })]);
  const result = await runAutomation(stuck.port, "m", { providerFor: unavailable, requireProvider: true, onProviderThrow: "uncertain" });
  assert.deepEqual([result.action, result.heldReplies], ["none", 1]);
  assert.equal(stuck.begun.length, 0);

  const fine = fakePort([prepared(), none]);
  assert.equal("heldReplies" in (await runAutomation(fine.port, "m", { providerFor: () => accepting, requireProvider: true })), false);
});

test("teto de passos: a chamada para e avisa que pode sobrar trabalho (incomplete); sem teto, não avisa", async () => {
  const endless = fakePort([prepared()]);
  const capped = await runAutomation(endless.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.equal(endless.commits.length, MAX_INPUTS_PER_RUN);
  assert.equal(capped.incomplete, true);

  const finite = fakePort([prepared(), none]);
  const done = await runAutomation(finite.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.equal("incomplete" in done, false);
});

test("acesso perdido no meio (reivindicação vencida): a chamada avisa que foi interrompida", async () => {
  const lost = fakePort([prepared(), none], { allow: (id) => (id.endsWith("-1") ? new ClaimLost() : true) });
  const result = await runAutomation(lost.port, "m", { providerFor: () => accepting, requireProvider: true, onProviderThrow: "uncertain" });
  assert.equal(result.interrupted, true);

  const fine = fakePort([prepared(), none]);
  assert.equal("interrupted" in (await runAutomation(fine.port, "m", { providerFor: () => accepting, requireProvider: true })), false);
});
