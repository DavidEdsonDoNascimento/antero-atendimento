-- Antero Atendimentos — Entrega E2B-2c: o que o processador de eventos precisa
-- e a 0014–0016 não ofereciam (0017).
--
-- 1) Privilégios: webhook_defer_event só para antero_worker (SECURITY DEFINER,
--    dono antero_owner, search_path vazio); a porta de envio substituída mantém
--    os privilégios; o worker continua sem tabela.
-- 2) Adiamento (D5): contrato do token igual ao do encerramento, tentativa
--    devolvida, volta em 15 min, prazo de 24 h desde a chegada do webhook,
--    depois `failed`/`provider_unavailable`; não esgota as 10 tentativas.
-- 3) Trava de envio do worker: resposta antiga não sai depois de um passo
--    posterior, de uma interrupção N8, de uma pausa do fluxo, da equipe
--    resolver a conversa ou de a conversa ser reaberta; resposta atual sai
--    (passo ativo, encaminhamento, conclusão).
-- O processador (TypeScript) e a concorrência real: tests/db/whatsapp-processor.test.ts.
BEGIN;
\ir lib/helpers.psql
SELECT plan(90);

DELETE FROM public.webhook_message_holds;
DELETE FROM public.webhook_events;

INSERT INTO public.organizations (name, slug) VALUES ('Org A', 'org-a-170'), ('Org P', 'org-p-170');
INSERT INTO ids SELECT 'org_a', id FROM public.organizations WHERE slug = 'org-a-170';
INSERT INTO ids SELECT 'org_p', id FROM public.organizations WHERE slug = 'org-p-170';
INSERT INTO public.organization_modules (organization_id, module, enabled) VALUES
  (pg_temp.id('org_a'), 'atendimento', true), (pg_temp.id('org_a'), 'automacoes', true),
  (pg_temp.id('org_p'), 'atendimento', true), (pg_temp.id('org_p'), 'automacoes', true);

SELECT pg_temp.new_user('a_owner', 'a.owner.170@teste.local', 'A Owner');
SELECT pg_temp.new_user('p_owner', 'p.owner.170@teste.local', 'P Owner');
INSERT INTO public.organization_members (organization_id, user_id, role, status) VALUES
  (pg_temp.id('org_a'), pg_temp.id('a_owner'), 'owner', 'active'),
  (pg_temp.id('org_p'), pg_temp.id('p_owner'), 'owner', 'active');

INSERT INTO public.whatsapp_accounts (organization_id, provider, status, display_name, external_account_id, external_business_account_id) VALUES
  (pg_temp.id('org_a'), 'cloud_api', 'connected', 'A1 170', '17700170001', '27700170001'),
  (pg_temp.id('org_p'), 'cloud_api', 'connected', 'P1 170', '17700170011', '27700170011');
INSERT INTO ids SELECT 'acc_a1', id FROM public.whatsapp_accounts WHERE display_name = 'A1 170';
INSERT INTO ids SELECT 'acc_p1', id FROM public.whatsapp_accounts WHERE display_name = 'P1 170';

CREATE TEMP TABLE defs (k text PRIMARY KEY, v jsonb NOT NULL);
INSERT INTO defs VALUES
  ('v1', '{"schemaVersion":1,"entryStepId":"menu","steps":[{"type":"menu","id":"menu","text":"Menu","options":[{"id":"a","title":"Opção A","next":"fim"}]},{"type":"end","id":"fim"}]}');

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
SELECT pg_temp.publish('p_owner', 'org_p', 'flow_p', 'v1');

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

-- Executa um SELECT escalar como antero_worker e devolve o texto.
CREATE FUNCTION pg_temp.wv(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  PERFORM pg_temp.become('antero_worker', NULL);
  EXECUTE p_sql INTO v;
  PERFORM pg_temp.unbecome();
  RETURN v;
END;
$$;
CREATE FUNCTION pg_temp.defer_sql(p_event bigint, p_token uuid, p_reason text DEFAULT 'provider_unavailable') RETURNS text
LANGUAGE sql AS $$ SELECT format('SELECT public.webhook_defer_event(%L::bigint, %L::uuid, %L::text)::text', p_event, p_token, p_reason) $$;
CREATE FUNCTION pg_temp.wdefer(p_wamid text) RETURNS text
LANGUAGE sql AS $$ SELECT pg_temp.wv(pg_temp.defer_sql(pg_temp.ev(p_wamid), pg_temp.tok(p_wamid))) $$;
-- Reivindica de novo (como o processador faria) e guarda o token novo.
CREATE FUNCTION pg_temp.reclaim() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM pg_temp.become('antero_worker', NULL);
  SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]') INTO v FROM public.webhook_claim_events(100, 600) c;
  PERFORM pg_temp.unbecome();
  INSERT INTO claims SELECT r.event_id, r.claim_token FROM jsonb_to_recordset(v) AS r(event_id bigint, claim_token uuid)
  ON CONFLICT (event_id) DO UPDATE SET claim_token = excluded.claim_token;
  RETURN jsonb_array_length(v);
