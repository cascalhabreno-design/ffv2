const crypto = require('crypto');
const { obterPedido, salvarPedido, enviarPedido, normalizarDataUtc } = require('../lib/utmify');

async function lerCorpoBruto(req) {
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (typeof req.body === 'string') return req.body;
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function assinaturaValida(rawBody, recebida, secret) {
  if (!recebida || !secret) return false;
  const esperada = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(esperada);
  const b = Buffer.from(String(recebida));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function mapearEvento(event) {
  switch (event) {
    case 'sale.paid': return 'paid';
    case 'sale.refunded': return 'refunded';
    case 'chargeback.created': return 'chargedback';
    case 'sale.refused':
    case 'sale.canceled':
    case 'sale.expired': return 'refused';
    default: return null;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  const secret = process.env.PAGUEX_WHSEC;
  if (!secret) {
    console.error('[paguex-webhook] PAGUEX_WHSEC não configurada');
    return res.status(503).json({ error: 'Webhook não configurado.' });
  }

  let rawBody;
  let evento;
  try {
    rawBody = await lerCorpoBruto(req);
    const assinatura = req.headers['x-paguex-signature'];
    if (!assinaturaValida(rawBody, assinatura, secret)) {
      return res.status(401).json({ error: 'Assinatura inválida.' });
    }
    evento = JSON.parse(rawBody);
  } catch (erro) {
    console.error(`[paguex-webhook] requisição inválida: ${erro.name}`);
    return res.status(400).json({ error: 'Webhook inválido.' });
  }

  const eventName = String(evento.event || req.headers['x-paguex-event'] || '');
  const eventHeader = String(req.headers['x-paguex-event'] || '');
  if (eventHeader && eventHeader !== eventName) {
    return res.status(400).json({ error: 'Evento inconsistente.' });
  }

  const nextStatus = mapearEvento(eventName);
  if (!nextStatus) return res.status(200).json({ received: true, ignored: true });

  const data = evento.data || {};
  const orderId = String(data.reference || '').trim();
  if (!orderId) {
    console.error(`[paguex-webhook] reference ausente no evento ${eventName}`);
    return res.status(400).json({ error: 'Referência do pedido ausente.' });
  }

  try {
    const order = await obterPedido(orderId);
    if (!order) {
      console.error(`[paguex-webhook] pedido não encontrado id=${orderId}`);
      return res.status(503).json({ error: 'Pedido ainda não disponível para atualização.' });
    }

    if (order.status === 'refunded' || order.status === 'chargedback') {
      return res.status(200).json({ received: true, ignored: true });
    }
    if (order.status === 'paid' && nextStatus === 'refused') {
      return res.status(200).json({ received: true, ignored: true });
    }
    if (order.status === nextStatus) return res.status(200).json({ received: true, duplicate: true });

    const updated = { ...order, status: nextStatus };
    if (nextStatus === 'paid') updated.approvedDate = normalizarDataUtc(evento.createdAt || Date.now());
    if (nextStatus === 'refunded') updated.refundedAt = normalizarDataUtc(evento.createdAt || Date.now());

    await enviarPedido(updated);
    await salvarPedido(updated);
    return res.status(200).json({ received: true });
  } catch (erro) {
    console.error(`[paguex-webhook] evento=${eventName} pedido=${orderId}: ${erro.message}`);
    return res.status(503).json({ error: 'Não foi possível atualizar o pedido na UTMify.' });
  }
};

module.exports.config = { api: { bodyParser: false } };
