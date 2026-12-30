/* O registro de cada reserva: o pedido normalizado, o código, a cifra dos dados pessoais, o estado
   e o que sai dele para a tela do cliente, para o comprovante e para o painel. Não grava nada.

   Campos do hash `res:CODIGO` (cada marca no seu campo, para duas ações nunca se sobrescreverem):
     d       cifrado: { p: pedido, nome, fone, det: { ocasiao, obs, decor }, linhas, total, resto }
     dia     dia atual da visita (muda se a equipe remarcar)      rec    recursos que ocupa: '1:6,k1:1'
     seg     segurada em (ms)      ok    vaga conferida e aceita (sem isto, nenhum Pix foi pedido)
     ate     quando o Pix vence    ref   external_reference no Mercado Pago      pix    número do Pix
     conta   conta do Mercado Pago que cobrou                      tent, imp    resumos da tentativa e do pedido
     conf    confirmada em         semv  paga, sem lugar           lib    liberada em
     canc    cancelada em          cancm 'equipe' | 'estorno'      lanc   lançada no TagMe em     mud    remarcada em
     num, valor, pagoEm, dev       pagamento: número, valor, hora e quanto já foi devolvido
     acima   passou da cota        alerta 'pago_duas_vezes' | 'valor_diferente' | 'devolvido_parcial' */
'use strict';
const crypto = require('crypto');
const util = require('./util');
const banco = require('./banco');
const precos = require('./precos');
const cal = require('./calendario');

const ALFABETO = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODIGO = /^SS-[2-9A-HJKMNP-TV-Z]{6}$/;
const ehCodigo = c => typeof c === 'string' && CODIGO.test(c);
const REFERENCIA = /^(SS-[2-9A-HJKMNP-TV-Z]{6})-[0-9a-f]{8}$/;
const HORA_RODIZIO = '18:30';
const RODIZIO = { 1: 'Rodízio Tradicional', 2: 'Rodízio Fusion' };
const QUEM = ['adultos', 'bari', 'c35', 'c68'];
const iso = ms => (ms ? new Date(Number(ms)).toISOString() : null);

/* ---------- resumos: do telefone, do IP e da tentativa só fica um HMAC ---------- */
const resumo = (ctx, uso, v) => util.hmacHex(ctx.segredo, uso + ':' + v).slice(0, 24);
function codigoDe(ctx, tentativa, vez) {
  const h = crypto.createHmac('sha256', ctx.segredo).update('codigo:' + (vez || 0) + ':' + tentativa).digest();
  let s = '';
  for (let i = 0; i < 6; i++) s += ALFABETO[h.readUInt32BE(i * 4) % ALFABETO.length];
  return 'SS-' + s;
}
const referenciaDe = (ctx, codigo, tentativa) => codigo + '-' + util.hmacHex(ctx.segredo, 'referencia:' + tentativa).slice(0, 8);
function codigoDaReferencia(ref) { const m = REFERENCIA.exec(String(ref || '')); return m ? m[1] : null; }

/* ---------- pedido ----------
   Confere o que o navegador mandou e devolve { pedido } normalizado, ou { erro }. O que só o DIA impede
   (passado, longe demais, kit no sábado) não é erro aqui: vira motivo em avaliar(). */
const horaTorta = p => p.hora != null && typeof p.hora !== 'string';
function preparar(bruto, hoje) {
  if (!bruto || typeof bruto !== 'object') return { erro: 'pedido ausente' };
  if (!cal.valido(bruto.data)) return { erro: 'data invalida' };
  if (horaTorta(bruto)) return { erro: 'hora invalida' };
  const x = Object.assign({}, bruto), longe = bruto.data < hoje || cal.distancia(hoje, bruto.data) > 400;
  if (x.tipo === 'mesa') x.hora = HORA_RODIZIO;
  else if (x.tipo === 'pista' && !/^(18|19|20|21|22):00$/.test(String(x.hora))) return { erro: 'hora da pista invalida' };
  if (longe) x.data = hoje;
  const kit = x.extras && typeof x.extras === 'object' && x.extras.kit === 1 ? 1 : 0;
  if (kit && cal.diaSemana(x.data) === 6) x.extras = { kit: 0 };
  const v = precos.validarPedido(x, hoje);
  if (!v.ok) return { erro: v.mensagem };
  const p = v.p;
  if (p.adultos + p.bari + p.c35 + p.c68 < 1) return { erro: 'grupo vazio' };
  return { pedido: { tipo: p.tipo, piso: p.piso, data: bruto.data, hora: p.hora, adultos: p.adultos, bari: p.bari, c35: p.c35, c68: p.c68, bebes: p.bebes,
    pistas: p.pistas, horas: p.horas, exclusiva: p.exclusiva && !!p.piso, aniv: p.aniv, extras: { kit: p.piso ? kit : 0 } } };
}
const texto = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
function detalhes(d) {
  const x = d && typeof d === 'object' ? d : {};
  return { ocasiao: texto(x.ocasiao, 60), obs: texto(x.obs, 300), decor: x.decor === true };
}
const pessoas = p => p.adultos + p.bari + p.c35 + p.c68 + p.bebes;
/* o que as contas de vaga precisam saber do pedido */
function consulta(p, dia) {
  const horas = [];
  if (p.tipo === 'pista') for (let i = 0; i < p.horas; i++) horas.push(parseInt(p.hora, 10) + i);
  return { dia: dia || p.data, tipo: p.tipo, piso: p.piso, pessoas: pessoas(p), horas: horas, pistas: horas.length ? p.pistas : 0, kit: p.extras.kit };
}
/* 'pista avulsa não ocupa lugar; criança e bebê ocupam' */
function recursos(q) {
  const l = [];
  if (q.piso) l.push(q.piso + ':' + q.pessoas);
  q.horas.forEach(h => l.push('p' + h + ':' + q.pistas));
  if (q.kit) l.push('k' + q.piso + ':1');
  return l.join(',');
}
const lerRecursos = t => String(t || '').split(',').filter(Boolean).map(x => { const p = x.split(':'); return [p[0], Number(p[1])]; });

