/* /api/mp-conectar/ : página com o botão "Conectar Mercado Pago" (só com o convite). Lógica em _lib/conexao.js. */
'use strict';
const { criarRota } = require('./_lib/adaptador');
const conexao = require('./_lib/conexao');

module.exports = criarRota(conexao.conectar, { metodos: ['GET'], envCru: true, limite: { nome: 'mp-conectar', envMax: 'MP_LIMITE_CONECTAR', max: 20, janelaMs: 10 * 60 * 1000 } });
