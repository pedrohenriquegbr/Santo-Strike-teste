/* Rotas da agenda (vagas, comprovante, painel) e a parte da agenda nas rotas do Pix (criar, status, cancelar, aviso).
   Formato das respostas: notas-time/2026-12-21-reserva-automatica-contrato.md, seções 4 e 5.
   A regra de cada passo está em agenda.js; aqui só se traduz o pedido e a resposta. */
'use strict';
const crypto = require('crypto');
const util = require('./util');
const mp = require('./mercadopago');
const precos = require('./precos');
const base = require('./agenda-base');
const reg = require('./agenda-registro');
const pix = require('./agenda-pix');
const ag = require('./agenda');
const exemplos = require('./agenda-exemplos');
const tagme = require('./tagme-agenda');
const { painel } = require('./agenda-painel');
const { erro } = require('./adaptador');

const CACHE_MS = 15000;                   /* calendário público guardado por instância: um robô não esgota o banco */
const cents = v => Math.round(Number(v) * 100 + 1e-6);
const ok = corpo => ({ status: 200, corpo: Object.assign({ ok: true }, corpo) });
const daAgenda = e => !!e && (e.tipo === 'banco' || e.tipo === 'agenda');
const ehLocal = ip => /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/.test(String(ip || ''));
const calendarios = {};

/* ---------- abrir: null = agenda desligada; lança erro se falta variável ----------
   vender = true nas rotas que dizem se há vaga: pergunta ao TagMe também, quando a API dele estiver liberada */
async function abrir(env, deps, vender) {
  const ctx = base.abrir(env, deps);
  if (!ctx) return null;
  ctx.aoMudar = () => { delete calendarios[ctx.marca]; };
  ctx.tagmeApi = { ligada: tagme.ativa(env), carregar: forcar => tagme.carregar(ctx, forcar) };
  await exemplos.semear(ctx);
  if (vender) await tagme.ligar(ctx);
  return ctx;
}
/* banco fora ou variável faltando vira 503; defeito de programa continua sendo 500 */
function fora(e) {
  if (!daAgenda(e)) throw e;
  util.log('agenda_fora', { msg: String(e.message) }, 'erro');
  return erro(503, 'indisponivel', 'a agenda nao respondeu; tente de novo em instantes');
}
/* Pix de verdade sem a assinatura do aviso de pagamento: quem pagasse e fechasse a página ficaria sem confirmação.
   Então o site não mostra vagas nem cobra; o painel e os comprovantes de quem já pagou continuam */
function exigirAviso(env) {
  if (util.modoMP(env) !== 'mp' || String(env.MP_WEBHOOK_SECRET || '').trim()) return;
  util.log('agenda_indisponivel', { falta: 'MP_WEBHOOK_SECRET' }, 'erro');
  throw Object.assign(new Error('agenda: falta MP_WEBHOOK_SECRET'), { tipo: 'agenda' });
}
const rota = (funcao, vender) => async (entrada, env, deps) => { try { return await funcao(await abrir(env, deps, vender), entrada, env); } catch (e) { return fora(e); } };

/* ---------- GET e POST ?rota=vagas ---------- */
const semAuto = motivo => ok({ auto: false, motivo: motivo });
const vagas = rota(async (ctx, entrada, env) => {
  if (!ctx || !util.modoMP(env)) return semAuto('desligada');
  exigirAviso(env);
  if (entrada.metodo === 'POST') return cabe(ctx, entrada.corpo);
  const g = calendarios[ctx.marca];
  if (ctx.modo === 'redis' && g && ctx.agora >= g.em && ctx.agora - g.em < CACHE_MS) return { status: 200, corpo: g.corpo };
  let b = await base.ler(ctx);
  if (await ag.varrer(ctx, b.seg, { max: 3 })) b = await base.ler(ctx);
  const corpo = b.cfg.ligada ? base.calendario(b) : semAuto('pausada').corpo;
  calendarios[ctx.marca] = { em: ctx.agora, corpo: corpo };
  return { status: 200, corpo: corpo };
}, true);
async function cabe(ctx, c) {
  const p = reg.preparar(c && c.pedido, ctx.hoje);
  if (p.erro) return erro(400, 'dados_invalidos', 'pedido invalido: ' + p.erro);
  const q = reg.consulta(p.pedido);
  let b = await base.ler(ctx);
  if (!b.cfg.ligada) return semAuto('pausada');
  let n = base.avaliar(b, q);
  /* antes de dizer que não cabe, solta o que venceu naquele dia */
  if (n && await ag.varrer(ctx, b.seg, { max: 5, serve: s => s.dia === q.dia })) { b = await base.ler(ctx); n = base.avaliar(b, q); }
  return ok(n ? Object.assign({ auto: true, cabe: false }, n, { outrosDias: base.outrosDias(b, q) }) : { auto: true, cabe: true });
}