/* pedido em lista curta, para caber no id do Pix simulado e no link do comprovante (modo memória) */
function encurtar(p) {
  const a = p.aniv.on ? [p.aniv.dia, p.aniv.mes, QUEM.indexOf(p.aniv.quem)] : [0, 0, 0];
  return [p.tipo === 'pista' ? 1 : 0, p.piso, p.data, p.hora, p.adultos, p.bari, p.c35, p.c68, p.bebes, p.pistas, p.horas, p.exclusiva ? 1 : 0].concat(a, p.extras.kit);
}
function esticar(l) {
  return { tipo: l[0] ? 'pista' : 'mesa', piso: l[1], data: l[2], hora: l[3], adultos: l[4], bari: l[5], c35: l[6], c68: l[7], bebes: l[8], pistas: l[9], horas: l[10],
    exclusiva: !!l[11], aniv: { on: !!l[12], dia: l[12], mes: l[13], quem: QUEM[l[14]] }, extras: { kit: l[15] } };
}

/* ---------- registro ---------- */
const estadoDe = r => (r.canc ? 'cancelada' : r.conf ? 'confirmada' : r.semv ? 'sem_vaga' : r.lib ? 'liberada' : 'segurada');
const cifra = ctx => (ctx.chaveCifra = ctx.chaveCifra || util.chaveDe(ctx.segredo, 'agenda-cifra'));
const fechar = (ctx, codigo, dados) => util.cifrar(cifra(ctx), dados, codigo);
/* hash do banco -> registro com .codigo, .estado e .dados; null se não existe */
function abrir(ctx, codigo, h) {
  const r = banco.mapa(h);
  if (!r.seg) return null;
  r.codigo = codigo; r.estado = estadoDe(r);
  r.dados = util.decifrar(cifra(ctx), r.d, codigo);
  if (!r.dados) { util.log('agenda_registro_ilegivel', { codigo: codigo }, 'erro'); r.dados = semDados(r); }
  return r;
}
/* segredo trocado: o que dá para saber sem abrir a cifra (os recursos ocupados), para a equipe ainda ver e cancelar */
function semDados(r) {
  const p = { tipo: 'mesa', piso: 0, data: r.dia, hora: HORA_RODIZIO, adultos: 0, bari: 0, c35: 0, c68: 0, bebes: 0, pistas: 1, horas: 0, exclusiva: false, aniv: { on: false }, extras: { kit: 0 } };
  lerRecursos(r.rec).forEach(x => {
    if (x[0] === '1' || x[0] === '2') { p.piso = Number(x[0]); p.adultos = x[1]; }
    else if (x[0][0] === 'k') p.extras.kit = 1;
    else { if (!p.horas) p.hora = x[0].slice(1) + ':00'; p.tipo = 'pista'; p.pistas = x[1]; p.horas++; }
  });
  return { p: p, nome: '', fone: '', det: detalhes(), linhas: [], total: Number(r.valor) || 0, resto: !!p.piso };
}

/* ---------- o que sai do registro ---------- */
function onde(p) { return p.tipo === 'pista' ? (p.piso ? 'Boliche + ' + RODIZIO[p.piso] : 'Boliche avulso, sem rodízio') : RODIZIO[p.piso]; }
const horaDe = p => (p.piso ? HORA_RODIZIO : p.hora);
const bolicheDe = p => (p.tipo === 'pista' ? { pistas: p.pistas, hora: p.hora, horas: p.horas } : null);

/* o link do comprovante. Com Redis, um selo do código; no modo memória, a instância pode ter trocado:
   o selo leva junto (assinado, sem nenhum dado pessoal) o que o comprovante mostra */