END;
$$;
CREATE FUNCTION pg_temp.evrow(p_wamid text) RETURNS public.webhook_events
LANGUAGE sql AS $$ SELECT * FROM public.webhook_events WHERE id = pg_temp.ev(p_wamid) $$;
CREATE FUNCTION pg_temp.delivery(p_wamid text, p_n integer) RETURNS text
LANGUAGE sql AS $$ SELECT delivery_status::text || '|' || (delivery_attempted_at IS NOT NULL)::text FROM public.messages WHERE id = pg_temp.reply(p_wamid, p_n) $$;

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
SELECT ok(has_function_privilege('antero_worker', 'public.webhook_defer_event(bigint,uuid,text)', 'EXECUTE'), 'antero_worker executa webhook_defer_event');
SELECT ok(NOT has_function_privilege('antero_app', 'public.webhook_defer_event(bigint,uuid,text)', 'EXECUTE')
          AND NOT has_function_privilege('antero_auth', 'public.webhook_defer_event(bigint,uuid,text)', 'EXECUTE')
          AND NOT has_function_privilege('public', 'public.webhook_defer_event(bigint,uuid,text)', 'EXECUTE'),
  'antero_app, antero_auth e PUBLIC não adiam eventos');
SELECT is(
  (SELECT count(*)::int FROM our_functions
   WHERE signature IN ('public.webhook_defer_event(bigint,uuid,text)', 'public.worker_automation_begin_delivery(bigint,uuid,uuid)')
     AND prosecdef AND owner = 'antero_owner' AND proconfig @> ARRAY['search_path=""']),
  2, 'adiamento e porta de envio: SECURITY DEFINER, dono antero_owner, search_path vazio');
SELECT ok(has_function_privilege('antero_worker', 'public.worker_automation_begin_delivery(bigint,uuid,uuid)', 'EXECUTE')
          AND NOT has_function_privilege('antero_app', 'public.worker_automation_begin_delivery(bigint,uuid,uuid)', 'EXECUTE')
          AND NOT has_function_privilege('public', 'public.worker_automation_begin_delivery(bigint,uuid,uuid)', 'EXECUTE'),
  'porta de envio substituída: privilégios mantidos (só o worker)');
SELECT is((SELECT count(*)::int FROM our_functions WHERE has_function_privilege('antero_worker', oid, 'EXECUTE')), 9,
  'antero_worker executa exatamente 9 funções');
SELECT is((SELECT count(*)::int FROM information_schema.role_table_grants WHERE grantee = 'antero_worker'), 0,
  'antero_worker continua sem privilégio em tabela');
SELECT throws_ok($$SELECT pg_temp.role_exec('antero_app', 'SELECT public.webhook_defer_event(1, gen_random_uuid(), ''provider_unavailable'')')$$,
  '42501', NULL, 'antero_app NÃO adia evento');

-- ---------------------------------------------------------------------------
-- 2) Adiamento (D5)
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.1', '5511977770001')), 'created|-', 'evento reivindicado e mensagem ingerida');
SELECT is((pg_temp.evrow('wamid.170.1')).attempts, 1, 'a reivindicação contou uma tentativa');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(pg_temp.ev('wamid.170.1'), pg_temp.tok('wamid.170.1'), 'other_reason')),
  '22023', NULL, 'só provider_unavailable adia');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(pg_temp.ev('wamid.170.1'), NULL)), '22023', NULL, 'token obrigatório');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(-1, gen_random_uuid())), 'P0002', NULL, 'evento inexistente');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(pg_temp.ev('wamid.170.1'), gen_random_uuid())), 'WH001', NULL,
  'outro token: reivindicação perdida');

SELECT is(pg_temp.wdefer('wamid.170.1'), 'received', 'adiado: volta à fila');
SELECT is((pg_temp.evrow('wamid.170.1')).attempts, 0, 'a tentativa desta reivindicação foi devolvida');
SELECT is(
  (SELECT concat_ws('|', status, last_error, (claimed_until IS NULL)::text, (finished_at IS NULL)::text) FROM public.webhook_events WHERE id = pg_temp.ev('wamid.170.1')),
  'received|provider_unavailable|true|true', 'pendente, sem reivindicação, motivo em last_error');
