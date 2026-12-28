/**
 * Adapter da Pague-X. Os handlers da API usam somente criarCobranca() e
 * consultarStatus(), mantendo os detalhes do provedor isolados neste arquivo.
 *
 * Configure PAGUEX_API_KEY no ambiente de execução. A Secret Key é enviada
 * exclusivamente pelo backend no header Authorization.
 */

const { randomUUID } = require('crypto');

const API_BASE_URL = 'https://api.pague-x.com.br/v1';
const TIMEOUT_POST_MS = 15000;
const TIMEOUT_GET_MS = 10000;
const MAX_TENTATIVAS = 3;
const BACKOFF_MS = [1000, 2000];

class GatewayError extends Error {
  constructor(mensagem, statusHttp) {
    super(mensagem);
    this.name = 'GatewayError';
    this.statusHttp = statusHttp;
  }
}

function obterApiKey() {
  const apiKey = process.env.PAGUEX_API_KEY;
  if (!apiKey) {
    throw new GatewayError('PAGUEX_API_KEY não configurada no ambiente.');
  }
  return apiKey;
}

async function fetchComTimeout(url, opcoes, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opcoes, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const dormir = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function criarCobranca({ amountInCents, titulo, descricao, cliente, reference: referenceSolicitada, postbackUrl }) {
  const apiKey = obterApiKey();
  const reference = referenceSolicitada || `checkout-${randomUUID()}`;
  const corpo = {
    amount: amountInCents,
    paymentMethod: 'pix',
    reference,
    description: descricao || titulo,
    customer: {
      name: cliente.nome,
      email: cliente.email,
      document: cliente.documento,
      phone: cliente.telefone,
    },
  };
  if (postbackUrl) corpo.postbackUrl = postbackUrl;
  let ultimoErro;
  for (let tentativa = 0; tentativa < MAX_TENTATIVAS; tentativa++) {
    if (tentativa > 0) await dormir(BACKOFF_MS[tentativa - 1]);

    let resposta;
    try {
      resposta = await fetchComTimeout(
        `${API_BASE_URL}/charges`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': reference,
          },
          body: JSON.stringify(corpo),
        },
        TIMEOUT_POST_MS
      );
    } catch (erro) {
      ultimoErro = new GatewayError(`Falha de rede ao criar cobrança (${erro.name}).`);
      console.error(`[paguex] POST /v1/charges tentativa ${tentativa + 1}: ${erro.name}`);
      continue;
    }

    if (resposta.status >= 400 && resposta.status < 500) {
      const detalhe = await resposta.text().catch(() => '');
      console.error(`[paguex] POST /v1/charges HTTP ${resposta.status}: ${detalhe.slice(0, 300)}`);
      throw new GatewayError('A Pague-X rejeitou a solicitação de cobrança.', resposta.status);
    }

    if (!resposta.ok) {
      ultimoErro = new GatewayError(`Pague-X indisponível (HTTP ${resposta.status}).`, resposta.status);
      console.error(`[paguex] POST /v1/charges HTTP ${resposta.status} tentativa ${tentativa + 1}`);
      continue;
    }

    const dados = await resposta.json().catch(() => null);
    const pixCode = dados && dados.pix && dados.pix.copiaECola;
    if (!dados || !dados.id || !pixCode) {
      console.error('[paguex] POST /v1/charges respondeu sem id ou pix.copiaECola');
      throw new GatewayError('Resposta inesperada da Pague-X.', 502);
    }

    return {
      pixCode,
      transactionId: dados.id,
      status: dados.status || 'pending',
    };
  }

  throw ultimoErro || new GatewayError('Não foi possível criar a cobrança.');
}

async function consultarStatus(transactionId) {
  const apiKey = obterApiKey();
  let resposta;
  try {
    resposta = await fetchComTimeout(
      `${API_BASE_URL}/charges/${encodeURIComponent(transactionId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      TIMEOUT_GET_MS
    );
  } catch (erro) {
    throw new GatewayError(`Falha de rede ao consultar status (${erro.name}).`);
  }

  if (!resposta.ok) {
    console.error(`[paguex] GET /v1/charges/:id HTTP ${resposta.status}`);
    throw new GatewayError(`Não foi possível consultar o status (HTTP ${resposta.status}).`, resposta.status);
  }

  const dados = await resposta.json().catch(() => null);
  if (!dados || !dados.status) {
    throw new GatewayError('Resposta inesperada da Pague-X.', 502);
  }

  const statusNormalizado = String(dados.status).toLowerCase();
  return {
    status: statusNormalizado === 'paid' ? 'COMPLETED' : statusNormalizado.toUpperCase(),
    ...(dados.paidAt ? { paidAt: dados.paidAt } : {}),
  };
}

module.exports = { GatewayError, criarCobranca, consultarStatus };
