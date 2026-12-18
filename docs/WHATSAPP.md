# WhatsApp Cloud API (E2B-1: webhook e eventos brutos; E2B-2a: ingestão; E2B-2b: automação; E2B-2c: processador)

Estado:

- a aplicação **recebe, autentica e guarda** as notificações da Meta (E2B-1);
- o banco já tem a **porta segura de ingestão** (E2B-2a, 0015): uma mensagem de
  um evento reivindicado vira contato, conversa e mensagem na organização do
  canal;
- e as **portas da automação pelo worker** (E2B-2b, 0016): o motor existente
  responde a essas mensagens, com a regra de mensagem atrasada (N8) e sem gravar
  nada que dependa de envio enquanto não houver provedor (D5);
- e o **processador de eventos** (E2B-2c, 0017): um evento reivindicado vira
  ingestões e automações, e é encerrado, devolvido com espera ou adiado (D5)
  conforme o resultado, com a automação de cada conversa serializada.
  **Ainda não há quem reivindique e processe sozinho** (gatilho e varredura:
  E2B-2d) nem envio (E2C). Nada daqui usa token de envio.

## Peças

| Peça | Onde |
| --- | --- |
| Rota pública | `src/app/api/webhooks/whatsapp/route.ts` (GET verificação, POST notificação) |
| Regras do pedido | `src/modules/whatsapp/webhook-handler.ts` (puro, testável) |
| Assinatura | `src/modules/whatsapp/webhook-signature.ts` (HMAC-SHA256, tempo constante) |
| Configuração | `src/modules/whatsapp/webhook-config.ts` (`WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`) |
| Log técnico | `src/modules/whatsapp/webhook-log.ts` (JSON, só códigos e contagens) |
| Gravação | `src/modules/whatsapp/sql-commands.ts` → `webhook_record_delivery` |
| Pool do sistema | `src/lib/db/worker-pool.ts` (`antero_worker`, `WORKER_DATABASE_*`) |
| Banco | `db/migrations/0014_whatsapp_webhook_events.sql`, `0015_whatsapp_inbound_ingest.sql`, `0016_worker_automation.sql`, `0017_worker_event_processor.sql` |
| Ingestão de uma mensagem | `src/modules/whatsapp/sql-commands.ts` → `ingestWebhookMessage` → `webhook_ingest_message` |
| Automação de uma mensagem | `src/modules/automations/worker-runner.ts` → `runWorkerAutomation` → `worker_automation_*` (0016, trava de envio da 0017) |
| Processador de um evento | `src/modules/whatsapp/process-event.ts` → `processWebhookEvent` (ver "Processador de eventos") |
| Cadastro de canal | `scripts/whatsapp-channel.mjs` (`pnpm whatsapp:channel`) |

## O pedido da Meta

**GET** `/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`:

- token igual a `WHATSAPP_VERIFY_TOKEN` (comparação em tempo constante) → **200**,
  com o `hub.challenge` em texto puro;
- qualquer outro caso → **403**, sem ecoar nada; sem configuração → **503**.

**POST** `/api/webhooks/whatsapp`, nesta ordem:

| Etapa | Falha | Resposta | Grava? |
| --- | --- | --- | --- |
| configuração do webhook | `WHATSAPP_*` ausente/inválida | 503 | não |
| tamanho (Content-Length e leitura em stream) | > 3 MB | 413 | não |
| `X-Hub-Signature-256` sobre o **corpo bruto** | ausente, malformada, diferente, corpo alterado | **401** | **não** |
| JSON (UTF-8) | não é JSON | 400 | não |
| `webhook_record_delivery` (antero_worker) | banco fora, pool sem configuração, tempo esgotado | **503** (a Meta reentrega) | não |
| — | — | **200** (só depois do COMMIT) | sim |

Estrutura inesperada, mas JSON assinado, recebe 200 e vira uma linha `rejected`
(`invalid_payload`), porque reentregar não mudaria nada. Respostas sem
nenhum detalhe interno (`ok`, `unauthorized`, `unavailable`…).

A rota é pública só nesse caminho (`PUBLIC_PREFIXES` em
`src/lib/auth/route-access.ts`); `/api/webhooks` e qualquer outro caminho continuam
exigindo login. Só GET e POST (o resto recebe 405).

## Organização: só pelo canal registrado

O corpo nunca informa a organização. Para cada alteração `entry[].changes[]`:

1. `value.metadata.phone_number_id` → canal `cloud_api` com esse Phone Number ID
   (único entre todas as organizações);
2. a WABA do canal tem de ser `entry[].id`;
3. canal `connected` e organização `active`.

| Situação | Estado | Motivo | Organização gravada |
| --- | --- | --- | --- |
| tudo confere | `received` | — | sim |
| número sem canal | `rejected` | `unknown_channel` | não |
| número de um canal, WABA de outra conta | `rejected` | `waba_mismatch` | **não** (nenhuma das duas) |
| canal desconectado | `rejected` | `channel_disconnected` | sim (é dela) |
| organização suspensa | `rejected` | `organization_inactive` | sim |
| campo que não é `messages` | `rejected` | `unsupported_field` | não |
| sem Phone Number ID | `rejected` | `missing_phone_number_id` | não |
| estrutura inválida / mais de 1000 alterações | `rejected` | `invalid_payload` / `too_many_changes` | não |

Uma notificação com números de duas organizações vira linhas separadas, cada uma
na sua. Nada fora de `webhook_events` é alterado pelo registro.

## Regras do canal cloud_api (0014)

- `external_account_id` = Phone Number ID, `external_business_account_id` = WABA,
  ambos numéricos e obrigatórios em `cloud_api` (canais `development` não têm WABA);
- Phone Number ID **único** entre canais `cloud_api` de qualquer organização;
- uma WABA pertence a **uma** organização (gatilho, com trava por WABA);
- organização, provedor, Phone Number ID e WABA de um canal `cloud_api` **não
  mudam** depois de criado (`WH011`): trocar o número é cadastrar outro canal.
  O status (`connected`/`disconnected`) pode mudar.

## Duplicidade e durabilidade

- Chave: sha256 da alteração em forma canônica (jsonb) com a WABA. Reentrega,
  mesmo com outra formatação, conta como duplicata e não grava de novo; 20
  reentregas simultâneas viram uma linha (testado).
- A idempotência por mensagem (wamid) é a de `messages` (0003), usada na E2B-2.
- O 200 só sai depois do COMMIT. Sem banco, 503: a Meta reentrega com espera
  crescente por até 7 dias. Uma indisponibilidade curta não perde mensagem.
- Nada depende de memória depois da resposta: o evento `received` fica no banco
  até alguém o tratar.

## Fila (0014; usada pelo processador da E2B-2c)

- `webhook_claim_events(limite 1–100, prazo 10–900 s)`: reivindica pendentes com
  `FOR UPDATE SKIP LOCKED`, gera um `claim_token` e conta uma tentativa.
- `webhook_finish_event(id, token, resultado, motivo)`:
  - `processed`, `rejected` ou `failed` (os dois últimos com motivo em código);
  - `retry`: volta à fila com espera de 30 s, 1 min, 2 min… até 1 h;
  - quem perdeu o prazo e foi substituído recebe `WH001`;
  - repetir o encerramento com o mesmo token não muda nada.
- Prazo vencido (processo que caiu) volta à fila; na 10ª tentativa vira `failed`
  (`max_attempts`).
- `webhook_defer_event(id, token, 'provider_unavailable')` (0017): volta à fila
  **sem gastar a tentativa**, em 15 min, até 24 h desde a chegada do webhook;
  depois `failed`/`provider_unavailable` (D5; ver "Processador de eventos").

## Ingestão de uma mensagem (E2B-2a, 0015)

```sql
webhook_ingest_message(p_event_id bigint, p_claim_token uuid, p_wamid text)
  returns (outcome, reason, organization_id, whatsapp_account_id, contact_id,
           conversation_id, message_id, hold_id, duplicate, reopened,
           provider_time_status, identity_note)
```

Só `antero_worker` executa. O chamador informa **qual** mensagem (wamid) de
**qual** evento reivindicado quer ingerir; organização, canal, telefone, nome,
texto, tipo e horário saem da linha persistida em `webhook_events`, nunca de
parâmetros. Ordem das conferências:

1. evento existe (`P0002`), está `received`, com **este** token e prazo ainda
   válido (`WH001`); campo `messages` (`WH003`); o wamid está em
   `value.messages` do evento (`WH002`); canal `cloud_api` (`WH004`, recusa
   `development`). Parâmetros ausentes ou wamid fora de 1–256 caracteres: `22023`;
2. situação **atual**: mesmos ids do canal no evento, canal `connected`,
   organização `active`, módulo Atendimento **ou** Automações ligado. Senão
   `rejected` (`channel_mismatch`, `channel_disconnected`,
   `organization_inactive`, `modules_disabled`), sem gravar nada;
3. reação e mensagem de sistema: `ignored` (`reaction`, `system`), sem gravar.
   Ficam no evento bruto (30 dias);
4. trava por (canal, wamid): mensagem existente → `duplicate`; retenção
   existente → `held` com `duplicate = true`;
