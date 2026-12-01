-- Antero Atendimentos — Entrega E2B-2b: automação pela porta do worker (0016).
--
-- 1) Privilégios: só antero_worker executa worker_automation_*; as internas
--    não são de ninguém; o worker continua sem tabela; o simulador recusa
--    cloud_api e o worker recusa development.
-- 2) Escopo: evento reivindicado, token, prazo, mensagem do evento, conversa
--    coberta pelo evento, referência de outra organização.
-- 3) Motor: começar, avançar por id da lista, mídia/formatos não suportados,
--    mensagem retida, fluxo pausado, módulo desligado, organização suspensa,
--    encaminhamento, versão presa à sessão.
-- 4) N8: atrasada (> 15 min entre a Meta e a chegada), sem horário,
--    horário inválido ou futuro, fora de ordem, processamento interno atrasado;
--    com e sem o módulo Atendimento; o commit confere de novo.
-- 5) Envio: idempotência, liberação única (delivery_attempted_at), `sent` só
--    depois da liberação, trava de envio (atendente, suspensão).
-- O motor (TypeScript) não roda aqui: o resultado dele vai pronto ao commit.
-- Concorrência real e o executor: tests/db/worker-automation.test.ts.
BEGIN;
\ir lib/helpers.psql
SELECT plan(152);

DELETE FROM public.webhook_message_holds;
DELETE FROM public.webhook_events;

INSERT INTO public.organizations (name, slug) VALUES
  ('Org A', 'org-a-160'), ('Org B', 'org-b-160'), ('Org C', 'org-c-160'), ('Org S', 'org-s-160');
INSERT INTO ids SELECT 'org_a', id FROM public.organizations WHERE slug = 'org-a-160';
INSERT INTO ids SELECT 'org_b', id FROM public.organizations WHERE slug = 'org-b-160';
INSERT INTO ids SELECT 'org_c', id FROM public.organizations WHERE slug = 'org-c-160';
INSERT INTO ids SELECT 'org_s', id FROM public.organizations WHERE slug = 'org-s-160';
-- A: Atendimento + Automações; B: só Automações; C: só Atendimento; S: os dois (será suspensa).
INSERT INTO public.organization_modules (organization_id, module, enabled) VALUES
  (pg_temp.id('org_a'), 'atendimento', true), (pg_temp.id('org_a'), 'automacoes', true),
  (pg_temp.id('org_b'), 'automacoes', true),
  (pg_temp.id('org_c'), 'atendimento', true),
  (pg_temp.id('org_s'), 'atendimento', true), (pg_temp.id('org_s'), 'automacoes', true);

SELECT pg_temp.new_user('a_owner', 'a.owner.160@teste.local', 'A Owner');
SELECT pg_temp.new_user('a_att', 'a.att.160@teste.local', 'A Atendente');
SELECT pg_temp.new_user('b_owner', 'b.owner.160@teste.local', 'B Owner');
SELECT pg_temp.new_user('s_owner', 's.owner.160@teste.local', 'S Owner');
INSERT INTO public.organization_members (organization_id, user_id, role, status) VALUES
  (pg_temp.id('org_a'), pg_temp.id('a_owner'), 'owner', 'active'),
  (pg_temp.id('org_a'), pg_temp.id('a_att'), 'attendant', 'active'),
  (pg_temp.id('org_b'), pg_temp.id('b_owner'), 'owner', 'active'),
  (pg_temp.id('org_s'), pg_temp.id('s_owner'), 'owner', 'active');

INSERT INTO public.whatsapp_accounts (organization_id, provider, status, display_name, external_account_id, external_business_account_id) VALUES
  (pg_temp.id('org_a'), 'cloud_api', 'connected', 'A1 160', '16600160001', '26600160001'),
  (pg_temp.id('org_a'), 'development', 'connected', 'A dev 160', NULL, NULL),
  (pg_temp.id('org_b'), 'cloud_api', 'connected', 'B1 160', '16600160011', '26600160011'),
  (pg_temp.id('org_c'), 'cloud_api', 'connected', 'C1 160', '16600160021', '26600160021'),
  (pg_temp.id('org_s'), 'cloud_api', 'connected', 'S1 160', '16600160031', '26600160031');
INSERT INTO ids SELECT 'acc_a1', id FROM public.whatsapp_accounts WHERE display_name = 'A1 160';
INSERT INTO ids SELECT 'acc_dev', id FROM public.whatsapp_accounts WHERE display_name = 'A dev 160';
INSERT INTO ids SELECT 'acc_b1', id FROM public.whatsapp_accounts WHERE display_name = 'B1 160';
INSERT INTO ids SELECT 'acc_c1', id FROM public.whatsapp_accounts WHERE display_name = 'C1 160';
INSERT INTO ids SELECT 'acc_s1', id FROM public.whatsapp_accounts WHERE display_name = 'S1 160';

-- ---------------------------------------------------------------------------
-- Fluxos publicados (pela aplicação, como o editor faz)
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE defs (k text PRIMARY KEY, v jsonb NOT NULL);
INSERT INTO defs VALUES
  ('v1', '{"schemaVersion":1,"entryStepId":"menu","steps":[{"type":"menu","id":"menu","text":"Menu","options":[{"id":"a","title":"Opção A","next":"fim"}]},{"type":"end","id":"fim"}]}'),
  ('v2', '{"schemaVersion":1,"entryStepId":"menu-v2","steps":[{"type":"menu","id":"menu-v2","text":"Menu 2","options":[{"id":"a","title":"Opção A","next":"fim"}]},{"type":"end","id":"fim"}]}');

