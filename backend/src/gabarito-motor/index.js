// gabarito-motor/index.js
// Orquestrador principal do motor Gabarito.
//
// Fluxo executado a cada ciclo:
//   1. Busca CNPJs ativos via GET /companies
//   2. Cruza com Firebird -> obtem IDEMPRESA de cada CNPJ
//   3. Extrai dados do ERP (faturamento, contas, curva ABC, entradas)
//      - Primeira execução por CNPJ: janela de 3 anos (carga inicial)
//      - Execuções seguintes: janela de 3 meses (início de 3 meses atrás)
//        para capturar novos registros e retroativos recentes
//   4. Envia via POST /sync se houver mudança (hash-based dedup)
// Antes do passo 3, as VENDAS DE HOJE vão primeiro (enviarVendasDeHoje).
//
// Agendador (agendador.js, não o node-cron): ciclo no minuto 0 de cada hora, das
// 08h às 22h, e rodadas leves (só vendas de hoje) depois do fechamento.
// Roda imediatamente se GABARITO_RUN_ON_START=true.
// Ciclo falho (sem conexão com a API / lote não entregue) agenda UMA nova
// tentativa ~15–20 min depois, sem esperar a próxima hora cheia — ver
// proximaTentativa().

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const crypto = require('crypto');
const { logInfo, logWarn, logError } = require('../logger');
const { buscarEmpresasAtivas, enviarSync, RAPIDO_GET, RAPIDO_POST } = require('./sender');
const { criarAgendador, lerHorarios, RODADAS_LEVES_PADRAO } = require('./agendador');
const { mapearCnpjsParaIdEmpresa, extrairFaturamentoMensal, extrairContasPagar, extrairContasReceber, extrairCurvaAbc, extrairCurvaAbcStreaming, extrairEntradas, extrairVendedores, extrairPedidosPorHorario, extrairProjecaoPagamento, extrairOrcamentos, limitarDesdeOrcamentos, extrairFaturamentoMunicipio, inicioDoMes, extrairAuditoriaCodigoBarras, extrairAuditoriaNcm, extrairAuditoriaCustoPreco, extrairAuditoriaSemImpostoVenda } = require('./extractor');
const { checkStateChanged, getLastSyncedAt, updateState, getFullSyncedResources, markResourcesFullSynced, getResyncApplied, markResyncApplied, checkSnapshotChanged, updateSnapshotHash, WINDOWED_RESOURCES } = require('./syncState');
const { runDatabaseMigrations } = require('./migrations');

const CHUNK_SIZE = 5000;

// `sourceVersion` do payload = versão real do código (backend/package.json, que
// chega pela release). O GABARITO_VERSION do .env é preservado no update e ficou
// parado em 1.0.0 na frota — não é mais lido. Ver docs/motor-boas-praticas.md §3.
const SOURCE_VERSION = require('../../package.json').version;

// Fase 1 (entrega íntegra): cada recurso STAGINGÁVEL leva `expectedTotal`+
// `snapshotId` no payload; o Motor faz fail-fast + valida a contagem `persisted`
// devolvida pela API (staging + swap verificado).
// DEFAULT ON: o Motor sempre manda as etiquetas; quem governa a ativação real é
// a allowlist da API (STAGING_SWAP_CNPJS) — CNPJ fora da lista → a API ignora e
// roda o legado (NoOp, sem 400). Escape hatch: GABARITO_EXPECTED_TOTAL=false
// desliga o envio num cliente específico. Ver docs/spec-entrega-integra-fluxo-caixa.md
const SEND_EXPECTED_TOTAL = process.env.GABARITO_EXPECTED_TOTAL !== 'false';

// Recursos que a API materializa via staging+swap (têm tabela em sync_staging.*).
// faturamentoMensal fica DE FORA — a API não faz staging dele e rejeitaria o
// payload com 400 multi_resource_payload; ele segue sempre pelo caminho legado.
const RECURSOS_STAGING = new Set([
  'contasPagar', 'contasReceber', 'curvaAbc', 'entradas', 'vendedores', 'pedidosHorario',
  'projecaoPagamento', 'orcamentos', 'faturamentoMunicipio',
  'auditoriaCodigoBarras', 'auditoriaNcm', 'auditoriaCustoPreco', 'auditoriaSemImpostoVenda'
]);

// Auditoria de cadastro de produtos: snapshots sem janela, ligados por CNPJ pelo
// toggle `auditoriaProdutosEnabled` (GET /companies). Cada recurso é extraído,
// deduplicado (hash próprio) e enviado isolado do ciclo principal — ver
// sincronizarAuditoriaProdutos().
const EXTRATORES_AUDITORIA = [
  ['auditoriaCodigoBarras',     extrairAuditoriaCodigoBarras],
  ['auditoriaNcm',              extrairAuditoriaNcm],
  ['auditoriaCustoPreco',       extrairAuditoriaCustoPreco],
  ['auditoriaSemImpostoVenda',  extrairAuditoriaSemImpostoVenda]
];

// Vendas de hoje: os recursos do dia, só com a janela de hoje (`desde` = hoje). Vão
// no começo de todo ciclo da hora cheia e nas rodadas leves depois do fechamento:
// o servidor de algumas lojas desliga logo depois (Acre Rio ~18:05, no meio do ciclo
// das 18:00; VILAR às 18:20) e as últimas vendas do dia só chegavam na manhã
// seguinte, depois do resumo das 07:00. Ver enviarVendasDeHoje().
// vendedores/pedidosHorario devolvem [] na falha de leitura (o extrator só loga):
// cai em "sem venda" — não envia nem carimba, que é o certo para falha também.
const EXTRATORES_HOJE = [
  ['vendedores',     async (id, dia) => ({ rows: await extrairVendedores(id, dia), completo: true })],
  ['pedidosHorario', async (id, dia) => ({ rows: await extrairPedidosPorHorario(id, dia), completo: true })],
  ['curvaAbc',       (id, dia) => extrairCurvaAbc(id, dia, { silencioso: true })],
  ['orcamentos',     (id, dia) => extrairOrcamentos(id, dia)]   // só com orcamentosEnabled
];

// Recursos com janela que só existem com o toggle da API ligado para o CNPJ
// (`orcamentosEnabled` / `faturamentoMunicipioEnabled` no GET /companies).
const RECURSOS_COM_TOGGLE = ['orcamentos', 'faturamentoMunicipio'];

/**
 * Recursos com janela ATIVOS para um CNPJ. Recurso de RECURSOS_COM_TOGGLE com o
 * toggle desligado não pode contar como "carga histórica pendente" (forçaria
 * reenvio de tudo todo ciclo) nem ser carimbado como carregado (o CNPJ perderia
 * o backfill quando o toggle ligasse).
 * @param {Set<string>} ligados  recursos de RECURSOS_COM_TOGGLE ligados no CNPJ
 * @returns {string[]}
 */
function recursosComJanela(ligados = new Set()) {
  return WINDOWED_RESOURCES.filter(r => !RECURSOS_COM_TOGGLE.includes(r) || ligados.has(r));
}

// Janela do cron de produção ('0 8-22 * * *').
const CRON_PRIMEIRA_HORA = 8;
const CRON_ULTIMA_HORA   = 22;

// Nova tentativa depois de um ciclo FALHO. Sem ela, a próxima chance era sempre
// a próxima hora cheia: em 03/12 (Constroi Bem) a internet voltou às 17:09 e caiu
// de novo antes das 18:00 — o ciclo das 17h já tinha desistido e o das 18h não
// achou conexão. A tentativa só repete o ciclo normal (o hash decide o que vai).
// Segue de madrugada (o resumo do dia anterior sai às 07:00; em 04/12 a internet
// da Constroi Bem voltou à 00:25) e para às 07:50, quando o ciclo das 08h assume.
// Default no código; escape hatch: GABARITO_RETENTATIVA_MIN=0 desliga.
const RETENTATIVA_MIN            = parseInt(process.env.GABARITO_RETENTATIVA_MIN || '15', 10);
const RETENTATIVA_JITTER_MIN     = 5;   // sorteio 0–5 min: espalha a volta da frota
const RETENTATIVA_FOLGA_CRON_MIN = 10;  // hora cheia a menos disso do sorteio → o cron cobre