/* ---------- GET ?rota=comprovante&c=&t= ---------- */
const comprovante = rota(async (ctx, entrada) => {
  const c = entrada.query.c, t = entrada.query.t;
  if (!ctx) return erro(404, 'nao_encontrado', 'agenda desligada');
  const selo = reg.ehCodigo(c) && typeof t === 'string' ? reg.lerSelo(ctx, c, t) : null;
  if (!selo) return erro(403, 'token_invalido', 'codigo ou token errado');
  let r = await ag.lerRegistro(ctx, c);
  /* modo memória: outra instância não conhece a reserva, ou só conhece a parte antes do pagamento */
  if (selo.copia && (!r || ((r.estado === 'segurada' || r.estado === 'liberada') && selo.copia.estado !== 'segurada'))) r = selo.copia;
  if (!r) return erro(404, 'nao_encontrado', 'reserva nao existe mais');
  return ok({ modo: ctx.sim ? 'simulado' : 'mp', reserva: reg.comprovante(ctx, r) });
});

/* ---------- ?rota=painel ---------- */
const rotaPainel = rota(async (ctx, entrada) => (ctx ? painel(ctx, entrada) : erro(503, 'painel_desligado', 'a agenda esta desligada neste site')));

/* ---------- pix-criar, origem "reserva" ----------
   d = { c, nome, fone, email, host, segredo, conferirValor(valor), semEmail(), responder(pg, preco) }: as três últimas são
   as mesmas conferências e a mesma resposta das outras cobranças. Devolve null com a agenda desligada. */
const HTTP = { sem_vaga: 409, pausada: 409, tentativa_encerrada: 409, ja_pago: 409, muitas_reservas: 429, muitas_tentativas: 429, indisponivel: 503 };
function recusar(ctx, x) {
  const extra = {};
  if (x.erro === 'sem_vaga') Object.assign(extra, { motivo: x.motivo, livres: x.livres == null ? null : x.livres, hora: x.hora || null, outrosDias: x.outrosDias || [] });
  if (x.erro === 'ja_pago') Object.assign(extra, { numero: x.r.num, valor: Number(x.r.valor), codigo: x.r.codigo, reserva: reg.publica(ctx, x.r) });
  return erro(HTTP[x.erro], x.erro, 'reserva recusada: ' + (x.motivo || x.erro), extra);
}
async function criar(entrada, env, deps, d) {
  try {
    const ctx = await abrir(env, deps, true);
    if (ctx) exigirAviso(env);
    return ctx ? await criarNaAgenda(ctx, entrada, d) : null;
  } catch (e) { return fora(e); }
}
async function criarNaAgenda(ctx, entrada, d) {
  const c = d.c, x = reg.preparar(c.pedido, ctx.hoje);
  if (x.erro) return erro(400, 'dados_invalidos', 'pedido invalido: ' + x.erro);
  const q = reg.consulta(x.pedido);
  if (ctx.sim) { const s = await simularRecusa(ctx, c.simular, q); if (s) return s; }
  let preco;
  try { preco = precos.calcular(x.pedido, ctx.hoje); } catch (e) {
    if (e.codigo !== 'dados_invalidos') throw e;
    /* dia que já passou ou kit no sábado: é falta de vaga, e não pedido torto */
    const b = await base.ler(ctx), n = base.avaliar(b, q);
    return n ? recusar(ctx, Object.assign({ erro: 'sem_vaga', outrosDias: base.outrosDias(b, q) }, n)) : erro(400, 'dados_invalidos', 'pedido invalido: ' + e.message);
  }
  const torto = d.conferirValor(preco.total) || d.semEmail();
  if (torto) return torto;
  const f = await ag.segurar(ctx, {
    tentativa: c.tentativa, pedido: x.pedido, nome: d.nome, fone: d.fone, det: reg.detalhes(c.detalhes || c.pedido.detalhes), linhas: preco.linhas, total: preco.total, resto: preco.pagaResto,
    ip: ctx.modo === 'memoria' && ehLocal(entrada.ip) ? '' : entrada.ip          /* teste no próprio computador: todas as pessoas têm o mesmo IP */
  }, ctx.sim ? async r => cobrarSimulado(ctx, r, d, preco) : (r, nova) => cobrarMP(ctx, r, nova, d, preco));
  if (f.erro) return recusar(ctx, f);
  return { status: 200, corpo: Object.assign({}, f.corpo, { codigo: f.r.codigo, reserva: { estado: 'segurada', ate: f.corpo.expiraEm } }) };
}
/* só no simulado: o painel de teste pede cada recusa para ver a tela */
async function simularRecusa(ctx, simular, q) {
  const m = { lotado: { motivo: 'lotado', livres: 0 }, kit: { motivo: 'kit' } };
  if (simular === 'pausada' || simular === 'muitas_reservas') return recusar(ctx, { erro: simular });
  return typeof simular === 'string' && Object.prototype.hasOwnProperty.call(m, simular) ? recusar(ctx, Object.assign({ erro: 'sem_vaga', outrosDias: base.outrosDias(await base.ler(ctx), q) }, m[simular])) : null;
}
/* o id do Pix simulado leva, assinado, o pedido sem dado pessoal: outra instância refaz a reserva com ele */
function cobrarSimulado(ctx, r, d, preco) {
  const numero = 'SIM-' + crypto.createHash('sha256').update(d.c.tentativa).digest('hex').slice(0, 8).toUpperCase(), expiraEm = reg.iso(r.ate);
  const id = 'sim.' + util.assinarObjeto({ v: preco.total, e: expiraEm, n: numero, o: 'reserva', c: r.codigo, t: null, r: reg.encurtar(r.dados.p), x: r.dados.det.decor ? 1 : 0 }, d.segredo);
  return { pix: numero, corpo: { ok: true, modo: 'simulado', id: id, token: util.tokenDe(id, d.segredo), valor: preco.total, descricao: preco.descricao,
    copiaECola: 'SIMULADO-SANTO-STRIKE-TESTE-NAO-E-UM-PIX-REAL-' + numero, qrImagem: null, expiraEm: expiraEm } };
}