5. identidade e conteúdo (abaixo): o que não for seguro vira retenção (`held`);
6. senão `created` (contato e conversa por `ingest_inbound_internal`, o mesmo
   corpo da porta do simulador; conversa resolvida é reaberta).

| Tipo da Meta | Conteúdo gravado |
| --- | --- |
| `text` | o corpo (1–4096 após trim). Vazio → retida `invalid_content`; acima de 4096 → retida `content_too_long` (inteira, **nunca cortada** em `messages`) |
| `interactive` `list_reply`/`button_reply` | o título; o id escolhido em `interaction_reply_id` |
| `audio`, `image`, `video`, `document`, `sticker`, `location` | `[Áudio recebido — conteúdo indisponível no Antero]` etc.; a legenda de imagem, vídeo ou documento vem depois do marcador, cortada para caber em 4096 |
| qualquer outro (`contacts`, `button` de template, `order`, `unsupported`, outro `interactive`) | `[Mensagem recebida — formato não suportado]` |
| `reaction`, `system` | nada (`ignored`) |

O tipo original fica em `messages.provider_message_type` (o `message_type` da
recebida continua `text`). Na E2B-2b o motor só deve tratar como resposta do
cliente `text` e `interactive` com `interaction_reply_id`; marcador e legenda
nunca são resposta. Nenhuma mídia é baixada.

### Identidade do contato e BSUID

- O telefone (`messages[].from`, o `wa_id`) continua sendo a identidade: contato
  por (organização, `+` + `from`), como antes. O `wa_id` é usado como a Meta
  manda (sem ajustar o 9º dígito), porque é para ele que se responde.
- O nome (`contacts[].profile.name`, até 256) só entra na **criação** do contato.
- BSUID (`messages[].from_user_id` ou `contacts[].user_id`). O que a documentação
  da Meta diz (lida em 2026-11-27): "código do país + ponto + até 128
  alfanuméricos" (variante parent com `ENT.`), **escopo do portfólio
  empresarial**, regenerado quando o usuário troca de número. A organização não
  é o portfólio, e a mesma página fala em "per-phone-number BSUID" no Contact
  Book sem conciliar. Por isso:
  - formato conservador (`[A-Za-z0-9.]`, até 160) e **nenhum índice único**;
  - gravado em `contacts.whatsapp_user_id` só quando o campo está vazio; nunca
    sobrescrito, nunca usado para unir contatos;
  - fora do formato: descartado, a mensagem segue pelo telefone
    (`identity_note = bsuid_invalid`);
  - **política conservadora (MVP): qualquer divergência retém** a mensagem por
    `identity_conflict`, sem tocar no contato nem no histórico:

    | Situação | Resultado | `identity_note` |
    | --- | --- | --- |
    | telefone válido, contato com o **mesmo** BSUID | ingere | — |
    | telefone válido, contato **sem** BSUID | ingere e preenche o BSUID | — |
    | mensagem **sem** BSUID | ingere pelo telefone (como antes) | — |
    | contato do telefone com **outro** BSUID | retida | `bsuid_mismatch` |
    | BSUID já é de **outro** contato da organização | retida | `bsuid_in_use` |
    | a notificação traz dois BSUIDs para a mensagem | retida | `bsuid_contradiction` |
    | sem telefone válido | retida (`missing_phone`/`invalid_phone`) | — |

    O BSUID recebido fica na retenção (`provider_user_id`), nunca descartado.
    `identity_note` volta só no resultado da função: o processador registra o
    código, **nunca** telefone, BSUID ou nome em log.
  - **Limitação aceita no MVP:** o BSUID é gravado sem o escopo (portfólio/WABA).
    Uma pessoa que fala com canais de **portfólios diferentes** da mesma
    organização tem BSUIDs diferentes, e a política acima retém essas mensagens
    legítimas. Reavaliar (identidade por escopo empresarial) **antes de operar
    com mais de um portfólio**. Número reciclado (outra pessoa no mesmo número) é
    o caso que a política protege;
  - `parent_user_id` não é guardado.
- Sem telefone (usuário com nome de usuário, Meta desde 2026) ou telefone fora do
  E.164: retida (`missing_phone` / `invalid_phone`). **Nenhum contato fictício.**

### Horário da Meta e janela de 24 h

- `messages[].timestamp` (segundos Unix em texto) é **válido** se cair entre 30
  dias antes e 5 minutos depois da **chegada do webhook**
  (`webhook_events.received_at`), não do processamento da fila. 30 dias cobrem
  com folga a reentrega da Meta (até 7 dias); 5 minutos cobrem relógio
  adiantado. Fora disso: `out_of_range`; não numérico: `invalid`; ausente:
  `missing`. A mensagem entra mesmo assim, com `provider_sent_at` nulo.
- `messages.provider_sent_at` (só válido) e `messages.webhook_received_at`
  (sempre, nas recebidas pela Cloud API) preservam os dois horários.
- **Janela de 24 h de canal `cloud_api`** (`send_conversation_reply` e o detalhe
  da Inbox, mesma regra): o maior `least(provider_sent_at, webhook_received_at)`
  das recebidas com horário válido. Sem nenhum, **não há janela**. Atrasada não
  prolonga, fora de ordem não encurta, relógio adiantado não passa da chegada.
- Canal `development`: a regra anterior (última recebida por `created_at`).
- A ordem da fila e da Inbox continua a de chegada (`arrival_order`,
  `created_at`, `last_message_at = now()`): uma mensagem atrasada não faz a
  conversa regredir.

### Retenções (`webhook_message_holds`)

| Item | Regra |
| --- | --- |
| Finalidade | guardar mensagem **válida** que não pôde virar conversa com segurança, para recuperação futura (suporte completo a BSUID, correção manual) |
| Motivos | `missing_phone`, `invalid_phone`, `invalid_content`, `content_too_long` (texto acima de 4096), `identity_conflict` |
| Estados | `held` (aguardando); `resolved` (virou mensagem, `resolved_message_id`); `discarded`. Só `held` existe nesta entrega: **não há recuperação automática nem tela** |
| Conteúdo | só o elemento `messages[i]` e o `contacts[j]` correspondente, o wamid, o BSUID válido, os horários e o tipo; não a notificação inteira |
| Limites | `message` até **512 KiB**, `contact` até **16 KiB** (`pg_column_size`, o mesmo que a constraint mede; `webhook_hold_copy` confere antes de gravar). Um texto de 65.536 caracteres (limite usual do aplicativo; a documentação da Meta lida não fixa um máximo para mensagens recebidas) cabe inteiro, mesmo em emoji (~256 KiB). O limite do corpo do webhook (3 MB) não mudou |
| Acima do limite | cópia **limitada**, marcada `message_storage`/`contact_storage = 'size_limited'`: só identificação (`id`, `from`, `from_user_id`, `timestamp`, `type`; contato: `wa_id`, `user_id`, `profile_name_prefix`), cada campo cortado, e os primeiros 4096 caracteres do texto em `text_body_prefix`. Fora do formato da Meta de propósito: `webhook_message_content` a lê como `invalid`, então nunca vira mensagem nem resposta de automação. Nunca erro de constraint, descarte ou retentativa |
| Rastreabilidade | sempre `message_original_bytes` e `message_sha256` (texto canônico `jsonb::text` do elemento **original**) e `contact_original_bytes`. **Limitação:** o original de uma cópia limitada só existe no evento bruto, que some na purga de 30 dias; depois disso, só o hash e o tamanho |
| Evento de origem | `event_id` anulável, `ON DELETE SET NULL`: a retenção **sobrevive** à purga de 30 dias dos eventos (testado) |
| Consistência | FKs compostas: canal e evento da mesma organização; mensagem resolvida do mesmo canal; um wamid por canal (único) |
| Prazo | 90 dias desde `created_at` (índice pronto). A purga é entrega própria |
| Acesso | RLS sem política e nenhum privilégio: nem `antero_app` (owner, admin da plataforma), nem `antero_auth`, nem `antero_worker` leem. Só manutenção (`antero_migrator`) |
| Repetição | uma mensagem retida continua retida mesmo se chegar de novo com telefone (sem recuperação automática) |

### Concorrência

- A trava consultiva por (canal, wamid) é a mesma da ingestão interna: mensagem
  existente, retenção existente e ingestão nova se excluem. Testado com 20
  chamadas simultâneas, 5 eventos com a mesma mensagem e corridas entre o
  caminho com telefone e o sem telefone (nunca mensagem e retenção juntas).
- Quando há BSUID, a decisão de identidade é tomada sob duas travas a mais,
  **sempre nesta ordem**: (canal, wamid) → (organização, telefone) →
  (organização, BSUID) → linhas (contato, conversa). O mesmo telefone com
  BSUIDs diferentes e o mesmo BSUID em telefones diferentes nunca são decididos
  por duas transações ao mesmo tempo; a segunda enxerga o BSUID que a primeira
  gravou e é retida. Ordem fixa e uma trava de cada tipo por chamada: sem ciclo,
  sem deadlock (testado com telefones e BSUIDs cruzados em paralelo).
- Defesa: se o BSUID do contato mudar sob a trava (ninguém mais o grava),
  `WH005 identity_race` desfaz a transação inteira, sem mensagem contraditória.
- **Uma ingestão por transação** (o `workerQuery` usa autocommit). Várias
  ingestões numa só transação acumulariam travas fora da ordem.
