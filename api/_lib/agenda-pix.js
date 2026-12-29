/* O que o Mercado Pago diz do Pix de uma reserva (contrato, regra 6): liberar uma vaga exige certeza.
   Consultar e ver "não pago" não basta, porque a pessoa ainda pode pagar um segundo depois. Por isso
   um Pix vivo é CANCELADO lá, e a vaga só volta com o cancelamento aceito. */
'use strict';
const util = require('./util');
const mp = require('./mercadopago');

const FOLGA_MS = 10 * 60 * 1000;      /* sem achar a cobrança, espera o vencimento + 10 min */
const TEMPO_MS = 4000;                /* cada chamada ao Mercado Pago, dentro da trava da reserva */

/* em mediação o dinheiro ainda é da casa; contestação só conta como perdida quando não foi reembolsada nem está em análise */
const contestada = pg => pg.status === 'charged_back' && !/^(reimbursed|in_process)$/.test(pg.statusDetail || '');
const pago = pg => pg.status === 'approved' || pg.status === 'in_mediation' || (pg.status === 'charged_back' && !contestada(pg));
const estornado = pg => pg.status === 'refunded' || contestada(pg);
const morto = pg => pg.status === 'cancelled' || pg.status === 'rejected';
const vivo = pg => !pago(pg) && !estornado(pg) && !morto(pg);

/* de que conta é a cobrança: o número da conta conectada, ou o final do token fixo (é o mesmo número) */
function contaMP(env) {
  if (env.MP_CONTA_ID) return String(env.MP_CONTA_ID);
  const token = String(env.MP_ACCESS_TOKEN || ''), m = /-(\d{4,})$/.exec(token);
  return m ? m[1] : 'h' + util.hmacHex(token, 'conta').slice(0, 12);
}

const depsCurto = ctx => util.comTempo(ctx.deps, TEMPO_MS);
/* cancela e devolve como o pagamento ficou; null se não deu para saber */
async function cancelar(ctx, pg) {
  try { const f = await mp.cancelarPagamento(ctx.env, pg.id, depsCurto(ctx)); if (f && f.status === 'cancelled') return f; }
  catch (e) { util.log('mp_cancelar_falhou', { msg: String(e.message), status: e.status }, 'erro'); }
  /* recusou o cancelamento: pode ter sido pago no mesmo instante. Consulta de novo */
  try { return await mp.buscarPagamento(ctx.env, pg.id, depsCurto(ctx)); }
  catch (e) { util.log('mp_busca_falhou', { msg: String(e.message), status: e.status }, 'erro'); return null; }
}
/* as cobranças desta reserva: pelo número; se não se sabe (ou o Mercado Pago não achou), pela referência gravada no registro */
async function cobrancas(ctx, r) {
  const pg = r.pix ? await mp.buscarPagamento(ctx.env, r.pix, depsCurto(ctx)) : null;
  return pg ? [pg] : mp.buscarPorReferencia(ctx.env, r.ref, depsCurto(ctx));
}

/* devolve { s: 'pago' | 'estornado' | 'morto' | 'incerto', pg }. Um Pix vivo é cancelado aqui.
   pg = pagamento já consultado: só dispensa a busca se for o Pix desta reserva, e não um outro com a mesma referência */
async function encerrar(ctx, r, pg) {
  if (ctx.sim) return { s: 'morto' };                  /* Pix simulado: ninguém paga por fora */
  let lista;
  try { lista = pg && pg.id === r.pix ? [pg] : (await cobrancas(ctx, r)).concat(pg && !r.pix ? [pg] : []); }
  catch (e) { util.log('mp_busca_falhou', { codigo: r.codigo, msg: String(e.message), status: e.status }, 'erro'); return { s: 'incerto' }; }
  let x = lista.find(pago);
  if (x) return { s: 'pago', pg: x };
  for (const v of lista.filter(vivo)) {
    const f = await cancelar(ctx, v);
    if (!f || vivo(f)) return { s: 'incerto' };
    if (pago(f)) return { s: 'pago', pg: f };
    if (estornado(f)) return { s: 'estornado', pg: f };
  }
  x = lista.find(estornado);
  if (x) return { s: 'estornado', pg: x };
  if (lista.length) return { s: 'morto', pg: lista[0] };
  /* não achou: conta trocada não prova nada, e a busca pode demorar a enxergar uma cobrança nova */
  const mesma = !r.conta || r.conta === contaMP(ctx.env);
  if (!mesma) util.log('agenda_conta_diferente', { codigo: r.codigo }, 'erro');
  return { s: mesma && ctx.agora > Number(r.ate) + FOLGA_MS ? 'morto' : 'incerto' };
}

module.exports = { FOLGA_MS, pago, estornado, morto, vivo, contaMP, encerrar };
