// Testes da nova tentativa após ciclo falho (proximaTentativa) e da separação
// "falha" × "lista vazia" no GET /companies (buscarEmpresasAtivas).
// Roda sem framework: node --test src/gabarito-motor/retentativa.test.js

const test   = require('node:test');
const assert = require('node:assert/strict');

process.env.GABARITO_DISABLE_BOOTSTRAP = 'true';
process.env.GABARITO_RETENTATIVA_MIN   = '15';   // o default; o .env local não interfere

// Logger silencioso: o teste simula falhas de conexão e não deve escrever no
// log real da máquina. Precisa vir antes do require do sender (que desestrutura).
const logs   = [];
const logger = require('../logger');
logger.logInfo  = (msg) => logs.push(['INFO', msg]);
logger.logWarn  = (msg) => logs.push(['WARN', msg]);
logger.logError = (msg) => logs.push(['ERROR', msg]);

const axios = require('axios');
const { buscarEmpresasAtivas } = require('./sender');
const { proximaTentativa, proximoDisparoCron, runMotor } = require('./index');

/** 03/12/2026 HH:MM:SS no fuso local (o cron roda no horário local da máquina). */
const d = (h, m, s = 0) => new Date(2026, 11, 3, h, m, s);
const MIN = 60_000;

// ── proximaTentativa ─────────────────────────────────────────────────────────

test('ciclo bom → nenhuma tentativa', () => {
  assert.equal(proximaTentativa(d(16, 4, 55), false, 0.5), null);
});

test('ciclo falho → 15 min + sorteio de 0 a 5 min', () => {
  assert.deepEqual(proximaTentativa(d(16, 4, 55), true, 0),     d(16, 19, 55));
  assert.deepEqual(proximaTentativa(d(16, 4, 55), true, 0.5),   d(16, 22, 25));
  assert.deepEqual(proximaTentativa(d(16, 4, 55), true, 0.999), new Date(d(16, 19, 55).getTime() + 0.999 * 5 * MIN));
});

test('03/12: ciclo das 17h desiste às 17:04:55 → tentativa depois das 17:09, antes das 18:00', () => {
  for (const sorteio of [0, 0.5, 0.999]) {
    const alvo = proximaTentativa(d(17, 4, 55), true, sorteio);
    assert.ok(alvo > d(17, 9) && alvo < d(17, 30), `sorteio ${sorteio}: ${alvo}`);
  }
});

test('hora cheia do cron a menos de 10 min depois do alvo → o cron cobre', () => {
  assert.equal(proximaTentativa(d(16, 42), true, 0), null);        // alvo 16:57, cron 17:00
  assert.equal(proximaTentativa(d(16, 35, 1), true, 0), null);     // alvo 16:50:01 → 9:59 de folga
  assert.deepEqual(proximaTentativa(d(16, 35), true, 0), d(16, 50)); // exatamente 10 min → agenda
});

test('hora cheia do cron ANTES do alvo → o cron cobre', () => {
  assert.equal(proximaTentativa(d(16, 50), true, 0), null);        // alvo 17:05, cron 17:00
  assert.equal(proximaTentativa(d(16, 58), true, 1), null);        // alvo 17:18, cron 17:00
});

test('de madrugada segue tentando (resumo do dia anterior sai às 07:00)', () => {
  assert.deepEqual(proximaTentativa(d(22, 30), true, 0), d(22, 45));
  assert.deepEqual(proximaTentativa(d(23, 30), true, 0), d(23, 45));
  assert.deepEqual(proximaTentativa(new Date(2026, 11, 4, 0, 10), true, 0), new Date(2026, 11, 4, 0, 25));
  assert.deepEqual(proximaTentativa(d(2, 0), true, 0), d(2, 15));    // boot de madrugada sem conexão
  assert.deepEqual(proximaTentativa(d(7, 4), true, 0), d(7, 19));    // boot às 07:04 sem conexão
});

