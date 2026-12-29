/* /api/central/?rota=<nome> : a única função que o navegador chama. Uma função só na Vercel quer dizer
   uma instância quente só: o calendário, o Pix e o painel dividem a mesma memória no site de teste.
   Cada rota mantém os próprios métodos, limite de chamadas e tamanho de corpo. Os endereços antigos
   (/api/pix-criar/ e os outros) continuam valendo e chamam as mesmas funções.
   O aviso e a conexão do Mercado Pago só existem nos endereços próprios.
   Limites por IP: AGENDA_LIMITE_VAGAS e AGENDA_LIMITE_PAINEL (ou a de teste PIX_LIMITE_CRIAR) afrouxam no servidor local. */
'use strict';
const { criarRota, enviar, erro } = require('./_lib/adaptador');
const agenda = require('./_lib/agenda-rotas');

const MINUTO = 60 * 1000;
const ROTAS = {
  'pix-criar': require('./pix-criar'),
  'pix-status': require('./pix-status'),
  'pix-cancelar': require('./pix-cancelar'),
  'tagme-reserva': require('./tagme-reserva'),
  'vagas': criarRota(agenda.vagas, { metodos: ['GET', 'POST'], lerCorpo: true, limite: { nome: 'vagas', envMax: ['AGENDA_LIMITE_VAGAS', 'PIX_LIMITE_CRIAR'], max: 60, janelaMs: MINUTO } }),
  'comprovante': criarRota(agenda.comprovante, { metodos: ['GET'], limite: { nome: 'comprovante', envMax: ['AGENDA_LIMITE_VAGAS', 'PIX_LIMITE_CRIAR'], max: 60, janelaMs: MINUTO } }),
  'painel': criarRota(agenda.painel, { metodos: ['GET', 'POST'], lerCorpo: true, corpoMax: 32 * 1024, limite: { nome: 'painel', envMax: ['AGENDA_LIMITE_PAINEL', 'PIX_LIMITE_CRIAR'], max: 120, janelaMs: MINUTO } })
};

module.exports = function central(req, res) {
  const nome = new URL(req.url, 'http://x').searchParams.get('rota') || '';
  if (Object.prototype.hasOwnProperty.call(ROTAS, nome)) return ROTAS[nome](req, res);
  return enviar(res, 404, erro(404, 'nao_encontrado', 'rota desconhecida').corpo);
};
