// gabarito-motor/agendador.js
// Agendador do Motor: um setInterval de 30 s olha o relógio de parede e dispara o
// que venceu — o ciclo da hora cheia (08h–22h) e as rodadas leves depois do
// fechamento (vendas de hoje).
//
// Substitui o node-cron. O node-cron 4 arma um setTimeout (relógio monotônico) até
// HH:00:00 e, quando ele acorda, só roda a tarefa se o relógio de PAREDE estiver
// exatamente no segundo 0 (scheduler/runner.js heartBeat → time-matcher.js). Se o
// Windows adiantou o relógio durante a espera — NTP corrige ~1,7 s numa noite sim,
// outra não; +45 s depois de queda de energia —, o disparo é descartado sem log e o
// ciclo daquela hora se perde (Constroi Bem 03/12 08:00; máquina de dev 07/12 20:00).
//
// Cada horário vira uma chave 'AAAA-MM-DD HH:MM'. Vence quando o relógio está entre
// o horário e +2 min e a chave ainda não foi marcada; marcada, não dispara de novo —
// nem com o relógio indo e voltando.

const INTERVALO_MS  = 30_000;
const TOLERANCIA_MS = 2 * 60_000;

// Rodadas leves (vendas de hoje) depois do fechamento — horários combinados em
// 08/12/2026. Domingo não tem. Escape hatch: GABARITO_RODADAS_LEVES (segunda a
// sexta) e GABARITO_RODADAS_LEVES_SABADO, listas de HH:MM; vazia desliga.
const RODADAS_LEVES_PADRAO = {
  semana: ['18:05', '18:10', '18:15', '18:20', '18:25', '18:30'],
  sabado: ['12:05', '12:10', '12:15', '12:20', '12:25', '12:30',
           '14:05', '14:10', '14:15', '14:20', '14:25', '14:30']
};

const dois = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${dois(d.getHours())}:${dois(d.getMinutes())}`;

/** 'AAAA-MM-DD HH:MM' local do minuto de `d`. */
function chaveDoMinuto(d) {
  return `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())} ${hhmm(d)}`;
}

/**
 * Lista de horários de uma env. Ausente → `padrao`; vazia → [] (desliga).
 * Entradas que não são HH:MM válido são ignoradas (e devolvidas em `invalidos`).
 * @param {string|undefined} valor
 * @param {string[]} padrao
 * @returns {{ horarios: string[], invalidos: string[] }}
 */
function lerHorarios(valor, padrao) {
  if (valor === undefined) return { horarios: [...padrao], invalidos: [] };
  const horarios = [];
  const invalidos = [];
  for (const item of valor.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(item);
    if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) horarios.push(`${dois(m[1])}:${m[2]}`);
    else invalidos.push(item);
  }
  return { horarios, invalidos };
}

/**
 * O que roda no minuto de `d` (função pura): 'ciclo' (hora cheia da janela, ou todo
 * minuto no modo teste) e/ou 'leve' (horário de rodada leve do dia da semana).
 * @param {Date} d
 * @param {{ modoTeste?: boolean, primeiraHora: number, ultimaHora: number, leves: { semana: string[], sabado: string[] } }} cfg
 * @returns {string[]}
 */
function tarefasDoMinuto(d, cfg) {
  const tarefas = [];
  const h = d.getHours();
  if (cfg.modoTeste || (d.getMinutes() === 0 && h >= cfg.primeiraHora && h <= cfg.ultimaHora)) {
    tarefas.push('ciclo');
  }
  const dia = d.getDay();   // 0 = domingo, 6 = sábado
  const leves = dia === 6 ? cfg.leves.sabado : (dia >= 1 && dia <= 5 ? cfg.leves.semana : []);
  if (leves.includes(hhmm(d))) tarefas.push('leve');
  return tarefas;
}

/**
 * Horários vencidos e ainda não marcados (função pura): minutos entre agora − 2 min
 * e agora que têm tarefa e cuja chave não está em `feitos`. Em ordem cronológica.
 * @param {Date} agora
 * @param {Set<string>} feitos
 * @param {object} cfg  ver tarefasDoMinuto
 * @param {number} [toleranciaMs]
 * @returns {Array<{ chave: string, horario: Date, tarefas: string[] }>}
 */
function vencidos(agora, feitos, cfg, toleranciaMs = TOLERANCIA_MS) {
  const out = [];
  const t = new Date(agora.getTime() - toleranciaMs);
  if (t.getSeconds() || t.getMilliseconds()) { t.setSeconds(0, 0); t.setMinutes(t.getMinutes() + 1); }
  for (; t <= agora; t.setMinutes(t.getMinutes() + 1)) {
    const tarefas = tarefasDoMinuto(t, cfg);
    const chave = chaveDoMinuto(t);
    if (tarefas.length && !feitos.has(chave)) out.push({ chave, horario: new Date(t), tarefas });
  }
  return out;
}

/**
 * @param {object}   opts
 * @param {object}   opts.cfg      ver tarefasDoMinuto
 * @param {Function} opts.aoCiclo  (horario: Date) => void
 * @param {Function} opts.aoLeve   (horario: Date) => void
 * @returns {{ verificar: Function, marcarVencidos: Function, iniciar: Function }}
 */
function criarAgendador({ cfg, aoCiclo, aoLeve, intervaloMs = INTERVALO_MS, toleranciaMs = TOLERANCIA_MS }) {
  const feitos = new Set();

  function marcar(lista, agora) {
    for (const v of lista) feitos.add(v.chave);
    // Só as chaves de hoje e de ontem importam (tolerância de 2 min na virada do dia).
    const manter = new Set([0, 1].map((dias) => {
      const d = new Date(agora); d.setDate(d.getDate() - dias);
      return chaveDoMinuto(d).slice(0, 10);
    }));
    for (const chave of feitos) if (!manter.has(chave.slice(0, 10))) feitos.delete(chave);
  }

  /**
   * Dispara o que venceu. Vários vencidos de uma vez (máquina travada, relógio
   * pulou) disparam UMA vez: o ciclo, se algum for de ciclo (ele já começa pelas
   * vendas de hoje), senão a rodada leve mais recente.
   */
  function verificar(agora = new Date()) {
    const lista = vencidos(agora, feitos, cfg, toleranciaMs);
    if (!lista.length) return null;
    marcar(lista, agora);
    const ciclo = lista.filter((v) => v.tarefas.includes('ciclo')).pop();
    if (ciclo) { aoCiclo(ciclo.horario); return { tipo: 'ciclo', horario: ciclo.horario }; }
    const leve = lista[lista.length - 1];
    aoLeve(leve.horario);
    return { tipo: 'leve', horario: leve.horario };
  }

  /** Marca o que já venceu sem disparar — o ciclo do boot (RUN_ON_START) cobre. */
  function marcarVencidos(agora = new Date()) {
    marcar(vencidos(agora, feitos, cfg, toleranciaMs), agora);
  }

  /** Começa a vigiar, com os ticks alinhados ao relógio (:00 e :30 de cada minuto). */
  function iniciar() {
    const ate = intervaloMs - (Date.now() % intervaloMs);
    const primeiro = setTimeout(() => {
      verificar();
      const t = setInterval(() => verificar(), intervaloMs);
      t.unref?.();
    }, ate);
    primeiro.unref?.();
  }

  return { verificar, marcarVencidos, iniciar };
}

module.exports = {
  criarAgendador, tarefasDoMinuto, vencidos, chaveDoMinuto, lerHorarios,
  RODADAS_LEVES_PADRAO, TOLERANCIA_MS
};
