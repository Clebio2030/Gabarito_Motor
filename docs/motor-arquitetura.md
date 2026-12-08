# O Motor Gabarito — arquitetura e inventário

> O que é, do que é feito, como é configurado, como atualiza e como roda. Fonte da
> verdade pra qualquer um que precise operar ou evoluir o Motor.
>
> Objetivo de design: **rodar em escala (meta: 100+ clientes) com zero trabalho
> manual por cliente.** Ver [motor-boas-praticas.md](./motor-boas-praticas.md).

## O que é

O **Motor** é um serviço Node.js que roda **na máquina de cada cliente**, lê os KPIs
do ERP (Firebird local) e envia pra API central (`gabarito.csdigitalz.com.br`) via
`POST /sync`. Um Motor por cliente; cada Motor atende os CNPJs do grupo daquele
cliente (resolvidos via `GET /companies` pelo `GABARITO_TOKEN`).

```
  Cliente (Windows)                                   Nuvem
 ┌─────────────────────────────┐                 ┌──────────────────────┐
 │ Serviço "Gabarito" (NSSM)   │  GET /companies │                      │
 │  └ backend (Express+cron)   │ ───────────────>│   API csdigitalz     │
 │     └ Motor (gabarito-motor)│  POST /sync     │   (Postgres +        │
 │        └ lê Firebird local  │ ───────────────>│    dashboard/painel) │
 │ Task "GabaritoUpdater"      │                 │                      │
 │  └ auto-update do GitHub    │                 └──────────────────────┘
 └─────────────────────────────┘
```

## Componentes (código)

Tudo em `backend/src/`:

| Arquivo | Papel |
|---|---|
| `gabarito-motor/index.js` | Orquestrador. Ciclo por CNPJ (vendas de hoje primeiro), rodadas leves, nova tentativa após ciclo falho, hash-dedup, envio por recurso, bootstrap. |
| `gabarito-motor/agendador.js` | Agendador (substitui o node-cron): `setInterval` de 30 s, chave `AAAA-MM-DD HH:MM`, tolerância 0–2 min. Ciclo da hora cheia 08h–22h + rodadas leves. |
| `gabarito-motor/extractor.js` | Extração das views Firebird (`GABARITO_*`) + decode WIN1252 dos textos. |
| `gabarito-motor/sender.js` | HTTP client: `GET /companies` (sem conexão — rede, timeout, 5xx → `null`; sem CNPJ ativo ou recusa 4xx → `[]`), `POST /sync` com retry (5×, respeita `retry_after`). |
| `gabarito-motor/firebird.js` | Pool de conexões Firebird (`FB_POOL_SIZE`), timeout por query. |
| `gabarito-motor/syncState.js` | Estado por CNPJ em `sync_state.json`: hash (dedup) + watermark de carga histórica (`fullSyncedResources`) + hash por snapshot independente (`snapshotHashes`, auditoria de produtos). |
| `gabarito-motor/migrations.js` | `runDatabaseMigrations()` — aplica/atualiza as views (`CREATE OR ALTER VIEW`). |
| `gabarito-motor/*.test.js` | Testes (`node --test`). |
| `server.js` | Express: `/health`, autentica `/companies` interno, e `require('./gabarito-motor')` sobe o Motor. |
| `logger.js` | `logInfo/logWarn/logError`. |
| `setup-env.js` | Gera/atualiza o `.env` **na instalação** (só um conjunto fixo de chaves). |

## Configuração — variáveis de ambiente (`backend/.env`)

> ⚠️ O `.env` é **preservado** pelo updater (nunca sobrescrito). `setup-env.js` só
> mexe nele **na instalação** e só num conjunto fixo de chaves. **Config nova NÃO
> chega à frota via update** — ver a boa prática de escala.

**Firebird (por máquina):**

| Var | Default | Uso |
|---|---|---|
| `FB_HOST` / `FB_PORT` | `127.0.0.1` / `3050` | conexão |
| `FB_DATABASE` | — (obrigatório) | caminho do `.FDB` |
| `FB_USER` / `FB_PASSWORD` | `SYSDBA` / `masterkey` | credenciais |
| `FB_CHARSET` | `WIN1252` | charset da base |
| `FB_POOL_SIZE` | `3` | conexões no pool |
| `FB_QUERY_TIMEOUT` | `300000` | timeout por query (ms) |

**Gabarito:**

