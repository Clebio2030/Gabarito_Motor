// Testes do passo "vendas de hoje" (no começo do ciclo da hora cheia e nas rodadas
// leves depois do fechamento). ERP e API falsos: nada de Firebird nem rede.
// Roda sem framework: node --test src/gabarito-motor/vendasHoje.test.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const STATE_FILE = path.join(os.tmpdir(), `gabarito-hoje-test-${process.pid}.json`);
process.env.GABARITO_STATE_FILE        = STATE_FILE;
process.env.GABARITO_DISABLE_BOOTSTRAP = 'true';

// Logger que captura (e não escreve no log real da máquina) — antes dos requires.
const logs   = [];
const logger = require('../logger');
logger.logInfo  = (m) => logs.push(['INFO', m]);
logger.logWarn  = (m) => logs.push(['WARN', m]);
logger.logError = (m) => logs.push(['ERROR', m]);

// ── ERP falso ────────────────────────────────────────────────────────────────
// index.js desestrutura os extratores no require: os stubs entram antes dele e
// leem de `erp`, que cada teste ajusta.
const CNPJ = '12345678000190';
const erp  = {};
const lidos = [];                                  // [extrator, desde]
const linha = (campo, n) => ({ srcKey: `${campo}-${n}`, valor: n });

function erpPadrao() {
  Object.keys(erp).forEach((k) => delete erp[k]);
  Object.assign(erp, {
    faturamentoMensal: [linha('fat', 1)],
    contasPagar:       [linha('pagar', 1)],
    contasReceber:     [linha('receber', 1)],
    entradas:          [linha('entrada', 1)],
    vendedores:        [linha('vend', 1)],
    pedidosHorario:    [linha('ped', 1)],
    curvaAbc:          [linha('curva', 1)],
    orcamentos:        [linha('orc', 1)],
    falha:             {},                         // { curvaAbc: true } → extração falha
    trava:             {}                          // { contasPagar: Promise } → segura o extrator
  });
}

async function ler(nome, desde) {
  lidos.push([nome, desde]);
  const t = erp.trava[nome];
  if (t) { delete erp.trava[nome]; await t; }
}

const ext = require('./extractor');
Object.assign(ext, {
  mapearCnpjsParaIdEmpresa: async (cnpjs) => Object.fromEntries(cnpjs.map((c) => [c, 1])),
  extrairFaturamentoMensal: async () => { await ler('faturamentoMensal'); return erp.faturamentoMensal; },
  extrairContasPagar:       async () => { await ler('contasPagar'); return erp.contasPagar; },
  extrairContasReceber:     async () => { await ler('contasReceber'); return erp.contasReceber; },
  extrairEntradas:          async () => { await ler('entradas'); return erp.entradas; },
  extrairVendedores:        async (id, desde) => { await ler('vendedores', desde); return erp.vendedores; },
  extrairPedidosPorHorario: async (id, desde) => { await ler('pedidosHorario', desde); return erp.pedidosHorario; },
  extrairCurvaAbc:          async (id, desde) => { await ler('curvaAbc', desde); return erp.falha.curvaAbc ? { rows: [], completo: false } : { rows: erp.curvaAbc, completo: true }; },
  extrairOrcamentos:        async (id, desde) => { await ler('orcamentos', desde); return { rows: erp.orcamentos, completo: true }; },
  extrairProjecaoPagamento: async () => ({ rows: [], completo: true }),
  extrairFaturamentoMunicipio: async () => ({ rows: [], completo: true })
});

// ── API falsa ────────────────────────────────────────────────────────────────
const axios = require('axios');
const api = { gets: [], posts: [], semConexao: false, falhaPost: false, orcamentosEnabled: true };
axios.get = async (url, cfg) => {
  api.gets.push(cfg);
  if (api.semConexao) { const e = new Error('getaddrinfo ENOTFOUND gabarito.csdigitalz.com.br'); e.code = 'ENOTFOUND'; throw e; }
  return { status: 200, data: [{ cnpj: CNPJ, status: 'ACTIVE', orcamentosEnabled: api.orcamentosEnabled }] };
};
axios.post = async (url, payload, cfg) => {
  api.posts.push({ payload, cfg });
  if (api.falhaPost) { const e = new Error('Request failed with status code 502'); e.response = { status: 502, data: 'Bad Gateway' }; throw e; }
  return { status: 200, data: {} };
};

const { runMotor, rodadaLeve, enviarVendasDeHoje } = require('./index');
const { WINDOWED_RESOURCES } = require('./syncState');

const d = new Date();
const HOJE = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const recurso = (p) => Object.keys(p.registros[0]).find((k) => k !== 'cnpj');
const enviados = () => api.posts.map((p) => [recurso(p.payload), p.payload.desde, p.payload.syncMode]);
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
const msgs = (re) => logs.filter(([, m]) => re.test(m)).map(([, m]) => m);

function zerar() {
  api.gets.length = 0; api.posts.length = 0;
  logs.length = 0; lidos.length = 0;
}