const MOTIVO_SEM_API    = 'sem conexão com a API';
const MOTIVO_ENVIO_LOTE = 'falha no envio de lotes';

let isMotorRunning = false;
let rodadaLeveEmAndamento = null;  // Promise da rodada leve em curso — o ciclo cheio espera por ela
let timerRetentativa = null;  // no máximo UMA nova tentativa pendente
let falhaPendente    = null;  // { motivo, desde, ciclos } — cadeia de ciclos falhos ainda não recuperada

/**
 * Envia UM recurso (ex.: contasPagar) como seu próprio stream de lotes, com
 * chunkInfo honesto: { atual, total } onde `total` é o nº de lotes DESSE recurso.
 *
 * Cada recurso vai num POST isolado (só o seu campo no registro). A guarda
 * `chunkInfo.atual === 1` da API apaga o snapshot apenas daquela tabela e os
 * lotes seguintes fazem append — então todo recurso fecha em `atual === total`,
 * independente de qual tabela é a maior do CNPJ.
 *
 * Isso substitui o antigo chunkInfo global (derivado do max entre as tabelas),
 * que era desonesto para qualquer tabela menor que a maior: o stream dela
 * terminava em ex. 8/79 e nunca sinalizava conclusão, truncando o snapshot.
 *
 * Recursos vazios são pulados (mantém o comportamento anterior, que omitia o
 * campo quando não havia linhas) — a menos que `opts.enviarVazio` esteja ligado,
 * caso em que o vazio vira um snapshot explícito (`expectedTotal: 0`) que esvazia
 * a tabela viva na API. Ver o comentário no corpo da função.
 *
 * Fase 1 (SEND_EXPECTED_TOTAL=true): gera um `snapshotId` (uuid v4) único por
 * entrega de (cnpj, recurso) e o repete em todos os lotes; inclui `expectedTotal`
 * (congelado no início — não muda no meio do stream); envia em ordem estrita
 * (lote N+1 só após 200 em N); faz fail-fast ao primeiro lote que falhar; e, no
 * último lote, valida a contagem `persisted` devolvida pela API. Cada POST carrega
 * exatamente UM recurso × UM cnpj (constraint do contrato de staging). Com a flag
 * off, comportamento legado intacto.
 *
 * @param {string}  cnpj
 * @param {object}  baseMeta  metadados comuns (dataReferencia, sourceVersion, syncMode, desde?)
 * @param {string}  nomeCampo nome do campo no registro (ex.: 'contasPagar')
 * @param {Array}   registros array completo do recurso
 * @param {Function} sendFn   injeção do enviador (default: enviarSync) — facilita teste
 * @param {object}  opts      { enviarVazio } — ver acima
 * @returns {Promise<boolean>} true se todos os lotes do recurso enviaram OK
 */
async function enviarRecurso(cnpj, baseMeta, nomeCampo, registros, sendFn = enviarSync, opts = {}) {
  const lista = registros || [];

  // Recurso vazio: por padrão o campo é omitido (a API não apaga nada) — é o
  // comportamento histórico e o que protege contra uma extração que falhou e
  // devolveu [] . Com `enviarVazio`, manda 1 lote com expectedTotal 0 e array
  // vazio: o staging fica vazio, 0 === 0 bate e o swap ESVAZIA a tabela viva.
  // Só quem sabe que a extração deu certo pode ligar isso.
  const enviarVazio = opts.enviarVazio === true;
  if (lista.length === 0 && !enviarVazio) return true;

  // Sanity check: alerta de colisão de srcKey no lote antes do envio
  if (lista.length > 0 && lista[0].srcKey != null) {
    const chavesUnicas = new Set(lista.map(r => r.srcKey));
    if (chavesUnicas.size !== lista.length) {
      logWarn(`[Gabarito] [${cnpj}] Atenção: ${lista.length} linhas de ${nomeCampo} contêm apenas ${chavesUnicas.size} chaves srcKey únicas (colisão de chave no lote!). Verifique a composição da chave.`);
    }
  }

  const usaStaging = SEND_EXPECTED_TOTAL && RECURSOS_STAGING.has(nomeCampo);
  const expectedTotal = lista.length;            // congelado para toda a entrega
  const total = Math.max(1, Math.ceil(expectedTotal / CHUNK_SIZE));
  const snapshotId = usaStaging ? crypto.randomUUID() : null;
  let ok = true;

  for (let i = 0; i < total; i++) {
    const chunk = lista.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);

    if (total > 1) {
      logInfo(`[Gabarito] [${cnpj}] Enviando ${nomeCampo} lote ${i + 1}/${total}...`);
    }

    const payload = {
      ...baseMeta,
      chunkInfo: { atual: i + 1, total },
      registros: [{ cnpj, [nomeCampo]: chunk }]
    };
    if (usaStaging) {
      payload.expectedTotal = expectedTotal;
      payload.snapshotId    = snapshotId;
    }

    const resp = await sendFn(payload);

    if (!resp.ok) {
      ok = false;
      if (usaStaging) {
        // Fail-fast: não adianta empurrar mais lotes para um stream que não vai
        // dar swap. Aborta o recurso; o hash não será salvo e tudo é reenviado
        // (com um snapshotId novo no próximo ciclo, resetando o staging na API).
        logWarn(`[Gabarito] [${cnpj}] ${nomeCampo}: lote ${i + 1}/${total} falhou — abortando recurso (snapshot ${snapshotId}).`);
        return false;
      }
      continue; // legado: segue tentando os demais lotes
    }

    // Verificação de integridade fim-a-fim: no último lote a API devolve quanto
    // gravou de fato após o swap. Divergência = recurso truncou → não salva hash.
    if (usaStaging && i + 1 === total) {
      const p = resp.persisted?.[nomeCampo];
      if (p?.total != null && p.total !== expectedTotal) {
        logError(`[Gabarito] [${cnpj}] ${nomeCampo}: API gravou ${p.total}, esperado ${expectedTotal} — recurso truncado (snapshot ${snapshotId}).`);
        return false;
      }
      if (p) {
        const delta = (p.previousTotal != null) ? ` (antes: ${p.previousTotal})` : '';
        logInfo(`[Gabarito] [${cnpj}] ${nomeCampo}: ${p.total} linhas confirmadas pela API${delta}.`);
      }
    }
  }

  return ok;
}

/**
 * Auditoria de cadastro de produtos de UM CNPJ: 4 snapshots independentes.
 *
 * Cada recurso: extrai → compara o hash próprio (sync_state.json, snapshotHashes) →
 * envia o snapshot completo → só então carimba o hash. Snapshot vazio (extração OK e
 * nenhum problema) É enviado (`expectedTotal: 0`): é assim que a API esvazia o que o
 * cliente já corrigiu no ERP. Extração FALHA omite o campo (a API preserva o que
 * tinha) e não carimba nada.
 *
 * O catálogo não tem IDEMPRESA: o mesmo catálogo vai para todo CNPJ ligado do banco.
 *
 * @param {string}  cnpj
 * @param {string}  dataReferencia
 * @param {object}  opts  { forcar: ignora o hash (resyncToken), sendFn, extratores } — os dois últimos p/ teste
 * @returns {Promise<{enviados: string[], inalterados: string[], falhas: string[]}>}
 */