test('para às 07:50: daí em diante o ciclo das 08h assume', () => {
  assert.deepEqual(proximaTentativa(d(7, 35), true, 0), d(7, 50));   // 07:50 em ponto ainda vale
  assert.equal(proximaTentativa(d(7, 35, 1), true, 0), null);
  assert.equal(proximaTentativa(d(7, 40), true, 0), null);
});

test('GABARITO_RETENTATIVA_MIN=0 (ou inválido) desliga', () => {
  assert.equal(proximaTentativa(d(16, 4, 55), true, 0.5, 0), null);
  assert.equal(proximaTentativa(d(16, 4, 55), true, 0.5, NaN), null);
  assert.equal(proximaTentativa(d(16, 4, 55), true, 0.5, -5), null);
});

test('alvo sempre entre +15 e +20 min de agora', () => {
  for (let i = 0; i < 200; i++) {
    const agora = d(9, 0, 0);
    const alvo  = proximaTentativa(agora, true, Math.random());
    const delta = alvo - agora;
    assert.ok(delta >= 15 * MIN && delta <= 20 * MIN, `delta ${delta}`);
  }
});

test('proximoDisparoCron: próxima hora cheia entre 08h e 22h', () => {
  assert.deepEqual(proximoDisparoCron(d(16, 4, 55)), d(17, 0));
  assert.deepEqual(proximoDisparoCron(d(16, 0, 0)),  d(17, 0));    // estritamente depois
  assert.deepEqual(proximoDisparoCron(d(7, 4)),      d(8, 0));
  assert.deepEqual(proximoDisparoCron(d(2, 0)),      d(8, 0));
  assert.deepEqual(proximoDisparoCron(d(22, 30)),    new Date(2026, 11, 4, 8, 0));
  assert.deepEqual(proximoDisparoCron(d(23, 30)),    new Date(2026, 11, 4, 8, 0));
});

test('03/12 de ponta a ponta: sem internet 15:45–17:09 e de novo a partir das 17:55 → algum ciclo cai na janela', () => {
  const temInternet = (t) => t >= d(17, 9) && t < d(17, 55);
  const CICLO_SEM_API_MS = 4 * MIN + 55_000;   // 5 tentativas do GET /companies (16:00:11 → 16:04:55)

  for (const sorteio of [0, 0.5, 0.999]) {
    let inicio = d(16, 0);
    const ciclos = [];
    while (inicio < d(18, 0) && !temInternet(inicio)) {
      ciclos.push(inicio);
      const fim = new Date(inicio.getTime() + CICLO_SEM_API_MS);
      inicio = proximaTentativa(fim, true, sorteio) ?? proximoDisparoCron(fim);
    }
    assert.ok(temInternet(inicio), `sorteio ${sorteio}: nenhum ciclo entre 17:09 e 17:55 (último: ${inicio})`);
    // Cadência durante a queda: ciclo de ~20 min → no máximo 2 tentativas extras na hora.
    const extras = ciclos.filter((c) => c.getMinutes() !== 0);
    assert.ok(extras.length <= 2, `sorteio ${sorteio}: ${extras.length} tentativas extras`);
  }
});

test('04/12 de madrugada: internet volta à 00:25 → dado chega bem antes das 07:00', () => {
  const voltou = new Date(2026, 11, 4, 0, 25);
  const CICLO_SEM_API_MS = 4 * MIN + 55_000;

  for (const sorteio of [0, 0.5, 0.999]) {
    let inicio = d(22, 0);                       // último cron do dia, já sem internet
    while (inicio < voltou) {
      const fim = new Date(inicio.getTime() + CICLO_SEM_API_MS);
      inicio = proximaTentativa(fim, true, sorteio) ?? proximoDisparoCron(fim);
    }
    // Ciclo de ~20 min → o primeiro depois da volta sai em no máximo ~25 min.
    assert.ok(inicio - voltou <= 25 * MIN, `sorteio ${sorteio}: primeiro ciclo com internet às ${inicio}`);
  }
});

// ── buscarEmpresasAtivas: falha × lista vazia ────────────────────────────────