test.beforeEach(() => {
  // CNPJ já em incremental, com toda a carga histórica feita.
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    [CNPJ]: { hash: 'antigo', lastSyncedAt: '2026-12-01T12:00:00.000Z', fullSyncedResources: WINDOWED_RESOURCES }
  }), 'utf8');
  erpPadrao();
  Object.assign(api, { semConexao: false, falhaPost: false, orcamentosEnabled: true });
  zerar();
});
test.after(() => { try { fs.unlinkSync(STATE_FILE); } catch {} });

// ── ciclo da hora cheia ──────────────────────────────────────────────────────

test('ciclo da hora cheia: vendas de hoje vão antes do resto do ciclo', async () => {
  await runMotor();
  const seq = enviados();
  assert.deepEqual(seq.slice(0, 4), [
    ['vendedores', HOJE, 'incremental'],
    ['pedidosHorario', HOJE, 'incremental'],
    ['curvaAbc', HOJE, 'incremental'],
    ['orcamentos', HOJE, 'incremental']
  ]);
  assert.equal(seq[4][0], 'faturamentoMensal');           // daí em diante, o ciclo de sempre
  // (projecaoPagamento tem janela própria: 1º do mês — no dia 1 coincide com hoje)
  assert.ok(seq.slice(4).filter(([r]) => r !== 'projecaoPagamento').every(([, desde]) => desde !== HOJE), 'o ciclo cheio segue com a janela de 3 meses');
  assert.equal(api.gets.length, 1);                       // um GET /companies só
});

test('segurança: todo POST de vendas de hoje leva syncMode incremental + desde = hoje (sem isso a API apaga o CNPJ inteiro)', async () => {
  await runMotor();
  erp.vendedores = [linha('vend', 2)];
  erp.pedidosHorario = [linha('ped', 2)];
  erp.curvaAbc = [linha('curva', 2)];
  erp.orcamentos = [linha('orc', 2)];
  zerar();
  await rodadaLeve('18:05');
  assert.equal(api.posts.length, 4);
  for (const { payload } of api.posts) {
    assert.equal(payload.syncMode, 'incremental');
    assert.equal(payload.desde, HOJE);
    assert.equal(payload.dataReferencia, HOJE);
  }
});

// ── rodada leve ──────────────────────────────────────────────────────────────

test('terça 18:05, vendas mudaram desde as 18:00 → envia só o que mudou, com desde = hoje', async () => {
  await runMotor();                                       // ciclo das 18:00 carimba o dia
  erp.vendedores = [linha('vend', 1), linha('vend', 2)];
  zerar();
  await rodadaLeve('18:05');
  assert.equal(api.gets.length, 1);
  assert.deepEqual(enviados(), [['vendedores', HOJE, 'incremental']]);
  assert.match(msgs(/Rodada leve 18:05/)[0], /^\[Gabarito\] Rodada leve 18:05 — 1 CNPJ: enviados vendedores \(12345678000190\); inalterados 3; \d+,\d s\.$/);
});

test('terça 18:10, nada mudou → nenhum POST, só o GET e uma linha de log', async () => {
  await runMotor();
  zerar();
  await rodadaLeve('18:10');
  assert.equal(api.gets.length, 1);
  assert.equal(api.posts.length, 0);
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.match(logs[0][1], /^\[Gabarito\] Rodada leve 18:10 — 1 CNPJ: nada mudou; inalterados 4; \d+,\d s\.$/);
});

test('rodada leve: GET em uma tentativa só, com timeout de 15 s; POST com uma tentativa e 30 s', async () => {
  await runMotor();
  erp.vendedores = [linha('vend', 9)];
  zerar();
  await rodadaLeve('18:15');
  assert.equal(api.gets[0].timeout, 15_000);
  assert.equal(api.posts[0].cfg.timeout, 30_000);
});

test('GET /companies falha na rodada leve → uma tentativa só; termina na hora (sem as esperas de 60 s)', { timeout: 5_000 }, async () => {
  api.semConexao = true;
  const t0 = Date.now();
  await rodadaLeve('18:20');
  assert.equal(api.gets.length, 1);
  assert.equal(api.posts.length, 0);
  assert.ok(Date.now() - t0 < 1_000);
  assert.match(msgs(/Rodada leve 18:20/)[0], /sem conexão com a API/);
  assert.equal(msgs(/Ciclo falhou/).length, 0, 'rodada leve não agenda nova tentativa');
});

test('POST falha na rodada leve → não insiste e não carimba; a próxima rodada reenvia', async () => {
  await runMotor();
  erp.vendedores = [linha('vend', 7)];
  zerar();
  api.falhaPost = true;
  await rodadaLeve('18:20');
  assert.equal(api.posts.length, 1);                      // uma tentativa, sem os 5× do ciclo cheio
  api.falhaPost = false;
  zerar();
  await rodadaLeve('18:25');
  assert.deepEqual(enviados(), [['vendedores', HOJE, 'incremental']]);
});

test('CNPJ sem orcamentosEnabled → orçamentos fora das vendas de hoje', async () => {
  api.orcamentosEnabled = false;
  await rodadaLeve('18:05');
  assert.ok(!enviados().some(([r]) => r === 'orcamentos'));
  assert.ok(!lidos.some(([r]) => r === 'orcamentos'));
});

