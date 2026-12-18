import assert from "node:assert/strict";
import { test } from "node:test";

import { parseInboundChange } from "./inbound-payload.ts";

const change = (value: Record<string, unknown>, field = "messages") => ({ field, value });
const metadata = { display_phone_number: "15550000000", phone_number_id: "1234567890" };

test("uma mensagem de texto: o wamid segue para a ingestão", () => {
  const parsed = parseInboundChange(
    change({ messaging_product: "whatsapp", metadata, contacts: [{ wa_id: "5511999990000" }], messages: [{ id: "wamid.1", from: "5511999990000", type: "text", text: { body: "Oi" } }] }),
    "messages",
  );
  assert.deepEqual(parsed, {
    ok: true,
    messages: [{ wamid: "wamid.1", kind: "text" }],
    invalidMessages: 0,
    repeatedMessages: 0,
    statuses: 0,
    errors: 0,
  });
});

test("várias mensagens na ordem da Meta, wamid repetido uma vez só", () => {
  const parsed = parseInboundChange(
    change({
      metadata,
      messages: [
        { id: "wamid.a", type: "text" },
        { id: "wamid.b", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "reservas", title: "Reservas" } } },
        { id: "wamid.c", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "sim", title: "Sim" } } },
        { id: "wamid.a", type: "text" },
      ],
    }),
    "messages",
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.messages, [
    { wamid: "wamid.a", kind: "text" },
    { wamid: "wamid.b", kind: "interactive_list" },
    { wamid: "wamid.c", kind: "interactive_button" },
  ]);
  assert.equal(parsed.repeatedMessages, 1);
});

test("tipos não suportados e desconhecidos seguem para a ingestão (que grava o marcador ou ignora)", () => {
  const parsed = parseInboundChange(
    change({
      messages: [
        { id: "w.audio", type: "audio", audio: { id: "media" } },
        { id: "w.loc", type: "location" },
        { id: "w.contacts", type: "contacts" },
        { id: "w.reaction", type: "reaction" },
        { id: "w.system", type: "system" },
        { id: "w.order", type: "order" },
        { id: "w.unknown" },
        { id: "w.weird", type: 42, interactive: "x" },
        { id: "w.button", type: "interactive", interactive: { type: "nfm_reply" } },
      ],
    }),
    "messages",
  );
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.messages.map((message) => message.kind),
    ["media", "location", "contacts", "reaction", "system", "other", "other", "other", "interactive_other"],
  );
  assert.equal(parsed.invalidMessages, 0);
});

test("status de entrega não é mensagem do cliente", () => {
  const parsed = parseInboundChange(
    change({ metadata, statuses: [{ id: "wamid.out", status: "delivered", recipient_id: "5511999990000" }, { id: "wamid.out2", status: "read" }] }),
    "messages",
  );
  assert.deepEqual(parsed, { ok: true, messages: [], invalidMessages: 0, repeatedMessages: 0, statuses: 2, errors: 0 });
});

test("evento sem mensagens e com erros da Meta", () => {
  assert.deepEqual(parseInboundChange(change({ metadata }), "messages"), {
    ok: true,
    messages: [],
    invalidMessages: 0,
    repeatedMessages: 0,
    statuses: 0,
    errors: 0,
  });
  const withErrors = parseInboundChange(change({ metadata, errors: [{ code: 131051 }] }), "messages");
  assert.ok(withErrors.ok);
  assert.equal(withErrors.errors, 1);
});

test("elementos sem id utilizável são contados, os outros seguem", () => {
  const parsed = parseInboundChange(
    change({ messages: [{ type: "text" }, { id: "" }, { id: 7 }, { id: " wamid.x" }, { id: "x".repeat(257) }, "texto", null, { id: "wamid.ok" }] }),
    "messages",
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.messages, [{ wamid: "wamid.ok", kind: "other" }]);
  assert.equal(parsed.invalidMessages, 7);
});

test("estrutura inválida e campo não suportado", () => {
  assert.deepEqual(parseInboundChange(null, "messages"), { ok: false, reason: "invalid_payload" });
  assert.deepEqual(parseInboundChange({ field: "messages" }, "messages"), { ok: false, reason: "invalid_payload" });
  assert.deepEqual(parseInboundChange(change({ messages: { id: "w" } }), "messages"), { ok: false, reason: "invalid_payload" });
  assert.deepEqual(parseInboundChange(change({ statuses: "x" }), "messages"), { ok: false, reason: "invalid_payload" });
  assert.deepEqual(parseInboundChange(change({}, "account_update"), "account_update"), { ok: false, reason: "unsupported_field" });
  // Coluna e payload precisam concordar.
  assert.deepEqual(parseInboundChange(change({}, "account_update"), "messages"), { ok: false, reason: "unsupported_field" });
  assert.deepEqual(parseInboundChange(change({}), null), { ok: false, reason: "unsupported_field" });
});
