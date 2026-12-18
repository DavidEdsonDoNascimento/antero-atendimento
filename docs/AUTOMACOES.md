# Automações (E3A motor, E3B editor, E2B-2b porta do worker)

Motor genérico de fluxos de atendimento automatizado, executado pelo simulador
(canal `development`) e, para canais `cloud_api`, pela porta do worker (E2B-2b,
0016), chamada pelo processador de eventos (E2B-2c, 0017; ainda sem acionamento
automático nem provedor real), e editor self-service em
`/fluxos` (E3B). Vale para qualquer
organização com o módulo Automações: um fluxo é dado (JSON versionado), não
código. Nenhuma regra, id ou texto de cliente está no motor nem no editor.

## Peças

| Peça | Onde | O que faz |
| --- | --- | --- |
| Definição | `modules/automations/definition.ts` | Schema Zod (`schemaVersion: 1`), limites do WhatsApp, referências entre etapas, ciclos sem pausa |
| Motor | `modules/automations/engine.ts` | `startSession(def, entrada, ctx)` e `advance(def, estado, entrada, ctx)` → `{ status, state, outputs, reason }`. Puro e determinístico: sem I/O, relógio ou aleatoriedade |
| Ações | `modules/automations/actions.ts` | `text`, `image`, `list` — o que enviar, sem saber como; `toMessageRecord` gera o texto do histórico |
| Cloud API | `modules/messaging/cloud-api.ts` | Corpo de `/messages` para cada ação e leitura de `list_reply`, sem transporte |
| Executor | `modules/automations/executor.ts` | prepare → motor → commit, repetido enquanto houver mensagem pendente; para cada resposta, trava de envio → provedor → resultado. Sem I/O próprio: recebe a porta |
| Porta do simulador | `modules/automations/runner.ts` | `runDevAutomation`: `dev_automation_*` numa transação do usuário (só `NODE_ENV` development/test) |
| Porta do worker | `modules/automations/worker-runner.ts` | `runWorkerAutomation`: `worker_automation_*` como `antero_worker`, uma função por chamada, com o evento reivindicado |
| Configuração | `modules/automations/sql-commands.ts` | `createFlow`, `saveFlowDraft`/`saveFlowDraftById` (revisão esperada), `publishFlow`, `setFlowStatus`, `restoreFlowVersion`, `uploadFlowImage` |
| Editor (puro) | `modules/automations/editor.ts` | Operações nas etapas e opções, ids estáveis, referências, erros e avisos em português a partir do schema |
| Prévia (pura) | `modules/automations/preview.ts` | Conversa em memória pelo `startSession`/`advance` |
| Telas | `app/(platform)/fluxos/` | Lista, criar, editor, histórico, versão, rota das imagens |
| Ações | `modules/automations/editor-actions.ts` | Server Actions do editor (DAL + banco) |
| Banco | `db/migrations/0009`, `0010`, `0011` | Fluxos, versões, sessões, execuções, imagens, funções e RLS |

## Tipos de etapa

| Tipo | Espera o cliente | Comportamento |
| --- | --- | --- |
| `message` | não | Envia texto e segue para `next` |
| `image` | não | Envia imagem — enviada pelo painel (`mediaId`) **ou** link `https` (`url`), exatamente um — com legenda opcional e segue |
| `menu` | sim | Lista interativa; opções com **id estável**, título (24), descrição (72), até 10 linhas somando "Voltar" e "Menu principal" |
| `question` | sim | Coleta texto (`minLength`/`maxLength`) em `variable`, com o `label` que o atendente vê |
| `handoff` | — | Encerra a automação e passa a conversa para a equipe |
| `end` | — | Conclui com texto opcional |

A escolha num menu é reconhecida por: seleção da lista (id), número mostrado,
id, título ou palavra-chave da opção — sem acento e sem pontuação. A
interpretação usa o id, nunca a posição: reordenar opções não muda o destino de
uma seleção.

Entradas do motor (`EngineInput`): `text`, `selection` (o id da linha
escolhida numa lista ou botão: na Cloud API vem de `interaction_reply_id`; o
título exibido não decide) e `unsupported` (mídia, localização, formato não
suportado; o marcador e a legenda gravados na Inbox nunca são lidos como
resposta). `unsupported` com atendimento humano encaminha (`unsupported_content`);
sem ele, ao começar apresenta a etapa inicial e, no meio, conta como resposta
inválida. Uma seleção numa pergunta também é inválida.