CREATE FUNCTION pg_temp.publish(p_user text, p_org text, p_key text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_user uuid := pg_temp.id(p_user);
  v_org uuid := pg_temp.id(p_org);
  v_def jsonb := (SELECT v FROM defs WHERE k = p_def);
  v_flow uuid;
  v_revision integer;
BEGIN
  PERFORM pg_temp.become('antero_app', v_user);
  SELECT flow_id, draft_revision INTO v_flow, v_revision
  FROM public.save_automation_flow(v_org, 'entrada', 'Entrada', v_def, true);
  PERFORM public.publish_automation_flow(v_org, v_flow, v_revision);
  PERFORM pg_temp.unbecome();
  INSERT INTO ids VALUES (p_key, v_flow) ON CONFLICT (k) DO NOTHING;
END;
$$;
SELECT pg_temp.publish('a_owner', 'org_a', 'flow_a', 'v1');
SELECT pg_temp.publish('b_owner', 'org_b', 'flow_b', 'v1');
SELECT pg_temp.publish('s_owner', 'org_s', 'flow_s', 'v1');

-- ---------------------------------------------------------------------------
-- Notificações (formato da Meta, dados fictícios), ingestão e portas do worker
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.ts(p_offset interval DEFAULT '0') RETURNS text
LANGUAGE sql AS $$ SELECT floor(extract(epoch FROM clock_timestamp() + p_offset))::bigint::text $$;

CREATE FUNCTION pg_temp.msg(p_wamid text, p_from text, p_extra jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'from', p_from, 'id', p_wamid, 'timestamp', pg_temp.ts(), 'type', 'text',
    'text', jsonb_build_object('body', 'Oi')) || p_extra)
$$;

CREATE TEMP TABLE claims (event_id bigint PRIMARY KEY, claim_token uuid NOT NULL);
CREATE FUNCTION pg_temp.receive(p_channel text, p_messages jsonb) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_phone text;
  v_waba text;
  v_claimed jsonb;
BEGIN
  SELECT external_account_id, external_business_account_id INTO v_phone, v_waba
  FROM public.whatsapp_accounts WHERE id = pg_temp.id(p_channel);
  PERFORM pg_temp.become('antero_worker', NULL);
  PERFORM public.webhook_record_delivery(jsonb_build_object(
    'object', 'whatsapp_business_account',
    'entry', jsonb_build_array(jsonb_build_object('id', v_waba, 'changes',
      jsonb_build_array(jsonb_build_object('field', 'messages', 'value', jsonb_build_object(
        'messaging_product', 'whatsapp',
        'metadata', jsonb_build_object('display_phone_number', '15550000000', 'phone_number_id', v_phone),
        'messages', p_messages)))))));
  SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]') INTO v_claimed FROM public.webhook_claim_events(100, 600) c;
  PERFORM pg_temp.unbecome();
  INSERT INTO claims
  SELECT r.event_id, r.claim_token FROM jsonb_to_recordset(v_claimed) AS r(event_id bigint, claim_token uuid)
  ON CONFLICT (event_id) DO UPDATE SET claim_token = excluded.claim_token;
END;
$$;

CREATE FUNCTION pg_temp.ev(p_wamid text) RETURNS bigint
LANGUAGE sql AS $$
  SELECT e.id FROM public.webhook_events e
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e.payload #> '{value,messages}', '[]')) m WHERE m ->> 'id' = p_wamid)
  ORDER BY e.id DESC LIMIT 1
$$;
CREATE FUNCTION pg_temp.tok(p_wamid text) RETURNS uuid
LANGUAGE sql AS $$ SELECT claim_token FROM claims WHERE event_id = pg_temp.ev(p_wamid) $$;

