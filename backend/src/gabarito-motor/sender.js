// gabarito-motor/sender.js
// Responsável por:
//   - GET /companies para buscar CNPJs ativos
//   - POST /sync com retry inteligente para enviar os KPIs
//
// Retry: até RETRY_ATTEMPTS tentativas em erros 5xx.
// Respeita retry_after da resposta (ex: Cloudflare 502) quando presente.

const axios = require('axios');
const { logInfo, logWarn, logError } = require('../logger');

const RETRY_ATTEMPTS  = 5;
const RETRY_DELAY_MS  = 60_000; // padrão: 60s (alinhado com retry_after do Cloudflare)
// Timeout do POST. O 1º lote de cada ano da curva dispara um delete pesado na
// API (apaga o período antes de inserir) que pode passar de 60s; um timeout
// curto provoca retry prematuro enquanto a API ainda processa, gerando 400/502.
const POST_TIMEOUT_MS = parseInt(process.env.GABARITO_HTTP_TIMEOUT || '120000', 10);

// ─── Helpers ───────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeaders() {
  return {
    'Content-Type':        'application/json',
    'X-Integration-Token': process.env.GABARITO_TOKEN || ''
  };
}

/**
 * Extrai o tempo de espera em ms a partir da resposta de erro.
 * Usa retry_after do body (Cloudflare) ou o padrão RETRY_DELAY_MS.
 */
/**
 * Causa legível de um erro sem resposta HTTP. O axios devolve `message: "Error"`
 * quando a conexão é recusada em IPv6 e IPv4 (AggregateError); o `code` diz o que houve.
 */
function causaDeRede(err) {
  return [err.code, err.message].filter((m) => m && m !== 'Error').join(' — ') || 'erro de rede';
}

function resolverEspera(err) {
  const retryAfterSeg = err.response?.data?.retry_after;
  if (retryAfterSeg && typeof retryAfterSeg === 'number') {
    return retryAfterSeg * 1000;
  }
  return RETRY_DELAY_MS;
}

// ─── Passo 1: Buscar CNPJs ativos ─────────────────────────────────────────────

/**
 * Empresas ativas do token, com os toggles por CNPJ que a API decide.
 *
 * `orcamentosEnabled` liga o recurso `orcamentos` para o CNPJ — é o canário
 * controlado do servidor: API antiga não manda o campo → desligado, e o Motor
 * nem extrai. Só `true` literal liga.
 *
 * `faturamentoMunicipioEnabled` faz o mesmo para o recurso `faturamentoMunicipio`
 * (mapa de faturamento por município/bairro).
 *
 * `auditoriaProdutosEnabled` liga os 4 recursos da auditoria de cadastro de produtos
 * (auditoriaCodigoBarras, auditoriaNcm, auditoriaCustoPreco, auditoriaSemImpostoVenda).
 *
 * `resyncToken` (string opaca, opcional) pede UM reenvio completo do CNPJ
 * ignorando o hash: o Motor reenvia quando o token difere do último cumprido
 * (sync_state.json). A API escalona a frota trocando o token por grupo de CNPJs.
 * API antiga / campo ausente → null, nada muda.
 *
 * Sem conexão (erro de rede, timeout ou 5xx depois das tentativas) → `null`: o
 * ciclo trata como falho e agenda uma nova tentativa (ver runMotor).
 * Recusa da API (4xx: 401 token inválido, 403 grupo suspenso/cancelado/trial
 * encerrado) → `[]`, como "sem CNPJ ativo": é resposta final, não falta de
 * conexão, e repetir a cada 15 min só geraria chamada sem proveito.
 *
 * @param {{ tentativas?: number, timeoutMs?: number, silencioso?: boolean }} [opts]
 *   rodada leve: 1 tentativa, 15 s, sem a linha "N CNPJ(s) ativo(s)" — ver RAPIDO_GET
 * @returns {Promise<Array<{ cnpj: string, orcamentosEnabled: boolean, faturamentoMunicipioEnabled: boolean, auditoriaProdutosEnabled: boolean, resyncToken: string|null }>|null>}
 */
