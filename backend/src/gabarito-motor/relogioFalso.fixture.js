// Fixture do agendador.test.js — roda num processo próprio porque troca Date e os timers globais.
// Relógio falso: tempo monotônico virtual (o que move os timers) + deslocamento do
// relógio de parede (o ajuste do Windows/NTP).
//
// Uso: node relogioFalso.fixture.js <saltoSegundos> <agendador|node-cron>
// Boot às 07:04:10, ajuste do relógio às 07:06, simula até ~10:04. Saída: JSON com
// os disparos do ciclo da hora cheia ({ hora, em }).

const RealDate = Date;
let mono = 0;                                     // ms monotônico virtual
let deslocamento = 0;                             // salto do relógio de parede
const boot = new RealDate(2026, 11, 3, 7, 4, 10).getTime();   // quinta-feira
const parede = () => boot + mono + deslocamento;

class DateFalso extends RealDate {
  constructor(...a) { if (a.length === 0) super(parede()); else super(...a); }
  static now() { return parede(); }
}
global.Date = DateFalso;

const timers = [];
let seq = 0;
global.setTimeout = (fn, ms = 0) => {
  const t = { id: ++seq, em: mono + Math.max(0, ms), fn, unref() { return t; } };
  timers.push(t);
  return t;
};
global.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
global.setInterval = (fn, ms) => {
  const t = { id: ++seq, em: mono + ms, fn: () => { t.em = mono + ms; timers.push(t); fn(); }, unref() { return t; } };
  timers.push(t);
  return t;
};
global.clearInterval = global.clearTimeout;

const salto = Number(process.argv[2] || 0);
const modo  = process.argv[3] || 'agendador';
const hhmmss = () => { const d = new RealDate(parede()); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'); };

const disparos = [];
if (modo === 'node-cron') {
  require('node-cron').schedule('0 8-22 * * *', () => disparos.push({ hora: hhmmss().slice(0, 2) + ':00', em: hhmmss() }));
} else {
  const { criarAgendador, RODADAS_LEVES_PADRAO } = require('./agendador');
  const dois = (n) => String(n).padStart(2, '0');
  criarAgendador({
    cfg: { primeiraHora: 8, ultimaHora: 22, leves: RODADAS_LEVES_PADRAO },
    aoCiclo: (h) => disparos.push({ hora: `${dois(h.getHours())}:${dois(h.getMinutes())}`, em: hhmmss() }),
    aoLeve: () => {}
  }).iniciar();
}

const SALTO_EM = 2 * 60_000;                      // 07:06
const FIM      = 3 * 3600_000;                    // ~10:04
let saltou = false;

(async () => {
  while (mono < FIM) {
    timers.sort((a, b) => a.em - b.em);
    const prox = timers[0];
    const alvo = prox ? Math.min(prox.em, FIM) : FIM;
    if (!saltou && SALTO_EM <= alvo) { mono = SALTO_EM; deslocamento += salto * 1000; saltou = true; continue; }
    if (!prox || prox.em > FIM) break;
    mono = prox.em;
    timers.shift();
    prox.fn();
    await new Promise((r) => setImmediate(r));
  }
  process.stdout.write(JSON.stringify(disparos));
  process.exit(0);
})();