test('ciclo cheio das 18:00 ainda rodando às 18:05 → a rodada das 18:05 pula; a das 18:10 roda', async () => {
  let libera;
  erp.trava.contasPagar = new Promise((r) => { libera = r; });
  const ciclo = runMotor();
  await flush();
  assert.ok(lidos.some(([r]) => r === 'contasPagar'), 'ciclo cheio está no meio');

  await rodadaLeve('18:05');
  assert.equal(api.gets.length, 1, 'a rodada pulada nem chama a API');
  assert.equal(msgs(/Rodada leve 18:05 pulada — ciclo cheio em andamento\./).length, 1);

  libera();
  await ciclo;
  erp.vendedores = [linha('vend', 3)];
  zerar();
  await rodadaLeve('18:10');
  assert.deepEqual(enviados(), [['vendedores', HOJE, 'incremental']]);
});

test('rodada leve rodando na hora cheia (sábado 13:00) → o ciclo espera ela acabar e roda na mesma hora', async () => {
  let libera;
  erp.trava.vendedores = new Promise((r) => { libera = r; });
  const leve = rodadaLeve('12:30');
  await flush();
  const ciclo = runMotor();
  await flush();
  assert.ok(!lidos.some(([r]) => r === 'contasPagar'), 'o ciclo ainda não começou a extração');
  assert.equal(msgs(/aguardando a rodada leve/).length, 1);

  libera();
  await leve;
  await ciclo;
  assert.ok(lidos.some(([r]) => r === 'contasPagar'), 'o ciclo rodou depois da rodada leve');
  assert.equal(msgs(/Ciclo anterior ainda em andamento/).length, 0, 'o ciclo não foi pulado');
});

// ── enviarVendasDeHoje: hash por CNPJ, recurso e dia ─────────────────────────

function enviador() {
  const lista = [];
  return { lista, sendFn: async (p) => { lista.push(recurso(p)); return { ok: true, persisted: {} }; } };
}

test('primeiro envio do dia, com vendas iguais às de ontem → envia (o dia entra na chave)', async () => {
  const ontem = enviador();
  await enviarVendasDeHoje(CNPJ, 1, true, { hoje: '2026-12-07', sendFn: ontem.sendFn });
  assert.deepEqual(ontem.lista, ['vendedores', 'pedidosHorario', 'curvaAbc', 'orcamentos']);

  const hoje = enviador();
  await enviarVendasDeHoje(CNPJ, 1, true, { hoje: '2026-12-08', sendFn: hoje.sendFn });
  assert.deepEqual(hoje.lista, ['vendedores', 'pedidosHorario', 'curvaAbc', 'orcamentos']);

  const denovo = enviador();
  const r = await enviarVendasDeHoje(CNPJ, 1, true, { hoje: '2026-12-08', sendFn: denovo.sendFn });
  assert.deepEqual(denovo.lista, []);
  assert.deepEqual(r.inalterados, ['vendedores', 'pedidosHorario', 'curvaAbc', 'orcamentos']);
});

test('extração falha → não envia e não carimba; quando volta, envia', async () => {
  erp.falha.curvaAbc = true;
  const a = enviador();
  const r = await enviarVendasDeHoje(CNPJ, 1, true, { hoje: HOJE, sendFn: a.sendFn });
  assert.deepEqual(r.falhas, ['curvaAbc']);
  assert.ok(!a.lista.includes('curvaAbc'));

  erp.falha.curvaAbc = false;
  const b = enviador();
  await enviarVendasDeHoje(CNPJ, 1, true, { hoje: HOJE, sendFn: b.sendFn });
  assert.deepEqual(b.lista, ['curvaAbc']);
});

test('nenhuma venda ainda (lista vazia) → não envia', async () => {
  erp.vendedores = [];
  erp.pedidosHorario = [];
  const a = enviador();
  const r = await enviarVendasDeHoje(CNPJ, 1, true, { hoje: HOJE, sendFn: a.sendFn });
  assert.ok(!a.lista.includes('vendedores') && !a.lista.includes('pedidosHorario'));
  assert.deepEqual(r.semVenda, ['vendedores', 'pedidosHorario']);
});

test('vendas de hoje não mexem no estado do ciclo cheio (hash, lastSyncedAt, carga histórica)', async () => {
  const antes = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))[CNPJ];
  const a = enviador();
  await enviarVendasDeHoje(CNPJ, 1, true, { hoje: HOJE, sendFn: a.sendFn });
  const depois = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))[CNPJ];
  assert.equal(depois.hash, antes.hash);
  assert.equal(depois.lastSyncedAt, antes.lastSyncedAt);
  assert.deepEqual(depois.fullSyncedResources, antes.fullSyncedResources);
  assert.deepEqual(Object.keys(depois.snapshotHashes).sort(), ['hoje:curvaAbc', 'hoje:orcamentos', 'hoje:pedidosHorario', 'hoje:vendedores']);
});