/* Cria o Pix, ou recupera o que esta tentativa já criou. A vaga já está segurada e a trava da reserva, na mão.
   nova = nenhuma chamada anterior pediu este Pix. Só com `nova` uma recusa do Mercado Pago prova que não existe cobrança. */
const recusaClara = s => s >= 400 && s < 500 && [408, 409, 423, 425, 429].indexOf(s) < 0;
async function cobrarMP(ctx, r, nova, d, preco) {
  const env = ctx.env, curto = util.comTempo(ctx.deps, 4000), falhou = (evento, e) => util.log(evento, { codigo: r.codigo, msg: String(e.message), status: e.status }, 'erro');
  const usar = pg => {
    if (pix.pago(pg)) return { pago: pg };
    if (!pix.vivo(pg) || (pg.expiraEm && ctx.agora >= Date.parse(pg.expiraEm))) return { encerrar: pg };
    if (cents(pg.valor) !== cents(preco.total) || !pg.copiaECola) { util.log('mp_cobranca_inesperada', { codigo: r.codigo, pagamento: pg.id, valor: pg.valor }, 'erro'); return {}; }
    return { pix: pg.id, corpo: d.responder(pg, preco) };
  };
  try {
    if (r.pix) { const pg = await mp.buscarPagamento(env, r.pix, curto); return pg ? usar(pg) : {}; }
    if (!nova) {
      const l = await mp.buscarPorReferencia(env, r.ref, curto), achado = l.find(pix.pago) || l.find(pix.vivo);
      if (achado) return usar(achado.copiaECola || pix.pago(achado) ? achado : (await mp.buscarPagamento(env, achado.id, curto)) || achado);
    }
  } catch (e) { falhou('mp_busca_falhou', e); return {}; }
  const p = r.dados.p;
  let pg;
  try {
    pg = await mp.criarPix(env, { valor: preco.total, descricao: preco.descricao, tentativa: d.c.tentativa, idemExtra: 'reserva|' + cents(preco.total) + '|' + r.ref, email: d.email, nome: d.nome,
      externalReference: r.ref, metadata: { origem: 'reserva', codigo: r.codigo, resumo: (p.tipo + ' ' + p.data + ' ' + p.hora + ' ' + reg.pessoas(p) + 'p').slice(0, 100) },
      notificationUrl: mp.urlWebhook(env, d.host), agora: Number(r.ate) - mp.VALIDADE_MS }, util.comTempo(ctx.deps, 7000));
  } catch (e) { falhou('mp_criar_falhou', e); return nova && recusaClara(e.status) ? { recusado: true } : {}; }
  const u = usar(pg);
  if (u.corpo) util.log('pix_criado', { modo: 'mp', origem: 'reserva', codigo: r.codigo, valor: preco.total, pagamento: pg.id });
  return u;
}

/* o `estado` que acompanha cada `status` (contrato, 4.4): Pix que não foi pago diz "liberada" mesmo quando a vaga ainda espera a varredura */
function estadoNaTela(status, estado) {
  if (estado === 'confirmada' || estado === 'sem_vaga' || status === 'aprovado') return estado;
  return status === 'pendente' ? 'segurada' : status === 'estornado' ? 'cancelada' : 'liberada';
}