async function sincronizarAuditoriaProdutos(cnpj, dataReferencia, opts = {}) {
  const { forcar = false, sendFn = enviarSync, extratores = EXTRATORES_AUDITORIA } = opts;
  const baseMeta = {
    dataReferencia,
    sourceVersion: SOURCE_VERSION,
    syncMode: 'full'
  };
  const resultado = { enviados: [], inalterados: [], falhas: [] };

  for (const [campo, extrair] of extratores) {
    logInfo(`[Gabarito] [${cnpj}] Extraindo ${campo}...`);
    const { rows, completo } = await extrair();
    if (!completo) {
      logWarn(`[Gabarito] [${cnpj}] ${campo}: extração falhou — campo OMITIDO no envio (a API preserva o dado anterior). Os demais recursos seguem normalmente.`);
      resultado.falhas.push(campo);
      continue;
    }

    const { changed, hash } = checkSnapshotChanged(cnpj, campo, rows);
    if (!changed && !forcar) {
      logInfo(`[Gabarito] [${cnpj}] ${campo}: inalterado (${rows.length} linhas). Pulando envio (hash: ${hash}).`);
      resultado.inalterados.push(campo);
      continue;
    }

    logInfo(`[Gabarito] [${cnpj}] ${campo}: ${rows.length} linha(s) com problema para enviar.`);
    const ok = await enviarRecurso(cnpj, baseMeta, campo, rows, sendFn, { enviarVazio: true });
    if (ok) {
      updateSnapshotHash(cnpj, campo, hash);
      resultado.enviados.push(campo);
    } else {
      resultado.falhas.push(campo);
    }
  }
  return resultado;
}

/**
 * Vendas de hoje de UM CNPJ: cada recurso de EXTRATORES_HOJE com `desde` = hoje.
 *
 * - `syncMode: 'incremental'` + `desde` SEMPRE juntos: a API apaga e regrava só as
 *   linhas com data >= desde. Sem o incremental, o staging de vendedores e
 *   pedidosHorario apaga o CNPJ inteiro (liveDeleteScope na API) — por isso o meta
 *   é montado aqui dentro, nunca recebido de fora.
 * - Hash próprio por CNPJ e recurso (`hoje:<recurso>` em snapshotHashes) com o dia
 *   dentro do hash: virou o dia, envia de novo mesmo com as mesmas linhas, e a chave
 *   não cresce dia após dia. Carimba só com o envio OK; sem mudança, não manda.
 * - Lista vazia (nenhuma venda ainda) ou extração falha: não envia, não carimba.
 * - Não toca no estado do ciclo cheio (hash, lastSyncedAt, carga histórica).
 *
 * @param {string}  cnpj
 * @param {number}  idEmpresa
 * @param {boolean} orcamentosOn  toggle `orcamentosEnabled` do CNPJ
 * @param {object}  opts  { hoje, sendFn, extratores } — p/ teste
 * @returns {Promise<{enviados: string[], inalterados: string[], semVenda: string[], falhas: string[]}>}
 */
async function enviarVendasDeHoje(cnpj, idEmpresa, orcamentosOn, opts = {}) {
  const {
    hoje = hojeFormatado(),
    sendFn = (payload) => enviarSync(payload, RAPIDO_POST),
    extratores = EXTRATORES_HOJE
  } = opts;
  const meta = { dataReferencia: hoje, sourceVersion: SOURCE_VERSION, syncMode: 'incremental', desde: hoje };
  const resultado = { enviados: [], inalterados: [], semVenda: [], falhas: [] };

  for (const [campo, extrair] of extratores) {
    if (campo === 'orcamentos' && !orcamentosOn) continue;

    let rows = [];
    let completo = false;
    try {
      ({ rows, completo } = await extrair(idEmpresa, hoje));
    } catch (err) {
      logError(`[Gabarito] [${cnpj}] Vendas de hoje: erro ao extrair ${campo}:`, err);
    }
    if (!completo) { resultado.falhas.push(campo); continue; }
    if (!rows.length) { resultado.semVenda.push(campo); continue; }

    const chave = `hoje:${campo}`;
    const { changed, hash } = checkSnapshotChanged(cnpj, chave, { dia: hoje, rows });
    if (!changed) { resultado.inalterados.push(campo); continue; }

    if (await enviarRecurso(cnpj, meta, campo, rows, sendFn)) {
      updateSnapshotHash(cnpj, chave, hash);
      resultado.enviados.push(campo);
    } else {
      resultado.falhas.push(campo);
    }
  }
  return resultado;
}

/**
 * Vendas de hoje de todos os CNPJs, com UMA linha de log no fim — sem uma linha por
 * recurso quando nada mudou. Ex.: "Rodada leve 18:10 — 2 CNPJ: enviados vendedores,
 * pedidosHorario (12345678000190); inalterados 5; 1,4 s."
 * @param {Record<string, number>} mapaCnpjId
 * @param {Set<string>} orcamentosOnPara
 * @param {string} rotulo
 * @param {number} [inicio]  Date.now() do começo (o da rodada leve inclui o GET)
 */
async function passoVendasDeHoje(mapaCnpjId, orcamentosOnPara, rotulo, inicio = Date.now()) {
  const enviados = [];
  const falhas = [];
  let inalterados = 0;
  let semVenda = 0;
  for (const [cnpj, idEmpresa] of Object.entries(mapaCnpjId)) {
    const r = await enviarVendasDeHoje(cnpj, idEmpresa, orcamentosOnPara.has(cnpj));
    if (r.enviados.length) enviados.push(`${r.enviados.join(', ')} (${cnpj})`);
    if (r.falhas.length) falhas.push(`${r.falhas.join(', ')} (${cnpj})`);
    inalterados += r.inalterados.length;
    semVenda += r.semVenda.length;
  }
  const partes = [enviados.length ? `enviados ${enviados.join(' / ')}` : 'nada mudou', `inalterados ${inalterados}`];
  if (semVenda) partes.push(`sem venda ${semVenda}`);
  if (falhas.length) partes.push(`falhas ${falhas.join(' / ')}`);
  const segundos = ((Date.now() - inicio) / 1000).toFixed(1).replace('.', ',');
  (falhas.length ? logWarn : logInfo)(`[Gabarito] ${rotulo} — ${Object.keys(mapaCnpjId).length} CNPJ: ${partes.join('; ')}; ${segundos} s.`);
}

/**
 * Rodada leve depois do fechamento: só o GET /companies (que também é o sinal de vida
 * do Motor) e as vendas de hoje de todos os CNPJs. Uma tentativa, timeouts curtos;
 * falhou, a próxima rodada (5 min depois) tenta de novo — não agenda nova tentativa.
 * Ciclo cheio ou outra rodada em andamento → pula a vez.
 * @param {string} horario  'HH:MM' do agendador (rótulo do log)
 */
async function rodadaLeve(horario) {
  if (isMotorRunning || rodadaLeveEmAndamento) {
    logInfo(`[Gabarito] Rodada leve ${horario} pulada — ${isMotorRunning ? 'ciclo cheio' : 'outra rodada leve'} em andamento.`);
    return;
  }
  rodadaLeveEmAndamento = executarRodadaLeve(horario);
  try {
    await rodadaLeveEmAndamento;
  } finally {
    rodadaLeveEmAndamento = null;
  }
}

async function executarRodadaLeve(horario) {
  const inicio = Date.now();
  const rotulo = `Rodada leve ${horario}`;
  try {
    const empresas = await buscarEmpresasAtivas(RAPIDO_GET);
    if (empresas === null) {
      logWarn(`[Gabarito] ${rotulo} — sem conexão com a API; fica para a próxima.`);
      return;
    }
    if (!empresas.length) {
      logInfo(`[Gabarito] ${rotulo} — nenhum CNPJ ativo.`);
      return;
    }
    const mapaCnpjId = await mapearCnpjsParaIdEmpresa(empresas.map(e => e.cnpj), { silencioso: true });
    const orcamentosOnPara = new Set(empresas.filter(e => e.orcamentosEnabled).map(e => e.cnpj));
    await passoVendasDeHoje(mapaCnpjId, orcamentosOnPara, rotulo, inicio);
  } catch (err) {
    logError(`[Gabarito] ${rotulo} — erro inesperado:`, err);
  }
}