SELECT ok(
  (SELECT next_attempt_at BETWEEN clock_timestamp() + interval '14 minutes' AND clock_timestamp() + interval '15 minutes'
   FROM public.webhook_events WHERE id = pg_temp.ev('wamid.170.1')),
  'volta em 15 minutos');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(pg_temp.ev('wamid.170.1'), pg_temp.tok('wamid.170.1'))), 'WH001', NULL,
  'repetir o adiamento com o mesmo token: a reivindicação já acabou');
SELECT throws_ok(
  format('SELECT pg_temp.wv(%L)', format('SELECT public.webhook_finish_event(%s, %L, ''processed'')::text', pg_temp.ev('wamid.170.1'), pg_temp.tok('wamid.170.1'))),
  'WH001', NULL, 'nem encerrar com o token antigo');
SELECT is(pg_temp.reclaim(), 0, 'antes do horário, ninguém o reivindica');

UPDATE public.webhook_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.170.1');
SELECT is(pg_temp.reclaim(), 1, 'no horário, volta a ser reivindicado');
SELECT is((pg_temp.evrow('wamid.170.1')).attempts, 1, 'adiamentos não acumulam tentativas');

-- Muitos adiamentos não esgotam as 10 tentativas.
UPDATE public.webhook_events SET attempts = 10 WHERE id = pg_temp.ev('wamid.170.1');
SELECT is(pg_temp.wdefer('wamid.170.1'), 'received', 'na 10ª tentativa, adiar devolve a tentativa');
UPDATE public.webhook_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.170.1');
SELECT is(pg_temp.reclaim(), 1, 'e o evento continua reivindicável (não vira max_attempts)');
SELECT is((pg_temp.evrow('wamid.170.1')).status::text, 'received', 'ainda pendente');

-- Perto do prazo: volta no prazo, não depois dele.
UPDATE public.webhook_events SET received_at = clock_timestamp() - interval '23 hours 55 minutes' WHERE id = pg_temp.ev('wamid.170.1');
SELECT is(pg_temp.wdefer('wamid.170.1'), 'received', 'perto das 24 h: ainda adia');
SELECT is((SELECT next_attempt_at = received_at + interval '24 hours' FROM public.webhook_events WHERE id = pg_temp.ev('wamid.170.1')), true,
  'a próxima tentativa é no prazo (24 h desde a chegada do webhook)');

-- Passou do prazo: encerra.
UPDATE public.webhook_events SET next_attempt_at = clock_timestamp() - interval '1 second', received_at = clock_timestamp() - interval '25 hours'
WHERE id = pg_temp.ev('wamid.170.1');
SELECT is(pg_temp.reclaim(), 1, 'reivindicado depois do prazo');
SELECT is(pg_temp.wdefer('wamid.170.1'), 'failed', 'depois de 24 h desde a chegada: failed');
SELECT is(
  (SELECT concat_ws('|', status, reason, last_error, (claimed_until IS NULL)::text, (finished_at IS NOT NULL)::text) FROM public.webhook_events WHERE id = pg_temp.ev('wamid.170.1')),
  'failed|provider_unavailable|provider_unavailable|true|true', 'encerrado com motivo identificável');
SELECT is(pg_temp.wdefer('wamid.170.1'), 'failed', 'repetir depois de encerrado devolve o estado gravado');
SELECT is((SELECT count(*)::int FROM public.messages WHERE id = pg_temp.id('wamid.170.1')), 1, 'a mensagem continua no histórico');

-- Prazo da reivindicação vencido, mas ninguém a substituiu: como o
-- encerramento da 0014, o adiamento ainda vale (uma vez) com o token vigente.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.2', '5511977770002')), 'created|-', 'outro evento ingerido');
UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.170.2');
SELECT is(pg_temp.wdefer('wamid.170.2'), 'received', 'reivindicação vencida e não substituída: o adiamento vale');
SELECT is((pg_temp.evrow('wamid.170.2')).attempts, 0, 'a tentativa é devolvida uma vez só');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql(pg_temp.ev('wamid.170.2'), pg_temp.tok('wamid.170.2'))), 'WH001', NULL,
  'segundo adiamento pela mesma reivindicação: recusado (sem devolver outra tentativa)');