Comandos globais (`settings`): pedido de atendente (`humanKeywords`; em menu,
contido na frase; em pergunta, só a resposta inteira, para não sequestrar texto
livre), "menu" (principal) e "voltar" (menu anterior; de uma pergunta, o menu que
a abriu).

Proteções: `maxInvalidAttempts` (padrão 2: repete uma vez e encaminha),
`maxTurns` por sessão (padrão 50), até 20 etapas e 6 mensagens por resposta, e
recusa na publicação de ciclos só de `message`/`image`. Falha do motor, definição
ou estado inválido → sessão `failed`, nenhuma mensagem.

## Definição e versionamento

- `automation_flows`: organização, `slug` (identificador), nome, `status`
  (`draft`/`active`/`paused`), `is_entry` (um por organização), rascunho
  (`draft_definition`, `draft_revision`), versão publicada, responsáveis e datas.
- `automation_flow_versions`: cada publicação, **imutável** (gatilho `AU010`,
  inclusive para o dono das tabelas).
- Publicar confere a revisão do rascunho que a aplicação validou (`AU002` se mudou).
- A sessão guarda `flow_version_id`: publicar de novo não muda uma conversa em
  andamento; conversas novas usam a versão nova.

Escolha: JSON versionado em vez das 5 tabelas previstas no Ciclo 3. Uma
publicação vira uma linha atômica, a sessão se prende a ela sem cópia, e o
editor (E3B) monta o JSON com o mesmo schema que o motor lê — a prévia roda o
mesmo `advance`. O banco confere só o estrutural (objeto, `schemaVersion`,
tamanho); a forma completa é do Zod, aplicado ao gravar, ao publicar e de novo
ao executar.

## Editor (E3B)

`/fluxos` lista as automações (estado, versão em uso, alterações não publicadas,
conversas em andamento) com pausar/reativar. Owner/admin criam e editam; os
demais membros com o módulo só consultam a lista.

- **Criar**: nome e "responder às conversas novas" (desabilitado se outra já
  responde — a regra de um fluxo de entrada continua no banco, `AU001`). Começa
  com boas-vindas → menu → falar com a equipe, já publicável.
- **Editar por formulários**: lista de etapas (mover ↑↓, primeira etapa, menu
  principal) e o formulário da etapa escolhida. Destinos são escolhidos pelo
  nome da etapa, com opção de criar a etapa nova ali mesmo. Contadores mostram
  os limites da Cloud API. Ids de etapa e de opção são gerados uma vez e nunca
  mudam (renomear ou reordenar opções não altera o id); a chave da informação
  coletada acompanha o nome só até a pergunta ser gravada.
- **Nome da etapa** (`name`, opcional, até 60): só para organizar a tela; o
  motor não lê. Campo novo, compatível com a v1.
- **Excluir etapa**: o diálogo lista quem leva até ela. As referências ficam
  apontando para a etapa excluída e viram erro até alguém escolher outro
  destino — a navegação nunca muda sem o usuário ver.
- **Configurações gerais**: primeira etapa, menu principal, palavras de atalho
  (atendente, menu, voltar), nomes de "Voltar"/"Menu principal", mensagens
  padrão e tentativas inválidas.

### Erros e avisos

`editorIssues` roda `flowDefinitionSchema` (o mesmo da publicação e do motor) e
as regras do grafo de `definition.ts` — que agora têm um tipo (`GraphIssueKind`)
e também rodam sobre o rascunho incompleto (`draftGraphIssues`), já que o Zod
não executa o `superRefine` enquanto há campo inválido. O editor só traduz:
cada problema vai para o campo (etapa, opção, configuração) com texto em
português. **Erro** impede publicar; **aviso** (etapa que nenhum caminho
alcança, `flowWarnings`) não impede nada. Nenhum dos dois impede salvar.

### Rascunho e concorrência

O rascunho pode ser gravado incompleto: `saveFlowDraft` grava a definição
normalizada quando ela já é publicável e, senão, o rascunho como está, desde que
seja uma definição v1 que o editor abre (`draftDefinitionSchema`). Publicar
continua exigindo a definição inteira (`invalid_definition`).

Cada gravação vai sobre a revisão que a tela carregou (`expectedRevision`):
`save_automation_flow` trava a linha e incrementa a revisão; se ela não for a
esperada + 1, outra gravação entrou antes e a transação é desfeita
(`draft_changed`). A tela mostra o conflito e oferece recarregar — nada é
sobrescrito. Publicar e restaurar também conferem a revisão. Não há colaboração
em tempo real nem gravação automática; há aviso ao sair com alterações não
salvas (navegador e links da aplicação).