-- Executa um SELECT que devolve jsonb como antero_worker.
CREATE FUNCTION pg_temp.as_worker(p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM pg_temp.become('antero_worker', NULL);
  EXECUTE p_sql INTO v;
  PERFORM pg_temp.unbecome();
  RETURN v;
END;
$$;

-- Grava, reivindica e ingere; ids[wamid] = mensagem, ids['c:' || wamid] = conversa.
CREATE FUNCTION pg_temp.arrive(p_channel text, p_message jsonb) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_wamid text := p_message ->> 'id';
  v jsonb;
BEGIN
  PERFORM pg_temp.receive(p_channel, jsonb_build_array(p_message));
  v := pg_temp.as_worker(format('SELECT to_jsonb(r) FROM public.webhook_ingest_message(%s, %L, %L) r',
    pg_temp.ev(v_wamid), pg_temp.tok(v_wamid), v_wamid));
  IF v ->> 'message_id' IS NOT NULL THEN
    INSERT INTO ids VALUES (v_wamid, (v ->> 'message_id')::uuid) ON CONFLICT (k) DO NOTHING;
    INSERT INTO ids VALUES ('c:' || v_wamid, (v ->> 'conversation_id')::uuid) ON CONFLICT (k) DO NOTHING;
  END IF;
  RETURN (v ->> 'outcome') || '|' || coalesce(v ->> 'reason', '-');
END;
$$;

-- SQL das portas (para throws_ok e para os auxiliares abaixo).
CREATE FUNCTION pg_temp.prep_sql(p_event bigint, p_token uuid, p_message uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT format('SELECT to_jsonb(r) FROM public.worker_automation_prepare(%L::bigint, %L::uuid, %L::uuid) r', p_event, p_token, p_message)
$$;
CREATE FUNCTION pg_temp.wprep(p_wamid text) RETURNS jsonb
LANGUAGE sql AS $$ SELECT pg_temp.as_worker(pg_temp.prep_sql(pg_temp.ev(p_wamid), pg_temp.tok(p_wamid), pg_temp.id(p_wamid))) $$;
-- action|reason|input_kind|input_timing
CREATE FUNCTION pg_temp.p(p_wamid text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v jsonb := pg_temp.wprep(p_wamid);
BEGIN
  RETURN concat_ws('|', v ->> 'action', coalesce(v ->> 'reason', '-'), coalesce(v ->> 'input_kind', '-'), coalesce(v ->> 'input_timing', '-'));
END;
$$;

CREATE TEMP TABLE outputs (k text PRIMARY KEY, v jsonb NOT NULL);
INSERT INTO outputs VALUES
  ('two', '[{"message_type":"text","content":"Olá!","payload":{"type":"text","text":"Olá!"}},
            {"message_type":"interactive","content":"Menu\n\n1. Opção A","payload":{"type":"list","body":"Menu","button":"Ver","sections":[{"rows":[{"id":"a","title":"Opção A"}]}]}}]'),
  ('one', '[{"message_type":"text","content":"Certo!","payload":{"type":"text","text":"Certo!"}}]'),
  ('none', '[]');

CREATE FUNCTION pg_temp.commit_sql(p_event bigint, p_token uuid, p_message uuid, p_session uuid, p_revision integer,
  p_version uuid, p_status text, p_step text, p_reason text, p_outputs text) RETURNS text
LANGUAGE sql AS $$
  SELECT format(
    'SELECT coalesce(jsonb_agg(r.message_id ORDER BY r.o), ''[]'') FROM public.worker_automation_commit(%L::bigint, %L::uuid, %L::uuid, %L::uuid, %L::integer, %L::uuid, %L::public.automation_session_status, %L::text, %L::jsonb, %L::text, %L::jsonb) WITH ORDINALITY AS r(message_id, message_type, content, payload, whatsapp_account_id, provider, external_account_id, recipient_phone_number, o)',
    p_event, p_token, p_message, p_session, p_revision, p_version, p_status, p_step,
    jsonb_build_object('stepId', coalesce(p_step, 'fim'), 'answers', '[]'::jsonb), p_reason,
    (SELECT v FROM outputs WHERE k = p_outputs))
$$;

-- prepare → commit como o executor faria; respostas em replies(wamid, ordem).
CREATE TEMP TABLE replies (k text, n integer, message_id uuid, PRIMARY KEY (k, n));
CREATE FUNCTION pg_temp.wrun(p_wamid text, p_status text, p_step text, p_reason text, p_outputs text DEFAULT 'one') RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v jsonb := pg_temp.wprep(p_wamid);
  r jsonb;
BEGIN
  IF v ->> 'action' = 'none' THEN
    RAISE EXCEPTION 'prepare sem ação: %', v ->> 'reason';
  END IF;
  r := pg_temp.as_worker(pg_temp.commit_sql(pg_temp.ev(p_wamid), pg_temp.tok(p_wamid), (v ->> 'input_message_id')::uuid,
    (v ->> 'session_id')::uuid, (v ->> 'session_revision')::integer, (v ->> 'flow_version_id')::uuid,
    p_status, p_step, p_reason, p_outputs));
  INSERT INTO replies SELECT p_wamid, o::integer, x::uuid FROM jsonb_array_elements_text(r) WITH ORDINALITY AS t(x, o);
  RETURN jsonb_array_length(r);
END;
$$;
CREATE FUNCTION pg_temp.reply(p_wamid text, p_n integer) RETURNS uuid
LANGUAGE sql AS $$ SELECT message_id FROM replies WHERE k = p_wamid AND n = p_n $$;
CREATE FUNCTION pg_temp.begin_sql(p_event bigint, p_token uuid, p_message uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT format('SELECT to_jsonb(public.worker_automation_begin_delivery(%L::bigint, %L::uuid, %L::uuid))', p_event, p_token, p_message)
$$;
CREATE FUNCTION pg_temp.wbegin(p_wamid text, p_n integer) RETURNS text
LANGUAGE sql AS $$ SELECT pg_temp.as_worker(pg_temp.begin_sql(pg_temp.ev(p_wamid), pg_temp.tok(p_wamid), pg_temp.reply(p_wamid, p_n))) #>> '{}' $$;
CREATE FUNCTION pg_temp.record_sql(p_message uuid, p_status text, p_external text) RETURNS text
LANGUAGE sql AS $$
  SELECT format('SELECT to_jsonb(public.worker_automation_record_delivery(%L::uuid, %L::public.message_delivery_status, %L::text))', p_message, p_status, p_external)
$$;
CREATE FUNCTION pg_temp.wrecord(p_wamid text, p_n integer, p_status text, p_external text DEFAULT NULL) RETURNS text
LANGUAGE sql AS $$ SELECT pg_temp.as_worker(pg_temp.record_sql(pg_temp.reply(p_wamid, p_n), p_status, p_external)) #>> '{}' $$;

CREATE FUNCTION pg_temp.conv(p_wamid text) RETURNS text
LANGUAGE sql AS $$ SELECT status::text FROM public.conversations WHERE id = pg_temp.id('c:' || p_wamid) $$;
-- status|end_reason da sessão mais recente da conversa (ou "-").
CREATE FUNCTION pg_temp.sess(p_wamid text) RETURNS text
LANGUAGE sql AS $$
  SELECT coalesce((SELECT s.status::text || '|' || coalesce(s.end_reason, '-') FROM public.automation_sessions s
                   WHERE s.conversation_id = pg_temp.id('c:' || p_wamid) ORDER BY s.started_at DESC, s.revision DESC LIMIT 1), '-')
$$;
CREATE FUNCTION pg_temp.execs(p_wamid text) RETURNS text
LANGUAGE sql AS $$
  SELECT coalesce(string_agg(e.outcome::text || ':' || coalesce(e.reason, '-'), ',' ORDER BY e.created_at), '-')
  FROM public.automation_executions e WHERE e.message_id = pg_temp.id(p_wamid)
$$;

CREATE TEMP VIEW our_functions AS
SELECT p.oid, n.nspname || '.' || p.oid::regprocedure::text AS signature, p.prosecdef, p.proconfig,
       pg_get_userbyid(p.proowner) AS owner
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'app', 'auth')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');

-- ---------------------------------------------------------------------------
-- 1) Privilégios
-- ---------------------------------------------------------------------------
SELECT has_column('public', 'messages', 'delivery_attempted_at', 'messages.delivery_attempted_at');
SELECT is(
  (SELECT count(*)::int FROM our_functions WHERE signature LIKE 'public.worker\_automation\_%' AND has_function_privilege('antero_worker', oid, 'EXECUTE')),
  4, 'antero_worker executa as quatro portas da automação');
SELECT is(
  (SELECT count(*)::int FROM our_functions WHERE signature LIKE 'public.worker\_automation\_%'
     AND (has_function_privilege('antero_app', oid, 'EXECUTE') OR has_function_privilege('antero_auth', oid, 'EXECUTE')
          OR has_function_privilege('public', oid, 'EXECUTE'))),
  0, 'antero_app, antero_auth e PUBLIC não executam nenhuma porta do worker');
SELECT is(
  (SELECT count(*)::int FROM our_functions
   WHERE signature IN ('public.automation_worker_input_internal(uuid,uuid)', 'public.worker_automation_scope_internal(bigint,uuid,uuid)')
     AND (has_function_privilege('antero_app', oid, 'EXECUTE') OR has_function_privilege('antero_auth', oid, 'EXECUTE')
          OR has_function_privilege('antero_worker', oid, 'EXECUTE') OR has_function_privilege('public', oid, 'EXECUTE'))),
  0, 'auxiliares internos (entrada e escopo): nenhum papel executa');
SELECT is(
  (SELECT count(*)::int FROM our_functions
   WHERE (signature LIKE 'public.worker\_automation\_%' OR signature = 'public.automation_worker_input_internal(uuid,uuid)')
     AND (owner <> 'antero_owner' OR NOT coalesce(proconfig @> ARRAY['search_path=""'], false))),
  0, 'funções novas: dono antero_owner e search_path vazio');
SELECT is(
  (SELECT string_agg(signature, ',' ORDER BY signature) FROM our_functions
   WHERE (signature LIKE 'public.worker\_automation\_%' OR signature = 'public.automation_worker_input_internal(uuid,uuid)') AND NOT prosecdef),
  'public.automation_worker_input_internal(uuid,uuid),public.worker_automation_scope_internal(bigint,uuid,uuid)',
  'só as portas são SECURITY DEFINER; os auxiliares rodam com o privilégio de quem os chama');
SELECT is((SELECT count(*)::int FROM information_schema.role_table_grants WHERE grantee = 'antero_worker'), 0,
  'antero_worker continua sem privilégio em tabela');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT 1 FROM public.automation_sessions')$$, '42501', NULL, 'worker NÃO lê sessões');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT 1 FROM public.automation_flow_versions')$$, '42501', NULL, 'worker NÃO lê versões de fluxo');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT * FROM public.automation_prepare_internal(gen_random_uuid())')$$, '42501', NULL, 'worker NÃO chama o prepare interno');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT * FROM public.automation_commit_internal(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)')$$, '42501', NULL, 'worker NÃO chama o commit interno');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT * FROM public.dev_automation_prepare(gen_random_uuid())')$$, '42501', NULL, 'worker NÃO usa a porta do simulador');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_app', 'SELECT * FROM public.worker_automation_prepare(1, gen_random_uuid(), gen_random_uuid())')$$, '42501', NULL, 'antero_app NÃO usa a porta do worker');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_app', 'SELECT public.worker_automation_record_delivery(gen_random_uuid(), ''sent'', ''x'')')$$, '42501', NULL, 'antero_app NÃO grava resultado de envio pelo worker');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_worker', 'SELECT * FROM public.automation_worker_input_internal(gen_random_uuid(), NULL)')$$, '42501', NULL, 'worker NÃO chama o auxiliar interno');

