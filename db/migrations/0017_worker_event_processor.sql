-- migrate:up
-- Antero Atendimentos — Entrega E2B-2c: o que o processador de eventos do
-- WhatsApp precisa e as migrations 0014–0016 não ofereciam. Decisões aprovadas
-- em 2026-12-03:
--
--   1. Provedor indisponível (D5) × fila. As portas da automação (0016) só
--      funcionam com o evento ainda `received` e reivindicado, e cada
--      reivindicação conta uma tentativa (0014: na 10ª o evento vira `failed`,
--      cerca de 3 h depois). Até a E2C-1, todo passo que responde volta como
--      `provider_unavailable`; com o `retry` da 0014 o evento morreria só por
--      falta de provedor, e encerrá-lo `processed` deixaria a automação sem
--      quem a retome. `webhook_defer_event` devolve o evento à fila SEM gastar
--      a tentativa desta reivindicação, a cada 15 minutos, até 24 h depois da
--      chegada do webhook (depois disso a janela de 24 h do WhatsApp já não
--      permite responder). Aí o evento é encerrado `failed`, motivo
--      `provider_unavailable`. A mensagem continua no histórico.
--
--   2. Respostas antigas depois que o atendimento mudou. A trava de envio da
--      0010 só barra organização inativa, Automações desligado, canal
--      desconectado e conversa com atendente. Uma resposta gravada e nunca
--      liberada (queda entre o commit e o envio, ou provedor indisponível)
--      seria recuperada depois de uma interrupção N8, de uma pausa do fluxo,
--      de um encaminhamento sem provedor ou de a conversa ter sido resolvida e
--      reaberta. `worker_automation_begin_delivery` passa a exigir também que a
--      execução que gerou a resposta ainda seja a última da conversa, que a
--      sessão continue como aquela execução a deixou (e a conversa no estado
--      correspondente) e que o fluxo continue ativo. Senão a resposta vira
--      `failed` sem ir ao provedor (nunca é dada como enviada). Só a porta do
--      worker muda: o simulador (`dev_automation_*`) e as funções internas da
--      0010 ficam como estão.
--
--   A serialização por conversa (pendência da E2B-2b) fica na aplicação: trava
--   consultiva de SESSÃO por conversa, numa conexão do pool do worker, sem
--   transação aberta (src/lib/db/worker-pool.ts). Não precisa de banco.
--
-- Acesso: `webhook_defer_event` só para `antero_worker`, SECURITY DEFINER,
-- `search_path` vazio. O worker passa a executar 9 funções e continua sem
-- privilégio de tabela. `create or replace` mantém dono e privilégios da porta
-- substituída.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'antero_worker') then
    raise exception 'antero_webhook: 0017 requer o papel antero_worker: rode `pnpm db:roles` (local) ou docker/postgres/initdb/10-roles.sh (servidor) antes de migrar';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- webhook_defer_event: devolve à fila, sem gastar tentativa, um evento cuja
