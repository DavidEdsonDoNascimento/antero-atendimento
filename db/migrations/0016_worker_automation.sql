-- migrate:up
-- Antero Atendimentos — Entrega E2B-2b: automação das mensagens recebidas pela
-- WhatsApp Cloud API, pela porta do worker (`antero_worker`).
--
-- Decisões:
--   - Nenhum motor novo. As portas `worker_automation_*` são cascas finas
--     sobre as funções internas da 0010 (`automation_prepare_internal`,
--     `automation_commit_internal`, `automation_begin_delivery_internal`,
--     `automation_record_delivery_internal`, `automation_interrupt_internal`),
--     as mesmas da porta do simulador (`dev_automation_*`), que não muda.
--     O motor continua na aplicação (TypeScript puro); o banco decide QUANDO
--     ele roda e confere de novo tudo no commit (AU005/AU006).
--   - Identidade: só `antero_worker` executa as portas; o papel continua sem
--     privilégio de tabela. Organização, canal e conversa vêm do banco, nunca
--     de parâmetro: preparar, gravar e iniciar o envio exigem um evento
--     REIVINDICADO por este token (o mesmo contrato de webhook_ingest_message,
--     0015), e a mensagem tem de ser do canal e da organização do evento, numa
--     conversa que contém uma mensagem desse evento. Para preparar, a própria
--     mensagem tem de estar no evento. Sem a reivindicação, nada roda.
--   - Canal: as portas do worker só atendem `cloud_api` (AU014 para
--     `development`); a do simulador continua recusando `cloud_api` (AU009).
--   - Entrada do motor: a porta diz o tipo da resposta do cliente. `text`
--     (texto), `selection` (lista/botão, pelo id da opção, nunca pelo título)
--     ou `unsupported` (marcadores de mídia e formatos não suportados,
--     inclusive a legenda: nunca é resposta). Mensagens retidas
--     (`webhook_message_holds`) não são mensagens e nunca chegam aqui.
--   - Mensagem atrasada (N8): mais de 15 minutos entre o horário da Meta
--     (`provider_sent_at`) e a chegada do webhook (`webhook_received_at`), não
--     o processamento da fila. Também sem horário verificável (ausente,
--     inválido, fora da faixa: `provider_sent_at` nulo, 0015) e fora de ordem
--     (enviada antes da última mensagem que a sessão já processou). Nesses
--     casos a automação não começa nem avança: a sessão ativa é interrompida
--     e a conversa vai para a equipe (com Atendimento) ou é resolvida (sem
--     Atendimento: a próxima mensagem do cliente reabre e recomeça). O commit
--     confere de novo (AU006).
--   - Envio "no máximo uma vez": `messages.delivery_attempted_at` marca a
--     resposta que a porta do worker liberou para o provedor. Uma segunda
--     liberação da mesma resposta é recusada (ela pode ter saído), e `sent` só
--     é aceito para uma resposta liberada. O provedor indisponível (D5) é
--     decidido pela aplicação: sem provedor, o worker não grava o commit de um
--     passo que precise enviar, e nada é consumido.
--   - Travas: evento FOR SHARE → conversa FOR UPDATE → sessão, a mesma ordem
--     da ingestão (evento → mensagem/contato → conversa). Nenhuma trava global.
-- Requer a 0014/0015 (fila, ingestão e papel antero_worker).
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'antero_worker') then
    raise exception 'antero_automation: 0016 requer o papel antero_worker: rode `pnpm db:roles` (local) ou docker/postgres/initdb/10-roles.sh (servidor) antes de migrar';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- messages: resposta da automação liberada para o provedor pelo worker.
-- Nula em tudo o que já existe e no canal de desenvolvimento.
-- ---------------------------------------------------------------------------
alter table public.messages
  add column delivery_attempted_at timestamptz;

alter table public.messages
  add constraint messages_delivery_attempted_automation
    check (delivery_attempted_at is null or automation_execution_id is not null);