-- ---------------------------------------------------------------------------
-- 2) Começar, avançar pelo id da lista, idempotência e envio
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.1', '5511977760001')), 'created|-', 'mensagem de texto ingerida');
SELECT is(pg_temp.p('wamid.160.1'), 'start|-|text|on_time', 'texto no horário: começa, entrada de texto');
SELECT is((pg_temp.wprep('wamid.160.1') ->> 'attendance_enabled'), 'true', 'prepare informa o módulo Atendimento');
SELECT is(pg_temp.wrun('wamid.160.1', 'active', 'menu', NULL, 'two'), 2, 'commit grava as duas respostas');
SELECT is(pg_temp.conv('wamid.160.1'), 'bot', 'conversa com a automação');
SELECT is(pg_temp.sess('wamid.160.1'), 'active|-', 'sessão ativa');
SELECT is(pg_temp.execs('wamid.160.1'), 'started:-', 'uma execução: started');
SELECT is((SELECT string_agg(delivery_status::text || ':' || (delivery_attempted_at IS NULL)::text, ',' ORDER BY created_at)
           FROM public.messages WHERE automation_execution_id IS NOT NULL AND conversation_id = pg_temp.id('c:wamid.160.1')),
  'pending:true,pending:true', 'respostas pendentes, nenhuma liberada ainda');
SELECT is(pg_temp.p('wamid.160.1'), 'none|already_processed|-|-', 'a mesma mensagem de novo: already_processed');
SELECT is(jsonb_array_length(pg_temp.wprep('wamid.160.1') -> 'pending_replies'), 2,
  'reprocessar devolve as respostas gravadas e nunca liberadas (recuperação depois de queda)');
SELECT is((SELECT array_agg(x ->> 'message_id' ORDER BY o)::text FROM jsonb_array_elements(pg_temp.wprep('wamid.160.1') -> 'pending_replies') WITH ORDINALITY t(x, o)),
  (SELECT array_agg(message_id::text ORDER BY n)::text FROM replies WHERE k = 'wamid.160.1'), 'na ordem de envio');
SELECT is((pg_temp.wprep('wamid.160.1') -> 'pending_replies' -> 0 ->> 'provider'), 'cloud_api', 'no formato do commit (canal e destinatário)');
SELECT throws_ok(
  pg_temp.commit_sql(pg_temp.ev('wamid.160.1'), pg_temp.tok('wamid.160.1'), pg_temp.id('wamid.160.1'), NULL, NULL,
    (SELECT published_version_id FROM public.automation_flows WHERE id = pg_temp.id('flow_a')), 'active', 'menu', NULL, 'two'),
  'AU006', NULL, 'commit repetido da mesma mensagem é recusado (nenhuma resposta duplicada)');
SELECT is((SELECT count(*)::int FROM public.messages WHERE automation_execution_id IS NOT NULL AND conversation_id = pg_temp.id('c:wamid.160.1')),
  2, 'continuam duas respostas');