-- automação depende de um provedor de envio indisponível (D5). Mesmo contrato
-- de token de webhook_finish_event: só a reivindicação vigente adia; repetir
-- depois de encerrado devolve o estado gravado; quem já devolveu o evento (ou
-- perdeu o prazo e foi substituído) recebe WH001.
--
-- Prazo: 24 h desde a CHEGADA do webhook (`received_at`), não do
-- processamento. Antes dele, o evento volta em 15 min (ou no prazo, se vier
-- antes). Depois, `failed` / `provider_unavailable`. A tentativa contada pela
-- reivindicação é devolvida (`attempts - 1`): o limite de 10 continua valendo
-- para as falhas reais (`retry`, prazo vencido).
-- ---------------------------------------------------------------------------
create function public.webhook_defer_event(p_event_id bigint, p_claim_token uuid, p_reason text)
returns public.webhook_event_status
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event record;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_deadline timestamptz;
begin
  if p_event_id is null or p_claim_token is null or p_reason is distinct from 'provider_unavailable' then
    raise exception 'antero_webhook: invalid_input: evento, token e motivo provider_unavailable são obrigatórios'
      using errcode = '22023';
  end if;

  select e.status, e.claim_token, e.claimed_until, e.received_at, e.field
    into v_event
  from public.webhook_events e
  where e.id = p_event_id
  for update;

  if not found then
    raise exception 'antero_webhook: event_not_found: evento inexistente'
      using errcode = 'P0002';
  end if;
  if v_event.claim_token is distinct from p_claim_token then
    raise exception 'antero_webhook: claim_lost: o evento foi reivindicado por outra execução'
      using errcode = 'WH001';
  end if;
  if v_event.status <> 'received' then
    return v_event.status;
  end if;
  if v_event.claimed_until is null then
    raise exception 'antero_webhook: claim_lost: a reivindicação já foi encerrada'
      using errcode = 'WH001';
  end if;
  if v_event.field is distinct from 'messages' then
    raise exception 'antero_webhook: unsupported_field: só eventos do campo messages dependem do provedor'
      using errcode = 'WH003';
  end if;

  v_deadline := v_event.received_at + interval '24 hours';
  if v_now >= v_deadline then
    update public.webhook_events e
    set status = 'failed',
        reason = p_reason,
        last_error = p_reason,
        finished_at = v_now,
        claimed_until = null
    where e.id = p_event_id;
    return 'failed';
  end if;

  update public.webhook_events e
  set claimed_until = null,
      last_error = p_reason,
      attempts = greatest(e.attempts - 1, 0),
      next_attempt_at = least(v_now + interval '15 minutes', v_deadline)
  where e.id = p_event_id;
  return 'received';
end;
$$;

