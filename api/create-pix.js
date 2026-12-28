/**
 * POST /api/create-pix
 *
 * Cria a cobrança PIX. O frontend envia SKUs e dados do cliente;
 * o VALOR é calculado aqui (ver lib/products.js) — jamais confiar no
 * preço vindo do navegador.
 *
 * Resposta 200: { transactionId, pixCode, status }
 */

const { calcularPedido, PedidoInvalidoError } = require('../lib/products');
const { criarCobranca, GatewayError } = require('../lib/gateway');
const { randomUUID } = require('crypto');
const {
  UtmifyError,
  validarConfiguracao,
  criarPedido: criarPedidoUtmify,
  webhookUrl,
  salvarPedidoInicial,
  removerPedido,
  enviarPedido,
} = require('../lib/utmify');

const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const soDigitos = (valor) => String(valor == null ? '' : valor).replace(/\D/g, '');

/** Valida os dados do cliente conforme exigido pelo gateway. */
function validarCliente(corpo) {
  const nome = String(corpo.nome || '').trim();
  const email = String(corpo.email || '').trim();
  const telefone = soDigitos(corpo.telefone);
  const documento = soDigitos(corpo.cpf);

  if (nome.length < 3) {
    throw new PedidoInvalidoError('Informe seu nome completo.');
  }
  if (!REGEX_EMAIL.test(email)) {
    throw new PedidoInvalidoError('Informe um e-mail válido.');
  }
  // O gateway exige DDD + número.
  if (telefone.length !== 10 && telefone.length !== 11) {
    throw new PedidoInvalidoError('Informe um telefone válido com DDD.');
  }
  // 11 dígitos = CPF, 14 = CNPJ. Sem validação de dígito verificador.
  if (documento.length !== 11 && documento.length !== 14) {
    throw new PedidoInvalidoError('Informe um CPF válido.');
  }

  return { nome, email, telefone, documento };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  let corpo = req.body;
  if (typeof corpo === 'string') {
    try {
      corpo = JSON.parse(corpo);
    } catch {
      return res.status(400).json({ error: 'Corpo da requisição inválido.' });
    }
  }
  if (!corpo || typeof corpo !== 'object') {
    return res.status(400).json({ error: 'Corpo da requisição inválido.' });
  }

  try {
    const cliente = validarCliente(corpo);

    const uid = soDigitos(corpo.uid).slice(0, 20);
    const pedido = calcularPedido({
      denomSku: corpo.denom_sku,
      ofertaSku: corpo.oferta_sku,
      bumpSkus: corpo.bump_skus,
      uid,
    });

    validarConfiguracao();
    const reference = `checkout-${randomUUID()}`;
    const ipForwarded = req.headers && req.headers['x-forwarded-for'];
    const ip = String(ipForwarded || '').split(',')[0].trim() || undefined;
    const rawUtm = typeof corpo.utm === 'string' ? corpo.utm : '';
    const order = criarPedidoUtmify({
      orderId: reference,
      amountInCents: pedido.amountInCents,
      customer: cliente,
      products: pedido.produtos,
      utm: rawUtm,
      ip,
    });
    const savedOrder = await salvarPedidoInicial(order);

    let cobranca;
    try {
      cobranca = await criarCobranca({
        amountInCents: pedido.amountInCents,
        titulo: pedido.titulo,
        descricao: pedido.descricao,
        cliente,
        reference,
        postbackUrl: webhookUrl(),
      });
    } catch (erro) {
      if (!savedOrder.status || savedOrder.status === 'waiting_payment') {
        await removerPedido(reference).catch(() => {});
      }
      throw erro;
    }

    if (savedOrder.status === 'waiting_payment') {
      try {
        await enviarPedido(savedOrder);
      } catch (erro) {
        // A cobrança continua válida; o postback pago poderá reenviar o pedido.
        console.error(`[create-pix] UTMify pending tx=${cobranca.transactionId}: ${erro.message}`);
      }
    }

    // Log de rastreio para a entrega manual. Sem CPF, sem e-mail.
    console.log(
      `[pedido] tx=${cobranca.transactionId} valor=${pedido.amountInCents} uid=${uid || '-'} itens="${pedido.itens.join(' + ')}"`
    );

    // Devolve apenas os campos necessários ao frontend. A chave da Pague-X
    // permanece exclusivamente no ambiente do servidor.
    return res.status(200).json({
      transactionId: cobranca.transactionId,
      pixCode: cobranca.pixCode,
      status: cobranca.status,
      amountInCents: pedido.amountInCents,
    });
  } catch (erro) {
    if (erro instanceof PedidoInvalidoError) {
      return res.status(400).json({ error: erro.message });
    }
    if (erro instanceof GatewayError) {
      console.error(`[create-pix] ${erro.message}`);
      return res.status(502).json({
        error: 'O provedor de pagamento não conseguiu gerar o PIX. Tente novamente mais tarde.',
      });
    }
    if (erro instanceof UtmifyError) {
      console.error(`[create-pix] ${erro.message}`);
      return res.status(503).json({ error: 'O checkout está temporariamente indisponível. Tente novamente mais tarde.' });
    }
    console.error('[create-pix] erro inesperado:', erro);
    return res.status(500).json({ error: 'Erro interno. Tente novamente.' });
  }
};