async function runMotor() {
  if (isMotorRunning) {
    logWarn('[Gabarito] Ciclo anterior ainda em andamento. Ignorando este disparo.');
    return;
  }
  isMotorRunning = true;
  // Todo ciclo que começa (cron, boot ou a própria tentativa) substitui a
  // tentativa pendente: ele mesmo decide no fim se precisa de outra.
  cancelarRetentativa();
  // O ciclo cheio nunca é pulado por causa de uma rodada leve: espera ela acabar
  // (é curta — uma tentativa, timeouts de 15/30 s) e segue na mesma hora.
  if (rodadaLeveEmAndamento) {
    logInfo('[Gabarito] Ciclo da hora cheia aguardando a rodada leve em andamento terminar...');
    await rodadaLeveEmAndamento.catch(() => {});
  }

  const inicio = Date.now();
  const dataReferencia = hojeFormatado();
  const anoCorrente    = new Date().getFullYear();
  const projecaoDesde  = primeiroDiaDoMes();  // borda real da janela de projecaoPagamento

  logInfo(`[Gabarito] Iniciando ciclo — data: ${dataReferencia}, ano: ${anoCorrente}`);

  let processados = 0;
  let ignorados   = 0;
  let semDados    = 0;
  let motivoFalha    = null;   // ciclo falho → nova tentativa (ver encerrarCiclo)
  let erroInesperado = false;

  try {
    const empresasAtivas   = await buscarEmpresasAtivas();
    // null = sem conexão (rede, timeout, 5xx); [] = API respondeu sem CNPJ ativo
    // ou recusou com 4xx — resposta final, sem nova tentativa (ver sender).
    if (empresasAtivas === null) {
      motivoFalha = MOTIVO_SEM_API;
      logWarn('[Gabarito] Sem conexão com a API (GET /companies falhou). Ciclo encerrado sem envio.');
      return;
    }
    const cnpjsAtivos      = empresasAtivas.map(e => e.cnpj);
    const orcamentosOnPara = new Set(empresasAtivas.filter(e => e.orcamentosEnabled).map(e => e.cnpj));
    const municipioOnPara  = new Set(empresasAtivas.filter(e => e.faturamentoMunicipioEnabled).map(e => e.cnpj));
    const auditoriaOnPara  = new Set(empresasAtivas.filter(e => e.auditoriaProdutosEnabled).map(e => e.cnpj));
    const resyncTokenPara  = new Map(empresasAtivas.filter(e => e.resyncToken).map(e => [e.cnpj, e.resyncToken]));
    // CNPJs com reenvio pedido pela API NESTE ciclo. O loop principal carimba o token
    // como cumprido antes da auditoria rodar, então a decisão é capturada antes.
    const resyncForcado    = new Set();

    if (!cnpjsAtivos.length) {
      logWarn('[Gabarito] Nenhum CNPJ ativo retornado pela API. Ciclo encerrado.');
      return;
    }

    const mapaCnpjId = await mapearCnpjsParaIdEmpresa(cnpjsAtivos);
    ignorados = cnpjsAtivos.length - Object.keys(mapaCnpjId).length;

    // Vendas de hoje primeiro: se o servidor desligar no meio do ciclo (Acre Rio
    // ~18:05), o dia já chegou. Isolado: falha aqui não mexe no ciclo cheio, que
    // manda tudo de novo logo abaixo com os retries de sempre.
    try {
      await passoVendasDeHoje(mapaCnpjId, orcamentosOnPara, 'Vendas de hoje (início do ciclo)');
    } catch (err) {
      logError('[Gabarito] Vendas de hoje (início do ciclo) — erro inesperado:', err);
    }

    for (const [cnpj, idEmpresa] of Object.entries(mapaCnpjId)) {
      const lastSyncedAt      = getLastSyncedAt(cnpj);
      const isIncrementalSync = lastSyncedAt !== null;
      const desde             = computarDesde(lastSyncedAt);
      const modoSync          = isIncrementalSync ? 'incremental' : 'full';
      const orcamentosOn      = orcamentosOnPara.has(cnpj);
      const municipioOn       = municipioOnPara.has(cnpj);
      const janelaAtiva       = recursosComJanela(new Set([
        ...(orcamentosOn ? ['orcamentos'] : []),
        ...(municipioOn ? ['faturamentoMunicipio'] : [])
      ]));
      const resyncToken       = resyncTokenPara.get(cnpj) ?? null;
      const resyncPendente    = precisaResync(resyncToken, getResyncApplied(cnpj));
      if (resyncPendente) resyncForcado.add(cnpj);

      logInfo(`[Gabarito] Processando CNPJ ${cnpj} (IDEMPRESA=${idEmpresa}) — modo: ${modoSync}, desde: ${desde}`);

      // ── FULL SYNC: streaming por ano (memória limitada) ──────────────────────
      if (!isIncrementalSync) {
        const r = await runFullSync(cnpj, idEmpresa, desde, dataReferencia, anoCorrente, orcamentosOn, municipioOn);
        if (r.todosSucesso && r.completo) {
          // Hash sentinela: marca lastSyncedAt para os próximos ciclos serem
          // incrementais. O 1º incremental sempre reenviará (hash de 2 meses
          // difere do sentinela) e gravará o hash incremental real.
          updateState(cnpj, `full-${hojeFormatado()}`);
          // O full sync carregou os 3 anos de todos os recursos com janela —
          // carimba o watermark para o incremental não os recarregar.
          // Recursos com toggle só entram no carimbo se foram de fato enviados
          // (toggle ligado E extração OK) — senão o backfill fica pendente p/ o incremental.
          markResourcesFullSynced(cnpj, janelaAtiva.filter(rec =>
            (rec !== 'orcamentos' || r.orcamentosEnviado) &&
            (rec !== 'faturamentoMunicipio' || r.faturamentoMunicipioEnviado)));
          // A carga completa já cobre qualquer reenvio pedido pela API.
          if (resyncPendente) markResyncApplied(cnpj, resyncToken);
          logInfo(`[Gabarito] CNPJ ${cnpj}: full sync concluído — hash salvo.`);
          processados++;
        } else {
          const motivo = !r.todosSucesso ? MOTIVO_ENVIO_LOTE : 'erro na extração da Curva ABC (algum ano falhou)';
          if (!r.todosSucesso) motivoFalha = MOTIVO_ENVIO_LOTE;
          logWarn(`[Gabarito] CNPJ ${cnpj}: hash NÃO salvo (${motivo}). Próximo ciclo reenviará tudo.`);
        }
        continue;
      }

      // ── INCREMENTAL: janela de 3 meses (cabe em memória) ─────────────────────
      // Watermark por recurso: recurso com janela ainda sem carga histórica é
      // extraído com a janela completa (3 anos) UMA vez; depois cai no incremental
      // de 3 meses. Torna a adição de relatórios novos auto-corretiva.
      const backfilled     = new Set(getFullSyncedResources(cnpj));
      const pendentes      = janelaAtiva.filter(r => !backfilled.has(r));
      const desdeHistorico = computarDesde(null); // 3 anos — carga histórica única
      const desdeDe = (recurso) =>
        (WINDOWED_RESOURCES.includes(recurso) && !backfilled.has(recurso)) ? desdeHistorico : desde;
      if (pendentes.length) {
        logInfo(`[Gabarito] [${cnpj}] Recursos sem histórico → carga única (desde ${desdeHistorico}): ${pendentes.join(', ')}`);
      }

      logInfo(`[Gabarito] [${cnpj}] Extraindo faturamento mensal...`);
      const faturamentoMensal  = await extrairFaturamentoMensal(idEmpresa, anoCorrente);
      logInfo(`[Gabarito] [${cnpj}] Extraindo contas a pagar...`);
      const contasPagarTotal   = await extrairContasPagar(idEmpresa);
      logInfo(`[Gabarito] [${cnpj}] Extraindo contas a receber...`);
      const contasReceberTotal = await extrairContasReceber(idEmpresa);
      logInfo(`[Gabarito] [${cnpj}] Extraindo curva ABC (desde ${desdeDe('curvaAbc')})...`);
      const { rows: curvaAbcTotal, completo: curvaAbcCompleta } = await extrairCurvaAbc(idEmpresa, desdeDe('curvaAbc'));
      logInfo(`[Gabarito] [${cnpj}] Extraindo entradas de estoque (desde ${desdeDe('entradas')})...`);
      const entradasTotal      = await extrairEntradas(idEmpresa, desdeDe('entradas'));
      logInfo(`[Gabarito] [${cnpj}] Extraindo desempenho de vendedores (desde ${desdeDe('vendedores')})...`);
      const vendedoresTotal    = await extrairVendedores(idEmpresa, desdeDe('vendedores'));
      logInfo(`[Gabarito] [${cnpj}] Extraindo pedidos por horário (desde ${desdeDe('pedidosHorario')})...`);
      const pedidosHorarioTotal = await extrairPedidosPorHorario(idEmpresa, desdeDe('pedidosHorario'));
      logInfo(`[Gabarito] [${cnpj}] Extraindo projeção de pagamento (janela ${projecaoDesde} + 3 meses)...`);
      const { rows: projecaoPagamentoTotal, completo: projecaoCompleta } = await extrairProjecaoPagamento(idEmpresa);
      // Orçamentos: só com o toggle da API ligado para este CNPJ (canário
      // server-side). Desligado = nem extrai; o recurso não existe no ciclo.
      let orcamentosTotal = [];
      let orcamentosCompleto = false;
      // Histórico de orçamentos tem teto próprio (12 meses) — ver extractor.
      const desdeOrcamentos = limitarDesdeOrcamentos(desdeDe('orcamentos'));
      if (orcamentosOn) {
        logInfo(`[Gabarito] [${cnpj}] Extraindo orçamentos (desde ${desdeOrcamentos})...`);
        ({ rows: orcamentosTotal, completo: orcamentosCompleto } = await extrairOrcamentos(idEmpresa, desdeOrcamentos));
      }
      // Faturamento por município: mesmo esquema de toggle. Recurso mensal — a
      // janela começa no 1º dia do mês para não mandar o mês de borda pela metade.
      let municipioTotal = [];
      let municipioCompleto = false;
      const desdeMunicipio = inicioDoMes(desdeDe('faturamentoMunicipio'));
      if (municipioOn) {
        logInfo(`[Gabarito] [${cnpj}] Extraindo faturamento por município (desde ${desdeMunicipio})...`);
        ({ rows: municipioTotal, completo: municipioCompleto } = await extrairFaturamentoMunicipio(idEmpresa, desdeMunicipio));
      }
      logInfo(`[Gabarito] [${cnpj}] Extração concluída: fat=${faturamentoMensal.length}, pagar=${contasPagarTotal.length}, receber=${contasReceberTotal.length}, curvaAbc=${curvaAbcTotal.length}, entradas=${entradasTotal.length}, vendedores=${vendedoresTotal.length}, pedidosHorario=${pedidosHorarioTotal.length}, projecaoPagamento=${projecaoPagamentoTotal.length}${orcamentosOn ? `, orcamentos=${orcamentosTotal.length}` : ''}${municipioOn ? `, faturamentoMunicipio=${municipioTotal.length}` : ''}`);

      const temDados = faturamentoMensal.length > 0 || contasPagarTotal.length > 0
        || contasReceberTotal.length > 0 || curvaAbcTotal.length > 0 || entradasTotal.length > 0
        || vendedoresTotal.length > 0 || pedidosHorarioTotal.length > 0
        || projecaoPagamentoTotal.length > 0 || orcamentosTotal.length > 0 || municipioTotal.length > 0;

      if (!temDados) {
        logWarn(`[Gabarito] CNPJ ${cnpj} (IDEMPRESA=${idEmpresa}) sem dados em ${anoCorrente}.`);
        semDados++;
        await enviarSync({
          dataReferencia,
          sourceVersion: SOURCE_VERSION,
          syncMode: modoSync,
          desde,
          chunkInfo: { atual: 1, total: 1 },
          registros: [{ cnpj, faturamentoMensal: [], contasPagar: [], contasReceber: [], curvaAbc: [], entradas: [], vendedores: [], pedidosHorario: [] }]
        });
        // Mês sem títulos a pagar: manda o snapshot vazio explícito para a tela
        // distinguir "não tem conta a pagar" de "a ingestão parou". Vai fora do
        // payload legado acima porque precisa ser 1 recurso × 1 CNPJ por POST.
        await enviarRecurso(
          cnpj,
          metaProjecaoPagamento({ dataReferencia, sourceVersion: SOURCE_VERSION }, projecaoDesde),
          'projecaoPagamento', [], enviarSync, { enviarVazio: projecaoCompleta }
        );
        // Sem histórico a carregar (janela de 3 anos veio vazia) — marca os
        // pendentes para não reconsultar 3 anos todo ciclo neste CNPJ.
        // Recurso com toggle e extração FALHA não veio "vazio": continua pendente.
        const vazios = pendentes.filter(r =>
          (r !== 'orcamentos' || orcamentosCompleto) && (r !== 'faturamentoMunicipio' || municipioCompleto));
        if (vazios.length) markResourcesFullSynced(cnpj, vazios);
        processados++;
        continue;
      }

      const dadosCompletos = { faturamentoMensal, contasPagar: contasPagarTotal, contasReceber: contasReceberTotal, curvaAbc: curvaAbcTotal, entradas: entradasTotal, vendedores: vendedoresTotal, pedidosHorario: pedidosHorarioTotal };
      // Recurso com extração FALHA fica fora do hash. Incluí-lo como [] faria o
      // hash oscilar contra um dado que nem chegou a ser enviado; deixá-lo de
      // fora mantém o hash estável enquanto o problema durar (o CNPJ para de
      // reenviar os outros recursos de hora em hora) e, no ciclo em que a
      // extração voltar, a chave reaparece com as linhas → hash muda → reenvia.
      if (projecaoCompleta) dadosCompletos.projecaoPagamento = projecaoPagamentoTotal;
      if (orcamentosCompleto) dadosCompletos.orcamentos = orcamentosTotal;
      if (municipioCompleto) dadosCompletos.faturamentoMunicipio = municipioTotal;
      // Recurso com toggle pendente de carga mas com extração falha não força
      // envio: o resto seria reenviado de hora em hora por causa dele (mesmo
      // motivo da projeção). Volta a forçar no ciclo em que a extração passar.
      const pendentesEnvio = pendentes.filter(r =>
        (r !== 'orcamentos' || orcamentosCompleto) && (r !== 'faturamentoMunicipio' || municipioCompleto));
      const { changed, hash } = checkStateChanged(cnpj, dadosCompletos);

      // Backfill pendente força o envio mesmo com hash inalterado: a carga
      // histórica precisa chegar à API ainda que os últimos 3 meses não tenham
      // mudado desde o último ciclo.
      // Reenvio pedido pela API (resyncToken novo) também força: corrige entregas
      // cujo hash foi salvo sem a API ter gravado. Usa a janela normal (3 meses).
      if (resyncPendente) {
        logInfo(`[Gabarito] [${cnpj}] Reenvio completo pedido pela API (resyncToken ${resyncToken}) — ignorando hash, desde ${desde}.`);
      }
      if (!changed && pendentesEnvio.length === 0 && !resyncPendente) {
        logInfo(`[Gabarito] CNPJ ${cnpj}: Dados inalterados. Pulando envio (hash: ${hash}).`);
        processados++;
        continue;
      }

      logInfo(`[Gabarito] CNPJ ${cnpj}: faturamento=${faturamentoMensal.length}, ctaPagar=${contasPagarTotal.length}, ctaReceber=${contasReceberTotal.length}, curvaAbc=${curvaAbcTotal.length}, entradas=${entradasTotal.length}, vendedores=${vendedoresTotal.length}, pedidosHorario=${pedidosHorarioTotal.length}, projecaoPagamento=${projecaoPagamentoTotal.length}`);

      // Cada recurso é enviado como seu próprio stream de lotes (chunkInfo
      // honesto por tabela). Ver enviarRecurso() — substitui o antigo chunkInfo
      // global que truncava qualquer tabela que não fosse a maior do CNPJ.
      // O `desde` é POR RECURSO: a API deleta apenas a janela informada no swap,
      // então recurso em carga histórica leva `desde` de 3 anos.
      const baseMeta = {
        dataReferencia,
        sourceVersion: SOURCE_VERSION,
        syncMode: modoSync
      };

      const recursos = [
        ['faturamentoMensal', faturamentoMensal],
        ['contasPagar',       contasPagarTotal],
        ['contasReceber',     contasReceberTotal],
        ['curvaAbc',          curvaAbcTotal],
        ['entradas',          entradasTotal],
        ['vendedores',        vendedoresTotal],
        ['pedidosHorario',    pedidosHorarioTotal],
        ['projecaoPagamento', projecaoPagamentoTotal]
      ];
      // Extração falha → campo omitido (a API preserva o que tinha).
      if (orcamentosCompleto) recursos.push(['orcamentos', orcamentosTotal]);
      if (municipioCompleto) recursos.push(['faturamentoMunicipio', municipioTotal]);

      // `desde` que vai no payload = a janela que foi de fato lida (a API apaga
      // exatamente ela no swap).
      const desdeEnvio = (campo) =>
        campo === 'orcamentos' ? desdeOrcamentos
          : campo === 'faturamentoMunicipio' ? desdeMunicipio
            : desdeDe(campo);

      let todosSucesso = true;
      const backfilledAgora = [];
      for (const [campo, lista] of recursos) {
        const ehProjecao  = campo === 'projecaoPagamento';
        const metaRecurso = ehProjecao
          ? metaProjecaoPagamento(baseMeta, projecaoDesde)
          : { ...baseMeta, desde: desdeEnvio(campo) };
        // Projeção vazia com extração OK vira snapshot vazio (esvazia a viva);
        // com extração falha, nada é enviado e o hash não é salvo mais abaixo.
        const opts = ehProjecao ? { enviarVazio: projecaoCompleta } : {};
        const ok = await enviarRecurso(cnpj, metaRecurso, campo, lista, enviarSync, opts);
        if (!ok) { todosSucesso = false; continue; }
        if (pendentes.includes(campo)) backfilledAgora.push(campo);
      }

      // A projeção NÃO entra no gate do hash: ela é um recurso a mais e não pode
      // invalidar o ciclo dos outros seis (uma view ausente fazia o CNPJ reenviar
      // pagar+receber+curva inteiros de hora em hora). Falha dela = campo omitido
      // no payload + este aviso; a API preserva o que já tinha.
      if (!projecaoCompleta) {
        logWarn(`[Gabarito] [${cnpj}] projecaoPagamento: extração falhou — campo OMITIDO no envio (a API preserva o dado anterior). Os demais recursos seguem normalmente.`);
      }
      if (orcamentosOn && !orcamentosCompleto) {
        logWarn(`[Gabarito] [${cnpj}] orcamentos: extração falhou — campo OMITIDO no envio (a API preserva o dado anterior). Os demais recursos seguem normalmente.`);
      }
      if (municipioOn && !municipioCompleto) {
        logWarn(`[Gabarito] [${cnpj}] faturamentoMunicipio: extração falhou — campo OMITIDO no envio (a API preserva o dado anterior). Os demais recursos seguem normalmente.`);
      }

      if (todosSucesso && curvaAbcCompleta) {
        updateState(cnpj, hash);
        if (resyncPendente) {
          markResyncApplied(cnpj, resyncToken);
          logInfo(`[Gabarito] [${cnpj}] Reenvio completo concluído (resyncToken ${resyncToken}).`);
        }
        if (backfilledAgora.length) {
          markResourcesFullSynced(cnpj, backfilledAgora);
          logInfo(`[Gabarito] [${cnpj}] Carga histórica concluída: ${backfilledAgora.join(', ')}.`);
        }
        logInfo(`[Gabarito] CNPJ ${cnpj}: hash salvo — próximo ciclo detectará apenas mudanças.`);
      } else {
        const motivo = !todosSucesso ? MOTIVO_ENVIO_LOTE : 'erro na extração da Curva ABC (algum ano falhou)';
        if (!todosSucesso) motivoFalha = MOTIVO_ENVIO_LOTE;
        logWarn(`[Gabarito] CNPJ ${cnpj}: hash NÃO salvo (${motivo}). Próximo ciclo reenviará tudo.`);
      }

      processados++;
    }

    // Auditoria de cadastro de produtos: depois do ciclo principal e isolada dele —
    // falha aqui nunca reprova nem reenvia os demais recursos.
    for (const cnpj of Object.keys(mapaCnpjId)) {
      if (!auditoriaOnPara.has(cnpj)) continue;
      try {
        await sincronizarAuditoriaProdutos(cnpj, dataReferencia, { forcar: resyncForcado.has(cnpj) });
      } catch (err) {
        logError(`[Gabarito] [${cnpj}] Erro inesperado na auditoria de produtos:`, err);
      }
    }

  } catch (err) {
    erroInesperado = true;
    logError('[Gabarito] Erro inesperado no ciclo do motor:', err);
  } finally {
    isMotorRunning = false;
    // No finally para valer também nas saídas antecipadas (sem conexão / sem CNPJ).
    const duracao = Date.now() - inicio;
    logInfo(`[Gabarito] Sync concluido: processados=${processados}, semDados=${semDados}, ignorados=${ignorados}, duracao=${duracao}ms`);
    encerrarCiclo(motivoFalha, erroInesperado);
  }
}