SELECT throws_ok(pg_temp.record_sql(pg_temp.reply('wamid.160.1', 1), 'sent', 'wamid.out.1'), 'AU015', NULL, '`sent` sem liberação é recusado');
SELECT throws_ok(pg_temp.record_sql(pg_temp.reply('wamid.160.1', 2), 'failed', NULL), 'AU015', NULL, '`failed` sem liberação também é recusado');
SELECT throws_ok(pg_temp.record_sql(pg_temp.reply('wamid.160.1', 1), 'delivered', NULL), '22023', NULL, 'resultado fora de sent/failed é recusado');
SELECT is(pg_temp.wbegin('wamid.160.1', 1), 'true', 'trava de envio libera a primeira resposta');
SELECT ok((SELECT delivery_attempted_at IS NOT NULL FROM public.messages WHERE id = pg_temp.reply('wamid.160.1', 1)), 'liberação marcada');
SELECT is(jsonb_array_length(pg_temp.wprep('wamid.160.1') -> 'pending_replies'), 1, 'resposta liberada não volta para a recuperação');
SELECT is(pg_temp.wbegin('wamid.160.1', 1), 'false', 'segunda liberação da mesma resposta recusada (pode ter saído)');
SELECT is((SELECT delivery_status::text FROM public.messages WHERE id = pg_temp.reply('wamid.160.1', 1)), 'pending', 'continua pendente, sem falso resultado');
SELECT is(pg_temp.wrecord('wamid.160.1', 1, 'sent', 'wamid.out.1'), 'sent', 'resultado sent gravado');
SELECT is(pg_temp.wrecord('wamid.160.1', 1, 'failed'), 'sent', 'repetir com outro resultado não muda o gravado');
SELECT is(pg_temp.wrecord('wamid.160.1', 1, 'sent', 'wamid.outro'), 'sent', 'repetir sent é idempotente');
SELECT is((SELECT external_message_id FROM public.messages WHERE id = pg_temp.reply('wamid.160.1', 1)), 'wamid.out.1', 'o id externo gravado não é trocado');
SELECT is(pg_temp.wbegin('wamid.160.1', 2), 'true', 'a segunda resposta é liberada');
UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.160.1');
SELECT throws_ok(pg_temp.begin_sql(pg_temp.ev('wamid.160.1'), pg_temp.tok('wamid.160.1'), pg_temp.reply('wamid.160.1', 2)), 'WH001', NULL, 'com o prazo vencido, nada mais é liberado');
SELECT is(pg_temp.wrecord('wamid.160.1', 2, 'failed'), 'failed', 'mas o resultado de uma resposta já liberada é gravado sem a reivindicação');
UPDATE public.webhook_events SET claimed_until = clock_timestamp() + interval '10 minutes' WHERE id = pg_temp.ev('wamid.160.1');
SELECT is(pg_temp.wbegin('wamid.160.1', 2), 'false', 'resposta com resultado não é liberada');
SELECT is(jsonb_array_length(pg_temp.wprep('wamid.160.1') -> 'pending_replies'), 0, 'nada mais a recuperar');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.2', '5511977760001', jsonb_build_object('type', 'interactive', 'text', NULL,
  'interactive', jsonb_build_object('type', 'list_reply', 'list_reply', jsonb_build_object('id', 'a', 'title', 'Título exibido'))))),
  'created|-', 'resposta de lista ingerida');
SELECT is(pg_temp.p('wamid.160.2'), 'advance|-|selection|on_time', 'resposta de lista: avança como seleção');
SELECT is(pg_temp.wprep('wamid.160.2') ->> 'input_reply_id', 'a', 'o motor recebe o id da opção');
SELECT is(pg_temp.wprep('wamid.160.2') ->> 'message_content', 'Título exibido', 'o título continua sendo só o texto do histórico');
SELECT is(pg_temp.wrun('wamid.160.2', 'completed', NULL, 'flow_end', 'none'), 0, 'conclui sem respostas');
SELECT is(pg_temp.conv('wamid.160.2'), 'resolved', 'concluída: conversa resolvida');
SELECT is(pg_temp.execs('wamid.160.2'), 'completed:flow_end', 'execução completed');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.3', '5511977760002', jsonb_build_object('type', 'interactive', 'text', NULL,
  'interactive', jsonb_build_object('type', 'button_reply', 'button_reply', jsonb_build_object('id', 'sim', 'title', 'Sim'))))),
  'created|-', 'resposta de botão ingerida');
SELECT is(pg_temp.p('wamid.160.3'), 'start|-|selection|on_time', 'botão: seleção pelo id');

-- ---------------------------------------------------------------------------
-- 3) Conteúdo não suportado, retenção, encaminhamento
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.4', '5511977760003', jsonb_build_object('type', 'audio', 'text', NULL,
  'audio', jsonb_build_object('id', 'media-1')))), 'created|-', 'áudio ingerido como marcador');
SELECT is(pg_temp.p('wamid.160.4'), 'start|-|unsupported|on_time', 'áudio: entrada não suportada (o marcador não é texto)');
SELECT is(pg_temp.wprep('wamid.160.4') ->> 'input_provider_message_type', 'audio', 'tipo original informado');
SELECT is(pg_temp.wrun('wamid.160.4', 'handed_off', NULL, 'unsupported_content', 'one'), 1, 'encaminha com a mensagem de encaminhamento');
SELECT is(pg_temp.conv('wamid.160.4'), 'waiting', 'encaminhada: aguarda a equipe');
SELECT is(pg_temp.sess('wamid.160.4'), 'handed_off|unsupported_content', 'sessão handed_off pelo conteúdo');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.5', '5511977760004', jsonb_build_object('type', 'image', 'text', NULL,
  'image', jsonb_build_object('id', 'media-2', 'caption', 'menu')))), 'created|-', 'imagem com legenda ingerida');
SELECT is(pg_temp.p('wamid.160.5'), 'start|-|unsupported|on_time', 'legenda de imagem nunca é resposta textual');