| Var | Default | Uso |
|---|---|---|
| `GABARITO_TOKEN` | — (obrigatório) | token de integração (identifica o cliente/grupo) |
| `GABARITO_API_URL` | `…/api/v1/sync` | endpoint do sync |
| `GABARITO_COMPANIES_URL` | `…/api/v1/companies` | lista de CNPJs ativos |
| `GABARITO_VERSION` | — | **Não é mais lido** (desde v1.14.1): estava parado em `1.0.0` na frota. O `sourceVersion` do payload vem de `backend/package.json`, que a release sobe. |
| `GABARITO_RUN_ON_START` | `true` | roda um ciclo no boot |
| `GABARITO_CRON_MODE` | `prod` | `prod` = ciclo 08h–22h/hora; `test` = ciclo todo minuto |
| `GABARITO_RODADAS_LEVES` | **`18:05,18:10,18:15,18:20,18:25,18:30`** (no código) | rodadas leves de segunda a sexta (lista `HH:MM`; vazia desliga). Escape hatch, não config de frota. |
| `GABARITO_RODADAS_LEVES_SABADO` | **`12:05`…`12:30` e `14:05`…`14:30`** (no código) | rodadas leves de sábado (idem). Domingo não tem. |
| `GABARITO_HTTP_TIMEOUT` | `120000` | timeout do POST /sync (ms) |
| `GABARITO_RETENTATIVA_MIN` | **`15`** (no código) | minutos até a nova tentativa após ciclo falho (+ sorteio 0–5 min). Escape hatch: `=0` desliga. Não é config de frota. |
| `GABARITO_EXPECTED_TOTAL` | **on** (`!== 'false'`) | Fase 1 entrega íntegra: manda `expectedTotal`+`snapshotId`. Escape hatch: `=false`. |
| `GABARITO_DISABLE_BOOTSTRAP` | — | `true` pula cron/migrations (só testes) |
| `GABARITO_STATE_FILE` | `../../sync_state.json` | caminho do estado (testável) |
| `PORT` | `3001` | porta do Express |

## Estado (arquivos preservados no update)

| Arquivo | Conteúdo |
|---|---|
| `backend/sync_state.json` | Por CNPJ: `{ hash, lastSyncedAt, fullSyncedResources[] }`. Dedup + watermark de backfill. |
| `backend/.env` | Config da máquina (acima). |
| `backend/config.json` | Config auxiliar (preservada). |
| `backend/logs/` | Logs. |

## Atualização (updater)

- Config em `updater/updater-config.json`; código em `updater/updater.js`.
- **Fonte:** `releases/latest` de `github.com/Clebio2030/Gabarito_Motor` (zip asset ou zipball da tag).
- **Sincroniza** (`managedPaths`): `backend`, `sql`, e os `.bat` de instalação.
- **Preserva** (`preservePaths`): `backend/.env`, `backend/config.json`,
  `backend/sync_state.json`, `backend/logs`, `backend/node_modules`, `.git`.
- **Agenda:** task `GabaritoUpdater` roda **08:00 e 19:00**.
- **Segurança:** backup antes, health-check (`http://127.0.0.1:3001/health`),
  rollback automático se o serviço não sobe saudável.
- **`updater/version.json`** = estado local do updater (`currentVersion`,
  `lastReleaseTag`). **Não é distribuído** aos clientes; cada máquina tem o seu, e o
  updater o reescreve após atualizar. A versão real do código = essa `currentVersion`
  (NÃO o `GABARITO_VERSION` do `.env`).
- **`updater/secrets.json`** (`githubToken`) só existe na **máquina de release/dev** —
  serve pra publicar releases, não roda no cliente.

## Agendador

`agendador.js` (desde v1.14.2) — **não usa mais o node-cron**: o node-cron 4 só roda a tarefa se o
relógio de parede estiver exatamente no segundo 0 quando o timer acorda, e perdia em silêncio a
hora cheia quando o Windows adiantava o relógio durante a espera (NTP ~1,7 s; +45 s depois de
queda de energia). Um `setInterval` de 30 s olha o relógio de parede; cada horário vira a chave
`AAAA-MM-DD HH:MM`, vence entre o horário e +2 min e dispara uma vez só.