// ── Full Sync (streaming) ──────────────────────────────────────────────────────

/**
 * Carga inicial de um CNPJ sem estourar memória.
 *
 * Estratégia (usa apenas contratos já comprovados em produção):
 *   1. Dados base (faturamento, contas a pagar/receber, entradas) — volume
 *      limitado — enviados como uma operação `full` em lotes.
 *   2. Curva ABC enviada ano a ano: cada ano é uma operação `incremental`
 *      com `desde` = início daquele ano. Como os anos vão em ordem crescente
 *      e não se sobrepõem, cada ano apaga apenas o seu período e preserva os
 *      anteriores. O primeiro ano remove qualquer dado parcial antigo.
 *      Apenas um ano fica em memória por vez.
 *
 * @returns {Promise<{todosSucesso: boolean, completo: boolean, orcamentosEnviado: boolean, faturamentoMunicipioEnviado: boolean}>}
 */
async function runFullSync(cnpj, idEmpresa, desde, dataReferencia, anoCorrente, orcamentosOn = false, municipioOn = false) {
  const sourceVersion = SOURCE_VERSION;
  let todosSucesso = true;
  let completo     = true;

  // 1) Dados base (cabem em memória)
  logInfo(`[Gabarito] [${cnpj}] (full) Extraindo dados base...`);
  const faturamentoMensal  = await extrairFaturamentoMensal(idEmpresa, anoCorrente);
  let   contasPagarTotal   = await extrairContasPagar(idEmpresa);
  let   contasReceberTotal = await extrairContasReceber(idEmpresa);
  let   entradasTotal      = await extrairEntradas(idEmpresa, desde);
  let   vendedoresTotal    = await extrairVendedores(idEmpresa, desde);
  let   pedidosHorarioTotal = await extrairPedidosPorHorario(idEmpresa, desde);
  // Projeção não tem carga histórica: a janela é sempre mês corrente + 2 meses.
  // Falha dela NÃO reprova o full sync — reprovar faria o CNPJ refazer a carga de
  // 3 anos a cada ciclo por causa de um recurso acessório.
  let { rows: projecaoPagamentoTotal, completo: projecaoCompleta } = await extrairProjecaoPagamento(idEmpresa);
  if (!projecaoCompleta) {
    logWarn(`[Gabarito] [${cnpj}] (full) projecaoPagamento: extração falhou — campo OMITIDO no envio.`);
  }
  // Orçamentos (toggle da API): falha também NÃO reprova o full sync — o recurso
  // fica sem carimbo e o incremental faz a carga histórica dele sozinho.
  let orcamentosTotal = [];
  let orcamentosCompleto = false;
  const desdeOrcamentos = limitarDesdeOrcamentos(desde);
  if (orcamentosOn) {
    ({ rows: orcamentosTotal, completo: orcamentosCompleto } = await extrairOrcamentos(idEmpresa, desdeOrcamentos));
    if (!orcamentosCompleto) {
      logWarn(`[Gabarito] [${cnpj}] (full) orcamentos: extração falhou — campo OMITIDO no envio.`);
    }
  }
  // Faturamento por município (toggle da API): mesma regra dos orçamentos. A
  // janela de 3 anos é alinhada ao 1º dia do mês (recurso mensal).
  let municipioTotal = [];
  let municipioCompleto = false;
  const desdeMunicipio = inicioDoMes(desde);
  if (municipioOn) {
    ({ rows: municipioTotal, completo: municipioCompleto } = await extrairFaturamentoMunicipio(idEmpresa, desdeMunicipio));
    if (!municipioCompleto) {
      logWarn(`[Gabarito] [${cnpj}] (full) faturamentoMunicipio: extração falhou — campo OMITIDO no envio.`);
    }
  }

  logInfo(`[Gabarito] [${cnpj}] (full) base: fat=${faturamentoMensal.length}, pagar=${contasPagarTotal.length}, receber=${contasReceberTotal.length}, entradas=${entradasTotal.length}, vendedores=${vendedoresTotal.length}, pedidosHorario=${pedidosHorarioTotal.length}, projecaoPagamento=${projecaoPagamentoTotal.length}${orcamentosOn ? `, orcamentos=${orcamentosTotal.length}` : ''}${municipioOn ? `, faturamentoMunicipio=${municipioTotal.length}` : ''}`);

  // Cada recurso como seu próprio stream (chunkInfo honesto por tabela), igual ao
  // ciclo incremental. Ver enviarRecurso().
  const baseMeta = { dataReferencia, sourceVersion, syncMode: 'full' };
  const recursosBase = [
    ['faturamentoMensal', faturamentoMensal],
    ['contasPagar',       contasPagarTotal],
    ['contasReceber',     contasReceberTotal],
    ['entradas',          entradasTotal],
    ['vendedores',        vendedoresTotal],
    ['pedidosHorario',    pedidosHorarioTotal],
    ['projecaoPagamento', projecaoPagamentoTotal]
  ];
  if (orcamentosCompleto) recursosBase.push(['orcamentos', orcamentosTotal]);
  if (municipioCompleto) recursosBase.push(['faturamentoMunicipio', municipioTotal]);

  let orcamentosEnviado = false;
  let faturamentoMunicipioEnviado = false;
  for (const [campo, lista] of recursosBase) {
    const ehProjecao  = campo === 'projecaoPagamento';
    // Orçamentos e faturamento por município levam o `desde` da janela lida
    // (teto de 12 meses / 1º dia do mês): a API apaga só a partir dele, mesmo no full.
    const metaRecurso = ehProjecao
      ? metaProjecaoPagamento(baseMeta, primeiroDiaDoMes())
      : campo === 'orcamentos' ? { ...baseMeta, desde: desdeOrcamentos }
        : campo === 'faturamentoMunicipio' ? { ...baseMeta, desde: desdeMunicipio }
          : baseMeta;
    const opts = ehProjecao ? { enviarVazio: projecaoCompleta } : {};
    const ok = await enviarRecurso(cnpj, metaRecurso, campo, lista, enviarSync, opts);
    // Falha no envio de um recurso com toggle não reprova o full sync (refaria os
    // 3 anos de tudo a cada ciclo); sem carimbo, o incremental reenvia a carga dele.
    if (campo === 'orcamentos') orcamentosEnviado = ok;
    else if (campo === 'faturamentoMunicipio') faturamentoMunicipioEnviado = ok;
    else if (!ok) todosSucesso = false;
  }

  // Libera os arrays base antes do streaming da curva (reduz pico de memória)
  contasPagarTotal = contasReceberTotal = entradasTotal = vendedoresTotal = pedidosHorarioTotal = null;
  projecaoPagamentoTotal = null;
  orcamentosTotal = null;
  municipioTotal = null;

  // 2) Curva ABC em streaming, um ano por vez
  await extrairCurvaAbcStreaming(idEmpresa, desde, async ({ ano, anoDesde, rows, completo: anoCompleto }) => {
    if (!anoCompleto) completo = false;

    const yearChunks = Math.max(1, Math.ceil(rows.length / CHUNK_SIZE));
    for (let i = 0; i < yearChunks; i++) {
      const caChunk = rows.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      if (caChunk.length === 0) continue;

      logInfo(`[Gabarito] [${cnpj}] (full) Enviando curva ${ano} lote ${i + 1}/${yearChunks}...`);
      const { ok } = await enviarSync({
        dataReferencia,
        sourceVersion,
        syncMode: 'incremental',
        desde: anoDesde,
        chunkInfo: { atual: i + 1, total: yearChunks },
        registros: [{ cnpj, curvaAbc: caChunk }]
      });
      if (!ok) todosSucesso = false;
    }
  });

  return { todosSucesso, completo, orcamentosEnviado, faturamentoMunicipioEnviado };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Calcula a data de início da janela de extração.
 * - Sem sync anterior (null): 3 anos atrás (carga inicial completa)
 * - Com sync anterior: 1º dia de 3 meses atrás (captura retroativos recentes)
 */
function computarDesde(lastSyncedAt) {
  if (!lastSyncedAt) {
    const d = new Date();
    d.setFullYear(d.getFullYear() - 3);
    d.setHours(0, 0, 0, 0);
    return d.toISOString().slice(0, 10);
  }
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 3);
  d.setHours(0, 0, 0, 0);
  return d.toISOString().slice(0, 10);
}