SELECT is(pg_temp.arrive('acc_a1', jsonb_build_object('id', 'wamid.160.6', 'timestamp', pg_temp.ts(), 'type', 'text', 'text', jsonb_build_object('body', 'sem telefone'))),
  'held|missing_phone', 'sem telefone: retida, sem mensagem');
SELECT is((SELECT count(*)::int FROM public.messages WHERE external_message_id = 'wamid.160.6'), 0, 'retida não vira mensagem: não há o que a automação processar');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.6'), pg_temp.tok('wamid.160.6'), gen_random_uuid()),
  'WH002', NULL, 'nenhuma mensagem do evento retido pode ser automatizada');

-- ---------------------------------------------------------------------------
-- 4) Escopo: reivindicação, evento, organização, canal
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.7', '5511977760005')), 'created|-', 'outra conversa de A');
SELECT is(pg_temp.arrive('acc_b1', pg_temp.msg('wamid.160.8', '5511977760005')), 'created|-', 'mesmo telefone na organização B');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.7'), gen_random_uuid(), pg_temp.id('wamid.160.7')), 'WH001', NULL, 'token errado: claim_lost');
SELECT throws_ok(pg_temp.prep_sql(-1, gen_random_uuid(), pg_temp.id('wamid.160.7')), 'P0002', NULL, 'evento inexistente');
SELECT throws_ok(pg_temp.prep_sql(NULL, gen_random_uuid(), pg_temp.id('wamid.160.7')), '22023', NULL, 'parâmetro ausente');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.id('wamid.160.8')),
  'WH002', NULL, 'evento de A não alcança a mensagem de B (referência cruzada)');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.8'), pg_temp.tok('wamid.160.8'), pg_temp.id('wamid.160.7')),
  'WH002', NULL, 'evento de B não alcança a mensagem de A');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.id('wamid.160.1')),
  'WH002', NULL, 'prepare só para a mensagem do próprio evento (outra conversa da mesma organização)');
SELECT throws_ok(pg_temp.begin_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.reply('wamid.160.1', 1)),
  'WH002', NULL, 'trava de envio só para respostas da conversa do evento');
SELECT throws_ok(pg_temp.commit_sql(pg_temp.ev('wamid.160.8'), pg_temp.tok('wamid.160.8'), pg_temp.id('wamid.160.7'), NULL, NULL,
    (SELECT published_version_id FROM public.automation_flows WHERE id = pg_temp.id('flow_a')), 'active', 'menu', NULL, 'one'),
  'WH002', NULL, 'commit com o evento de B sobre a conversa de A é recusado');
UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.160.7');
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.id('wamid.160.7')), 'WH001', NULL, 'prazo vencido: claim_lost');
UPDATE public.webhook_events SET claimed_until = clock_timestamp() + interval '10 minutes' WHERE id = pg_temp.ev('wamid.160.7');

-- Canal development: o worker recusa; o simulador continua recusando cloud_api.
SELECT is((SELECT created::text FROM pg_temp.ingest_as(pg_temp.id('a_owner'), pg_temp.id('acc_dev'), '+5511977760006', 'Oi', 'e2b2b-dev-1')), 'true', 'mensagem do simulador');
INSERT INTO ids SELECT 'dev1', id FROM public.messages WHERE external_message_id = 'e2b2b-dev-1';
SELECT throws_ok(pg_temp.prep_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.id('dev1')), 'AU014', NULL, 'porta do worker recusa canal development');
-- Resposta da automação do simulador (porta de desenvolvimento, antero_app).
CREATE FUNCTION pg_temp.dev_reply(p_msg uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_reply uuid;
  v_user uuid := pg_temp.id('a_owner');
  v_outputs jsonb := (SELECT o.v FROM outputs o WHERE o.k = 'one');
BEGIN
  PERFORM pg_temp.become('antero_app', v_user);
  SELECT * INTO r FROM public.dev_automation_prepare(p_msg);
  SELECT c.message_id INTO v_reply
  FROM public.dev_automation_commit(r.input_message_id, r.session_id, r.session_revision, r.flow_version_id,
    'active', 'menu', '{"stepId":"menu"}'::jsonb, NULL, v_outputs) c LIMIT 1;
  PERFORM pg_temp.unbecome();
  RETURN v_reply;
END;
$$;
INSERT INTO ids SELECT 'dev_reply', pg_temp.dev_reply(pg_temp.id('dev1'));
SELECT ok(pg_temp.id('dev_reply') IS NOT NULL, 'simulador continua respondendo pela própria porta');
SELECT throws_ok(pg_temp.record_sql(pg_temp.id('dev_reply'), 'sent', 'sim-out-1'), 'AU014', NULL, 'resultado de envio do worker recusa resposta do simulador');
SELECT throws_ok(pg_temp.begin_sql(pg_temp.ev('wamid.160.7'), pg_temp.tok('wamid.160.7'), pg_temp.id('dev_reply')), 'AU014', NULL, 'trava de envio do worker recusa resposta do simulador');
SELECT is((SELECT delivery_status::text FROM public.messages WHERE id = pg_temp.id('dev_reply')), 'pending', 'resposta do simulador intocada');
SELECT throws_ok(format('SELECT pg_temp.as_worker(%L)', format('SELECT to_jsonb(public.worker_automation_record_delivery(%L::uuid, ''failed''))', pg_temp.id('dev1'))),
  'P0002', NULL, 'resultado de envio só para respostas da automação');
SELECT throws_ok(
  format('SELECT pg_temp.app_value(%L::uuid, %L)', pg_temp.id('a_owner'), format('(SELECT action FROM public.dev_automation_prepare(%L::uuid))', pg_temp.id('wamid.160.7'))),
  'AU009', NULL, 'porta do simulador continua recusando cloud_api');

-- ---------------------------------------------------------------------------
-- 5) Situação da organização, módulo e fluxo
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_c1', pg_temp.msg('wamid.160.9', '5511977760007')), 'created|-', 'org só com Atendimento recebe');
SELECT is(pg_temp.p('wamid.160.9'), 'none|module_disabled|-|-', 'sem Automações: nada começa');
SELECT is(pg_temp.p('wamid.160.7'), 'start|-|text|on_time', 'antes de pausar: começaria');
SELECT is(pg_temp.app_value(pg_temp.id('a_owner'), pg_temp.fill('public.set_automation_flow_status({org_a}, {flow_a}, ''paused'')')), 'paused', 'fluxo pausado');
SELECT is(pg_temp.p('wamid.160.7'), 'none|no_flow|-|-', 'fluxo pausado não inicia sessão');
SELECT is(pg_temp.app_value(pg_temp.id('a_owner'), pg_temp.fill('public.set_automation_flow_status({org_a}, {flow_a}, ''active'')')), 'active', 'reativado');