- O evento fica `FOR SHARE` durante a ingestão: várias mensagens do mesmo evento
  entram em paralelo, mas uma nova reivindicação ou o encerramento esperam.
- Nenhuma trava global: organizações e canais diferentes não se esperam.

## Automação pelo worker (E2B-2b, 0016)

O motor de automações (o mesmo do simulador e da prévia) atende as mensagens
recebidas pela Cloud API por quatro portas do `antero_worker`, cascas finas sobre
as funções internas da 0010. **Ainda não há quem as chame** (consumidor da fila:
E2B-2c/2d) nem provedor de envio (E2C-1). Na aplicação:
`runWorkerAutomation({ eventId, claimToken }, messageId)` em
`src/modules/automations/worker-runner.ts`, sobre o executor compartilhado
(`executor.ts`).

### Portas

```sql
worker_automation_prepare(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
  returns (action, reason, organization_id, conversation_id, session_id, session_revision,
           flow_id, flow_version_id, definition, state, message_content, attendance_enabled,
           input_message_id, input_kind, input_reply_id, input_provider_message_type, input_timing,
           pending_replies)   -- jsonb: respostas da conversa `pending` e nunca liberadas (recuperação)

worker_automation_commit(p_event_id bigint, p_claim_token uuid, p_message_id uuid,  -- = input_message_id
  p_session_id uuid, p_expected_revision integer, p_flow_version_id uuid,
  p_status automation_session_status, p_step_id text, p_state jsonb, p_reason text, p_outputs jsonb)
  returns (message_id, message_type, content, payload, whatsapp_account_id, provider,
           external_account_id, recipient_phone_number)               -- respostas `pending`, em ordem

worker_automation_begin_delivery(p_event_id bigint, p_claim_token uuid, p_message_id uuid)  -- resposta
  returns boolean

worker_automation_record_delivery(p_message_id uuid, p_delivery_status message_delivery_status,
  p_external_message_id text default null)
  returns message_delivery_status
```

| Porta | Faz | Exige a reivindicação? |
| --- | --- | --- |
| prepare | `automation_prepare_internal` (trava a conversa, escolhe a pendente mais antiga) + entrada do motor + N8 + respostas a recuperar | sim, e a **própria** mensagem tem de estar no evento |
| commit | revalida o horário da entrada com a conversa travada (`AU006`) e chama `automation_commit_internal` (entrada, sessão, revisão, versão: `AU005`/`AU006`) | sim; a entrada é a que o banco escolhe (a pendente mais antiga da conversa coberta pelo evento), nunca uma qualquer: outra mensagem recebe `AU005` |
| begin_delivery | `automation_begin_delivery_internal` (organização, Automações, canal, atendente); liberada → `delivery_attempted_at` | sim: só quem processa o evento envia |
| record_delivery | `automation_record_delivery_internal`: só resposta da automação de canal `cloud_api` (`AU014`), só depois de liberada (`AU015`, para `sent` **e** `failed`), só `pending` muda (resultado final não regride, id externo não é trocado, repetir devolve o gravado) | **não** (decisão aprovada): um envio que aconteceu é gravado mesmo com o prazo vencido |

### Escopo (organização, canal, conversa)

Nada vem de parâmetro além de **qual** evento, token e mensagem.
`worker_automation_scope_internal` confere, nesta ordem: parâmetros (`22023`),
evento (`P0002`), reivindicação válida deste token (`WH001`), campo `messages`
(`WH003`), canal da mensagem `cloud_api` (`AU014` para `development`), mensagem do
mesmo canal e organização do evento e numa conversa que contém uma mensagem
recebida do evento (`WH002`). Mensagem inexistente, de outra organização ou de
outra conversa recebem o **mesmo** `WH002`. O evento fica `FOR SHARE` durante a
chamada, como na ingestão.

### Entrada do motor

| `input_kind` | Quando | O motor recebe |
| --- | --- | --- |
| `text` | `provider_message_type = 'text'` | o texto |
| `selection` | `interactive` com `interaction_reply_id` (lista ou botão) | o **id** da opção (`input_reply_id`); o título exibido fica só no histórico |
| `unsupported` | áudio, imagem, vídeo, documento, figurinha, localização, contato, outros (marcador da 0015, com ou sem legenda) | nada interpretável: com Atendimento, encaminha (`unsupported_content`, com a mensagem de encaminhamento do fluxo); sem Atendimento, ao começar apresenta a etapa inicial e, no meio, conta como resposta inválida |

Mensagens retidas (`identity_conflict`, `missing_phone`, `invalid_phone`,
`invalid_content`, `content_too_long`, cópias `size_limited`) não viram mensagem
e por isso nunca chegam ao motor (sem `message_id`, nenhuma porta as alcança).
Reação e mensagem de sistema são `ignored` na ingestão.

### Mensagem atrasada (N8, aprovada em 2026-12-01)

Medido entre o horário **efetivo** da Meta e a **chegada do webhook**
(`webhook_received_at`), nunca o processamento da fila. Horário efetivo =
`least(provider_sent_at, webhook_received_at)`, a mesma regra da janela de 24 h
(0015): um relógio até 5 min adiantado (aceito pela 0015) nunca passa da
chegada. Avaliado na entrada que o passo vai processar, no prepare e de novo no
commit.

| `input_timing` | Regra | `reason` |
| --- | --- | --- |
| `on_time` | chegada − horário efetivo ≤ 15 min | a automação segue |
| `late` | chegada − horário efetivo > 15 min | `late_message` |
| `unverified` | sem horário válido: ausente, não numérico, mais de 30 dias antes ou mais de 5 min depois da chegada (`provider_sent_at` nulo, 0015) | `unverified_time` |
| `out_of_order` | horário efetivo pelo menos 1 s anterior ao da última mensagem que a sessão ativa já processou (comparação no segundo: é a resolução do horário da Meta) | `out_of_order` |

