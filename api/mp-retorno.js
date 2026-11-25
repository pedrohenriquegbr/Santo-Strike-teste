/* /api/mp-retorno/ : volta do Mercado Pago depois do "Permitir". Lógica em _lib/conexao.js. */
'use strict';
const { criarRota } = require('./_lib/adaptador');
const conexao = require('./_lib/conexao');

module.exports = criarRota(conexao.retorno, { metodos: ['GET'], envCru: true, semOrigem: true, limite: { nome: 'mp-retorno', envMax: 'MP_LIMITE_CONECTAR', max: 20, janelaMs: 10 * 60 * 1000 } });