SELECT is(pg_temp.arrive('acc_s1', pg_temp.msg('wamid.160.10', '5511977760008')), 'created|-', 'organização S recebe');
SELECT is(pg_temp.wrun('wamid.160.10', 'active', 'menu', NULL, 'two'), 2, 'S começa com duas respostas');
UPDATE public.organizations SET status = 'inactive' WHERE id = pg_temp.id('org_s');
SELECT is(pg_temp.wbegin('wamid.160.10', 1), 'false', 'organização suspensa: a resposta não sai');
SELECT is((SELECT delivery_status::text FROM public.messages WHERE id = pg_temp.reply('wamid.160.10', 1)), 'failed', 'e vira failed, nunca enviada');
SELECT is(pg_temp.p('wamid.160.10'), 'none|organization_inactive|-|-', 'organização suspensa: nada roda');

-- ---------------------------------------------------------------------------
-- 6) N8: horário da Meta × chegada do webhook
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.11', '5511977760011', jsonb_build_object('timestamp', pg_temp.ts('-10 minutes')))),
  'created|-', 'mensagem com 10 min de atraso');
SELECT is(pg_temp.p('wamid.160.11'), 'start|-|text|on_time', 'dentro da tolerância (15 min): começa');
SELECT is(pg_temp.wrun('wamid.160.11', 'active', 'menu', NULL, 'two'), 2, 'sessão ativa');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.12', '5511977760012', jsonb_build_object('timestamp', pg_temp.ts('-20 minutes')))),
  'created|-', 'mensagem com 20 min de atraso');
SELECT is(pg_temp.p('wamid.160.12'), 'none|late_message|text|late', 'atrasada: não começa');
SELECT is(pg_temp.conv('wamid.160.12') || '|' || pg_temp.sess('wamid.160.12'), 'waiting|interrupted|late_message',
  'fica com a equipe; o motivo fica registrado numa sessão que já nasce interrompida');
SELECT is(pg_temp.execs('wamid.160.12'), 'interrupted:late_message', 'execução registrada para a mensagem');
SELECT is((SELECT content FROM public.messages WHERE id = pg_temp.id('wamid.160.12')), 'Oi', 'a mensagem original continua no histórico');
SELECT is((SELECT count(*)::int FROM public.messages WHERE conversation_id = pg_temp.id('c:wamid.160.12') AND sender_type = 'bot'), 0, 'nenhuma resposta criada');
SELECT throws_ok(pg_temp.commit_sql(pg_temp.ev('wamid.160.12'), pg_temp.tok('wamid.160.12'), pg_temp.id('wamid.160.12'), NULL, NULL,
    (SELECT published_version_id FROM public.automation_flows WHERE id = pg_temp.id('flow_a')), 'active', 'menu', NULL, 'two'),
  'AU006', NULL, 'commit forjado para a atrasada é recusado');
SELECT is(pg_temp.p('wamid.160.12'), 'none|already_processed|-|-', 'reprocessar não decide de novo nem duplica');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.13', '5511977760011', jsonb_build_object('timestamp', pg_temp.ts('-30 minutes')))),
  'created|-', 'atrasada numa sessão ativa');
SELECT is(pg_temp.p('wamid.160.13'), 'none|late_message|text|late', 'atrasada não avança');
SELECT is(pg_temp.sess('wamid.160.13') || '|' || pg_temp.conv('wamid.160.13'), 'interrupted|late_message|waiting', 'sessão interrompida, conversa com a equipe');
SELECT is(pg_temp.execs('wamid.160.13'), 'interrupted:late_message', 'execução registrada: a atrasada não é reprocessada');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.14', '5511977760014', jsonb_build_object('timestamp', NULL))),
  'created|-', 'sem horário da Meta');
SELECT is(pg_temp.p('wamid.160.14'), 'none|unverified_time|text|unverified', 'sem horário verificável: não começa');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.15', '5511977760015', jsonb_build_object('timestamp', 'ontem'))),
  'created|-', 'horário inválido');
SELECT is(pg_temp.p('wamid.160.15'), 'none|unverified_time|text|unverified', 'horário inválido: não começa');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.16', '5511977760016', jsonb_build_object('timestamp', pg_temp.ts('10 minutes')))),
  'created|-', 'horário 10 min no futuro');
SELECT is(pg_temp.p('wamid.160.16'), 'none|unverified_time|text|unverified', 'horário futuro além da folga: não começa');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.17', '5511977760017', jsonb_build_object('timestamp', pg_temp.ts('2 minutes')))),
  'created|-', 'horário 2 min no futuro (relógio adiantado)');
SELECT is(pg_temp.p('wamid.160.17'), 'start|-|text|on_time', 'dentro da folga de 5 min: no horário');
SELECT is(pg_temp.wrun('wamid.160.17', 'active', 'menu', NULL, 'two'), 2, 'sessão começa com o relógio adiantado');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.17b', '5511977760017')), 'created|-', 'resposta seguinte, horário normal');
SELECT is(pg_temp.p('wamid.160.17b'), 'advance|-|text|on_time',
  'horário efetivo limitado à chegada: o relógio adiantado da anterior não torna esta "fora de ordem"');