const getOriginal = axios.get;
test.afterEach(() => { axios.get = getOriginal; logs.length = 0; });

test('API respondeu 200 com lista vazia → [] (não é falha)', async () => {
  axios.get = async () => ({ status: 200, data: [] });
  assert.deepEqual(await buscarEmpresasAtivas(), []);
});

test('API respondeu 200 → só os ACTIVE, com os toggles', async () => {
  axios.get = async () => ({ status: 200, data: [
    { cnpj: '42095261000182', status: 'ACTIVE', orcamentosEnabled: true },
    { cnpj: '00000000000100', status: 'INACTIVE' }
  ] });
  const r = await buscarEmpresasAtivas();
  assert.equal(r.length, 1);
  assert.equal(r[0].cnpj, '42095261000182');
  assert.equal(r[0].orcamentosEnabled, true);
});

test('sem internet (ENOTFOUND nas 5 tentativas) → null, logado como "sem conexão com a API"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let chamadas = 0;
  axios.get = async () => {
    chamadas++;
    const err = new Error('getaddrinfo ENOTFOUND gabarito.csdigitalz.com.br');
    err.code = 'ENOTFOUND';
    throw err;
  };
  const p = buscarEmpresasAtivas();
  for (let i = 0; i < 4; i++) {           // 4 esperas de 60 s entre as 5 tentativas
    await new Promise(setImmediate);
    t.mock.timers.tick(60_000);
  }
  assert.equal(await p, null);
  assert.equal(chamadas, 5);
  const erro = logs.find(([nivel]) => nivel === 'ERROR');
  assert.match(erro[1], /Falha definitiva no GET \/companies \(tentativa 5\/5\): sem conexão com a API/);
});

function respostaHttp(status, data) {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, data };
  return err;
}

test('API recusou (401 token inválido / 403 grupo suspenso) → [] e não é falha de conexão', async () => {
  for (const [status, data] of [[401, { error: 'invalid_token' }], [403, { error: 'tenant_suspended' }]]) {
    let chamadas = 0;
    axios.get = async () => { chamadas++; throw respostaHttp(status, data); };
    assert.deepEqual(await buscarEmpresasAtivas(), [], `HTTP ${status}`);
    assert.equal(chamadas, 1, `HTTP ${status}: sem retentar dentro do ciclo`);
    assert.ok(logs.some(([n, m]) => n === 'ERROR' && m.includes(`API recusou o GET /companies (HTTP ${status}`)));
  }
});

test('API fora (HTTP 503 nas 5 tentativas) → null', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let chamadas = 0;
  axios.get = async () => { chamadas++; throw respostaHttp(503, 'Service Unavailable'); };
  const p = buscarEmpresasAtivas();
  for (let i = 0; i < 4; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(60_000);
  }
  assert.equal(await p, null);
  assert.equal(chamadas, 5);
});

// ── runMotor: ciclo falho → tentativa → recuperação ──────────────────────────
// Sem Firebird: a API "volta" respondendo lista vazia, o que encerra o ciclo
// antes de qualquer extração.

function semInternet() {
  const err = new Error('getaddrinfo ENOTFOUND gabarito.csdigitalz.com.br');
  err.code = 'ENOTFOUND';
  throw err;
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

/** Roda um ciclo sem conexão até o fim (5 tentativas do GET, 4 esperas de 60 s). */
async function cicloSemConexao(t) {
  axios.get = async () => semInternet();
  const p = runMotor();
  for (let i = 0; i < 4; i++) { await flush(); t.mock.timers.tick(60_000); }
  await p;
}
const msgs = (re) => logs.filter(([, m]) => re.test(m)).map(([, m]) => m);

test('runMotor: sem conexão agenda a tentativa; tentativa com a API de volta conclui a recuperação', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: d(16, 0, 11) });
  await cicloSemConexao(t);

  assert.equal(msgs(/Nenhum CNPJ ativo/).length, 0);
  assert.equal(msgs(/Sem conexão com a API \(GET \/companies falhou\)/).length, 1);
  const [falhou] = msgs(/Ciclo falhou/);
  assert.match(falhou, /Ciclo falhou \(sem conexão com a API\)\. Nova tentativa às 16:(19|2[0-4])\./);

  let chamadas = 0;
  axios.get = async () => { chamadas++; return { status: 200, data: [] }; };
  t.mock.timers.tick(14 * MIN);                    // 16:18:11 — antes do alvo
  await flush();
  assert.equal(chamadas, 0);
  t.mock.timers.tick(6 * MIN);                     // 16:24:11 — depois do alvo
  await flush();
  assert.equal(chamadas, 1);
  assert.equal(msgs(/Nova tentativa disparada/).length, 1);
  assert.match(msgs(/Ciclo de recuperação concluído/)[0], /1 ciclo\(s\) falho\(s\) desde 16:04 \(sem conexão com a API\)/);

  t.mock.timers.tick(60 * MIN);                    // cadeia encerrada: nada mais dispara
  await flush();
  assert.equal(chamadas, 1);
});