-- ---------------------------------------------------------------------------
-- worker_automation_begin_delivery (substitui a da 0016, mesma assinatura):
-- além do que a 0016 conferia (reivindicação, já liberada, regra da 0010), a
-- resposta só sai se ainda for atual:
--   - a execução que a gerou é a última da conversa (nenhuma execução de uma
--     entrada que chegou depois: N8, passo seguinte, ciclo novo);
--   - a sessão continua como aquela execução a deixou (`last_message_id` e o
--     estado: `started`/`advanced` → `active`, `handed_off`, `completed`), o
--     que barra interrupções (atendente, módulo, fluxo pausado, N8);
--   - a conversa está no estado que aquela execução produziu (`active` → `bot`,
--     `handed_off` → `waiting`, `completed` → `resolved`): conversa resolvida
--     pela equipe ou reaberta para um ciclo novo barra;
--   - o fluxo da sessão continua ativo (pausado barra).
-- Resposta que não é mais atual vira `failed` sem ir ao provedor, como a regra
-- da 0010 faz com as barradas. Travas na ordem das outras portas: evento
-- (FOR SHARE, no escopo) → conversa (FOR SHARE: espera um prepare/commit em
-- andamento) → resposta (FOR UPDATE).
-- ---------------------------------------------------------------------------
create or replace function public.worker_automation_begin_delivery(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target record;
  v_reply record;
  v_current boolean;
  v_allowed boolean;
begin
  perform 1 from public.worker_automation_scope_internal(p_event_id, p_claim_token, p_message_id);

  -- Conversa e organização não mudam numa mensagem: lidas sem trava para
  -- travar a conversa antes da resposta.
  select m.organization_id, m.conversation_id
    into v_target
  from public.messages m
  where m.id = p_message_id
    and m.sender_type = 'bot'
    and m.automation_execution_id is not null;

  if not found then
    raise exception 'antero_automation: message_not_found: resposta da automação inexistente'
      using errcode = 'P0002';
  end if;

  perform 1
  from public.conversations c
  where c.organization_id = v_target.organization_id
    and c.id = v_target.conversation_id
  for share;

  select m.delivery_status, m.delivery_attempted_at, m.automation_execution_id
    into v_reply
  from public.messages m
  where m.id = p_message_id
  for update;

  if v_reply.delivery_attempted_at is not null or v_reply.delivery_status <> 'pending' then
    return false;
  end if;

  select exists (
    select 1
    from public.automation_executions e
    join public.automation_sessions s on s.organization_id = e.organization_id and s.id = e.session_id
    join public.automation_flows f on f.organization_id = s.organization_id and f.id = s.flow_id
    join public.conversations c on c.organization_id = s.organization_id and c.id = s.conversation_id
    join public.messages im on im.organization_id = e.organization_id and im.id = e.message_id
    where e.organization_id = v_target.organization_id
      and e.id = v_reply.automation_execution_id
      and s.conversation_id = v_target.conversation_id
      and s.last_message_id = e.message_id
      and f.status = 'active'
      and s.status = case e.outcome
                       when 'started' then 'active'
                       when 'advanced' then 'active'
                       when 'handed_off' then 'handed_off'
                       when 'completed' then 'completed'
                     end::public.automation_session_status
      and c.status = case s.status
                       when 'active' then 'bot'
                       when 'handed_off' then 'waiting'
                       when 'completed' then 'resolved'
                     end::public.conversation_status
      and not exists (
        select 1
        from public.automation_executions e2
        join public.automation_sessions s2 on s2.organization_id = e2.organization_id and s2.id = e2.session_id
        join public.messages im2 on im2.organization_id = e2.organization_id and im2.id = e2.message_id
        where s2.organization_id = v_target.organization_id
          and s2.conversation_id = v_target.conversation_id
          and e2.id <> e.id
          and im2.arrival_order > im.arrival_order
      )
  ) into v_current;

  if not v_current then
    update public.messages m
    set delivery_status = 'failed'
    where m.id = p_message_id;
    return false;
  end if;

  v_allowed := public.automation_begin_delivery_internal(p_message_id);
  if v_allowed then
    update public.messages m
    set delivery_attempted_at = pg_catalog.clock_timestamp()
    where m.id = p_message_id;
  end if;
  return v_allowed;
end;
$$;

revoke all on function public.webhook_defer_event(bigint, uuid, text) from public;
revoke all on function public.worker_automation_begin_delivery(bigint, uuid, uuid) from public;

grant execute on function public.webhook_defer_event(bigint, uuid, text) to antero_worker;
grant execute on function public.worker_automation_begin_delivery(bigint, uuid, uuid) to antero_worker;

-- migrate:down
-- Sem recusa: nada fica inconsistente sem a 0017. Eventos adiados são eventos
-- `received` comuns (com a tentativa devolvida) e voltam ao `retry` da 0014;
-- respostas barradas pela trava nova continuam `failed` (nunca saíram). A porta
-- de envio volta exatamente ao corpo da 0016.
drop function public.webhook_defer_event(bigint, uuid, text);

create or replace function public.worker_automation_begin_delivery(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reply record;
  v_allowed boolean;
begin
  perform 1 from public.worker_automation_scope_internal(p_event_id, p_claim_token, p_message_id);

  select m.delivery_status, m.delivery_attempted_at
    into v_reply
  from public.messages m
  where m.id = p_message_id
    and m.sender_type = 'bot'
    and m.automation_execution_id is not null
  for update;

  if not found then
    raise exception 'antero_automation: message_not_found: resposta da automação inexistente'
      using errcode = 'P0002';
  end if;
  if v_reply.delivery_attempted_at is not null then
    return false;
  end if;

  v_allowed := public.automation_begin_delivery_internal(p_message_id);
  if v_allowed then
    update public.messages m
    set delivery_attempted_at = pg_catalog.clock_timestamp()
    where m.id = p_message_id;
  end if;
  return v_allowed;
end;
$$;