async function buscarEmpresasAtivas(opts = {}) {
  const { tentativas = RETRY_ATTEMPTS, timeoutMs = 30_000, silencioso = false } = opts;
  const url = process.env.GABARITO_COMPANIES_URL ||
              'https://gabarito.csdigitalz.com.br/api/v1/companies';

  for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
    try {
      const response = await axios.get(url, {
        headers: getHeaders(),
        timeout: timeoutMs
      });

      const lista  = Array.isArray(response.data) ? response.data : [];
      const ativos = lista
        .filter((c) => c.status === 'ACTIVE')
        .map((c) => ({
          cnpj: c.cnpj,
          orcamentosEnabled: c.orcamentosEnabled === true,
          faturamentoMunicipioEnabled: c.faturamentoMunicipioEnabled === true,
          auditoriaProdutosEnabled: c.auditoriaProdutosEnabled === true,
          resyncToken: (typeof c.resyncToken === 'string' && c.resyncToken.trim()) ? c.resyncToken.trim() : null
        }));

      if (!silencioso) logInfo(`[Gabarito] ${ativos.length} CNPJ(s) ativo(s) recebidos da API.`);
      return ativos;

    } catch (err) {
      const status = err.response?.status;
      const isServerError = !status || status >= 500; // inclui timeout (sem status)

      if (isServerError && tentativa < tentativas) {
        const espera = resolverEspera(err);
        logWarn(`[Gabarito] GET /companies retornou ${status || causaDeRede(err)}. Tentativa ${tentativa}/${tentativas}. Aguardando ${espera / 1000}s...`);
        await sleep(espera);
        continue;
      }

      if (!isServerError) {
        logError(`[Gabarito] API recusou o GET /companies (HTTP ${status}: ${JSON.stringify(err.response.data)}) — resposta final, sem nova tentativa.`);
        return [];
      }

      const detalhe = err.response ? `HTTP ${status}: ${JSON.stringify(err.response.data)}` : `sem conexão com a API (${causaDeRede(err)})`;
      if (!silencioso) logError(`[Gabarito] Falha definitiva no GET /companies (tentativa ${tentativa}/${tentativas}): ${detalhe}`);
      return null;
    }
  }
  return null;
}

/** Só os CNPJs ativos (sem os toggles). `null` = sem conexão, como em buscarEmpresasAtivas. */
async function buscarCnpjsAtivos() {
  const empresas = await buscarEmpresasAtivas();
  return empresas ? empresas.map((e) => e.cnpj) : null;
}

// ─── Enviar payload com retry ─────────────────────────────────────────────────

/**
 * Envia o payload de sincronização com retry inteligente.
 * Respeita retry_after do Cloudflare quando presente.
 * Retorna { ok, persisted } — ok=false em falha definitiva. `persisted` traz a
 * contagem que a API confirmou ter gravado por recurso (quando disponível), usada
 * para a verificação de integridade fim-a-fim da Fase 1.
 * @param {object} payload
 * @param {{ tentativas?: number, timeoutMs?: number }} [opts]  vendas de hoje: 1 tentativa, 30 s — ver RAPIDO_POST
 * @returns {Promise<{ ok: boolean, persisted?: object }>}
 */
async function enviarSync(payload, opts = {}) {
  const { tentativas = RETRY_ATTEMPTS, timeoutMs = POST_TIMEOUT_MS } = opts;
  const url = process.env.GABARITO_API_URL ||
              'https://gabarito.csdigitalz.com.br/api/v1/sync';

  for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
    try {
      const response = await axios.post(url, payload, {
        headers: getHeaders(),
        timeout: timeoutMs
      });

      logInfo(`[Gabarito] POST /sync respondeu ${response.status} — OK.`);
      return { ok: true, persisted: response.data?.persisted };

    } catch (err) {
      const status = err.response?.status;
      // 400 do nginx (HTML, nivel de infra) é transitório — surge quando o retry
      // bate na API ainda processando o delete pesado. Diferente de um 400 do app
      // (JSON, validação), que NÃO deve ser retentado.
      const isNginx400 = status === 400
        && typeof err.response?.data === 'string'
        && err.response.data.includes('nginx');
      const isServerError = !status || status >= 500 || isNginx400; // inclui timeout (sem status)

      if (isServerError && tentativa < tentativas) {
        const espera = resolverEspera(err);
        logWarn(`[Gabarito] POST /sync retornou ${status || causaDeRede(err)}. Tentativa ${tentativa}/${tentativas}. Aguardando ${espera / 1000}s...`);
        await sleep(espera);
        continue;
      }

      const detalhe = err.response ? `HTTP ${status}: ${JSON.stringify(err.response.data)}` : causaDeRede(err);
      logError(`[Gabarito] Falha definitiva no POST /sync (tentativa ${tentativa}/${tentativas}): ${detalhe}`);
      return { ok: false };
    }
  }
  return { ok: false };
}

// Vendas de hoje (rodada leve e começo do ciclo): UMA tentativa com timeout curto —
// falhou, a próxima rodada tenta de novo (e o ciclo cheio tem os retries de sempre).
const RAPIDO_GET  = { tentativas: 1, timeoutMs: 15_000, silencioso: true };
const RAPIDO_POST = { tentativas: 1, timeoutMs: 30_000 };

module.exports = { buscarEmpresasAtivas, buscarCnpjsAtivos, enviarSync, RAPIDO_GET, RAPIDO_POST };