- **Ciclo da hora cheia:** 08:00–22:00, todo dia (log `Cron disparado (ciclo das HH:MM).`).
- **Rodadas leves:** seg–sex 18:05–18:30, sábado 12:05–12:30 e 14:05–14:30, de 5 em 5 min.
- Boot com `RUN_ON_START`: o que venceu nos últimos 2 min fica marcado (o ciclo do boot cobre).

## Ciclo de sync (por disparo do agendador)

1. `GET /companies` → CNPJs ativos do token.
2. Mapeia CNPJ → `IDEMPRESA` (query no Firebird).
2½. **Vendas de hoje primeiro** (`enviarVendasDeHoje()`): `vendedores`, `pedidosHorario`,
   `curvaAbc` e (com `orcamentosEnabled`) `orcamentos`, só com `desde` = hoje e
   `syncMode: 'incremental'`, uma tentativa por POST (30 s). Se o servidor desligar no meio do
   ciclo (Acre Rio ~18:05), o dia já chegou. Hash próprio `hoje:<recurso>` (com o dia dentro)
   em `snapshotHashes`; não mexe no hash/`lastSyncedAt`/backfill do ciclo. Falha aqui não
   afeta o ciclo cheio, que manda tudo de novo logo depois.
   - ⚠️ `incremental` + `desde` **sempre juntos**: sem o `incremental`, o staging da API apaga o
     CNPJ inteiro em `vendedores` e `pedidosHorario` (`liveDeleteScope`). O meta é montado
     dentro da função; `vendasHoje.test.js` confere todo POST.
3. Por CNPJ: extrai as views (`faturamento, contasPagar, contasReceber, curvaAbc,
   entradas, vendedores, pedidosHorario, projecaoPagamento` e, com os toggles
   `orcamentosEnabled` / `faturamentoMunicipioEnabled` da API ligados para o CNPJ,
   `orcamentos` / `faturamentoMunicipio`).
   - 1ª vez (sem `lastSyncedAt`) → **full sync** (janela 3 anos, curva em streaming/ano).
   - Depois → **incremental** (janela 3 meses; recurso novo sem histórico faz backfill
     de 3 anos 1× via watermark `fullSyncedResources`).
4. **Hash-dedup:** se o dataset completo não mudou, pula o envio (a menos que haja
   backfill pendente).
5. **Envio por recurso** (`enviarRecurso`): cada recurso é seu próprio stream de
   lotes (`CHUNK_SIZE=5000`) com `chunkInfo` honesto. Com a entrega íntegra ligada,
   leva `expectedTotal`+`snapshotId` (ver [spec-entrega-integra-fluxo-caixa.md](./spec-entrega-integra-fluxo-caixa.md)).
6. Sucesso em tudo → salva o hash (próximo ciclo detecta só mudanças).
7. **Ciclo falho → nova tentativa** (`proximaTentativa()` em `index.js`). Falho = `GET /companies`
   sem conexão (`null`: erro de rede, timeout ou 5xx) **ou** algum CNPJ com hash não salvo por
   falha no envio de lotes. "Dados inalterados", recusa 4xx da API (401 token inválido, 403 grupo
   suspenso/cancelado/trial encerrado), extração falha e erro inesperado **não** contam.
   - Agenda **um único** timer para daqui a 15 min + sorteio 0–5 min; todo ciclo que começa
     (cron, boot, tentativa) cancela o pendente e decide de novo no fim.
   - Não agenda se a próxima hora cheia do cron cair a menos de 10 min do horário sorteado
     (ou antes dele). Vale **também de madrugada** (o resumo do dia anterior sai às 07:00) e no
     boot sem conexão; a cadeia para às 07:50, quando o ciclo das 08h assume.
   - A tentativa é o mesmo `runMotor()` (hash decide o que vai; `isMotorRunning` impede dois
     ciclos juntos). Sem internet, morre na máquina sem tocar a API.
   - **Não remover o `GET /companies` do início do ciclo:** a API usa a chamada como sinal de
     vida do Motor (`tenants.motor_last_seen_at`) para o aviso de dado desatualizado.
   - Log: `Ciclo falhou (sem conexão com a API). Nova tentativa às HH:MM.` /
     `Sem tentativa extra; próximo ciclo pelo cron às HH:MM.` e, no primeiro ciclo bom depois
     de uma falha, `Ciclo de recuperação concluído — N ciclo(s) falho(s) desde HH:MM (motivo).`

## Rodada leve (depois do fechamento)

