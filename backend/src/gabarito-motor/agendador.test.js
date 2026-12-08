// Testes do agendador (agendador.js): ciclo da hora cheia + rodadas leves.
// Roda sem framework: node --test src/gabarito-motor/agendador.test.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const path   = require('path');
const { execFileSync } = require('child_process');

const { criarAgendador, tarefasDoMinuto, vencidos, chaveDoMinuto, lerHorarios, RODADAS_LEVES_PADRAO } = require('./agendador');

// 08/12/2026 é terça; 12/12 sábado; 13/12 domingo.
const em = (dia, h, m, s = 0) => new Date(2026, 11, dia, h, m, s);
const TER = 8, SAB = 12, DOM = 13;
const CFG = { primeiraHora: 8, ultimaHora: 22, leves: RODADAS_LEVES_PADRAO };

function agendadorDeTeste(cfg = CFG) {
  const disparos = [];
  const ag = criarAgendador({
    cfg,
    aoCiclo: (h) => disparos.push(['ciclo', chaveDoMinuto(h)]),
    aoLeve:  (h) => disparos.push(['leve', chaveDoMinuto(h)])
  });
  return { ag, disparos };
}

// ── o que roda em cada minuto ────────────────────────────────────────────────

test('hora cheia 08h–22h todo dia (inclusive domingo), como o cron antigo', () => {
  assert.deepEqual(tarefasDoMinuto(em(TER, 8, 0), CFG), ['ciclo']);
  assert.deepEqual(tarefasDoMinuto(em(TER, 22, 0), CFG), ['ciclo']);
  assert.deepEqual(tarefasDoMinuto(em(DOM, 13, 0), CFG), ['ciclo']);
  assert.deepEqual(tarefasDoMinuto(em(TER, 7, 0), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(TER, 23, 0), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(TER, 10, 1), CFG), []);
});

test('terça 18:05–18:30 de 5 em 5 → rodada leve; 17:55 e 18:35 não', () => {
  for (const m of [5, 10, 15, 20, 25, 30]) assert.deepEqual(tarefasDoMinuto(em(TER, 18, m), CFG), ['leve'], `18:${m}`);
  assert.deepEqual(tarefasDoMinuto(em(TER, 17, 55), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(TER, 18, 35), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(TER, 18, 7), CFG), []);
});

test('sábado 12:05 e 14:30 rodam; sábado 18:05 e domingo 12:05 não', () => {
  assert.deepEqual(tarefasDoMinuto(em(SAB, 12, 5), CFG), ['leve']);
  assert.deepEqual(tarefasDoMinuto(em(SAB, 14, 30), CFG), ['leve']);
  assert.deepEqual(tarefasDoMinuto(em(SAB, 18, 5), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(DOM, 12, 5), CFG), []);
  assert.deepEqual(tarefasDoMinuto(em(DOM, 18, 5), CFG), []);
});

test('modo teste: ciclo todo minuto', () => {
  assert.deepEqual(tarefasDoMinuto(em(TER, 3, 17), { ...CFG, modoTeste: true }), ['ciclo']);
});

// ── GABARITO_RODADAS_LEVES / _SABADO ─────────────────────────────────────────

test('lerHorarios: ausente → padrão; vazio → desliga; lista → normaliza; inválido → ignorado', () => {
  assert.deepEqual(lerHorarios(undefined, ['18:05']).horarios, ['18:05']);
  assert.deepEqual(lerHorarios('', ['18:05']).horarios, []);
  assert.deepEqual(lerHorarios('  ', ['18:05']).horarios, []);
  assert.deepEqual(lerHorarios('18:40, 9:05', ['18:05']).horarios, ['18:40', '09:05']);
  assert.deepEqual(lerHorarios('18:40,25:00,abc', ['18:05']), { horarios: ['18:40'], invalidos: ['25:00', 'abc'] });
});

test('GABARITO_RODADAS_LEVES vazio → sem rodada leve de segunda a sexta; ciclo da hora cheia continua', () => {
  const cfg = { ...CFG, leves: { semana: lerHorarios('', RODADAS_LEVES_PADRAO.semana).horarios, sabado: RODADAS_LEVES_PADRAO.sabado } };
  assert.deepEqual(tarefasDoMinuto(em(TER, 18, 5), cfg), []);
  assert.deepEqual(tarefasDoMinuto(em(TER, 18, 0), cfg), ['ciclo']);
  assert.deepEqual(tarefasDoMinuto(em(SAB, 12, 5), cfg), ['leve']);
});