-- Fora de ordem: enviada antes da última que a sessão já processou.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.18', '5511977760018')), 'created|-', 'primeira mensagem');
SELECT is(pg_temp.wrun('wamid.160.18', 'active', 'menu', NULL, 'two'), 2, 'sessão ativa');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.19', '5511977760018', jsonb_build_object('timestamp', pg_temp.ts('-2 minutes')))),
  'created|-', 'chega depois, mas foi enviada antes');
SELECT is(pg_temp.p('wamid.160.19'), 'none|out_of_order|text|out_of_order', 'fora de ordem não avança');
SELECT is(pg_temp.sess('wamid.160.19'), 'interrupted|out_of_order', 'sessão interrompida (não regride nem refaz etapa)');

-- Processamento interno atrasado: chegou no horário, mas a fila só tratou 2 horas depois.
SELECT pg_temp.receive('acc_a1', jsonb_build_array(pg_temp.msg('wamid.160.20', '5511977760020', jsonb_build_object('timestamp', pg_temp.ts('-121 minutes')))));
UPDATE public.webhook_events SET received_at = clock_timestamp() - interval '2 hours' WHERE id = pg_temp.ev('wamid.160.20');
SELECT is(pg_temp.as_worker(format('SELECT to_jsonb(r) FROM public.webhook_ingest_message(%s, %L, %L) r',
  pg_temp.ev('wamid.160.20'), pg_temp.tok('wamid.160.20'), 'wamid.160.20')) ->> 'provider_time_status', 'valid', 'horário válido (1 min antes da chegada)');
INSERT INTO ids SELECT 'wamid.160.20', id FROM public.messages WHERE external_message_id = 'wamid.160.20';
SELECT is(pg_temp.p('wamid.160.20'), 'start|-|text|on_time', 'atraso da fila não é atraso da Meta: começa');

-- Sem o módulo Atendimento (B): atrasada não começa e a conversa é encerrada.
SELECT is(pg_temp.arrive('acc_b1', pg_temp.msg('wamid.160.21', '5511977760021', jsonb_build_object('timestamp', pg_temp.ts('-20 minutes')))),
  'created|-', 'B: atrasada');
SELECT is(pg_temp.p('wamid.160.21'), 'none|late_message|text|late', 'B: não começa');
SELECT is(pg_temp.conv('wamid.160.21'), 'resolved', 'B sem equipe: conversa resolvida (a próxima mensagem reabre)');
SELECT is(pg_temp.sess('wamid.160.21'), 'interrupted|late_message', 'B: o motivo da resolução fica registrado');
SELECT is((SELECT count(*)::int FROM public.messages WHERE conversation_id = pg_temp.id('c:wamid.160.21') AND sender_type = 'bot'), 0, 'B: nenhuma resposta fictícia');
SELECT is(pg_temp.wrun('wamid.160.8', 'active', 'menu', NULL, 'two'), 2, 'B: sessão ativa em outra conversa');
SELECT is(pg_temp.arrive('acc_b1', pg_temp.msg('wamid.160.22', '5511977760005', jsonb_build_object('timestamp', pg_temp.ts('-40 minutes')))),
  'created|-', 'B: atrasada na sessão ativa');
SELECT is(pg_temp.p('wamid.160.22'), 'none|late_message|text|late', 'B: não avança');
SELECT is(pg_temp.sess('wamid.160.22') || '|' || pg_temp.conv('wamid.160.22'), 'interrupted|late_message|resolved', 'B: sessão interrompida e conversa resolvida');
SELECT is((SELECT count(*)::int FROM public.conversation_events WHERE conversation_id = pg_temp.id('c:wamid.160.22') AND event_type = 'handed_off'), 0,
  'B: sem equipe, o histórico não diz que a conversa passou para a equipe');
SELECT is(pg_temp.execs('wamid.160.22'), 'interrupted:late_message', 'B: execução registrada para a atrasada');

-- ---------------------------------------------------------------------------
-- 7) Atendente, revisão desatualizada, versão presa à sessão
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.23', '5511977760023')), 'created|-', 'nova conversa');
SELECT is(pg_temp.wrun('wamid.160.23', 'active', 'menu', NULL, 'two'), 2, 'sessão ativa com respostas pendentes');
SELECT lives_ok(format($$SELECT pg_temp.app_value(%L::uuid, %L)$$, pg_temp.id('a_att'),
  format('(SELECT status::text FROM public.claim_conversation(%L::uuid, %L::uuid))', pg_temp.id('org_a'), pg_temp.id('c:wamid.160.23'))),
  'atendente assume no meio');
SELECT is(pg_temp.wbegin('wamid.160.23', 1), 'false', 'com atendente: a resposta pendente não sai');
SELECT is(pg_temp.sess('wamid.160.23'), 'interrupted|human_takeover', 'sessão interrompida pelo atendente');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.24', '5511977760023')), 'created|-', 'cliente responde depois');
SELECT is(pg_temp.p('wamid.160.24'), 'none|not_eligible|-|-', 'conversa com atendente: o robô não avança');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.25', '5511977760025')), 'created|-', 'outra conversa');
SELECT is(pg_temp.wrun('wamid.160.25', 'active', 'menu', NULL, 'two'), 2, 'sessão na versão 1');
SELECT pg_temp.publish('a_owner', 'org_a', 'flow_a', 'v2');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.160.26', '5511977760025')), 'created|-', 'resposta depois da versão 2');
SELECT is(pg_temp.wprep('wamid.160.26') #>> '{definition,entryStepId}', 'menu', 'sessão continua na versão em que começou');
SELECT throws_ok(pg_temp.commit_sql(pg_temp.ev('wamid.160.26'), pg_temp.tok('wamid.160.26'), pg_temp.id('wamid.160.26'),
    (pg_temp.wprep('wamid.160.26') ->> 'session_id')::uuid, (pg_temp.wprep('wamid.160.26') ->> 'session_revision')::integer - 1,
    (pg_temp.wprep('wamid.160.26') ->> 'flow_version_id')::uuid, 'active', 'menu', NULL, 'one'),
  'AU005', NULL, 'revisão desatualizada não sobrescreve a sessão');

SELECT * FROM finish();
ROLLBACK;