function selo(ctx, r) {
  if (ctx.modo === 'redis') return util.hmacB64(ctx.segredo, 'comprovante:' + r.codigo);
  const m = {}; ['dia', 'ate', 'conf', 'semv', 'lib', 'canc', 'mud', 'num', 'valor', 'pagoEm'].forEach(k => { if (r[k]) m[k] = r[k]; });
  return util.assinarObjeto({ c: r.codigo, m: m, p: encurtar(r.dados.p), d: r.dados.det.decor ? 1 : 0, r: r.dados.resto ? 1 : 0 }, ctx.segredo);
}
function lerSelo(ctx, codigo, t) {
  if (ctx.modo === 'redis') return util.iguais(t, util.hmacB64(ctx.segredo, 'comprovante:' + codigo)) ? {} : null;
  const o = util.lerObjetoAssinado(t, ctx.segredo);
  if (!o || o.c !== codigo || !o.m || !Array.isArray(o.p)) return null;
  const r = Object.assign({ codigo: codigo, dados: { p: esticar(o.p), det: { decor: !!o.d }, resto: !!o.r } }, o.m);
  r.estado = estadoDe(r);
  return { copia: r };
}
const link = (ctx, r) => '/reserva/comprovante/?c=' + r.codigo + '&t=' + selo(ctx, r);
/* o objeto `reserva` das rotas do Pix */
const publica = (ctx, r, estado) => ({ estado: estado || r.estado, codigo: r.codigo, comprovante: link(ctx, r) });

/* sem nome, telefone, e-mail nem observação: o link pode ser repassado */
/* sem conseguir calcular, a página mostra só a frase: o comprovante nunca cai por causa disso */
function noCaixa(r) { try { return r.dados.resto ? precos.noCaixa(r.dados.p, r.dia) : null; } catch (e) { util.log('caixa_falhou', { codigo: r.codigo, msg: String(e.message) }, 'erro'); return null; } }
/* pagamentos a mais da mesma reserva, para a equipe devolver: 'numero|valor|pagoEm;…' no campo num2 */
const repetidos = r => String(r.num2 || '').split(';').filter(Boolean).map(x => { const c = x.split('|'); return { num: c[0], valor: Number(c[1]) || 0, pagoEm: c[2] || '' }; });
const gravarRepetidos = l => l.map(x => x.num + '|' + x.valor + '|' + x.pagoEm).join(';');
function comprovante(ctx, r) {
  const d = r.dados, p = d.p;
  return { codigo: r.codigo, estado: r.estado, remarcada: !!r.mud, onde: onde(p), dia: r.dia, hora: horaDe(p), chegadaAte: p.piso && !p.exclusiva ? cal.chegadaAte(r.dia) : null,
    pessoas: pessoas(p), boliche: bolicheDe(p), kit: !!p.extras.kit, decor: !!d.det.decor, exclusiva: !!p.exclusiva, bariatricos: p.bari, criancas: p.c35 + p.c68 + p.bebes,
    aniversario: !!p.aniv.on, pagaResto: !!d.resto, caixa: noCaixa(r), valorPago: Number(r.valor) || 0, numero: r.num || null, pagoEm: r.pagoEm || null };
}
/* a reserva inteira, só para o painel. No modo memória (site público, senha conhecida), nome e telefone vão cortados,
   e um telefone escrito na observação também */
function doPainel(ctx, r) {
  const d = r.dados, p = d.p, memoria = ctx.modo === 'memoria';
  const nome = memoria && !/^Exemplo /.test(d.nome) ? d.nome.split(/\s+/)[0] : d.nome, fone = memoria && d.fone ? '*******' + d.fone.slice(-4) : d.fone;
  return { codigo: r.codigo, estado: r.estado, acimaDaCota: !!r.acima, alerta: r.alerta || null, simulada: ctx.sim, remarcada: !!r.mud, comprovante: link(ctx, r),
    dia: r.dia, hora: horaDe(p), tipo: p.tipo, piso: p.piso, onde: onde(p), pessoas: pessoas(p),
    grupo: { adultos: p.adultos, bari: p.bari, c35: p.c35, c68: p.c68, bebes: p.bebes }, boliche: bolicheDe(p), kit: !!p.extras.kit, decor: !!d.det.decor, exclusiva: !!p.exclusiva,
    aniv: p.aniv.on ? { dia: p.aniv.dia, mes: p.aniv.mes, quem: p.aniv.quem } : null, ocasiao: d.det.ocasiao || '', obs: memoria ? d.det.obs.replace(/\d[\d\s().-]{5,}\d/g, '*******') : d.det.obs, nome: nome, fone: fone,
    linhas: d.linhas.map(l => ({ nome: l.nome, valor: l.valor })), valorPago: Number(r.valor) || 0, devolvido: Number(r.dev) || 0, numero: r.num || null, repetidos: repetidos(r).map(x => x.num), pagoEm: r.pagoEm || null,
    criadaEm: iso(r.seg), lancadaEm: iso(r.lanc), canceladaEm: iso(r.canc), motivoCancelamento: r.cancm || null };
}

module.exports = { ehCodigo, iso, resumo, codigoDe, referenciaDe, codigoDaReferencia, preparar, detalhes, pessoas, consulta, recursos, lerRecursos, encurtar, esticar,
                   estadoDe, fechar, abrir, repetidos, gravarRepetidos, onde, link, lerSelo, publica, comprovante, doPainel };