function hojeFormatado() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 1º dia do mês corrente (YYYY-MM-DD) — borda inferior da janela da projeção. */
function primeiroDiaDoMes() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * Metadados do POST de `projecaoPagamento`.
 *
 * Difere dos demais recursos em dois pontos, de propósito:
 *  - `syncMode: 'full'` — todo envio é o snapshot completo da janela, não um
 *    delta (a view recalcula a janela a cada leitura).
 *  - `desde` = 1º dia do mês corrente — a janela é FUTURA (mês corrente + 2), e
 *    o `desde` do ciclo (3 meses ATRÁS) descreveria uma janela que não é a dele.
 *
 * @param {object} baseMeta
 * @param {string} desde
 */
function metaProjecaoPagamento(baseMeta, desde) {
  return { ...baseMeta, syncMode: 'full', desde };
}

/**
 * Reenvio completo pendente? Só quando a API manda um token e ele difere do
 * último cumprido. Sem token (API antiga / toggle desligado) → nunca.
 * @param {string|null} token    resyncToken atual da API
 * @param {string|null} aplicado último token cumprido (sync_state.json)
 */
function precisaResync(token, aplicado) {
  return !!token && token !== aplicado;
}

// ── Nova tentativa após ciclo falho ──────────────────────────────────────────

/**
 * Próximo disparo do cron de produção estritamente depois de `agora`: a próxima
 * hora cheia entre 08h e 22h (fora disso, 08:00 do dia seguinte ou do mesmo dia).
 * @param {Date} agora
 * @returns {Date}
 */