-- Reivindicação substituída: o token antigo não adia (nem devolve tentativa).
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.3', '5511977770003')), 'created|-', 'mais um evento ingerido');
CREATE TEMP TABLE old_token AS SELECT pg_temp.ev('wamid.170.3') AS event_id, pg_temp.tok('wamid.170.3') AS claim_token;
UPDATE public.webhook_events SET claimed_until = clock_timestamp() - interval '1 second', next_attempt_at = clock_timestamp() - interval '1 second'
WHERE id = pg_temp.ev('wamid.170.3');
SELECT ok(pg_temp.reclaim() >= 1 AND pg_temp.tok('wamid.170.3') <> (SELECT claim_token FROM old_token), 'outra execução reivindicou (token novo)');
SELECT throws_ok(format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql((SELECT event_id FROM old_token), (SELECT claim_token FROM old_token))), 'WH001', NULL,
  'token substituído não adia');
SELECT is((pg_temp.evrow('wamid.170.3')).attempts, 2, 'nenhuma tentativa devolvida pelo token antigo');

-- Varredura de max_attempts (0014) com o token ainda gravado: adiar não reabre nem devolve tentativa.
UPDATE public.webhook_events SET attempts = 10, claimed_until = clock_timestamp() - interval '1 second' WHERE id = pg_temp.ev('wamid.170.3');
SELECT is(pg_temp.reclaim(), 0, 'na 10ª tentativa com o prazo vencido, a varredura encerra (não reivindica)');
SELECT is(pg_temp.wdefer('wamid.170.3'), 'failed', 'adiar depois da varredura devolve o estado gravado');
SELECT is(
  (SELECT concat_ws('|', status, reason, attempts) FROM public.webhook_events WHERE id = pg_temp.ev('wamid.170.3')),
  'failed|max_attempts|10', 'continua failed/max_attempts, tentativas intactas');

-- Só eventos de mensagens dependem do provedor.
INSERT INTO public.webhook_events (dedupe_key, field, organization_id, whatsapp_account_id, payload)
VALUES (sha256('evento-170-outro-campo'), 'account_update', pg_temp.id('org_a'), pg_temp.id('acc_a1'), '{"field":"account_update","value":{}}');
SELECT is(pg_temp.reclaim(), 1, 'evento de outro campo reivindicado');
SELECT throws_ok(
  format('SELECT pg_temp.wv(%L)', pg_temp.defer_sql((SELECT id FROM public.webhook_events WHERE field = 'account_update'),
    (SELECT claim_token FROM claims WHERE event_id = (SELECT id FROM public.webhook_events WHERE field = 'account_update')))),
  'WH003', NULL, 'outro campo não é adiado');
DELETE FROM public.webhook_events WHERE field = 'account_update';

-- ---------------------------------------------------------------------------
-- 3) Trava de envio: só a resposta ainda atual sai
-- ---------------------------------------------------------------------------
-- Passo ativo: sai.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.10', '5511977770010')), 'created|-', 'conversa nova');
SELECT is(pg_temp.wrun('wamid.170.10', 'active', 'menu', NULL, 'two'), 2, 'passo ativo com duas respostas');
SELECT is(pg_temp.wbegin('wamid.170.10', 1), 'true', 'resposta do passo atual: liberada');
SELECT is(pg_temp.wbegin('wamid.170.10', 1), 'false', 'já liberada: nunca de novo');
SELECT is(pg_temp.delivery('wamid.170.10', 1), 'pending|true', 'continua pendente e liberada (não vira falha)');
SELECT is(pg_temp.wbegin('wamid.170.10', 2), 'true', 'a segunda resposta do mesmo passo também sai');

-- Passo posterior gravado com respostas anteriores nunca liberadas.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.11', '5511977770011')), 'created|-', 'outra conversa');
SELECT is(pg_temp.wrun('wamid.170.11', 'active', 'menu', NULL, 'two'), 2, 'passo 1 gravado (queda antes do envio)');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.12', '5511977770011')), 'created|-', 'cliente responde de novo');
SELECT is(pg_temp.wrun('wamid.170.12', 'active', 'menu', NULL, 'one'), 1, 'passo 2 gravado antes de o passo 1 sair');
SELECT is(pg_temp.wbegin('wamid.170.11', 1), 'false', 'resposta do passo 1: não é mais atual');
SELECT is(pg_temp.delivery('wamid.170.11', 1), 'failed|false', 'barrada: failed, sem ter ido ao provedor');
SELECT is(pg_temp.wbegin('wamid.170.11', 2), 'false', 'a outra resposta do passo 1 também');
SELECT is(pg_temp.wrecord('wamid.170.11', 1, 'sent', 'wamid.out.170'), 'failed', 'barrada nunca vira enviada');
SELECT is(pg_temp.wbegin('wamid.170.12', 1), 'true', 'resposta do passo 2: sai');
SELECT is(jsonb_array_length(pg_temp.wprep('wamid.170.12') -> 'pending_replies'), 0, 'nada mais a recuperar na conversa');

