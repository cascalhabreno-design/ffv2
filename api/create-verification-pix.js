/**
 * POST /api/create-verification-pix
 * Cria a cobrança fixa da etapa de verificação somente após confirmar que o
 * PIX principal foi pago. O reembolso dessa cobrança é manual.
 */

const { createHash } = require('crypto');
const { criarCobranca, consultarStatus, GatewayError } = require('../lib/gateway');

const VALOR_VERIFICACAO_CENTAVOS = 2987;
const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const soDigitos = (valor) => String(valor == null ? '' : valor).replace(/\D/g, '');

function validarCliente(corpo) {
  const nome = String(corpo.nome || '').trim();
  const email = String(corpo.email || '').trim();
  const telefone = soDigitos(corpo.telefone);
  const documento = soDigitos(corpo.cpf);

  if (nome.length < 3) throw new Error('Informe seu nome completo.');
  if (!REGEX_EMAIL.test(email)) throw new Error('Informe um e-mail válido.');
  if (telefone.length !== 10 && telefone.length !== 11) throw new Error('Informe um telefone válido com DDD.');
  if (documento.length !== 11 && documento.length !== 14) throw new Error('Informe um CPF ou CNPJ válido.');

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

  const compraOriginalId = String(corpo.originalTransactionId || '').trim();
  if (!compraOriginalId) {
    return res.status(400).json({ error: 'Não foi possível localizar o pagamento original.' });
  }

  try {
    const cliente = validarCliente(corpo);
    const statusOriginal = await consultarStatus(compraOriginalId);
    if (statusOriginal.status !== 'COMPLETED') {
      return res.status(409).json({ error: 'O pagamento original ainda não foi confirmado.' });
    }

    const reference = `verification-${createHash('sha256').update(compraOriginalId).digest('hex').slice(0, 48)}`;
    const cobranca = await criarCobranca({
      amountInCents: VALOR_VERIFICACAO_CENTAVOS,
      titulo: 'Depósito reembolsável de verificação do pedido',
      descricao: 'Depósito de verificação do pedido; reembolso manual após a confirmação do pagamento.',
      cliente,
      reference,
    });

    return res.status(200).json({
      transactionId: cobranca.transactionId,
      pixCode: cobranca.pixCode,
      status: cobranca.status,
      amountInCents: VALOR_VERIFICACAO_CENTAVOS,
    });
  } catch (erro) {
    if (erro instanceof GatewayError) {
      console.error(`[create-verification-pix] ${erro.message}`);
      return res.status(502).json({ error: 'Não foi possível gerar o PIX agora. Tente novamente mais tarde.' });
    }
    if (erro instanceof Error) {
      return res.status(400).json({ error: erro.message });
    }
    console.error('[create-verification-pix] erro inesperado:', erro);
    return res.status(500).json({ error: 'Erro interno. Tente novamente.' });
  }
};