### Prévia

"Testar conversa" abre um painel com a conversa do cliente, pelo motor real
(`previewReply` → `startSession`/`advance`) sobre o rascunho atual, inclusive o
não salvo. Só memória do navegador: nada é enviado nem gravado, nenhuma conversa
aparece na Inbox. Mostra texto, imagem, menu (opções clicáveis), coleta,
encaminhamento e conclusão, e avisa quando o fluxo mudou durante o teste. Sem o
módulo Atendimento, mostra a mensagem de indisponibilidade, como na execução.

A prévia **não consulta o estado** da automação: pausada, ela continua podendo
ser testada (é o motor em memória). A pausa real vale só na operação, aplicada
no banco (`flow_paused`, 0010). Por isso o editor mostra, enquanto pausada, um
aviso fixo ("pausada, mas pode continuar sendo testada, sem enviar mensagens
reais") e o painel da prévia repete o aviso. O indicador de entrada só diz
"Responde às conversas novas" quando ativa; pausada, "Pausada: não responde…";
ainda não publicada, "Responderá… ao publicar" (`entryIndicator`).

Layout: a partir de 1400 px a prévia fica num painel ao lado e a página reserva o
espaço; abaixo disso ocupa a tela toda (✕ fecha).

### Publicação, histórico e restauração

Publicar exige rascunho salvo e sem erros e confirma com um resumo (etapas,
número da versão, "novas conversas usam esta versão"). O histórico mostra
número, data, quem publicou e o conteúdo (só leitura). **Restaurar** carrega o
conteúdo de uma versão como novo rascunho (nova revisão); nada é publicado e a
versão antiga não muda. Publicar o restaurado cria uma versão nova. Sessões em
andamento ficam na versão em que começaram.

### Imagens (0011)

Enviadas pelo editor (JPG/PNG, até 5 MB) e guardadas em `automation_media`, no
próprio PostgreSQL, por organização: o projeto não tem armazenamento de objetos
e o contêiner de produção é efêmero. O fluxo guarda só o id (`mediaId`), nunca
o arquivo ou base64. O tipo é conferido pela assinatura do arquivo na aplicação
e no banco; a mesma imagem enviada de novo é reaproveitada (sha256); cota de
100 imagens / 100 MB por organização. Leitura pela rota autenticada
`/fluxos/imagens/[mediaId]` (membro + Automações; RLS também aceita Atendimento).
Imagens não são apagadas nem alteradas (uma versão publicada pode usá-las).
O link `https` externo continua aceito.

**Posse das imagens na publicação.** `publishFlow` (`modules/automations/sql-commands.ts`)
confere que todo `mediaId` do fluxo existe em `automation_media` **da organização que
publica**; imagem inexistente e imagem de outra organização recebem o mesmo erro
(`media_unavailable`: "não está disponível para a sua organização"), sem repetir o id nem
dizer qual dos dois casos. A conferência roda na transação da publicação, depois de
`publish_automation_flow` autorizar (papel, módulo, organização ativa), travar o fluxo e
confirmar a revisão (`AU002`): o conteúdo conferido é o publicado, e o erro desfaz a versão
criada. O rascunho continua aceitando qualquer id (trabalho em andamento) e restaurar
não publica; só publicar é barrado. A conferência é da aplicação, no mesmo limite de
confiança da validação do schema do fluxo (`save/publish_automation_flow` conferem só o
formato); a E2C deve repetir a regra no banco e ler a imagem por (organização da
versão, id) ao enviá-la (ver Pendências).

Envio real (E2C): a Cloud API não recebe o arquivo do nosso banco por link; o
provedor `cloud_api` deve carregá-lo na Meta (`POST /{phone_number_id}/media`) e
enviar pelo id da mídia lá. Até isso existir, `toCloudApiMessage` recusa ações
com `mediaId` (erro explícito, nunca envio silencioso).

## Quando a automação age

Decidido por `automation_prepare_internal`, com a conversa travada:

| Situação | Resultado |
| --- | --- |
| Organização suspensa | nada (nem escrita) |
| Mensagem já processada | nada (`already_processed`) |
| Sessão ativa, Automações desligado | sessão `interrupted` (`module_disabled`), conversa volta a `waiting`, nada enviado |
| Sessão ativa, fluxo pausado | idem, `flow_paused` |
| Sessão ativa, conversa `bot` | **avança** com a mensagem pendente mais antiga |
| Sessão ativa, nenhuma pendente | nada (`already_processed`) |
| Sem sessão: conversa `waiting`, sem responsável, primeira mensagem do ciclo, ciclo sem sessão, fluxo de entrada ativo | **começa** (conversa → `bot`) |
| Qualquer outro caso (`human`, `resolved`, `waiting` depois de encaminhamento) | nada |

"Ciclo" = desde a criação da conversa ou da última reabertura
(`conversation_events.reopened`). Por isso uma conversa encaminhada nunca
reinicia o robô, e uma conversa resolvida que o cliente reabre começa de novo.

## Sessões e idempotência

`automation_sessions`: fluxo, versão, conversa, etapa atual, `state` (pilha de
menus, tentativas, respostas coletadas em ordem), `status`
(`active`/`handed_off`/`completed`/`interrupted`/`failed`), `revision`,
última mensagem processada, início, atualização, fim e motivo. Uma ativa por
conversa (índice único parcial). Sobrevive a reinício: nada fica em memória.

`automation_executions`: uma linha por mensagem recebida processada, `UNIQUE
(message_id)`. Reentrega da mesma mensagem → `already_processed`, sem nova
resposta.

### Mensagens em sequência rápida

- **Ordem:** `messages.arrival_order` (identity), atribuída no INSERT da
  ingestão, que trava a conversa antes de gravar. Numa conversa, segue a ordem
  em que as mensagens foram gravadas. `created_at` não serve: é o início da
  transação, e duas ingestões simultâneas podem tê-lo invertido.
- **Fila:** a entrada de cada passo é sempre a mensagem **pendente mais antiga**
  da sessão (sem execução, depois da última processada), não a que disparou o
  executor. Quem obtém a trava processa a fila inteira, em ordem; o executor das
  outras mensagens encontra `already_processed`. Até 20 por chamada.
- **Abertura:** a sessão começa só pela primeira mensagem do ciclo; as que
  chegaram junto viram a fila da sessão nova e são processadas em seguida.
- **Conferência:** a conversa fica travada (`FOR UPDATE`) do prepare ao COMMIT, e
  o commit recusa entrada, sessão, revisão ou versão diferentes das que o
  prepare escolheria agora (`AU005`).

Antes (corrigido na finalização da E3A): cada execução processava só a própria
mensagem; quando o executor da mais nova chegava primeiro, ela ocupava a
pergunta da anterior, e a anterior era descartada.

## Mensagens

Respostas da automação são mensagens comuns em `messages`: `outbound`,
`sender_type = 'bot'`, sem `sender_user_id`, `message_type` `text`/`image`/
`interactive`, `payload` com a ação completa e `automation_execution_id`. Não há
tabela paralela. Envio em duas fases como na E2A: `pending` no commit, provedor
fora da transação, `dev_automation_record_delivery` grava `sent`/`failed`. A
Inbox mostra "Automação" (cor própria) e "simulada" em canal de desenvolvimento.

### Trava de envio

Imediatamente antes de cada resposta ir ao provedor,
`automation_begin_delivery_internal` confere organização ativa, Automações
habilitado, canal conectado e conversa que não esteja com atendente. Se algo
mudou desde o commit, a resposta vira `failed` e não sai. Organização suspensa:
a porta de desenvolvimento recusa, nada mais sai e a pendente fica como está.
Se a suspensão acontecer entre o provedor aceitar e o resultado ser gravado, a
resposta enviada fica `pending` (limitação da fase 2, como na E2A).

### Desligar Automações ou suspender

| Momento | Efeito |
| --- | --- |
| Antes da mensagem do cliente | nada começa nem avança; a sessão ativa é interrompida (`module_disabled`) e a conversa volta à equipe, sem resposta |
| Entre o commit e o envio | a trava de envio impede as respostas que ainda não saíram |
| Organização suspensa | nenhuma porta age; nada é processado nem enviado |

## Encaminhamento humano

- Sessão `handed_off`, conversa `bot → waiting` sem responsável; evento
  `handed_off` sem usuário. O histórico fica intacto.
- A Inbox mostra "Dados coletados pela automação" (rótulo e valor, na ordem). A
  política de `automation_sessions` aceita Atendimento **ou** Automações.
- Qualquer saída de `bot` que não seja da própria automação (assumir) interrompe
  a sessão por gatilho (`human_takeover`). O robô não responde em `human` nem em
  `waiting` pós-encaminhamento.

### Sem o módulo Atendimento

Os módulos são independentes; o motor recebe `humanHandoffAvailable`:

- etapa `handoff` → envia `unavailableText` (ou `settings.handoffUnavailableMessage`)
  e segue para `unavailableNext`; sem destino, conclui;
- pedido avulso de atendente → avisa e repete a etapa atual;
- respostas inválidas esgotadas → avisa e conclui.

Concluir resolve a conversa (`bot → resolved`, evento sem usuário); a próxima
mensagem do cliente reabre e recomeça o fluxo. O banco recusa `handed_off` sem
Atendimento (`AU008`), então um encaminhamento impossível não chega a existir.
Um fluxo de FAQ que termina em `end` não depende de humano.

## Segurança

- Configurar: `save_automation_flow`, `publish_automation_flow`,
  `set_automation_flow_status`, `save_automation_media` — owner/admin com
  `has_module(org, 'automacoes')`, organização ativa. As Server Actions do editor
  tiram usuário e organização só do DAL; do formulário vêm o fluxo, a revisão e
  o conteúdo. Fluxo de outra organização: "não encontrada" (RLS + filtro).
- Executar: funções `*_internal` **sem EXECUTE** para nenhum papel. Duas portas:
  - `dev_automation_*`: usuário autenticado, owner/admin ativo da organização da
    mensagem (organização ativa) e canal `development` (`AU009` para
    `cloud_api`). Não alcança cliente real em produção;
  - `worker_automation_*` (0016): só `antero_worker`, só canal `cloud_api`
    (`AU014` para `development`), com o evento reivindicado; organização, canal e
    conversa saem do banco. Ver "Porta do worker".
- Nada é gravado em nome de quem disparou: mensagens `bot`, eventos sem usuário.
  A sessão de um administrador não é a identidade da automação.
- Módulos lidos direto de `organization_modules` na execução (não `has_module`,
  que responde pelo usuário da transação).
- RLS: fluxos, versões e execuções exigem membro + Automações; sessões, membro +
  (Automações ou Atendimento). `antero_app` só lê.
- O executor recusa fora de `NODE_ENV` development/test; o simulador e o fluxo
  demonstrativo ficam fora do `next build` e da imagem (`.dockerignore`).

### Porta do worker (E2B-2b, 0016)

Mesmas funções internas, mesmo motor e mesmo executor do simulador; a porta de
desenvolvimento não foi afrouxada. Contratos, mensagens atrasadas (N8), provedor
indisponível (D5) e o processador de eventos (E2B-2c):
`docs/WHATSAPP.md`, "Automação pelo worker". Em resumo:

- cada chamada é uma função (autocommit do pool do worker): o prepare trava a
  conversa só durante a chamada, e o commit refaz a decisão inteira com a
  conversa travada (entrada, sessão, revisão, versão — `AU005`/`AU006` — e o
  horário da entrada), então um plano desatualizado nunca é gravado;
- sem provedor `cloud_api` (até a E2C-1), um passo que precisa enviar não é
  gravado: a mensagem continua pendente, a sessão não avança e nada é dado como
  enviado. Passos sem envio (atrasada, pausa, módulo desligado, falha do motor)
  seguem, e o encaminhamento para a equipe é gravado **sem** o aviso ao cliente
  (não depende do provedor);
- respostas gravadas que nunca chegaram à trava de envio (queda entre o commit
  e o envio) voltam no prepare (`pending_replies`) e saem antes de qualquer passo
  novo;
- a resposta liberada para o provedor ganha `delivery_attempted_at` e nunca é
  liberada de novo; se o provedor lança (resultado incerto) ela fica `pending`;
- (0017) a trava de envio do worker só libera uma resposta ainda atual: a
  execução que a gerou é a última da conversa, a sessão e a conversa estão como
  ela as deixou e o fluxo está ativo. Resposta antiga (passo posterior,
  interrupção N8, fluxo pausado, conversa resolvida pela equipe ou reaberta)
  vira `failed` sem ir ao provedor. O simulador não muda;
- o executor avisa quando parou no teto de passos (`incomplete`) e quando foi
  cortado pela perda da reivindicação (`interrupted`); o processador usa os dois
  para não encerrar o evento com trabalho pendente;
- a automação de uma conversa roda sob a trava consultiva da conversa
  (`withWorkerConversationLock`): duas execuções nunca processam nem entregam a
  mesma conversa ao mesmo tempo;
- novos motivos de fim de sessão: `unsupported_content` (handed_off),
  `late_message`, `unverified_time`, `out_of_order` (interrupted).

## Recusas (SQLSTATE)

| Código | Motivo |
| --- | --- |
| `AU001` | já existe outro fluxo de entrada |
| `AU002` | o rascunho mudou depois de validado |
| `AU003` | definição malformada |
| `AU004` | ativar fluxo nunca publicado |
| `AU005` | entrada, sessão, revisão ou versão mudou desde a leitura |
| `AU006` | a mensagem não é mais elegível (outra execução venceu) |
| `AU007` | resultado do motor malformado |
| `AU008` | encaminhar sem o módulo Atendimento |
| `AU009` | porta de desenvolvimento em canal real |
| `AU010` | alterar versão publicada |
| `AU011` | imagem vazia ou acima de 5 MB |
| `AU012` | imagem que não é JPEG/PNG (pela assinatura) |
| `AU013` | cota de imagens da organização |
| `AU014` | porta do worker em canal que não é `cloud_api` |
| `AU015` | `sent` para uma resposta que a porta do worker não liberou |

## Usar no desenvolvimento

Pelo editor: `/fluxos` → "Criar automação" → ajustar → "Testar conversa" →
salvar → publicar. Com o fluxo de entrada ativo, o simulador responde com ele.

Pela ferramenta de desenvolvimento:

1. Habilite Automações para a organização em `/admin`.
2. Em `/simulador`, card "Automação (dev)" → "Instalar fluxo demonstrativo"
   (`modules/simulator/demo-flow.ts`, espaço fictício "Recanto Exemplo").
3. Envie mensagens como cliente; as respostas aparecem no simulador (opções
   como atalhos) e na Inbox.

## Pendências

Do editor (E3B):

- Imagens não podem ser apagadas pela tela (podem estar em versões publicadas);
  limpar órfãs exige rotina própria.
- Envio de imagem enviada pelo painel pela Cloud API depende da E2C (upload na
  Meta); hoje só o canal de desenvolvimento a "envia".
- A posse do `mediaId` é conferida na publicação pela aplicação (G0), não pelo banco:
  `publish_automation_flow` não a verifica. Versões já publicadas não foram revarridas (no banco de
  desenvolvimento, em 2026-11-16: 0 imagens e nenhuma versão ou rascunho com `mediaId`). Antes de liberar o envio real, a E2C deve
  repetir a regra em `publish_automation_flow` (migration), ler a imagem escopada por
  (organização da versão, id) ao enviá-la à Meta e tratar a ausência como falha de envio.
- Sem edição simultânea: conflito é detectado e recusado, não mesclado.
- Tipos de pergunta são só texto livre com tamanho (o que o motor suporta);
  data, número e opções fechadas ficam para depois.

Do motor (E3A):

- Entrada `selection` (id da lista): usada pela porta do worker
  (`interaction_reply_id`, E2B-2b); o simulador continua mandando só texto.
- Ordem entre mensagens que a ingestão grava ao mesmo tempo é a ordem em que
  ela as serializou. Na Cloud API, uma mensagem enviada antes da última que a
  sessão já processou (timestamp da Meta) é tratada como fora de ordem (N8) e
  vai para a equipe; duas mensagens rápidas trocadas pela Meta podem, raramente,
  encaminhar uma conversa que o robô conseguiria seguir (escolha conservadora).
- Sem fila: a fila de uma conversa só anda quando chega uma mensagem ou uma
  reentrega dela. Uma mensagem cujo executor caiu antes de processar espera a
  próxima ou a reentrega (a porta do worker aceita a reentrega `duplicate`); o
  processador da E2B-2c repete o evento (`retry`/`defer`) enquanto a automação
  depender dele. A varredura de conversas pendentes sem evento é da E2B-2d.
- Resposta `pending` depois de queda entre a trava de envio e o resultado: no
  worker, `delivery_attempted_at` separa "nunca saiu" (nulo, pode ser enviada)
  de "talvez tenha saído" (preenchido, nunca reenviar); a retomada e a
  conciliação pelos `statuses` da Meta são da E2C-1. No simulador, como na E2A.
- Sem Atendimento, uma conversa já em `waiting` (por exemplo, encaminhada antes
  de desligarem o módulo) não volta para o robô sozinha.
- Desligar Automações interrompe a sessão na próxima mensagem, não no ato; o
  que já estava gravado para envio é barrado pela trava de envio.