-- N8 depois de uma queda: a interrupção barra a resposta antiga.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.13', '5511977770013')), 'created|-', 'conversa nova (N8)');
SELECT is(pg_temp.wrun('wamid.170.13', 'active', 'menu', NULL, 'two'), 2, 'passo gravado, envio não feito');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.14', '5511977770013', jsonb_build_object('timestamp', pg_temp.ts('-20 minutes')))),
  'created|-', 'mensagem atrasada na mesma conversa');
SELECT is(pg_temp.p('wamid.170.14'), 'none|late_message|text|late', 'N8 interrompe');
SELECT is(jsonb_array_length(pg_temp.wprep('wamid.170.14') -> 'pending_replies'), 2, 'as respostas antigas ainda aparecem para recuperação');
SELECT is(pg_temp.wbegin('wamid.170.13', 1), 'false', 'mas a trava não as libera depois da interrupção');
SELECT is(pg_temp.delivery('wamid.170.13', 1), 'failed|false', 'barrada');

-- Fluxo pausado (a sessão ainda está ativa: só a próxima mensagem a interromperia).
SELECT is(pg_temp.arrive('acc_p1', pg_temp.msg('wamid.170.15', '5511977770015')), 'created|-', 'conversa nova (pausa)');
SELECT is(pg_temp.wrun('wamid.170.15', 'active', 'menu', NULL, 'two'), 2, 'passo gravado');
SELECT is(pg_temp.app_value(pg_temp.id('p_owner'), pg_temp.fill('public.set_automation_flow_status({org_p}, {flow_p}, ''paused'')')), 'paused', 'fluxo pausado');
SELECT is(pg_temp.wbegin('wamid.170.15', 1), 'false', 'fluxo pausado: a resposta pendente não sai');
SELECT is(pg_temp.app_value(pg_temp.id('p_owner'), pg_temp.fill('public.set_automation_flow_status({org_p}, {flow_p}, ''active'')')), 'active', 'reativado');
SELECT is(pg_temp.wbegin('wamid.170.15', 2), 'true', 'reativado com a sessão intacta: a resposta seguinte sai');

-- Encaminhamento: o aviso sai com a conversa aguardando a equipe.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.16', '5511977770016')), 'created|-', 'conversa nova (encaminhamento)');
SELECT is(pg_temp.wrun('wamid.170.16', 'handed_off', NULL, 'requested', 'one'), 1, 'encaminhada com aviso');
SELECT is(pg_temp.conv('wamid.170.16'), 'waiting', 'aguardando a equipe');
SELECT is(pg_temp.wbegin('wamid.170.16', 1), 'true', 'o aviso do encaminhamento sai');

-- A equipe resolveu antes de o aviso sair.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.17', '5511977770017')), 'created|-', 'conversa nova (resolvida pela equipe)');
SELECT is(pg_temp.wrun('wamid.170.17', 'handed_off', NULL, 'requested', 'one'), 1, 'encaminhada com aviso pendente');
UPDATE public.conversations SET status = 'resolved', resolved_at = now() WHERE id = pg_temp.id('c:wamid.170.17');
SELECT is(pg_temp.wbegin('wamid.170.17', 1), 'false', 'conversa resolvida pela equipe: o aviso antigo não sai');

-- Conclusão: a mensagem final sai; se a conversa for reaberta antes, não.
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.18', '5511977770018')), 'created|-', 'conversa nova (conclusão)');
SELECT is(pg_temp.wrun('wamid.170.18', 'completed', NULL, 'completed', 'one'), 1, 'fluxo concluído com mensagem final');
SELECT is(pg_temp.conv('wamid.170.18'), 'resolved', 'conversa resolvida pelo fluxo');
SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.19', '5511977770018')), 'created|-', 'cliente volta: ciclo novo');
SELECT is(pg_temp.conv('wamid.170.18'), 'waiting', 'conversa reaberta');
SELECT is(pg_temp.wbegin('wamid.170.18', 1), 'false', 'mensagem final do ciclo anterior não sai no ciclo novo');

SELECT is(pg_temp.arrive('acc_a1', pg_temp.msg('wamid.170.20', '5511977770020')), 'created|-', 'conversa nova (conclusão sem reabertura)');
SELECT is(pg_temp.wrun('wamid.170.20', 'completed', NULL, 'completed', 'one'), 1, 'fluxo concluído');
SELECT is(pg_temp.wbegin('wamid.170.20', 1), 'true', 'a mensagem final sai');

SELECT * FROM finish();
ROLLBACK;
