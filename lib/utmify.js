const UTMIFY_URL = 'https://api.utmify.com.br/api-credentials/orders';
const ORDER_TTL_SECONDS = 90 * 24 * 60 * 60;

class UtmifyError extends Error {
  constructor(message, statusHttp) {
    super(message);
    this.name = 'UtmifyError';
    this.statusHttp = statusHttp;
  }
}

function validarConfiguracao() {
  const faltando = [];
  if (!process.env.UTMIFY_API_TOKEN) faltando.push('UTMIFY_API_TOKEN');
  if (!process.env.KV_REST_API_URL) faltando.push('KV_REST_API_URL');
  if (!process.env.KV_REST_API_TOKEN) faltando.push('KV_REST_API_TOKEN');
  if (!process.env.PAGUEX_WHSEC) faltando.push('PAGUEX_WHSEC');
  if (!process.env.PAGUEX_WEBHOOK_URL && !process.env.VERCEL_PROJECT_PRODUCTION_URL && !process.env.VERCEL_URL) {
    faltando.push('URL pública do webhook Pague-X');
  }
  if (faltando.length) {
    throw new UtmifyError(`Integração de pedidos sem configuração: ${faltando.join(', ')}.`);
  }
}

function normalizarDataUtc(data) {
  const valor = data instanceof Date ? data : new Date(data || Date.now());
  if (Number.isNaN(valor.getTime())) throw new UtmifyError('Data inválida para o pedido.');
  return valor.toISOString().slice(0, 19).replace('T', ' ');
}

function trackingParameters(utmRaw) {
  const params = new URLSearchParams(String(utmRaw || '').replace(/^\?/, ''));
  const keys = ['src', 'sck', 'utm_source', 'utm_campaign', 'utm_medium', 'utm_content', 'utm_term'];
  return Object.fromEntries(keys.map((key) => [key, params.get(key) || null]));
}

function commission(totalPriceInCents) {
  const gatewayFeeInCents = Math.round(totalPriceInCents * 0.15) + 250;
  return {
    totalPriceInCents,
    gatewayFeeInCents,
    userCommissionInCents: totalPriceInCents - gatewayFeeInCents,
    currency: 'BRL',
  };
}

function criarPedido({ orderId, amountInCents, customer, products, utm, ip, createdAt }) {
  return {
    orderId,
    platform: 'FreeFireCheckout',
    paymentMethod: 'pix',
    status: 'waiting_payment',
    createdAt: normalizarDataUtc(createdAt),
    approvedDate: null,
    refundedAt: null,
    customer: {
      name: customer.nome,
      email: customer.email,
      phone: customer.telefone || null,
      document: customer.documento || null,
      country: 'BR',
      ip: ip || undefined,
    },
    products: products.map((product) => ({
      id: product.id,
      name: product.nome,
      planId: null,
      planName: null,
      quantity: 1,
      priceInCents: product.precoEmCentavos,
    })),
    trackingParameters: trackingParameters(utm),
    commission: commission(amountInCents),
    isTest: false,
  };
}

function webhookUrl() {
  if (process.env.PAGUEX_WEBHOOK_URL) return process.env.PAGUEX_WEBHOOK_URL;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!host) throw new UtmifyError('URL pública do webhook Pague-X não configurada.');
  return `https://${host.replace(/^https?:\/\//, '')}/api/paguex-webhook`;
}

async function redisCommand(command) {
  const response = await fetch(process.env.KV_REST_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.error) {
    throw new UtmifyError(`Falha no armazenamento de pedidos (HTTP ${response.status}).`, response.status);
  }
  return data.result;
}

function redisKey(orderId) {
  return `utmify:order:${orderId}`;
}

async function obterPedido(orderId) {
  const value = await redisCommand(['GET', redisKey(orderId)]);
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    throw new UtmifyError('Registro de pedido inválido no armazenamento.');
  }
}

async function salvarPedido(order) {
  await redisCommand(['SET', redisKey(order.orderId), JSON.stringify(order), 'EX', String(ORDER_TTL_SECONDS)]);
}

async function salvarPedidoInicial(order) {
  const existing = await obterPedido(order.orderId);
  if (existing) return existing;
  await salvarPedido(order);
  return order;
}

async function removerPedido(orderId) {
  await redisCommand(['DEL', redisKey(orderId)]);
}

async function enviarPedido(order) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(UTMIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': process.env.UTMIFY_API_TOKEN,
      },
      body: JSON.stringify(order),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error(`[utmify] POST order HTTP ${response.status} id=${order.orderId}`);
      throw new UtmifyError(`UTMify rejeitou o pedido (HTTP ${response.status}).`, response.status);
    }
  } catch (erro) {
    if (erro instanceof UtmifyError) throw erro;
    throw new UtmifyError(`Falha ao enviar pedido à UTMify (${erro.name}).`);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  UtmifyError,
  validarConfiguracao,
  normalizarDataUtc,
  criarPedido,
  webhookUrl,
  obterPedido,
  salvarPedido,
  salvarPedidoInicial,
  removerPedido,
  enviarPedido,
};