// ── tolerância de 0 a 2 min e chave AAAA-MM-DD HH:MM ─────────────────────────

test('vence entre o horário e +2 min; fora disso, não', () => {
  const feitos = new Set();
  assert.deepEqual(vencidos(em(TER, 18, 4, 59), feitos, CFG), []);
  assert.deepEqual(vencidos(em(TER, 18, 5, 0), feitos, CFG).map((v) => v.chave), ['2026-12-08 18:05']);
  assert.deepEqual(vencidos(em(TER, 18, 7, 0), feitos, CFG).map((v) => v.chave), ['2026-12-08 18:05']);
  assert.deepEqual(vencidos(em(TER, 18, 7, 1), feitos, CFG), []);
});

test('agendador: cada chave dispara uma vez só, mesmo com ticks repetidos ou relógio voltando', () => {
  const { ag, disparos } = agendadorDeTeste();
  ag.verificar(em(TER, 8, 0, 1));
  ag.verificar(em(TER, 8, 0, 31));
  ag.verificar(em(TER, 7, 59, 50));                 // relógio voltou
  ag.verificar(em(TER, 8, 0, 5));
  assert.deepEqual(disparos, [['ciclo', '2026-12-08 08:00']]);
});

test('agendador: relógio adiantado (+1,7 s / +45 s) não perde a hora cheia', () => {
  for (const s of [1.7, 45]) {
    const { ag, disparos } = agendadorDeTeste();
    ag.verificar(new Date(em(TER, 8, 0).getTime() + s * 1000));
    assert.deepEqual(disparos, [['ciclo', '2026-12-08 08:00']], `+${s}s`);
  }
});

test('agendador: boot com RUN_ON_START marca o que já venceu sem disparar', () => {
  const { ag, disparos } = agendadorDeTeste();
  ag.marcarVencidos(em(TER, 18, 6));                // boot às 18:06: o ciclo do boot cobre o 18:05
  ag.verificar(em(TER, 18, 6, 30));
  ag.verificar(em(TER, 18, 10, 0));
  assert.deepEqual(disparos, [['leve', '2026-12-08 18:10']]);
});

test('agendador: hora cheia e rodada leve no mesmo minuto → só o ciclo (ele já manda as vendas de hoje)', () => {
  const cfg = { ...CFG, leves: { semana: ['18:00'], sabado: [] } };
  const { ag, disparos } = agendadorDeTeste(cfg);
  ag.verificar(em(TER, 18, 0, 10));
  ag.verificar(em(TER, 18, 0, 40));
  assert.deepEqual(disparos, [['ciclo', '2026-12-08 18:00']]);
});

// ── node-cron × agendador com o relógio de verdade mudando (processo próprio) ─
// Boot 07:04:10, ajuste do relógio às 07:06.

function simular(saltoSeg, modo) {
  const saida = execFileSync(process.execPath, [path.join(__dirname, 'relogioFalso.fixture.js'), String(saltoSeg), modo], { encoding: 'utf8' });
  return JSON.parse(saida);
}
const horas = (disparos) => disparos.map((x) => x.hora);

test('node-cron (antigo): relógio adiantado durante a espera perde o ciclo das 08:00', () => {
  assert.deepEqual(horas(simular(1.7, 'node-cron')), ['09:00', '10:00']);
  assert.deepEqual(horas(simular(45, 'node-cron')),  ['09:00', '10:00']);
});

test('agendador: com qualquer ajuste, as três horas cheias rodam, uma vez cada, em até 30 s', () => {
  for (const salto of [0, 1.7, 45, -45]) {
    const r = simular(salto, 'agendador');
    assert.deepEqual(horas(r), ['08:00', '09:00', '10:00'], `salto ${salto}s`);
    assert.ok(r.every((x) => x.em.slice(0, 5) === x.hora && Number(x.em.slice(6)) < 30), `salto ${salto}s: ${JSON.stringify(r)}`);
  }
});