function proximoDisparoCron(agora) {
  const d = new Date(agora);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  if (d.getHours() < CRON_PRIMEIRA_HORA) {
    d.setHours(CRON_PRIMEIRA_HORA);
  } else if (d.getHours() > CRON_ULTIMA_HORA) {
    d.setDate(d.getDate() + 1);
    d.setHours(CRON_PRIMEIRA_HORA);
  }
  return d;
}

/**
 * Quando repetir um ciclo — função pura (o chamador passa o relógio e o sorteio).
 *
 * Alvo = agora + intervaloMin + sorteio × 5 min (jitter: a frota não volta toda
 * junta se a falha for da API). Vale a qualquer hora, inclusive de madrugada e no
 * boot sem conexão. Sem tentativa (null) quando:
 *  - o ciclo não falhou, ou a retentativa está desligada (intervaloMin <= 0);
 *  - a próxima hora cheia do cron cai a menos de 10 min depois do alvo (ou antes
 *    dele): o cron já cobre, e um ciclo extra colado nele só gastaria API. De
 *    madrugada a próxima hora cheia é 08:00 — por isso a cadeia para às 07:50.
 *
 * @param {Date}    agora
 * @param {boolean} falhou
 * @param {number}  sorteio       0 ≤ sorteio < 1 (Math.random())
 * @param {number}  intervaloMin  default GABARITO_RETENTATIVA_MIN (15)
 * @returns {Date|null}
 */