Só o `GET /companies` (uma tentativa, 15 s — também é o sinal de vida) e as vendas de hoje de
todos os CNPJs; nada mais. Para as últimas vendas do dia chegarem antes de o servidor da loja
desligar (resumo "Vendas do Dia" 19:30, "Bom dia" 07:00).

- Ciclo cheio ou outra rodada em andamento → a rodada **pula a vez** (a próxima vem em 5 min).
- O ciclo cheio **nunca** é pulado por causa da rodada: se ela estiver rodando na hora cheia,
  o ciclo espera ela acabar e segue na mesma hora.
- Falhou (sem conexão, POST com erro) → não insiste nem agenda nova tentativa; não carimba o
  hash, e a próxima rodada reenvia.
- Uma linha de log por rodada: `Rodada leve 18:10 — 2 CNPJ: enviados vendedores, pedidosHorario
  (12345678000190); inalterados 5; 1,4 s.` (ou `nada mudou`, `sem venda N`, `falhas …`).

## Contrato com a API

- **Recursos stagingáveis** (entrega íntegra): `contasPagar, contasReceber, curvaAbc,
  entradas, vendedores, pedidosHorario, projecaoPagamento, orcamentos, faturamentoMunicipio`
  e os 4 `auditoria*` (código de barras, NCM, custo × preço, sem imposto de venda).
  `faturamentoMensal` **não**
  (segue legado).
- **`projecaoPagamento`** é o único com **janela futura** (mês corrente + 2 meses por
  `DTVENC`, definida na view) e o único que envia **snapshot vazio** (`expectedTotal: 0`)
  quando não há títulos — é assim que a tela distingue "não tem conta a pagar" de "a
  ingestão parou". Ver [recurso-projecao-pagamento.md](./recurso-projecao-pagamento.md).
- **`orcamentos`** só é extraído/enviado com `orcamentosEnabled: true` no `GET /companies`
  (canário por CNPJ, decidido pela API). Janela: incremental de 3 meses, carga histórica
  com teto de 12 meses. Classificação "venda direta × orçamento real" (corte de 30 min)
  é da API. Ver [recurso-orcamentos.md](./recurso-orcamentos.md).
- **`faturamentoMunicipio`** (mapa de faturamento por município/bairro) só é
  extraído/enviado com `faturamentoMunicipioEnabled: true` no `GET /companies`. Recurso
  mensal com janela: incremental de 3 meses, carga histórica de 3 anos, `desde` sempre
  no 1º dia do mês. Ver [recurso-faturamento-municipio.md](./recurso-faturamento-municipio.md).
- **`auditoriaCodigoBarras`, `auditoriaNcm`, `auditoriaCustoPreco`, `auditoriaSemImpostoVenda`**
  (auditoria do cadastro de produtos) só são extraídos/enviados com
  `auditoriaProdutosEnabled: true` no `GET /companies`. Snapshots completos sem janela
  (sem `desde`), com hash próprio por recurso (`snapshotHashes` em `sync_state.json`),
  rodando depois do ciclo principal e isolados dele. Snapshot vazio é enviado quando a
  extração deu certo e não há problema. Ver [recurso-auditoria-produtos.md](./recurso-auditoria-produtos.md).
- **Reenvio completo sob demanda:** `resyncToken` (string opaca) no `GET /companies`.
  Token diferente do último cumprido (`resyncApplied` em `sync_state.json`) → o
  ciclo ignora o hash e reenvia todos os recursos na janela normal (3 meses). Só é
  carimbado com todos os recursos OK; falha → tenta de novo no próximo ciclo. A API
  escalona a frota trocando o token por grupo de CNPJs. Campo ausente → nada muda.
- Ativação da entrega íntegra é **por-CNPJ, controlada pela API** (toggle
  `Company.stagingSwapEnabled`) + kill switch global `STAGING_SWAP_ENABLED`.
- Docs do contrato: [spec-entrega-integra-fluxo-caixa.md](./spec-entrega-integra-fluxo-caixa.md),
  [arquitetura-entrega-integra-antes-depois.md](./arquitetura-entrega-integra-antes-depois.md).

## Serviços no Windows

| Nome | O quê |
|---|---|
| `Gabarito` (NSSM) | Roda `node backend/src/server.js` — Express + Motor. |
| `GabaritoUpdater` (Task Scheduler) | Roda o updater às 08:00 e 19:00. |