Fora de `on_time`, a automação **não começa nem avança**, e o motivo fica
identificável numa sessão `interrupted` (`end_reason`) com a execução
`interrupted` da mensagem (o resumo da automação na Inbox mostra "mensagem chegou
com atraso", "horário da mensagem não verificável" ou "mensagem fora de ordem"):

- sessão ativa: interrompida com o motivo; com Atendimento, conversa
  `bot → waiting` (a equipe recebe; evento "passou para a equipe");
- sem sessão: nada começa; uma sessão já nasce `interrupted` só para registrar o
  motivo e a execução; com Atendimento a conversa continua `waiting`;
- **sem o módulo Atendimento**, não há equipe: a conversa é resolvida sem
  resposta, sem evento de "passou para a equipe" e sem atendente; a mensagem do
  cliente continua no histórico, nenhuma resposta é criada, e a próxima mensagem
  reabre o ciclo e recomeça o fluxo (testado). O registro do atendimento mostra o
  evento sem usuário de "concluiu", que não é um atendimento humano;
- nada é enviado, então isso funciona mesmo sem provedor;
- reprocessar responde `already_processed` (há execução), sem decidir de novo.

Horário ausente ou inválido vai para a equipe (aprovado): a 0015 deixa a
mensagem entrar sem `provider_sent_at`, e não há como provar que ela é recente.
Uma mensagem processada muito depois da **chegada** (fila parada, worker fora do
ar) **não** é atrasada pela N8 (aprovado): o atraso da Meta foi pequeno. O atraso
interno é tratado pela E2C-1 junto com a janela de 24 h (abaixo).

### Provedor indisponível (D5, aprovada em 2026-12-01)

Até a E2C-1, `providerFor("cloud_api")` lança `ProviderUnavailableError`.
`runWorkerAutomation` consulta o provedor **antes** de gravar:

- passo que planejou alguma resposta: **não é gravado** (`{ action: "none",
  reason: "provider_unavailable" }`). Nenhuma execução, sessão, resposta ou
  mudança de estado; a mensagem continua pendente e, quando houver provedor, é
  processada na ordem, sem duplicar (a execução tem `UNIQUE (message_id)`);
- **exceção, encaminhamento para a equipe** (`handed_off`: pedido de atendente,
  mídia, etapa de encaminhamento, respostas inválidas ou limite de turnos, só com
  o módulo Atendimento): o encaminhamento não depende do aviso ao cliente. O
  passo é gravado **sem as respostas** (sessão `handed_off`, conversa `waiting`,
  histórico preservado, nenhuma mensagem fictícia; `suppressedReplies` no
  resultado). O fluxo não continua como se o cliente tivesse recebido o aviso:
  a sessão termina ali;
- passo sem resposta (N8, fluxo pausado, módulo desligado, falha do motor):
  gravado normalmente;
- nenhum envio é registrado como `sent` sem ter passado pela trava
  (`AU015`), nenhuma resposta fictícia é criada, e o canal `development` (o
  simulador) não muda.

Nos testes, um provedor controlado é injetado (`options.providerFor`).

### Recuperação e envio no máximo uma vez

| Queda | Estado gravado | O que acontece depois |
| --- | --- | --- |
| antes do commit | nada (o prepare só grava interrupções, que valem sozinhas) | reprocessar executa o passo |
| depois do commit, antes de `begin_delivery` | execução e respostas `pending`, `delivery_attempted_at` nulo | reprocessar qualquer mensagem do evento: o prepare devolve essas respostas em `pending_replies` e o executor as entrega **antes** de qualquer passo novo, cada uma pela trava (no máximo uma vez, mesmo com reprocessamentos simultâneos; testado com 3). Sem provedor, ficam para depois |
| depois de `begin_delivery`, antes do provedor | `pending` + `delivery_attempted_at` | **nunca reenviada** (pode ter saído). Risco aceito: se a queda foi antes da chamada, a resposta não sai |
| provedor confirmou | `sent` + id externo | — |
| provedor lançou (resultado incerto) | `pending` + `delivery_attempted_at` (`uncertainDeliveries`) | nunca reenviada; não é registrada como sucesso nem como falha |
| provedor recusou (`ok: false`) | `failed` | — |
| falha ao gravar o resultado de um envio confirmado | `pending` + `delivery_attempted_at` | igual ao incerto; o id externo só reaparece pela conciliação |
| reivindicação perdida no meio | o que não foi liberado: `pending` sem marca | volta pela recuperação no próximo processamento |
| trava recusou (organização suspensa, Automações desligado, canal desconectado, atendente) | `failed` | nunca enviada |
| resposta que não é mais atual (0017: passo posterior, interrupção N8, fluxo pausado, conversa resolvida ou reaberta) | `failed` | nunca enviada |

Respostas incertas (`pending` com `delivery_attempted_at`) são identificáveis por
essa condição, não voltam para a recuperação e **não bloqueiam** nada: as
mensagens seguintes da conversa são processadas normalmente. A conciliação delas
é obrigatória antes do piloto (E2C-1). A ordem entre dois workers que recuperam
a mesma conversa **ao mesmo tempo** é melhor esforço (cada resposta sai uma vez,
mas duas podem trocar de lugar); o processador da E2B-2c evita isso com a trava
da conversa (ver "Serialização por conversa").

### Concorrência e idempotência

- Uma execução por mensagem (`automation_executions UNIQUE (message_id)`): a
  mesma mensagem, a reentrega da Meta (`duplicate` na ingestão) ou duas chamadas
  ao mesmo tempo produzem uma execução e um conjunto de respostas (testado com 6
  chamadas simultâneas).
- Mensagens da mesma conversa em paralelo: quem obtém a trava processa a fila em
  ordem de chegada; o commit de quem perdeu recebe `AU005`/`AU006` e não grava
  nada.
- Revisão desatualizada: `AU005`. Atendente assumindo: o gatilho da 0010
  interrompe a sessão, o prepare responde `not_eligible` e a trava de envio
  barra o que ainda não saiu.
- Travas, sempre nesta ordem: evento `FOR SHARE` → conversa `FOR UPDATE` →
  sessão (a mesma da ingestão: evento → mensagem/contato → conversa). Nenhuma
  trava global; organizações e conversas diferentes não se esperam.
- Autocommit: as interrupções feitas pelo prepare (fluxo pausado, módulo
  desligado, N8) valem sozinhas; o commit é atômico.

### Contrato para o processador (E2B-2c)

Implementado em `processWebhookEvent` (ver "Processador de eventos", com a
classificação definitiva). Contrato original, por evento reivindicado, para cada wamid em `value.messages`, **uma chamada por
vez**:

1. `ingestWebhookMessage` (0015);
2. se `created` **ou** `duplicate` (a reentrega recupera uma queda entre a
   ingestão e a automação), `runWorkerAutomation(contexto, message_id)`;
   `held`, `ignored` e `rejected` não acionam a automação;
3. `webhook_finish_event` no fim.

| Resultado / erro | Origem | O que fazer |
| --- | --- | --- |
| `{ action: "start" \| "advance", … }` | automação | registrar contagens (`sent`, `failedDeliveries`, `blockedDeliveries`, `uncertainDeliveries`, `suppressedReplies`) |
| campo `recovered` (em qualquer resultado) | respostas de uma execução anterior entregues nesta chamada | registrar contagens |
| `none` / `already_processed`, `not_eligible`, `no_flow`, `module_disabled`, `flow_paused`, `organization_inactive`, `channel_unavailable`, `late_message`, `unverified_time`, `out_of_order` | automação | nada a fazer (já tratado) |
| `none` / `provider_unavailable` | D5 | a mensagem continua pendente; repetir depois (política de retry: E2B-2c) |
| `none` / `execution_error` | a falha não pôde ser registrada | repetir depois |
| `WorkerAutomationError` `claim_lost` (`WH001`) | prazo vencido ou outro worker | não encerrar o evento com este token; ele volta à fila |
| `not_in_event` (`WH002`), `unsupported_field` (`WH003`), `provider_not_allowed` (`AU014`), `not_found` (`P0002`), `invalid_input` (`22023`) | erro de programação do processador | `failed` com o código; não repetir |
| `WH005` `identity_race` | ingestão (0015) | a transação foi desfeita; repetir a ingestão (não deveria acontecer) |
| outro erro (banco indisponível, tempo esgotado) | infraestrutura | nada ficou pela metade; `retry` |

O log do worker leva só códigos (SQLSTATE, nome do erro), nunca conteúdo,
telefone ou payload.

### Contrato para o provedor (E2C-1)

- Implementar `MessagingProvider` para `cloud_api` em `providerFor`; enquanto
  ele lançar `ProviderUnavailableError`, vale o D5.
- `send` resolve `{ ok: true, externalMessageId }` (wamid da Meta) só quando a
  Meta aceitou; `{ ok: false, reason }` só quando **com certeza** não saiu (erro
  definitivo ou retentável já esgotado, N9: até 3 tentativas só em erro
  explícito retentável); **lançar** quando o resultado é incerto. O executor
  grava `sent`/`failed` ou deixa `pending` conforme isso.
- **Obrigatório antes do piloto:** conciliar as respostas `pending` com
  `delivery_attempted_at` (incertas) pelos `statuses[]` do webhook e torná-las
  visíveis à operação; nunca reenviar uma delas automaticamente.
- Imagens do painel (`mediaId`): ainda recusadas por `toCloudApiMessage` (E2C-3).
- **Janela de 24 h (obrigatório na E2C-1).** A E2B-2b não confere a janela para
  as respostas da automação. A E2C-1 deve:
  - revalidar a janela imediatamente antes de liberar ou realizar um envio real
    (na trava de envio, com a regra da 0015: maior
    `least(provider_sent_at, webhook_received_at)` das recebidas com horário
    válido);
  - considerar indisponibilidade prolongada e atraso interno da fila (uma
    resposta gravada dentro da janela pode só ir ao provedor depois dela);
  - não enviar mensagem livre fora da janela;
  - nunca usar horário inválido ou ausente para autorizar envio (sem horário
    válido, não há janela);
  - tratar respostas que ficaram `pending` até depois do fim da janela (barrar e
    registrar como falha, sem enviar);
  - não registrar sucesso quando o envio foi barrado.

**Nenhum caminho envia mensagem real hoje:** `providerFor("cloud_api")` lança
`ProviderUnavailableError`, o único chamador de `runWorkerAutomation` é o
processador (`processWebhookEvent`), que nada aciona sozinho até a E2B-2d, e
nenhuma credencial de envio é lida.

### Limitações conhecidas

- Fora de ordem é conservador: duas mensagens rápidas que a Meta entrega
  trocadas (com pelo menos 1 s de diferença) podem encaminhar uma conversa que o
  robô seguiria.
- Sem Atendimento, uma mensagem atrasada resolve a conversa; uma mensagem
  recente que já estava pendente junto dela não recebe resposta (a próxima
  reabre o ciclo).
- Entrega no máximo uma vez: uma queda entre a liberação e a chamada ao provedor
  faz a resposta não ser enviada (fica incerta), até a conciliação da E2C-1.
- Sem provedor, o encaminhamento acontece sem o aviso ao cliente (o cliente não
  é informado de que a equipe vai responder).
- O motor não distingue "toque numa lista antiga": um id que exista no menu
  atual é aceito.
- Sem provedor, uma conversa de canal `cloud_api` cujo próximo passo precisa
  responder (e não é encaminhamento) fica parada, com a mensagem pendente.

## Processador de eventos (E2B-2c, 0017)

Liga a fila (0014), a ingestão (0015) e a automação (0016) para **um evento já
reivindicado**. Não reivindica sozinho nem roda em segundo plano: quem decide
quando reivindicar e processar (gatilho `after()`, varredura periódica,
encerramento controlado, purga) é a **E2B-2d**. Nenhum caminho envia mensagem
real: sem o provedor da E2C-1, vale o D5.

| Peça | Onde |
| --- | --- |
| Interface (servidor) | `src/modules/whatsapp/process-event.ts`: `claimWebhookEvents`, `processWebhookEvent` |
| Regras (puro, testável) | `src/modules/whatsapp/event-processor.ts`: `processClaimedEvent`, `classifyProcessorError` |
| Leitura do payload (puro, Zod) | `src/modules/whatsapp/inbound-payload.ts`: `parseInboundChange` |
| Log técnico (puro) | `src/modules/whatsapp/processor-log.ts` |
| Fila (SQL) | `src/modules/whatsapp/sql-commands.ts`: `claimWebhookEvents`, `finishWebhookEvent`, `deferWebhookEvent` |
| Trava da conversa | `src/lib/db/worker-pool.ts`: `withWorkerConversationLock` |
| Banco | `db/migrations/0017_worker_event_processor.sql` |

### Interface para a E2B-2d

```ts
for (const event of await claimWebhookEvents({ limit, leaseSeconds })) {   // 1–100, 10–900 s
  const result = await processWebhookEvent(event);   // nunca lança; um por vez ou em paralelo
}
```

`processWebhookEvent(event, { providerFor?, engine?, lockWaitMs?, maxAutomationPasses? })`
devolve `{ eventId, outcome, reason, status, counts }`. As opções existem para
os testes (provedor controlado, motor) e para ajuste. O processador só usa do
evento o id, o token, o campo e o payload para saber **quais** wamids ingerir;
organização, canal, telefone, conteúdo e horário são lidos pelas portas, do
evento persistido, e cada porta confere a reivindicação (token + prazo). Um
payload adulterado pelo chamador não alcança outra organização (`WH002`,
testado).

O prazo da reivindicação (`leaseSeconds`) precisa cobrir o processamento do
evento (ingestão, automação e entregas). Quando ele vence no meio, as portas
recusam (`WH001`), o processador para sem encerrar e o evento volta à fila.

### Reivindicação vencida × substituída (revisão de 2026-12-18)

| Operação | Vencida, ninguém reivindicou de novo | Substituída (token novo) |
| --- | --- | --- |
| ingestão (0015), `worker_automation_prepare`/`commit`/`begin_delivery` (0016/0017) | recusa (`WH001`): confere token **e** prazo | recusa (`WH001`) |
| `worker_automation_record_delivery` (resultado de um envio já liberado) | **aceita** (E2B-2b: o resultado do que já saiu é sempre gravado) | aceita |
| `webhook_finish_event` (0014) e `webhook_defer_event` (0017) | **aceita** (contrato da 0014: só o token conta) | recusa (`WH001`) |

Encerrar com a reivindicação vencida e ainda não substituída é intencional e
seguro **porque o processador só encerra depois de todo o trabalho ter sido
feito com a reivindicação válida**: todo trabalho recuperável passa por uma
porta que confere o prazo; se uma delas recusa (`WH001`) ou a automação para
no meio (`interrupted`), o processador devolve `claim_lost` e não chama
`finish` nem `defer`. A atomicidade é do banco (evento `FOR UPDATE`; a
reivindicação nova troca o token na mesma linha, `FOR UPDATE SKIP LOCKED`), não
de um relógio do JavaScript. Consequências:

- quem perdeu a reivindicação não encerra, não adia nem devolve tentativa do
  evento de outro (token diferente: `WH001`; pgTAP 170);
- o adiamento vale **uma vez** por reivindicação: o primeiro limpa
  `claimed_until`, o segundo recebe `WH001`, e só então a tentativa é devolvida
  (o contador nunca desce duas vezes pela mesma reivindicação);
- se a varredura de `max_attempts` da 0014 encerrou o evento (prazo vencido na
  10ª tentativa, mesmo token), `finish`/`defer` devolvem o estado gravado sem
  mudar nada; o processador informa `claim_lost`/`already_closed` em vez de
  fingir que o seu encerramento valeu.

### Leitura do payload

Cada evento é **uma** alteração (`entry[].changes[i]`): a gravação (0014) já
divide uma notificação com vários entries e changes em eventos separados, cada
um na organização do seu canal (testado com duas WABAs na mesma notificação).

| Conteúdo | Tratamento |
| --- | --- |
| `value.messages[]` | cada elemento com `id` (1–256, sem espaços nas pontas) vira uma ingestão, **na ordem da Meta**; wamid repetido na mesma alteração, uma vez só |
| texto, lista, botão, mídia, localização, contato, reação, sistema, tipo desconhecido | todos seguem para a ingestão, que decide (conteúdo, marcador de "não suportado", `ignored` para reação e sistema, retenção). O tipo lido aqui só entra nas contagens do log |
| elemento sem `id` utilizável | contado (`invalidMessages`); os demais seguem; o evento termina `failed`/`invalid_message` |
| `value.statuses[]` | **não** é mensagem do cliente: nunca vai para a ingestão. Fica no evento bruto até a E2C-1 (D7). Evento só com status: `rejected`/`statuses_not_supported` |
| sem mensagens nem status (só `errors[]` ou vazio) | `rejected`/`no_messages` |
| `value` ausente, `messages`/`statuses`/`errors` que não são lista | `rejected`/`invalid_payload` |
| campo diferente de `messages` | `rejected`/`unsupported_field` (a gravação já os rejeita) |

Nenhum evento é descartado em silêncio: todo encerramento tem um motivo em
código, e o evento bruto fica pelos 30 dias da retenção.

### Por mensagem

1. `webhook_ingest_message` (uma chamada, autocommit);
2. se `created` **ou** `duplicate`: `runWorkerAutomation` da conversa, sob a
   trava da conversa, todas as chamadas na conexão da trava. A duplicata
   **também** aciona: recupera uma queda entre a ingestão e a automação (a
   execução tem idempotência própria). `held`, `ignored` e `rejected` não acionam;
3. se a automação parou no teto de passos (`incomplete`: rajada ou backlog de
   respostas), ela é chamada de novo, até `maxAutomationPasses` (padrão 3);
   depois disso o evento volta com `retry`/`automation_backlog`.

### Resultados e encerramento

O evento é encerrado pelo caso mais urgente entre as mensagens:

| Ordem | Situação | Encerramento | `outcome` |
| --- | --- | --- | --- |
| 1 | reivindicação perdida (`WH001` em qualquer porta, ou automação cortada no meio, `interrupted`) | **nenhum** (quem perdeu não encerra o trabalho de outro; o evento volta pelo prazo vencido) | `claim_lost` |
| 2 | erro de contrato do evento inteiro: `WH003`, `WH004`, `AU014`, `42501` | `failed` com o código | `failed` |
| 3 | transitório: banco indisponível (`infrastructure_error`: sem SQLSTATE; classes 08, 40, 53, 57, 58, `55P03`), erro do código ou da configuração (`unexpected_error`, ver abaixo), `WH005` (`identity_race`), `execution_error`, `conversation_busy`, `automation_backlog` | `retry` (backoff da 0014: 30 s, 1 min… até 1 h); na 10ª tentativa o banco encerra `failed`/`max_attempts` | `retry` ou `failed` |
| 4 | `provider_unavailable` (D5): o passo precisava enviar, **ou** havia respostas anteriores retidas por falta de provedor (`heldReplies`) | `webhook_defer_event` (sem gastar tentativa); depois de 24 h desde a chegada, `failed`/`provider_unavailable` | `deferred` ou `failed` |
| 5 | erro de contrato de uma mensagem: `WH002`, `P0002`, `22023`, `AU015`, outro SQLSTATE, elemento sem id | `failed` com o código (as outras mensagens seguiram) | `failed` |
| 6 | todas as mensagens recusadas pela situação atual (`organization_inactive`, `channel_disconnected`, `modules_disabled`, `channel_mismatch`) | `rejected` com o motivo da ingestão | `rejected` |
| 7 | o resto (criadas, duplicadas, retidas, ignoradas; automação feita, sem efeito ou já feita) | `processed` | `processed` |

Falha ao gravar o encerramento: `finish_failed`, sem nada a fazer; o prazo
vence, o evento volta e o reprocessamento é idempotente. Encerramento que o
banco não aplicou porque o evento já estava encerrado (varredura de
`max_attempts`): `claim_lost`/`already_closed`, com o estado gravado.

O `reason` do evento é o do caso mais urgente; o diagnóstico das outras
mensagens fica nas contagens do log (`created`, `duplicate`, `held`,
`invalidMessages`, `statuses`, `transientErrors`, `permanentErrors`,
`providerUnavailable`, `heldReplies`, `conversationBusy`…). Uma mensagem válida
nunca é deixada de lado por causa de outra: só um erro de infraestrutura ou de
contrato do evento inteiro interrompe as seguintes, e nos dois casos o evento
volta (`retry`) ou falha inteiro com o código (testado com um evento misto:
válida, repetida, retida, sem id, status, permanente e transitória).

Nunca repetidos: resposta com resultado incerto (`uncertainDeliveries`, contada
e deixada para a conciliação da E2C-1), respostas barradas pela trava de envio
(`blockedDeliveries`) e recusadas pelo provedor (`failedDeliveries`). Nenhuma
delas faz o evento voltar.

Erro **transitório** é só infraestrutura e a corrida de identidade: um erro de
contrato (o mesmo pedido falharia de novo) é permanente. Erro sem SQLSTATE é
transitório e limitado pelas 10 tentativas, com dois motivos: conexão recusada
ou cortada, pool esgotado → `infrastructure_error`; erro do próprio código ou da
configuração (`TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`,
`DisallowedQueryError`, `DatabaseConfigError`, `ZodError`) → `unexpected_error`.
Repetir um erro de programação não muda nada até uma correção, mas também não
perde nada: o evento termina `failed`/`max_attempts` em cerca de 3 h, com o
payload preservado, e uma correção publicada antes disso ainda o atende. Um
erro de infraestrutura interrompe as mensagens seguintes (seria inútil
continuar); `WH005`, `conversation_busy` e `execution_error` deixam as outras
mensagens seguirem.

### Provedor indisponível e a fila (decisão de 2026-12-03)

Até a E2C-1 todo passo que responde volta `provider_unavailable`, e as portas
da automação só funcionam com o evento reivindicado. Com o `retry` da 0014 o
evento morreria em cerca de 3 h só por falta de provedor; encerrá-lo
`processed` deixaria a automação sem quem a retome. A 0017 acrescenta
`webhook_defer_event(evento, token, 'provider_unavailable')`:

- mesmo contrato de token de `webhook_finish_event` (`WH001`, `P0002`, `22023`;
  repetir depois de encerrado devolve o estado);
- devolve a tentativa contada pela reivindicação (`attempts - 1`): adiamentos não
  esgotam as 10 tentativas, que continuam valendo para as falhas reais;
- volta em 15 min, ou no prazo se ele vier antes;
- prazo: **24 h desde a chegada do webhook** (`received_at`), porque depois disso
  a janela de 24 h do WhatsApp já não permite responder. Aí o evento é encerrado
  `failed`/`provider_unavailable`; a mensagem continua no histórico.

A cada volta, a ingestão responde `duplicate` e a automação, de novo,
`provider_unavailable` (nada é gravado, D5). Adiar não muda o horário usado pela
N8: o atraso é medido contra a chegada do webhook, nunca contra o processamento.

### Serialização por conversa (decisão de 2026-12-03)

A automação de uma conversa roda sob uma **trava consultiva de sessão** do
PostgreSQL (`pg_try_advisory_lock`, chave `(hashtext('antero_worker_conversation'),
hashtext(conversa))`), numa conexão dedicada do pool do worker:

- sem transação aberta: cada chamada continua sendo uma função em autocommit,
  na conexão da trava (a conversa não disputa outra conexão do pool);
- vale entre processos e instâncias (é do banco, não da memória);
- sem trava global: conversas e organizações diferentes processam em paralelo
  (testado com envios simultâneos de duas organizações);
- quem não obtém a trava em `lockWaitMs` (padrão 5 s) não espera mais: as
  mensagens dessa conversa no evento ficam para a próxima volta
  (`retry`/`conversation_busy`); as outras conversas do evento seguem. Quem
  segura a trava processa a fila da conversa em ordem de chegada, então a
  mensagem que esperou é atendida por ele ou pela próxima volta;
- a trava é solta no fim; se não for possível confirmar, a conexão é
  descartada (o banco solta a trava ao fechar a sessão). Um processo que cai
  também a solta;
- a chave `(int4, int4)` é de outro espaço que as travas transacionais
  `bigint` das migrations: não colidem. Duas conversas com o mesmo `hashtext`
  esperam uma pela outra (raro, sem efeito na correção).

Garantias: duas execuções nunca processam nem entregam respostas da mesma
conversa ao mesmo tempo (testado: dois eventos da mesma conversa em paralelo,
envios nunca simultâneos e na ordem de chegada). A correção do estado continua
no banco (prepare/commit revalidam: `AU005`/`AU006`), mesmo sem a trava. A
ingestão roda **antes** da trava (a conversa só é conhecida depois dela) e tem
a sua própria trava por (canal, wamid).

Limitações: o pool do worker precisa de uma conexão por conversa em
processamento simultâneo, mais as das ingestões (padrão: 3 conexões; a E2B-2d
dimensiona `WORKER_DATABASE_POOL_MAX` pela concorrência que escolher). Dentro da
trava, nenhuma chamada pede outra conexão do pool (provedor não usa banco), então
não há espera circular entre conexões. Quem espera a trava ocupa a sua conexão
por até `lockWaitMs`. O atendente que assume a conversa não espera a trava (não
é processador): o gatilho da 0010 interrompe a sessão e a trava de envio barra o
que não saiu.

**Exclusão mútua, não FIFO estrito** (revisão de 2026-12-18). A trava garante
que só uma execução por vez trabalha numa conversa; não garante que os eventos
entrem na ordem em que chegaram. A ordem vem do banco:

- dentro da conversa, a automação processa as mensagens na ordem de
  **ingestão** (`arrival_order`), não na de aquisição da trava: o evento que
  entrar primeiro atende a fila inteira, na ordem (testado com a trava pedida
  primeiro pelo evento mais novo e com a 2ª mensagem ingerida antes de a 1ª
  ser automatizada);
- sem sessão, a 2ª mensagem de um ciclo não começa a automação (0010:
  `not_eligible`); ela espera na fila da conversa, que é do evento da 1ª. O
  evento da 2ª é encerrado `processed`; o da 1ª (ainda `received`) atende as
  duas, em ordem;
- dois eventos processados em paralelo podem ser **ingeridos** em qualquer
  ordem. Se a mensagem anterior (pelo horário da Meta) for processada depois
  de uma posterior, a N8 trata como `out_of_order`: a sessão é interrompida e a
  conversa vai para a equipe (ou é resolvida), sem resposta. Conservador, nunca
  um avanço fora de ordem (testado);
- a ordem entre conversas diferentes não é garantida (nem necessária).

Conexão cortada durante a automação ou o envio: o PostgreSQL solta a trava ao
fechar a sessão. O erro do cliente é absorvido pela trava (o pg-pool tira o
ouvinte de erro durante o empréstimo; sem ele o processo inteiro cairia; defeito
encontrado e corrigido na revisão, testado com `pg_terminate_backend`), a
próxima chamada falha como transitória, a conexão é descartada (nunca volta ao
pool) e o evento volta com `retry`. Entre o corte e essa próxima chamada, outra
execução pode entrar na conversa: as garantias do banco (prepare trava a
conversa, commit confere a revisão, envio no máximo uma vez) continuam valendo.

Reivindicação vencida enquanto a conexão segura a trava: a próxima porta
recusa (`WH001`), a automação para (`interrupted`) e a trava é solta; quem
reivindicou de novo espera até `lockWaitMs` ou devolve o evento com
`conversation_busy` (testado: duas execuções do mesmo evento).

### Recuperação das respostas pendentes

- O prepare devolve até 60 respostas pendentes nunca liberadas por chamada; o
  executor as entrega antes de qualquer passo novo e chama o prepare de novo:
  cada lote some da lista ao passar pela trava (liberado ou barrado), então o
  próximo traz as seguintes, **na ordem gravada**. Um backlog maior que 60 sai
  inteiro numa mesma execução, até o teto de 20 passos (até 1.200 respostas);
  além disso, `incomplete` e a próxima chamada continuam (testado com 130,
  ordem e unicidade conferidas);
- **limitada e retomável**: até `maxAutomationPasses` chamadas por mensagem; se
  a reivindicação vence no meio (testado aos 70 de 130), o resto continua
  pendente e nunca liberado, a automação avisa `interrupted`, o processador não
  encerra o evento, e a próxima reivindicação retoma de onde parou, sem
  repetir nenhuma;
- **sem avanço indevido**: enquanto houver resposta a recuperar e provedor, nenhum
  passo novo é gravado. Sem provedor, as pendentes esperam (o encaminhamento
  sem aviso continua possível, D5) e a automação avisa quantas ficaram retidas
  (`heldReplies`): o evento é **adiado**, nunca encerrado `processed`, mesmo
  quando o passo da mensagem não precisa enviar (revisão de 2026-12-18; antes
  disso um evento sem passo novo terminaria `processed` e as pendentes ficariam
  sem evento). Testado: com provedor de volta, as que deixaram de ser atuais
  são barradas sem ir ao provedor;
- **nada antigo depois que o atendimento mudou** (0017, decisão de
  2026-12-03): a trava de envio do worker só libera a resposta se a execução
  que a gerou ainda for a última da conversa, a sessão estiver como aquela
  execução a deixou, a conversa no estado correspondente (`bot`, `waiting`
  depois de encaminhamento, `resolved` depois de conclusão) e o fluxo ativo.
  Senão a resposta vira `failed` sem ir ao provedor. Cobre interrupção N8 depois
  de uma queda, fluxo pausado, atendente, equipe que resolveu a conversa e
  conversa reaberta para um ciclo novo (pgTAP 170). Organização suspensa,
  Automações desligado e canal desconectado continuam barrados pela regra da 0010.
  Barrada é identificável: `failed` **sem** `delivery_attempted_at` (nunca foi ao
  provedor, nunca conta como tentativa de envio, nunca vira `sent`); a recusa
  do provedor é `failed` **com** `delivery_attempted_at`. Qual regra barrou
  (desatualizada × 0010) não é gravada numa coluna: decorre do estado da
  sessão, da conversa e das execuções. As respostas atuais de encaminhamento e
  conclusão continuam saindo;
- incertas (`pending` com `delivery_attempted_at`) nunca voltam: nem para a
  recuperação, nem para o envio. A conciliação é da E2C-1.

### Idempotência

| Repetição | Efeito |
| --- | --- |
| mesmo evento reprocessado (retry, prazo vencido, defer) | ingestão `duplicate`; automação `already_processed` ou continua a fila da conversa; nada é gravado nem enviado de novo |
| evento parcialmente processado | só o que faltou (testado: 1ª mensagem feita antes da queda, só a 2ª respondida depois) |
| tudo feito, encerramento não gravado | a próxima volta só encerra (nenhum envio) |
| dois processadores do mesmo evento (prazo vencido no meio) | quem perdeu recebe `WH001` e para sem encerrar; quem ganhou recupera o que não saiu; cada resposta sai uma vez (testado) |
| reentrega da Meta (outro evento, mesmo wamid) | `duplicate`, automação idempotente |

### Observabilidade

Uma linha JSON por evento (`type: "whatsapp_processor"`, `event: "event.<outcome>"`)
com o id do evento, a tentativa, o motivo, o estado final, contagens
(mensagens por resultado, status, execuções, envios, barradas, incertas,
recuperadas, ocupadas, erros), o primeiro SQLSTATE e a duração. **Nunca**
wamid, telefone, nome, conteúdo, payload ou token (testado). `processed` e
`deferred` em `info`; `rejected`, `retry` e `claim_lost` em `warn`; o resto em
`error`.

### Limitações

- Antes da E2C-1, toda conversa cujo próximo passo responde (e não é
  encaminhamento) fica parada, e o evento volta a cada 15 min por até 24 h, depois
  `failed`/`provider_unavailable`. A mensagem e a conversa continuam visíveis na
  Inbox; não há aviso operacional dedicado.
- Depois do prazo de 24 h, a automação dessa mensagem só é retomada por outra
  mensagem do cliente na mesma conversa. Uma varredura de conversas com
  mensagens pendentes de automação (sem evento) é da E2B-2d e precisaria de uma
  porta nova.
- Elemento de `messages[]` sem id não é recuperável por nenhuma porta: o evento
  termina `failed`/`invalid_message` e o elemento fica só no evento bruto (30 dias).
- `statuses[]` de eventos que também têm mensagens só ficam no evento bruto
  (contados no log); a E2C-1 decide o tratamento.
- Um evento com muitas mensagens precisa caber no prazo da reivindicação;
  senão volta e continua de onde parou (cada volta conta uma tentativa).
- Uma conversa cuja recuperação passa dos limites (20 passos × 60 respostas ×
  `maxAutomationPasses`) a cada volta, por 10 voltas, termina com o evento
  `failed`/`max_attempts` e respostas ainda `pending` nunca liberadas. A
  condição é identificável (evento `failed`/`max_attempts` com `last_error`
  `automation_backlog`; respostas `pending` sem `delivery_attempted_at`) e os
  dados ficam; quem as retoma é a E2B-2d.
- A 2ª mensagem de um ciclo depende do evento da 1ª (ver "Exclusão mútua, não
  FIFO estrito"): se o evento da 1ª terminar `failed` sem automação, a conversa
  fica sem automação até um ciclo novo.

### Requisitos obrigatórios da E2B-2d (consumidor)

Nenhum consumo comercial automático antes destes itens e da E2C-1:

1. **Contrato**: `claimWebhookEvents({ limit, leaseSeconds })` +
   `processWebhookEvent(event)` (nunca lança; `outcome` diz o que houve). Prazo
   maior que o processamento típico de um evento; pool ≥ concorrência + 1.
2. **Conversas pendentes depois do prazo de adiamento**: mensagem sem execução
   e respostas `pending` nunca liberadas numa conversa cujo evento terminou
   `failed`/`provider_unavailable` ou `failed`/`max_attempts`. Precisa de uma
   porta nova (não existe na 0017) e de uma decisão de destino.
3. **Destino dos atendimentos que esgotaram tentativas**: hoje a mensagem fica
   na Inbox, sem aviso operacional; decidir se vai para a equipe, se avisa, ou
   os dois.
4. **Estados terminais elegíveis para purga** (D10): `processed`, `rejected`
   e `failed` do `webhook_events`; nunca `received` (inclusive adiados).
5. **Proteção contra purga de dados ainda necessários**: um evento terminal cuja
   conversa ainda tem mensagem sem execução ou resposta `pending` não pode ser
   purgado antes de a recuperação do item 2 existir (o evento bruto é o único
   registro de um elemento sem id).
6. Gatilho `after()`, varredura periódica e encerramento controlado (soltar as
   travas: `closeWorkerPool`).

### Requisitos obrigatórios da E2C-1 (provedor)

1. Status de entrega (`statuses[]`), inclusive em eventos mistos (hoje só
   contados; o evento só com status fica `rejected`/`statuses_not_supported`).
2. Conciliação dos resultados incertos (`pending` com `delivery_attempted_at`):
   nunca reenviar.
3. Revalidar a janela de 24 h imediatamente antes de enviar: o adiamento pode
   levar uma resposta até o limite da janela.
4. Respostas `pending` que passaram da janela.
5. Tempo limite do envio: a trava da conversa fica presa enquanto o provedor
   não responde.
6. Um provedor que pode ficar indisponível depois de ter funcionado é o caso
   que produz `heldReplies` (já tratado: adiamento).

## Segurança

| Papel | `webhook_events` / `webhook_message_holds` | Funções `webhook_*` e `worker_automation_*` |
| --- | --- | --- |
| `antero_worker` | nenhum privilégio (só pelas funções) | executa as 9: `webhook_record_delivery`, `webhook_claim_events`, `webhook_finish_event`, `webhook_defer_event` (0017), `webhook_ingest_message` e `worker_automation_prepare`/`commit`/`begin_delivery`/`record_delivery` |
| `antero_app` | nenhum (nem owner nem admin da plataforma lê) | nenhuma |
| `antero_auth` | nenhum | nenhuma |

`ingest_inbound_internal`, `webhook_message_content`, `automation_*_internal`,
`automation_worker_input_internal` e `worker_automation_scope_internal` não são
executáveis por nenhum papel; só as funções `SECURITY DEFINER` as chamam. As
quatro portas da 0016 são `SECURITY DEFINER`, dono `antero_owner`, `search_path`
vazio e EXECUTE revogado de PUBLIC (pgTAP 040/140/160).

- RLS habilitada sem política, como defesa extra. `antero_worker`:
  - não lê nenhuma tabela;
  - não altera vínculos;
  - não executa a ingestão do simulador, administração, configuração de fluxos
    nem a porta de automação do simulador (`dev_automation_*`).
- O corpo bruto contém telefones, nomes e mensagens: fica só no banco, nunca no log.
  O log tem tipo, evento, id, instante, motivo, bytes, contagens e SQLSTATE.
- O `hub.verify_token` chega na query string do GET de verificação. A aplicação não
  registra URLs, mas o access log de um proxy registra (o Traefik da homologação
  grava a URL inteira). Em produção: access log do proxy desligado ou sem a query,
  e troque o token se ele tiver ido para um log. Ele só serve para a verificação;
  forjar notificação exige o App Secret.
- Nenhuma regra da G2A/G2B/G2C muda; `ingest_inbound_message` e `dev_automation_*`
  continuam exigindo usuário humano e canal `development` (mesmas checagens, na
  mesma ordem; o corpo da ingestão foi para `ingest_inbound_internal`). A 0016
  não altera nenhuma função existente.

## Configuração

| Variável | Uso |
| --- | --- |
| `WORKER_DATABASE_URL` | `postgres://antero_worker:…@host/banco` (papel conferido em cada conexão) |
| `WORKER_DATABASE_POOL_MAX` etc. | opcionais (padrões: 3 conexões, 3 s para conectar, 10 s por comando) |
| `WHATSAPP_APP_SECRET` | App Secret do aplicativo na Meta |
| `WHATSAPP_VERIFY_TOKEN` | valor aleatório escolhido por você (24+ caracteres `A-Za-z0-9._~-`) |

Sem elas o webhook responde 503 e o resto da aplicação funciona; a prontidão
(`/api/health/ready`) não depende do webhook. `WHATSAPP_ACCESS_TOKEN` e
`WHATSAPP_GRAPH_API_VERSION` são da E2C e ainda não são lidas.

## Provisionamento do papel e da migration

O papel nasce no `10-roles.sh`, que o PostgreSQL só roda num volume **novo**.

- **Banco novo** (volume vazio, banco de testes, homologação): o initdb cria o
  papel; depois `migrate up`.
- **Banco local existente** (volume já inicializado):
  1. `pnpm infra:env` acrescenta `DEV_WORKER_PASSWORD`/`TEST_WORKER_PASSWORD` ao
     `.env.infra` sem trocar nenhuma senha existente;
  2. `pnpm db:roles` (dev) roda o script no contêiner **existente**, com as senhas
     atuais passadas pelo ambiente do `exec`. Não recria nem reinicia o
     contêiner e só cria/sincroniza papéis, sem tocar em dados;
  3. `pnpm db:verify` confere o papel;
  4. `pnpm db:migrate`. Sem o papel, a 0014 recusa com a instrução e não aplica nada.

  O `compose.yaml` passa a declarar `ANTERO_WORKER_PASSWORD`. Por isso o próximo
  `pnpm infra:up` recria o contêiner de desenvolvimento (o volume é preservado),
  como em qualquer mudança no compose. `db:roles`, `db:verify` e `db:migrate`
  não recriam nem reiniciam o banco: usam `exec` ou `run --no-deps`, e o
  executor de migrations exige o banco já no ar.
- **Servidor**: rode o `10-roles.sh` por TCP com `ANTERO_WORKER_PASSWORD` (ver
  `docs/DEPLOY.md`); depois o alvo `migrate`; por fim defina `WORKER_DATABASE_URL`
  na aplicação.

Testado: banco de testes novo; e um PostgreSQL descartável inicializado com o
`10-roles.sh` da `main` (sem o papel), em que a 0014 recusou, o script novo criou o
papel no contêiner existente sem recriá-lo e a 0014 aplicou.

Rollback da 0014: recusado se houver evento ou canal `cloud_api`. A migration
falha sem efeito se já existir canal `cloud_api` sem Phone Number ID/WABA numéricos.

0015: exige o papel `antero_worker` (já provisionado com a 0014). Só acrescenta
colunas anuláveis, constraints, uma tabela e funções; linhas existentes ficam com
os campos novos nulos. Rollback recusado se houver retenção, BSUID em contato ou
mensagem com campos da Meta; sem isso, restaura `ingest_inbound_message` (0005) e
`send_conversation_reply` (0008) com o mesmo corpo. Validado sobre uma cópia
restaurada do banco de desenvolvimento (up, down, up e as três recusas).

0016: exige o papel `antero_worker`. Acrescenta uma coluna anulável
(`messages.delivery_attempted_at`), um CHECK e funções; não altera nenhuma função
existente nem dados. Rollback recusado se alguma resposta já tiver sido liberada
para envio (`delivery_attempted_at` preenchido: perderia a garantia de envio no
máximo uma vez); sessões, execuções e respostas gravadas pelo worker continuam
válidas sem ela; uma execução com respostas `pending` nunca liberadas não impede
o rollback (continuam pendentes e nenhum código anterior as envia). Validado no
banco de testes com dados e, em 2026-12-01, numa cópia restaurada do banco de
desenvolvimento (contêiner `--network none` em tmpfs): up, down, up com impressão
digital das 22 tabelas idêntica, rollback aceito com resposta pendente não
liberada, recusado (sem efeito) com resposta liberada, privilégios do worker de
volta às quatro funções do webhook depois do down. **Aplicada no dev em
2026-12-01** (backup `dev-before-0016.20261201173025`, dados idênticos antes e
depois). Observação: o dbmate imprime "Rolled back" antes de a transação ser
recusada; confira o estado (`db:migrate:status`), não a mensagem.

0017: exige o papel `antero_worker`. Acrescenta `webhook_defer_event` e substitui
o corpo de `worker_automation_begin_delivery` (mesma assinatura: dono e
privilégios mantidos); não altera tabela nem dados. Rollback sem recusa: eventos
adiados são eventos `received` comuns (voltam ao `retry` da 0014), respostas
barradas pela trava nova continuam `failed` (nunca saíram) e a porta de envio
volta exatamente ao corpo da 0016 (conferido por `md5(pg_get_functiondef)` contra
o dev, mais privilégios e dono). Validada no banco de testes (up, down, up; pgTAP
inteiro depois; rollback também com eventos adiados, um `failed`/`provider_unavailable`
e respostas barradas: os adiados voltam reivindicáveis pela 0016) e numa cópia
restaurada do dev, isolada (`--network none`): down idêntico à 0016, dois ups
idênticos, nenhum dado alterado. **Aplicada no dev em 2026-12-18** (backup
`dev-before-0017.20261218082619`, dados idênticos antes e depois, catálogo igual
ao validado na cópia, contêiner e volume preservados; worker com 9 funções e sem
privilégio de tabela; nenhum evento sintético). Homologação manual da E2B-2c
concluída e aprovada pelo responsável em 2026-12-18, sem regressões.

## Cadastro de um canal

Simula por padrão; só grava com `--apply`. Não apaga nada e não troca a
identidade de um canal existente (só o status).

```bash
pnpm whatsapp:channel test -- --organization <uuid> \
  --phone-number-id <Phone Number ID> --waba-id <WABA ID> \
  [--display-phone +55…] [--display-name "Atendimento"] [--status connected] [--apply]
```

Num servidor: `node --env-file=<arquivo com WHATSAPP_CHANNEL_DATABASE_URL> scripts/whatsapp-channel.mjs …`
(papel `antero_migrator`). Recusa organização inexistente ou suspensa, número ou
WABA de outra organização e entrada fora do formato.

## Meta: o que configurar

Teste com número de desenvolvimento:

1. App no Meta for Developers (tipo Business, caso de uso WhatsApp). Anote o **App
   Secret** (Configurações > Básico) e guarde-o só na variável do ambiente.
2. Número de teste: anote **Phone Number ID** e **WABA ID** e cadastre o canal
   com o script.
3. URL HTTPS pública com certificado válido (túnel para uma instância isolada;
   autoassinado não serve).
4. Em WhatsApp > Configuração: Callback URL `https://<host>/api/webhooks/whatsapp`,
   Verify Token = `WHATSAPP_VERIFY_TOKEN`, "Verificar e salvar", assinar o campo
   **`messages`**.
5. Mandar uma mensagem do seu celular para o número de teste: deve aparecer uma
   linha `received` em `webhook_events`.

Produção (cliente real): verificação da empresa, App Review com acesso avançado,
número registrado, nome de exibição e forma de pagamento. Ver o relatório
`claude-reports/2026-11-18-investigacao-mvp-whatsapp-e2b-e2c.md`, seção G.

## Retenção

- Eventos finalizados (`processed`, `rejected`, `failed`) ficam **30 dias**
  (`finished_at`, índice parcial pronto); pendentes (`received`, inclusive os
  reivindicados) ficam até serem tratados. Apagar um evento finalizado não afeta
  as retenções (testado). A deduplicação permanente é o wamid em `messages` e em
  `webhook_message_holds`.
- Retenções de mensagens: 90 dias (`created_at`).
- **Não há rotina de exclusão nesta entrega.**

## Pendências (E2B-2c em diante)

- **E2B-2d:** quem reivindica e chama `processWebhookEvent` (gatilho `after()`
  mais varredura periódica, só com habilitação explícita no dev, D6), escolha do
  prazo da reivindicação e da concorrência (com `WORKER_DATABASE_POOL_MAX`
  compatível), encerramento controlado (esperar o processamento em curso),
  purga (D10) e a varredura de conversas com mensagem pendente de automação
  depois do prazo do adiamento (precisa de porta nova). Lista completa e
  obrigatória: "Requisitos obrigatórios da E2B-2d".
- **E2C-1:** provedor HTTP da Cloud API conforme "Contrato para o provedor";
  conciliação das respostas incertas; revalidar a janela de 24 h imediatamente
  antes de liberar ou enviar (o adiamento da 0017 pode levar uma resposta até o
  limite da janela; o atraso interno da fila conta); tratar `statuses[]`
  (hoje `rejected`/`statuses_not_supported` quando vêm sozinhos; em eventos
  mistos só contados); tempo limite do envio. Lista: "Requisitos obrigatórios da
  E2C-1".
- `statuses[]` (sent/delivered/read/failed): E2C-1. Até lá ficam no evento bruto.
- Mensagens de sistema (`user_changed_number`, `user_changed_user_id`, com
  `previous_user_id`): hoje `ignored`, só no evento bruto (30 dias). São o sinal
  oficial de troca de identidade; tratar junto com a identidade por escopo.
- **Antes do piloto comercial: consulta operacional das retenções** (quantas,
  por organização e motivo, sem expor o conteúdo) e procedimento de recuperação.
  Hoje uma mensagem retida não aparece em lugar nenhum.
- Identidade por escopo empresarial (portfólio/WABA) e contato só por BSUID:
  antes de operar com mais de um portfólio.
- **Retenção incompleta (`size_limited`):** uma mensagem ou contato acima do limite da
  retenção (512 KiB / 16 KiB) guarda só a identificação, o início do texto, o tamanho e
  o sha256 do original; o original só existe no evento bruto, purgado em 30 dias. Quem
  tratar retenções (consulta operacional, recuperação) precisa ler `*_storage` antes de
  reprocessar.
- **Mídias (futuro):** a E2B-2a só guarda o tipo original e a legenda; não baixa nem
  armazena mídia recebida. O tratamento (download pelo id, armazenamento, limite de
  tamanho, tipo permitido) fica para uma entrega própria depois da E2B-2.
- **Antes do piloto: infraestrutura e homologação real.** O ambiente público com
  HTTPS (7B, pausada) e a suíte `homolog:e2e` (15 falhas anteriores à E2B-1) seguem
  como estão; a E2B-2a e a E2B-2b não foram homologadas com a imagem de produção nem
  com a Meta (número de teste via túnel, depois da E2C-1).
- Antes do piloto também: identidade por BSUID (limitações acima) e os eventos de
  sistema de troca de identidade.
- Débitos não bloqueantes da auditoria: no limite exato de 24 h a tela fecha e o
  banco ainda aceita (desde a 0008); a bolha mostra `created_at`, não o horário
  da Meta; a janela de `cloud_api` percorre as mensagens da conversa (sem
  índice próprio); a legenda de mídia é cortada para caber em 4096; não há
  ligação mensagem → evento (id de mídia e `button.payload` de template só no
  evento bruto); `ingest_inbound_internal` não precisaria ser SECURITY DEFINER.