-- ---------------------------------------------------------------------------
-- automation_worker_input_internal: o que a automação pode fazer com uma
-- mensagem recebida pela Cloud API. Sem EXECUTE para nenhum papel (só as
-- portas SECURITY DEFINER a chamam). `p_last_message_id` é a última mensagem
-- que a sessão ativa processou (nula ao começar).
--
--   input_kind    text | selection (id em input_reply_id) | unsupported
--   input_timing  on_time | late (> 15 min entre a Meta e a chegada) |
--                 unverified (sem horário válido da Meta) |
--                 out_of_order (enviada antes da última processada)
-- Horário efetivo = least(provider_sent_at, webhook_received_at), a mesma regra
-- da janela de 24 h (0015): um relógio adiantado (até 5 min, aceito pela 0015)
-- nunca passa da chegada, nem no atraso nem na comparação de ordem. A ordem é
-- comparada no segundo (resolução do horário da Meta): só "fora de ordem"
-- quem foi enviada pelo menos um segundo antes da última processada.
-- ---------------------------------------------------------------------------
create function public.automation_worker_input_internal(p_message_id uuid, p_last_message_id uuid)
returns table (
  input_kind text,
  input_reply_id text,
  input_provider_message_type text,
  input_timing text,
  input_provider_sent_at timestamptz,
  input_received_at timestamptz
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_message record;
  v_effective_at timestamptz;
  v_last_effective_at timestamptz;
begin
  select m.provider_message_type, m.interaction_reply_id, m.provider_sent_at, m.webhook_received_at
    into v_message
  from public.messages m
  where m.id = p_message_id
    and m.direction = 'inbound';

  if not found then
    raise exception 'antero_automation: message_not_found: mensagem recebida inexistente'
      using errcode = 'P0002';
  end if;

  -- No segundo: o horário da Meta tem resolução de segundos, a chegada não.
  v_effective_at := date_trunc('second', least(v_message.provider_sent_at, v_message.webhook_received_at));
  if p_last_message_id is not null and p_last_message_id <> p_message_id then
    select date_trunc('second', least(lm.provider_sent_at, lm.webhook_received_at)) into v_last_effective_at
    from public.messages lm
    where lm.id = p_last_message_id;
  end if;

  return query select
    case
      when v_message.provider_message_type = 'text' then 'text'
      when v_message.provider_message_type = 'interactive' and v_message.interaction_reply_id is not null then 'selection'
      else 'unsupported'
    end,
    case when v_message.provider_message_type = 'interactive' then v_message.interaction_reply_id end,
    v_message.provider_message_type,
    case
      when v_message.provider_sent_at is null or v_message.webhook_received_at is null then 'unverified'
      when v_message.webhook_received_at - least(v_message.provider_sent_at, v_message.webhook_received_at) > interval '15 minutes' then 'late'
      when v_last_effective_at is not null and v_effective_at < v_last_effective_at then 'out_of_order'
      else 'on_time'
    end,
    v_message.provider_sent_at,
    v_message.webhook_received_at;
end;
$$;

-- ---------------------------------------------------------------------------
-- worker_automation_scope_internal: a mensagem (recebida ou resposta da
-- automação) pertence ao evento que este token reivindicou? Devolve a
-- organização e a conversa, tiradas do banco. Sem EXECUTE para nenhum papel.
--
-- Erros:
--   22023 invalid_input          parâmetro ausente
--   P0002 event_not_found        evento inexistente
--   WH001 claim_lost             evento não pendente, outro token ou prazo vencido
--   WH003 unsupported_field      evento que não é do campo messages
--   AU014 provider_not_allowed   a mensagem é de um canal que não é cloud_api
--   WH002 message_not_in_event   mensagem inexistente, de outro canal/organização
--                                ou de uma conversa sem nenhuma mensagem do evento
--                                (o mesmo erro para todos: nada sobre outra organização)
-- O evento fica FOR SHARE até o fim da transação (como na ingestão).
-- ---------------------------------------------------------------------------
create function public.worker_automation_scope_internal(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
returns table (organization_id uuid, whatsapp_account_id uuid, conversation_id uuid, message_in_event boolean)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_event record;
  v_message record;
  v_wamids text[];
  v_in_event boolean;
begin
  if p_event_id is null or p_claim_token is null or p_message_id is null then
    raise exception 'antero_automation: invalid_input: evento, token e mensagem são obrigatórios'
      using errcode = '22023';
  end if;

  select e.status, e.claim_token, e.claimed_until, e.field, e.organization_id, e.whatsapp_account_id, e.payload
    into v_event
  from public.webhook_events e
  where e.id = p_event_id
  for share;

  if not found then
    raise exception 'antero_automation: event_not_found: evento inexistente'
      using errcode = 'P0002';
  end if;
  if v_event.status <> 'received'
     or v_event.claim_token is distinct from p_claim_token
     or v_event.claimed_until is null
     or v_event.claimed_until <= pg_catalog.clock_timestamp() then
    raise exception 'antero_automation: claim_lost: o evento não está reivindicado por este token'
      using errcode = 'WH001';
  end if;
  if v_event.field is distinct from 'messages' then
    raise exception 'antero_automation: unsupported_field: só eventos do campo messages acionam a automação'
      using errcode = 'WH003';
  end if;

  select m.organization_id, m.whatsapp_account_id, m.conversation_id, m.direction, m.external_message_id,
         w.provider
    into v_message
  from public.messages m
  join public.whatsapp_accounts w on w.organization_id = m.organization_id and w.id = m.whatsapp_account_id
  where m.id = p_message_id;

  if found and v_message.provider <> 'cloud_api' then
    raise exception 'antero_automation: provider_not_allowed: a porta do worker só atende canais cloud_api'
      using errcode = 'AU014';
  end if;
  if not found
     or v_message.organization_id is distinct from v_event.organization_id
     or v_message.whatsapp_account_id is distinct from v_event.whatsapp_account_id then
    raise exception 'antero_automation: message_not_in_event: a mensagem não pertence a este evento'
      using errcode = 'WH002';
  end if;

  v_wamids := array(
    select el ->> 'id'
    from jsonb_array_elements(
           case when jsonb_typeof(v_event.payload #> '{value,messages}') = 'array'
                then v_event.payload #> '{value,messages}' else '[]'::jsonb end) as t(el)
    where jsonb_typeof(el) = 'object' and jsonb_typeof(el -> 'id') = 'string'
  );

  v_in_event := v_message.direction = 'inbound' and v_message.external_message_id = any (v_wamids);

  if not v_in_event and not exists (
    select 1 from public.messages m
    where m.whatsapp_account_id = v_message.whatsapp_account_id
      and m.external_message_id = any (v_wamids)
      and m.organization_id = v_message.organization_id
      and m.conversation_id = v_message.conversation_id
      and m.direction = 'inbound'
  ) then
    raise exception 'antero_automation: message_not_in_event: a mensagem não pertence a este evento'
      using errcode = 'WH002';
  end if;

  return query select v_message.organization_id, v_message.whatsapp_account_id, v_message.conversation_id, v_in_event;
end;
$$;

-- ---------------------------------------------------------------------------
-- worker_automation_prepare: o que fazer na conversa desta mensagem recebida
-- (a do evento reivindicado). Mesmas colunas da porta do simulador, mais a
-- entrada que o motor deve receber. Para `none`, `reason` diz o porquê:
-- os motivos de automation_prepare_internal (0010) e, aqui,
--   late_message | unverified_time | out_of_order
-- N8, sem envio (não depende de provedor): a automação não começa nem avança e
-- o motivo fica registrado numa sessão `interrupted` com a execução da mensagem
-- (a sessão ativa, ou uma sessão que já nasce interrompida, quando nada tinha
-- começado). Com o módulo Atendimento, a conversa fica `waiting` para a equipe;
-- sem ele, é resolvida sem resposta (a próxima mensagem reabre o ciclo).
-- `pending_replies`: respostas da automação desta conversa ainda `pending` e
-- NUNCA liberadas para o provedor (queda entre o commit e a trava de envio), na
-- ordem de envio, no formato do commit. O executor as entrega antes de seguir;
-- a trava de envio garante que cada uma sai no máximo uma vez. Respostas já
-- liberadas (resultado incerto) não voltam aqui.
-- Autocommit: o que o prepare grava (interrupções, N8) vale sozinho.
-- ---------------------------------------------------------------------------
create function public.worker_automation_prepare(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
returns table (
  action text,
  reason text,
  organization_id uuid,
  conversation_id uuid,
  session_id uuid,
  session_revision integer,
  flow_id uuid,
  flow_version_id uuid,
  definition jsonb,
  state jsonb,
  message_content text,
  attendance_enabled boolean,
  input_message_id uuid,
  input_kind text,
  input_reply_id text,
  input_provider_message_type text,
  input_timing text,
  pending_replies jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_scope record;
  v_plan record;
  v_input record;
  v_last_message_id uuid;
  v_reason text;
  v_session_id uuid;
  v_pending jsonb;
begin
  select * into v_scope from public.worker_automation_scope_internal(p_event_id, p_claim_token, p_message_id);
  if not v_scope.message_in_event then
    raise exception 'antero_automation: message_not_in_event: a mensagem não pertence a este evento'
      using errcode = 'WH002';
  end if;

  select * into v_plan from public.automation_prepare_internal(p_message_id);

  -- Conversa travada por automation_prepare_internal até o fim da chamada.
  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at, r.message_id), '[]'::jsonb)
    into v_pending
  from (
    select m.id as message_id, m.message_type, m.payload, m.whatsapp_account_id, w.provider,
           w.external_account_id, ct.phone_number as recipient_phone_number, m.created_at
    from public.messages m
    join public.conversations c on c.organization_id = m.organization_id and c.id = m.conversation_id
    join public.whatsapp_accounts w on w.organization_id = c.organization_id and w.id = c.whatsapp_account_id
    join public.contacts ct on ct.organization_id = c.organization_id and ct.id = c.contact_id
    where m.organization_id = v_scope.organization_id
      and m.conversation_id = v_scope.conversation_id
      and m.automation_execution_id is not null
      and m.delivery_status = 'pending'
      and m.delivery_attempted_at is null
    order by m.created_at, m.id
    limit 60
  ) r;

  if v_plan.action = 'none' then
    return query select v_plan.action, v_plan.reason, v_plan.organization_id, v_plan.conversation_id,
      null::uuid, null::integer, null::uuid, null::uuid, null::jsonb, null::jsonb, null::text, null::boolean,
      null::uuid, null::text, null::text, null::text, null::text, v_pending;
    return;
  end if;

  if v_plan.action = 'advance' then
    -- Linha já travada por automation_prepare_internal nesta transação.
    select s.last_message_id into v_last_message_id
    from public.automation_sessions s
    where s.organization_id = v_plan.organization_id and s.id = v_plan.session_id;
  end if;

  select * into v_input from public.automation_worker_input_internal(v_plan.input_message_id, v_last_message_id);

  if v_input.input_timing <> 'on_time' then
    v_reason := case v_input.input_timing
      when 'late' then 'late_message'
      when 'unverified' then 'unverified_time'
      else 'out_of_order'
    end;
    if v_plan.action = 'advance' and v_plan.attendance_enabled then
      -- A interrupção da 0010: sessão, execução e conversa `bot → waiting` (equipe).
      perform public.automation_interrupt_internal(v_plan.input_message_id, v_plan.session_id, v_reason);
    else
      if v_plan.action = 'advance' then
        -- Sem equipe: mesma interrupção, mas a conversa não "passa para a equipe".
        update public.automation_sessions s
        set status = 'interrupted', ended_at = now(), end_reason = v_reason, revision = s.revision + 1
        where s.organization_id = v_plan.organization_id and s.id = v_plan.session_id and s.status = 'active';
        v_session_id := v_plan.session_id;
      else
        -- Nada tinha começado: a sessão já nasce interrompida, só para registrar
        -- o motivo (visível no resumo da automação na Inbox) e a execução da
        -- mensagem (reprocessar responde `already_processed`).
        insert into public.automation_sessions (
          organization_id, conversation_id, flow_id, flow_version_id, status, current_step_id, state,
          last_message_id, end_reason, ended_at
        )
        values (
          v_plan.organization_id, v_plan.conversation_id, v_plan.flow_id, v_plan.flow_version_id, 'interrupted',
          null, '{}'::jsonb, v_plan.input_message_id, v_reason, now()
        )
        returning id into v_session_id;
      end if;
      insert into public.automation_executions (organization_id, session_id, message_id, outcome, step_before, reason)
      values (v_plan.organization_id, v_session_id, v_plan.input_message_id, 'interrupted',
              v_plan.state ->> 'stepId', v_reason)
      on conflict (message_id) do nothing;
      if not v_plan.attendance_enabled then
        -- Sem equipe para receber: a conversa é encerrada sem resposta; a
        -- mensagem do cliente continua no histórico, e a próxima reabre o
        -- ciclo e a automação recomeça.
        update public.conversations c
        set status = 'resolved',
            resolved_at = now()
        where c.organization_id = v_plan.organization_id
          and c.id = v_plan.conversation_id
          and c.status in ('waiting', 'bot')
          and c.assigned_user_id is null;
      end if;
    end if;
    return query select 'none'::text, v_reason, v_plan.organization_id, v_plan.conversation_id,
      null::uuid, null::integer, null::uuid, null::uuid, null::jsonb, null::jsonb, null::text, null::boolean,
      v_plan.input_message_id, v_input.input_kind, v_input.input_reply_id, v_input.input_provider_message_type,
      v_input.input_timing, v_pending;
    return;
  end if;

  return query select v_plan.action, v_plan.reason, v_plan.organization_id, v_plan.conversation_id,
    v_plan.session_id, v_plan.session_revision, v_plan.flow_id, v_plan.flow_version_id, v_plan.definition,
    v_plan.state, v_plan.message_content, v_plan.attendance_enabled, v_plan.input_message_id,
    v_input.input_kind, v_input.input_reply_id, v_input.input_provider_message_type, v_input.input_timing,
    v_pending;
end;
$$;

-- ---------------------------------------------------------------------------
-- worker_automation_commit: grava o resultado do motor (sessão, execução,
-- respostas `pending`), conferindo tudo de novo com a conversa travada:
-- reivindicação, escopo, horário da entrada (N8, AU006) e, em
-- automation_commit_internal, entrada, sessão, revisão e versão (AU005/AU006).
-- `p_message_id` é a entrada que o prepare devolveu (`input_message_id`), que
-- pode ser outra mensagem pendente da mesma conversa.
-- ---------------------------------------------------------------------------
create function public.worker_automation_commit(
  p_event_id bigint,
  p_claim_token uuid,
  p_message_id uuid,
  p_session_id uuid,
  p_expected_revision integer,
  p_flow_version_id uuid,
  p_status public.automation_session_status,
  p_step_id text,
  p_state jsonb,
  p_reason text,
  p_outputs jsonb
)
returns table (
  message_id uuid,
  message_type public.message_type,
  content text,
  payload jsonb,
  whatsapp_account_id uuid,
  provider public.whatsapp_provider,
  external_account_id text,
  recipient_phone_number text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_scope record;
  v_last_message_id uuid;
  v_timing text;
begin
  select * into v_scope from public.worker_automation_scope_internal(p_event_id, p_claim_token, p_message_id);

  -- Mesma ordem de travas do prepare: a conversa antes de ler a sessão.
  perform 1 from public.conversations c
  where c.organization_id = v_scope.organization_id and c.id = v_scope.conversation_id
  for update;

  select s.last_message_id into v_last_message_id
  from public.automation_sessions s
  where s.organization_id = v_scope.organization_id
    and s.conversation_id = v_scope.conversation_id
    and s.status = 'active';

  select i.input_timing into v_timing
  from public.automation_worker_input_internal(p_message_id, v_last_message_id) i;

  if v_timing <> 'on_time' then
    raise exception 'antero_automation: not_eligible: entrada fora da tolerância de horário (%)', v_timing
      using errcode = 'AU006';
  end if;

  return query select * from public.automation_commit_internal(
    p_message_id, p_session_id, p_expected_revision, p_flow_version_id,
    p_status, p_step_id, p_state, p_reason, p_outputs);
end;
$$;

-- ---------------------------------------------------------------------------
-- worker_automation_begin_delivery: imediatamente antes de entregar ao
-- provedor uma resposta da automação. true = pode sair (marca
-- `delivery_attempted_at`); false = não sai: já foi liberada antes (pode ter
-- saído: nunca reenviar), já tem resultado, ou a organização, o módulo, o
-- canal ou um atendente impede (nesse caso vira `failed`, regra da 0010).
-- Exige a reivindicação: só quem processa o evento envia.
-- ---------------------------------------------------------------------------
create function public.worker_automation_begin_delivery(p_event_id bigint, p_claim_token uuid, p_message_id uuid)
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

-- ---------------------------------------------------------------------------
-- worker_automation_record_delivery: resultado do provedor para uma resposta
-- da automação de canal cloud_api. Só `pending` muda: um resultado final nunca
-- regride e o id externo gravado nunca é trocado (repetir devolve o que já
-- foi gravado). Uma resposta pendente só recebe resultado depois de liberada
-- por worker_automation_begin_delivery (AU015): nada é dado como enviado (nem
-- descartado) sem ter passado pela trava. Não exige a reivindicação: um envio
-- que aconteceu é registrado mesmo que o prazo do evento tenha vencido no meio.
-- ---------------------------------------------------------------------------
create function public.worker_automation_record_delivery(
  p_message_id uuid,
  p_delivery_status public.message_delivery_status,
  p_external_message_id text default null
)
returns public.message_delivery_status
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reply record;
begin
  if p_message_id is null or p_delivery_status is null or p_delivery_status not in ('sent', 'failed') then
    raise exception 'antero_automation: invalid_input: mensagem e resultado (sent ou failed) são obrigatórios'
      using errcode = '22023';
  end if;

  select m.delivery_status, m.delivery_attempted_at, w.provider
    into v_reply
  from public.messages m
  join public.whatsapp_accounts w on w.organization_id = m.organization_id and w.id = m.whatsapp_account_id
  where m.id = p_message_id
    and m.sender_type = 'bot'
    and m.automation_execution_id is not null
  for update of m;

  if not found then
    raise exception 'antero_automation: message_not_found: resposta da automação inexistente'
      using errcode = 'P0002';
  end if;
  if v_reply.provider <> 'cloud_api' then
    raise exception 'antero_automation: provider_not_allowed: a porta do worker só atende canais cloud_api'
      using errcode = 'AU014';
  end if;
  if v_reply.delivery_status = 'pending' and v_reply.delivery_attempted_at is null then
    raise exception 'antero_automation: delivery_not_started: a resposta não foi liberada para envio'
      using errcode = 'AU015';
  end if;

  return public.automation_record_delivery_internal(p_message_id, p_delivery_status, p_external_message_id);
end;
$$;

revoke all on function public.automation_worker_input_internal(uuid, uuid) from public;
revoke all on function public.worker_automation_scope_internal(bigint, uuid, uuid) from public;
revoke all on function public.worker_automation_prepare(bigint, uuid, uuid) from public;
revoke all on function public.worker_automation_commit(bigint, uuid, uuid, uuid, integer, uuid, public.automation_session_status, text, jsonb, text, jsonb) from public;
revoke all on function public.worker_automation_begin_delivery(bigint, uuid, uuid) from public;
revoke all on function public.worker_automation_record_delivery(uuid, public.message_delivery_status, text) from public;

grant execute on function public.worker_automation_prepare(bigint, uuid, uuid) to antero_worker;
grant execute on function public.worker_automation_commit(bigint, uuid, uuid, uuid, integer, uuid, public.automation_session_status, text, jsonb, text, jsonb) to antero_worker;
grant execute on function public.worker_automation_begin_delivery(bigint, uuid, uuid) to antero_worker;
grant execute on function public.worker_automation_record_delivery(uuid, public.message_delivery_status, text) to antero_worker;

-- migrate:down
-- Sessões, execuções e respostas gravadas pelo worker continuam válidas sem a
-- 0016 (os motivos novos são texto; respostas `pending` nunca liberadas
-- continuam pendentes, como qualquer resposta de canal cloud_api antes dela, e
-- nenhum código anterior as envia). Só a marca de liberação para o provedor se
-- perderia: com alguma gravada, o rollback é recusado.
do $$
begin
  if exists (select 1 from public.messages where delivery_attempted_at is not null) then
    raise exception 'antero_automation: rollback da 0016 recusado: há respostas da automação liberadas para envio (messages.delivery_attempted_at); removê-las perderia a garantia de envio no máximo uma vez';
  end if;
end;
$$;

drop function public.worker_automation_record_delivery(uuid, public.message_delivery_status, text);
drop function public.worker_automation_begin_delivery(bigint, uuid, uuid);
drop function public.worker_automation_commit(bigint, uuid, uuid, uuid, integer, uuid, public.automation_session_status, text, jsonb, text, jsonb);
drop function public.worker_automation_prepare(bigint, uuid, uuid);
drop function public.worker_automation_scope_internal(bigint, uuid, uuid);
drop function public.automation_worker_input_internal(uuid, uuid);

alter table public.messages
  drop constraint messages_delivery_attempted_automation,
  drop column delivery_attempted_at;