test('runMotor: ciclo que começa (cron) cancela a tentativa pendente — um único timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: d(16, 0, 11) });
  await cicloSemConexao(t);
  assert.equal(msgs(/Nova tentativa às/).length, 1);

  let chamadas = 0;
  axios.get = async () => { chamadas++; return { status: 200, data: [] }; };
  await runMotor();                                // ex.: disparo do cron antes do alvo
  assert.equal(chamadas, 1);
  assert.equal(msgs(/Ciclo de recuperação concluído/).length, 1);

  t.mock.timers.tick(30 * MIN);                    // o timer antigo foi cancelado
  await flush();
  assert.equal(chamadas, 1);
  assert.equal(msgs(/Nova tentativa disparada/).length, 0);
});

test('runMotor: falhas seguidas contam na mesma cadeia; perto da hora cheia não agenda', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: d(16, 40, 0) });
  await cicloSemConexao(t);                        // termina 16:44 → alvo ≥ 16:59 → cron 17:00 cobre
  assert.match(msgs(/Ciclo falhou/)[0], /Sem tentativa extra; próximo ciclo pelo cron às 17:00\./);

  t.mock.timers.setTime(d(17, 0, 11).getTime());   // ciclo das 17h, ainda sem internet
  await cicloSemConexao(t);
  assert.match(msgs(/Ciclo falhou/)[1], /Nova tentativa às 17:(19|2[0-4])\./);

  axios.get = async () => ({ status: 200, data: [] });
  t.mock.timers.tick(20 * MIN);
  await flush();
  assert.match(msgs(/Ciclo de recuperação concluído/)[0], /2 ciclo\(s\) falho\(s\) desde 16:44/);
});

test('runMotor: 403 (grupo suspenso) encerra o ciclo como hoje, sem nova tentativa', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: d(16, 0, 11) });
  let chamadas = 0;
  axios.get = async () => { chamadas++; throw respostaHttp(403, { error: 'tenant_suspended' }); };
  await runMotor();
  assert.equal(chamadas, 1);
  assert.equal(msgs(/Nenhum CNPJ ativo retornado pela API/).length, 1);
  assert.equal(msgs(/Ciclo falhou/).length, 0);

  t.mock.timers.tick(59 * MIN);                    // nada até a próxima hora cheia
  await flush();
  assert.equal(chamadas, 1);
});

test('conexão recusada (axios: message "Error", code ECONNREFUSED) → log mostra o code', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  axios.get = async () => { const err = new Error('Error'); err.code = 'ECONNREFUSED'; throw err; };
  const p = buscarEmpresasAtivas();
  for (let i = 0; i < 4; i++) { await new Promise(setImmediate); t.mock.timers.tick(60_000); }
  assert.equal(await p, null);
  assert.ok(logs.some(([n, m]) => n === 'WARN' && m.includes('GET /companies retornou ECONNREFUSED.')));
  assert.ok(logs.some(([n, m]) => n === 'ERROR' && m.endsWith('sem conexão com a API (ECONNREFUSED)')));
});