function proximaTentativa(agora, falhou, sorteio, intervaloMin = RETENTATIVA_MIN) {
  if (!falhou || !(intervaloMin > 0)) return null;

  const jitterMs = Math.min(Math.max(sorteio, 0), 1) * RETENTATIVA_JITTER_MIN * 60_000;
  const alvo = new Date(agora.getTime() + intervaloMin * 60_000 + jitterMs);

  const folgaCronMs = proximoDisparoCron(agora).getTime() - alvo.getTime();
  if (folgaCronMs < RETENTATIVA_FOLGA_CRON_MIN * 60_000) return null;

  return alvo;
}

function cancelarRetentativa() {
  if (timerRetentativa) {
    clearTimeout(timerRetentativa);
    timerRetentativa = null;
  }
}

/** HH:MM local; com DD/MM na frente quando não é o dia de `ref`. */
function horario(d, ref = new Date()) {
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === ref.toDateString()) return hm;
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${hm}`;
}

/**
 * Fim de ciclo. Falho → agenda UMA nova tentativa (proximaTentativa). Bom → fecha a
 * cadeia de recuperação. Erro inesperado (bug, Firebird) não agenda nada — repetir
 * não conserta — e também não conta como recuperação.
 * @param {string|null} motivoFalha
 * @param {boolean}     erroInesperado
 */
function encerrarCiclo(motivoFalha, erroInesperado) {
  const agora = new Date();

  if (motivoFalha) {
    falhaPendente = falhaPendente
      ? { ...falhaPendente, ciclos: falhaPendente.ciclos + 1 }
      : { motivo: motivoFalha, desde: agora, ciclos: 1 };

    cancelarRetentativa();
    const alvo = proximaTentativa(agora, true, Math.random());
    if (alvo) {
      timerRetentativa = setTimeout(() => {
        timerRetentativa = null;
        logInfo('[Gabarito] Nova tentativa disparada (ciclo anterior falhou).');
        runMotor();
      }, alvo.getTime() - agora.getTime());
      logWarn(`[Gabarito] Ciclo falhou (${motivoFalha}). Nova tentativa às ${horario(alvo, agora)}.`);
    } else if (!(RETENTATIVA_MIN > 0)) {
      logWarn(`[Gabarito] Ciclo falhou (${motivoFalha}). Nova tentativa desligada (GABARITO_RETENTATIVA_MIN=${process.env.GABARITO_RETENTATIVA_MIN}); próximo ciclo pelo cron às ${horario(proximoDisparoCron(agora), agora)}.`);
    } else {
      logWarn(`[Gabarito] Ciclo falhou (${motivoFalha}). Sem tentativa extra; próximo ciclo pelo cron às ${horario(proximoDisparoCron(agora), agora)}.`);
    }
    return;
  }

  if (erroInesperado || !falhaPendente) return;
  logInfo(`[Gabarito] Ciclo de recuperação concluído — ${falhaPendente.ciclos} ciclo(s) falho(s) desde ${horario(falhaPendente.desde, agora)} (${falhaPendente.motivo}).`);
  falhaPendente = null;
}

// ── Bootstrap ───────────────────────────────────────────────────────────────────
// Pulável com GABARITO_DISABLE_BOOTSTRAP=true para que testes possam requerer este
// módulo (e usar enviarRecurso) sem subir o agendador nem conectar no Firebird.
if (process.env.GABARITO_DISABLE_BOOTSTRAP !== 'true') {
  const modoTeste = process.env.GABARITO_CRON_MODE === 'test';
  // Rodadas leves: padrão no código; escape hatch por env (lista de HH:MM, vazia desliga).
  const semana = lerHorarios(process.env.GABARITO_RODADAS_LEVES, RODADAS_LEVES_PADRAO.semana);
  const sabado = lerHorarios(process.env.GABARITO_RODADAS_LEVES_SABADO, RODADAS_LEVES_PADRAO.sabado);
  for (const [env, r] of [['GABARITO_RODADAS_LEVES', semana], ['GABARITO_RODADAS_LEVES_SABADO', sabado]]) {
    if (r.invalidos.length) logWarn(`[Gabarito] ${env}: horários inválidos ignorados: ${r.invalidos.join(', ')}.`);
  }

  const agendador = criarAgendador({
    cfg: {
      modoTeste,
      primeiraHora: CRON_PRIMEIRA_HORA,
      ultimaHora:   CRON_ULTIMA_HORA,
      leves: { semana: semana.horarios, sabado: sabado.horarios }
    },
    aoCiclo: (h) => {
      logInfo(`[Gabarito] Cron disparado (ciclo das ${horario(h)}).`);
      runMotor();
    },
    aoLeve: (h) => rodadaLeve(horario(h))
  });
  // O ciclo do boot cobre o que venceu nos últimos 2 min (não dispara em dobro).
  if (process.env.GABARITO_RUN_ON_START === 'true') agendador.marcarVencidos();
  agendador.iniciar();

  logInfo(`[Gabarito] Motor registrado — agendador: ${modoTeste ? 'TESTE - ciclo todo minuto' : `ciclo de hora em hora, ${CRON_PRIMEIRA_HORA}h-${CRON_ULTIMA_HORA}h`}; rodadas leves seg-sex ${semana.horarios.join(',') || 'desligadas'}; sáb ${sabado.horarios.join(',') || 'desligadas'}.`);

  // Garante que a migração rode apenas UMA vez no boot (para preparar as views pro motor e pro agendador)
  runDatabaseMigrations().then(() => {
    if (process.env.GABARITO_RUN_ON_START === 'true') {
      logInfo('[Gabarito] GABARITO_RUN_ON_START=true — executando motor agora...');
      runMotor();
    }
  }).catch(err => {
    logError('[Gabarito] Erro fatal na migração durante o boot:', err);
  });
}

module.exports = { enviarRecurso, recursosComJanela, precisaResync, sincronizarAuditoriaProdutos, proximaTentativa, proximoDisparoCron, runMotor, rodadaLeve, enviarVendasDeHoje };
