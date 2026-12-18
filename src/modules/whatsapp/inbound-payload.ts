import { z } from "zod";

// Lógica pura (sem I/O) — sem `import "server-only"`, testável com `node --test`.

/**
 * Leitura, pelo processador (E2B-2c), da alteração gravada num evento do webhook
 * (`webhook_events.payload` = `entry[].changes[i]`: `{ field, value }`). A
 * notificação já foi dividida por alteração na gravação (0014: uma linha por
 * `entry[].changes[]`, cada uma na organização do seu canal), então vários
 * entries e changes chegam aqui como eventos separados.
 *
 * Esta leitura só decide O QUE processar: quais mensagens (wamid, na ordem da
 * Meta) seguem para a ingestão e o que mais veio junto (status, erros). O
 * conteúdo, o tipo, o telefone, o horário e a organização são lidos pelo banco,
 * do evento persistido (`webhook_ingest_message`, 0015); nada daqui é passado
 * como dado da mensagem. O tipo calculado aqui serve só para contagens no log.
 *
 * `value.statuses[]` são notificações de entrega das mensagens ENVIADAS (sent,
 * delivered, read, failed), nunca mensagens do cliente: ficam no evento bruto
 * até a E2C-1 (D7) e não chegam à ingestão.
 */

/** Tamanho aceito para um wamid (o mesmo de `webhook_ingest_message`). */
export const WAMID_MAX_LENGTH = 256;

/** Classe da mensagem para o log (nunca o conteúdo). A decisão real é da ingestão. */
export type InboundMessageKind =
  | "text"
  | "interactive_list"
  | "interactive_button"
  | "interactive_other"
  | "media"
  | "location"
  | "contacts"
  | "reaction"
  | "system"
  | "other";

export type InboundMessageRef = { wamid: string; kind: InboundMessageKind };

export type InboundChange =
  | {
      ok: true;
      /** Mensagens a ingerir, na ordem da Meta, sem repetir wamid. */
      messages: InboundMessageRef[];
      /** Elementos de `messages[]` sem id utilizável (nenhuma porta os alcança). */
      invalidMessages: number;
      /** wamids repetidos dentro da mesma alteração (ingeridos uma vez). */
      repeatedMessages: number;
      /** `statuses[]` (E2C-1). */
      statuses: number;
      /** `errors[]` da Meta no nível da alteração. */
      errors: number;
    }
  | { ok: false; reason: "unsupported_field" | "invalid_payload" };

const MEDIA_TYPES = new Set(["audio", "image", "video", "document", "sticker"]);

// Só o id decide se a mensagem segue (é por ele que a ingestão a encontra no
// evento). Tipo e `interactive` são lidos com tolerância, só para o log: um
// formato inesperado vira `other`, e a ingestão grava o marcador de "formato não
// suportado".
const messageElement = z.object({
  id: z.string().min(1).max(WAMID_MAX_LENGTH).refine((id) => id.trim() === id, "wamid com espaços nas pontas"),
});
const optionalText = z.string().max(64).optional().catch(undefined);
const messageKindShape = z.object({
  type: optionalText,
  interactive: z.object({ type: optionalText }).optional().catch(undefined),
});

const optionalArray = z.array(z.unknown()).optional();

const changeShape = z.object({
  field: z.string(),
  value: z.object({
    messages: optionalArray,
    statuses: optionalArray,
    errors: optionalArray,
  }),
});

function kindOf(type: string | undefined, interactiveType: string | undefined): InboundMessageKind {
  switch (type) {
    case "text":
      return "text";
    case "interactive":
      if (interactiveType === "list_reply") return "interactive_list";
      if (interactiveType === "button_reply") return "interactive_button";
      return "interactive_other";
    case "location":
      return "location";
    case "contacts":
      return "contacts";
    case "reaction":
      return "reaction";
    case "system":
      return "system";
    default:
      return type && MEDIA_TYPES.has(type) ? "media" : "other";
  }
}

/**
 * Lê uma alteração gravada. `field` é a coluna do evento (o mesmo valor do
 * payload; os dois têm de ser `messages`). Estrutura que não é a da Meta
 * (`value` ausente, `messages`/`statuses`/`errors` que não são lista) →
 * `invalid_payload`; um elemento de `messages[]` sem id é contado em
 * `invalidMessages` e os outros seguem.
 */
export function parseInboundChange(payload: unknown, field: string | null): InboundChange {
  if (field !== "messages") return { ok: false, reason: "unsupported_field" };
  const parsed = changeShape.safeParse(payload);
  if (!parsed.success) return { ok: false, reason: "invalid_payload" };
  if (parsed.data.field !== "messages") return { ok: false, reason: "unsupported_field" };

  const { value } = parsed.data;
  const messages: InboundMessageRef[] = [];
  const seen = new Set<string>();
  let invalidMessages = 0;
  let repeatedMessages = 0;
  for (const element of value.messages ?? []) {
    const message = messageElement.safeParse(element);
    if (!message.success) {
      invalidMessages += 1;
      continue;
    }
    const wamid = message.data.id;
    if (seen.has(wamid)) {
      repeatedMessages += 1;
      continue;
    }
    seen.add(wamid);
    const shape = messageKindShape.safeParse(element);
    const kind = shape.success ? kindOf(shape.data.type, shape.data.interactive?.type) : "other";
    messages.push({ wamid, kind });
  }
  return {
    ok: true,
    messages,
    invalidMessages,
    repeatedMessages,
    statuses: value.statuses?.length ?? 0,
    errors: value.errors?.length ?? 0,
  };
}