/* ---------- pix-status e pix-cancelar no Pix simulado ----------
   d = objeto assinado do id. Quem manda é o registro; `simular` empurra a reserva até o estado pedido.
   Devolve { status, pagoEm, reserva } ou null (agenda desligada, ou id criado sem a agenda). */
async function simulado(env, deps, d, simular, descartado) {
  if (d.o !== 'reserva' || !Array.isArray(d.r)) return null;
  const ctx = await abrir(env, deps);
  if (!ctx || !ctx.sim) return null;
  const p = reg.esticar(d.r), codigo = d.c, venceu = ctx.agora > Date.parse(d.e), pg = { id: d.n, valor: d.v, pagoEm: reg.iso(ctx.agora), devolvido: 0 };
  let preco; try { preco = precos.calcular(p, ctx.hoje); } catch (e) { preco = { linhas: [], pagaResto: !!p.piso }; }
  await ag.refazer(ctx, { codigo: codigo, pedido: p, decor: !!d.x, ate: Date.parse(d.e), linhas: preco.linhas, total: d.v, resto: preco.pagaResto });
  let f;
  if (descartado) f = await ag.liberar(ctx, codigo);
  else if (simular === 'aprovado' || simular === 'manual') f = await ag.confirmar(ctx, codigo, pg);
  else if (simular === 'semvaga') f = await ag.simularSemVaga(ctx, codigo, pg);
  else if (simular === 'estornado') f = await ag.estornar(ctx, codigo, Object.assign(pg, { devolvido: d.v }));
  else if (simular === 'recusado' || simular === 'expirado' || (venceu && simular !== 'conferindo')) f = await ag.liberar(ctx, codigo);
  const r = (f && f.r) || await ag.lerRegistro(ctx, codigo);
  if (!r) return null;
  if (simular === 'conferindo' && r.estado === 'segurada') return { status: 'aprovado', pagoEm: reg.iso(ctx.agora), reserva: reg.publica(ctx, r, 'conferindo') };
  const status = r.estado === 'segurada' ? 'pendente' : r.estado === 'liberada' ? (descartado || simular === 'recusado' || !(venceu || simular === 'expirado') ? 'recusado' : 'expirado')
    : r.estado === 'cancelada' ? (!r.num ? 'recusado' : r.cancm === 'estorno' ? 'estornado' : 'aprovado') : 'aprovado';
  return { status: status, pagoEm: status === 'aprovado' ? r.pagoEm : null, reserva: reg.publica(ctx, r, estadoNaTela(status, r.estado)) };
}

/* ---------- pix-status, pix-cancelar e aviso do Mercado Pago no Pix de verdade ----------
   Leva para a agenda o que o Mercado Pago disse e devolve o objeto `reserva` da tela.
   null = este Pix não é da agenda (origem tagme, agenda desligada) ou o registro não existe mais. */
async function doPagamento(env, deps, pg, status) {
  const codigo = reg.codigoDaReferencia(pg.externalReference);
  if (!codigo) return null;
  let ctx = null;
  try {
    ctx = await abrir(env, deps);
    if (!ctx || ctx.modo !== 'redis') return null;
    if (status === 'pendente') return reg.publica(ctx, { codigo: codigo }, 'segurada');     /* Pix pendente = vaga segurada: nem consulta o banco */
    const f = await ag.acertar(ctx, codigo, pg);
    return f ? reg.publica(ctx, { codigo: codigo }, estadoNaTela(status, f.estado)) : null;
  } catch (e) {
    if (!daAgenda(e)) throw e;
    util.log('agenda_fora', { codigo: codigo, msg: String(e.message) }, 'erro');
    return status !== 'aprovado' ? null : ctx ? reg.publica(ctx, { codigo: codigo }, 'conferindo') : { estado: 'conferindo', codigo: codigo, comprovante: null };
  }
}
/* true = tudo certo (ou nada a fazer). false = a agenda não respondeu ou está ocupada: 503, e o Mercado Pago avisa de novo */
async function aviso(env, deps, pg) {
  const codigo = reg.codigoDaReferencia(pg.externalReference);
  if (!codigo) return true;
  try {
    const ctx = await abrir(env, deps);
    if (!ctx || ctx.modo !== 'redis') { util.log('aviso_sem_agenda', { codigo: codigo, pagamento: pg.id }, 'erro'); return true; }
    const f = await ag.acertar(ctx, codigo, pg);
    return !(f && (f.estado === 'conferindo' || f.incerto));
  } catch (e) {
    if (!daAgenda(e)) throw e;
    util.log('agenda_fora', { codigo: codigo, msg: String(e.message) }, 'erro');
    return false;
  }
}

module.exports = { abrir, vagas, comprovante, painel: rotaPainel, criar, simulado, doPagamento, aviso };
