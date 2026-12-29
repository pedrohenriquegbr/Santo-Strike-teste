/* Rota do painel da equipe (?rota=painel): sessão, resumo, listas, busca e ações.
   Formato de cada chamada: notas-time/2026-12-21-reserva-automatica-contrato.md, seção 5.
   Nome, telefone e observação só saem daqui, com sessão válida, e nunca vão para log nem para a URL. */
'use strict';
const util = require('./util');
const banco = require('./banco');
const cal = require('./calendario');
const precos = require('./precos');
const base = require('./agenda-base');
const reg = require('./agenda-registro');
const ag = require('./agenda');
const { erro } = require('./adaptador');

const COOKIE = 'ss_painel', SESSAO_S = 43200, SENHA_DEMO = 'strike', ERROS_MAX = 10, ERROS_S = 900;
const ok = (corpo, cabecalhos) => ({ status: 200, corpo: Object.assign({ ok: true }, corpo), cabecalhos: cabecalhos });
const invalido = msg => erro(400, 'dados_invalidos', msg);
const inteiro = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/* ---------- senha e sessão ----------
   Cookie = { e: vencimento } assinado com uma chave que depende da senha atual: trocar a senha derruba todas as sessões. */
function senhaDe(ctx) {
  const s = String(ctx.env.PAINEL_SENHA || '');
  if (s.length >= 8) return { senha: s, demo: false };
  return !s && ctx.modo === 'memoria' ? { senha: SENHA_DEMO, demo: true } : null;
}
const chaveSessao = (ctx, senha) => util.hmacHex(ctx.segredo, 'painel:' + senha);
function cookie(entrada, valor, idade) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(entrada.host || ''));
  return { 'Set-Cookie': COOKIE + '=' + valor + '; Path=/api/; Max-Age=' + idade + '; HttpOnly; SameSite=Strict' + (local ? '' : '; Secure') };
}
function temSessao(ctx, senha, headers) {
  const m = String((headers && headers.cookie) || '').split(/;\s*/).find(p => p.indexOf(COOKIE + '=') === 0);
  const o = m ? util.lerObjetoAssinado(m.slice(COOKIE.length + 1), chaveSessao(ctx, senha)) : null;
  return !!(o && o.e > ctx.agora);
}
/* o contador fica na agenda, e não na memória da função: vale para todas as instâncias. Conta antes de conferir,
   para uma rajada em paralelo não passar do limite */
async function entrar(ctx, s, entrada) {
  const chave = ctx.k.senha(reg.resumo(ctx, 'ip', entrada.ip || '')), extra = s.demo ? { demo: true } : {};
  const n = (await ctx.tx([['SET', chave, 0, 'NX', 'EX', ERROS_S], ['INCR', chave]]))[1];
  if (Number(n) > ERROS_MAX) { util.log('painel_bloqueado', {}, 'erro'); return Object.assign(erro(429, 'muitas_tentativas', 'muitas senhas erradas; espere 15 minutos', extra), { cabecalhos: { 'Retry-After': String(ERROS_S) } }); }
  const veio = typeof entrada.corpo.senha === 'string' ? entrada.corpo.senha : '';
  if (!util.iguais(util.hmacHex(ctx.segredo, veio), util.hmacHex(ctx.segredo, s.senha))) { util.log('painel_senha_errada', {}); return erro(401, 'senha_errada', 'senha errada', extra); }
  await ctx.cmd(['DEL', chave]);
  util.log('painel_entrou', {});
  return ok({}, cookie(entrada, util.assinarObjeto({ e: ctx.agora + SESSAO_S * 1000 }, chaveSessao(ctx, s.senha)), SESSAO_S));
}

/* ---------- leitura ---------- */
async function registros(ctx, codigos) {
  const l = [];
  for (let i = 0; i < codigos.length; i += 50) {
    const parte = codigos.slice(i, i + 50), r = await ctx.tx(parte.map(c => ['HGETALL', ctx.k.res(c)]));
    parte.forEach((c, n) => { const x = reg.abrir(ctx, c, r[n]); if (x) l.push(x); });
  }
  return l;
}
const lerTudo = async ctx => {
  const meses = cal.meses(ctx.hoje, ctx.ate), l = base.leituras(ctx, meses);
  const r = await ctx.tx(l.concat([['HGETALL', ctx.k.lancar], ['HGETALL', ctx.k.semvaga]]));
  return Object.assign(base.montar(ctx, meses, r), { lancar: banco.mapa(r[l.length]), semvaga: banco.mapa(r[l.length + 1]) });
};
const publicarConfig = c => ({ ligada: c.ligada, lotacao: c.lotacao, cota: c.cota, pistas: c.pistas, grupoMax: c.grupoMax, hojeMax: c.hojeMax, hojeAte: c.hojeAte, avisoUltimas: c.avisoUltimas, usarTagme: c.usarTagme });

/* pergunta de novo ao Mercado Pago por confirmadas futuras (estorno sem aviso), no máximo a cada 10 min por instância */
const conferidas = {};
async function conferirEstornos(ctx, codigos, max, marca) {
  if (ctx.sim || !codigos.length || Date.now() - (conferidas[marca] || 0) < 600000) return false;
  conferidas[marca] = Date.now();
  await ag.reconferir(ctx, codigos, max);
  return true;
}
const confirmadas = b => Object.keys(b.oc).reduce((l, dia) => (dia < b.hoje ? l : l.concat(Object.keys(b.oc[dia].cods).filter(c => b.oc[dia].cods[c] === 'C'))), []);

async function resumo(ctx) {
  let b = await lerTudo(ctx);
  const [soltas, conferiu] = await Promise.all([ag.varrer(ctx, b.seg, { max: 10 }), conferirEstornos(ctx, confirmadas(b), 5, ctx.marca)]);
  if (soltas || conferiu) b = await lerTudo(ctx);
  await limpar(ctx, b);
  const api = ctx.tagmeApi.ligada ? await ctx.tagmeApi.carregar() : null;
  const dias = cal.dias(ctx.hoje, ctx.ate).map(dia => {
    const v = base.contas(b, dia), o = { dia: dia, especial: v.especial, casaFecha: v.casaFecha, r: {}, p: v.p, k: v.k, reservas: Object.keys(v.cods).filter(c => v.cods[c] === 'C').length };
    [1, 2].forEach(n => { const r = v.r[n]; o.r[n] = { site: r.site, segurada: r.segurada, tagme: r.tagme, cota: r.cota, cotaPropria: r.cotaPropria, livres: r.livres, fechado: r.fechado }; });
    return o;
  });
  return ok({ modo: ctx.sim ? 'simulado' : 'real', armazenamento: ctx.modo, hoje: ctx.hoje, agora: reg.iso(ctx.agora), config: publicarConfig(b.cfg),
    tagme: { em: api ? reg.iso(api.em) : b.bruto.tagmeEm || null, fonte: api ? 'api' : b.bruto.tagmeFonte || null, api: ctx.tagmeApi.ligada },
    aLancar: Object.keys(b.lancar).length, semVaga: Object.keys(b.semvaga).length, dias: dias });
}
/* tira o que já passou: dias antigos da configuração, "falta lançar" de visita que já foi, "sem vaga" cujo registro já sumiu */
async function limpar(ctx, b) {
  const velho = cal.somarDias(ctx.hoje, -7), sumiu = cal.somarDias(ctx.hoje, -60), campos = [];
  Object.keys(b.dias).forEach(d => { if (d < velho) Object.keys(b.dias[d]).forEach(c => campos.push(d + '|' + c)); });
  const passou = Object.keys(b.lancar).filter(c => b.lancar[c] < ctx.hoje), semReg = Object.keys(b.semvaga).filter(c => b.semvaga[c] < sumiu);
  passou.forEach(c => delete b.lancar[c]); semReg.forEach(c => delete b.semvaga[c]);
  const cmds = [[ctx.k.dias, campos], [ctx.k.lancar, passou], [ctx.k.semvaga, semReg]].filter(x => x[1].length).map(x => ['HDEL', x[0]].concat(x[1]));
  if (cmds.length) await ctx.tx(cmds);
}

const ORDEM = { confirmada: 0, sem_vaga: 1, segurada: 2, cancelada: 3 };
const porChegada = (a, b) => (a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : ORDEM[a.estado] - ORDEM[b.estado] || Number(a.seg) - Number(b.seg));
const saida = (ctx, l) => l.map(r => reg.doPainel(ctx, r));

async function doDia(ctx, dia) {
  if (!cal.valido(dia)) return invalido('dia invalido');
  const ler = async () => {
    const mes = cal.mesDe(dia), l = await ctx.tx([['HGETALL', ctx.k.dia(dia)], ['HGETALL', ctx.k.oc(mes)]]), d = dia.slice(8) + '|', noDia = Object.keys(banco.mapa(l[0])), ocupa = {};
    Object.keys(banco.mapa(l[1])).forEach(k => { if (k.indexOf(d) === 0) ocupa[k.split('|')[2]] = 1; });
    return { ocupa: Object.keys(ocupa), rs: await registros(ctx, Array.from(new Set(noDia.concat(Object.keys(ocupa))))) };
  };
  let x = await ler();
  if (await conferirEstornos(ctx, x.rs.filter(r => r.estado === 'confirmada' && r.dia === dia).map(r => r.codigo), 10, ctx.marca + dia)) x = await ler();
  await sarar(ctx, dia, x);
  return ok({ dia: dia, reservas: saida(ctx, x.rs.filter(r => r.dia === dia && r.estado !== 'liberada').sort(porChegada)) });
}
/* o registro manda: ocupação que sobrou num dia (mudança de data que caiu no meio, registro que já sumiu) é apagada aqui */
async function sarar(ctx, dia, x) {
  for (const c of x.ocupa) {
    const serve = r => r && r.dia === dia && (r.estado === 'confirmada' || r.estado === 'segurada');
    if (serve(x.rs.find(r => r.codigo === c))) continue;
    const t = await ag.travar(ctx, c, 0);
    if (!t) continue;                                     /* alguém está mexendo nela agora: não é sobra */
    try {
      const r = await ag.lerRegistro(ctx, c);
      if (serve(r)) continue;
      const mes = cal.mesDe(dia), campos = Object.keys(banco.mapa(await ctx.cmd(['HGETALL', ctx.k.oc(mes)]))).filter(k => k.indexOf(dia.slice(8) + '|') === 0 && k.split('|')[2] === c);
      if (campos.length) await ctx.cmd(['HDEL', ctx.k.oc(mes)].concat(campos));
      util.log('ocupacao_orfa_apagada', { codigo: c, dia: dia });
    } finally { await t.soltar(); }
  }
}

async function lista(ctx, nome, q) {
  if (nome === 'importador') return importador(ctx, q.de, q.ate);
  if (nome === 'recentes') {
    const h = banco.mapa(await ctx.cmd(['HGETALL', ctx.k.recentes])), l = Object.keys(h).sort((a, b) => h[b] - h[a]);
    if (l.length > 100) await ctx.cmd(['HDEL', ctx.k.recentes].concat(l.slice(60)));
    return ok({ reservas: saida(ctx, (await registros(ctx, l.slice(0, 30))).filter(r => r.estado === 'confirmada')) });
  }
  if (nome !== 'alancar' && nome !== 'semvaga') return invalido('lista desconhecida');
  const chave = nome === 'alancar' ? ctx.k.lancar : ctx.k.semvaga, h = banco.mapa(await ctx.cmd(['HGETALL', chave]));
  const cods = Object.keys(h).filter(c => nome === 'semvaga' || h[c] >= ctx.hoje).sort((a, b) => (h[a] < h[b] ? -1 : h[a] > h[b] ? 1 : 0)).slice(0, 100);
  const rs = await registros(ctx, cods), vale = r => (nome === 'semvaga' ? r.estado === 'sem_vaga' : r.estado === 'confirmada' && !r.lanc);
  /* o que não é mais desta lista sai dela, para o contador bater com o que aparece */
  const fora = cods.filter(c => { const r = rs.find(x => x.codigo === c); return !r || !vale(r); });
  if (fora.length) await ctx.cmd(['HDEL', chave].concat(fora));
  return ok({ reservas: saida(ctx, rs.filter(vale).sort(porChegada)) });
}
const abrirResumo = (ctx, codigo, t) => (t ? util.decifrar(util.chaveDe(ctx.segredo, 'agenda-cifra'), t, 'dia:' + codigo) : null);
const foneDe = (ctx, f) => (ctx.modo === 'memoria' && f ? '*******' + String(f).slice(-4) : f);

/* confirmadas do período, para o arquivo do TagMe não contar duas vezes quem já está na conta do site */
async function importador(ctx, de, ate) {
  if (!cal.valido(de) || !cal.valido(ate) || ate < de || cal.distancia(de, ate) > 200) return invalido('periodo invalido');
  const dias = cal.dias(de, ate), meses = cal.meses(de, ate), itens = [];
  const l = await ctx.tx(dias.map(d => ['HGETALL', ctx.k.dia(d)]).concat(meses.map(m => ['HGETALL', ctx.k.oc(m)])));
  const paga = {};
  meses.forEach((m, i) => { const h = banco.mapa(l[dias.length + i]); Object.keys(h).forEach(k => { const p = k.split('|'); if (h[k][0] === 'C') paga[m + '-' + p[0] + '|' + p[2]] = 1; }); });
  dias.forEach((d, i) => {
    const h = banco.mapa(l[i]);
    Object.keys(h).forEach(c => { const s = paga[d + '|' + c] ? abrirResumo(ctx, c, h[c]) : null; if (s) itens.push({ codigo: c, dia: d, piso: s.s, pessoas: s.q, fone: foneDe(ctx, s.f) }); });
  });
  return ok({ itens: itens });
}

/* por nome (sem acento), telefone ou código, de hoje em diante, até 20 */
async function buscar(ctx, c) {
  const texto = typeof c.texto === 'string' ? c.texto.trim().slice(0, 80) : '', nome = ag.semAcento(texto), numero = texto.replace(/\D/g, '');
  const cod = 'SS-' + texto.toUpperCase().replace(/^SS-?/, '').replace(/[^0-9A-Z]/g, '');
  if (nome.length < 2) return invalido('texto curto demais');
  const porCodigo = reg.ehCodigo(cod) ? await registros(ctx, [cod]) : [];
  const porFone = numero.length >= 4 && !/[a-z]/.test(nome), alvo = numero.length > 11 && numero.indexOf('55') === 0 ? numero.slice(2) : numero;
  const bate = (n, f) => (porFone ? String(f || '').indexOf(alvo) >= 0 : ag.semAcento(n).indexOf(nome) >= 0);
  const dias = cal.dias(ctx.hoje, ctx.ate), l = await ctx.tx(dias.map(d => ['HGETALL', ctx.k.dia(d)]).concat([['HGETALL', ctx.k.seg]])), cods = [];
  dias.forEach((d, i) => { const h = banco.mapa(l[i]); Object.keys(h).forEach(k => { const s = abrirResumo(ctx, k, h[k]); if (s && bate(s.n, s.f)) cods.push(k); }); });
  const seguradas = (await registros(ctx, Object.keys(banco.mapa(l[dias.length])).slice(0, 200))).filter(r => bate(r.dados.nome, r.dados.fone));
  const achados = {};
  porCodigo.concat(await registros(ctx, cods.slice(0, 60)), seguradas).forEach(r => { if (r.dia >= ctx.hoje && r.estado !== 'liberada') achados[r.codigo] = r; });
  return ok({ reservas: saida(ctx, Object.keys(achados).map(k => achados[k]).sort(porChegada).slice(0, 20)) });
}

/* ---------- ações ---------- */
const FAIXAS = { pistas: [0, 20], grupoMax: [1, 200], hojeMax: [0, 200], avisoUltimas: [0, 200] };
async function config(ctx, c) {
  const n = c.config, campos = [], modo = ctx.sim ? 'sim' : 'real';
  if (!n || typeof n !== 'object' || Array.isArray(n)) return invalido('config ausente');
  for (const k of Object.keys(n)) {
    const v = n[k];
    if (k === 'ligada' || k === 'usarTagme') { if (typeof v !== 'boolean') return invalido(k); campos.push(k === 'ligada' ? 'ligada:' + modo : k, v ? 1 : 0); }
    else if (k === 'lotacao' || k === 'cota') {
      if (!v || typeof v !== 'object' || !Object.keys(v).length) return invalido(k);
      for (const p of Object.keys(v)) { if ((p !== '1' && p !== '2') || !inteiro(v[p], 0, 2000)) return invalido(k); campos.push(k + p, v[p]); }
    } else if (k === 'hojeAte') { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return invalido(k); campos.push(k, v); }
    else if (FAIXAS[k]) { if (!inteiro(v, FAIXAS[k][0], FAIXAS[k][1])) return invalido(k); campos.push(k, v); }
    else return invalido('config desconhecida: ' + k.slice(0, 30));
  }
  if (!campos.length) return invalido('config vazia');
  /* ligar a venda de verdade exige que alguém tenha escolhido a cota: o 30 e 30 de fábrica não vale como escolha */
  if (n.ligada === true && !ctx.sim) {
    const h = banco.mapa(await ctx.cmd(['HGETALL', ctx.k.config])), tem = p => h['cota' + p] != null || (n.cota && n.cota[p] != null);
    if (!tem(1) || !tem(2)) return erro(400, 'cota_indefinida', 'salve a cota dos dois rodizios antes de ligar');
  }
  const l = await ctx.tx([['HSET', ctx.k.config].concat(campos), ['HGETALL', ctx.k.config]]);
  avisar(ctx, 'config', { campos: Object.keys(n).join(',') });
  return ok({ config: publicarConfig(base.lerConfig(banco.mapa(l[1]), ctx.sim)) });
}
function avisar(ctx, acao, campos) { ctx.aoMudar(); util.log('painel_' + acao, campos); }

function periodo(ctx, c) {
  if (!cal.valido(c.de) || !cal.valido(c.ate) || c.ate < c.de || c.ate < ctx.hoje) return null;
  const de = c.de < ctx.hoje ? ctx.hoje : c.de;
  return cal.distancia(de, c.ate) > 200 || cal.distancia(ctx.hoje, c.ate) > 400 || [0, 1, 2].indexOf(c.rodizio) < 0 ? null : cal.dias(de, c.ate);
}
/* fecha primeiro e só então lê as seguradas, na mesma transação: quem segurar depois já vê o dia fechado */
async function fechar(ctx, c) {
  const dias = periodo(ctx, c), n = c.rodizio;
  if (!dias) return invalido('periodo ou rodizio invalido');
  const meses = cal.meses(dias[0], dias[dias.length - 1]), antes = (await base.ler(ctx, ctx.hoje)).dias, cmds = [], fechados = {};
  dias.forEach(d => {
    const x = antes[d] || {}, abre = cal.casaAbre(d);
    if (!abre && x.e !== '1') return;                     /* a casa já não abre nesse dia */
    const dois = n === 0 || x['f' + (3 - n)] === '1';
    fechados[d] = dois ? 'inteiro' : 'rodizio';
    if (!abre && dois) cmds.push(['HDEL', ctx.k.dias, d + '|e', d + '|f1', d + '|f2']);     /* desfaz a abertura especial */
    else cmds.push(['HSET', ctx.k.dias].concat(n ? [d + '|f' + n, 1] : [d + '|f1', 1, d + '|f2', 1]));
  });
  const l = await ctx.tx(cmds.concat(base.leituras(ctx, meses))), b = base.montar(ctx, meses, l.slice(cmds.length));
  const alvo = Object.keys(b.seg).filter(k => { const s = ag.lerSegurada(b.seg[k]); return fechados[s.dia] === 'inteiro' || (fechados[s.dia] && reg.lerRecursos(s.rec).some(x => x[0] === String(n))); });
  let cancelados = 0;
  for (let i = 0; i < alvo.length; i += 10) {
    await Promise.all(alvo.slice(i, i + 10).map(k => ag.liberar(ctx, k, { equipe: true }).then(f => { if (f.estado === 'cancelada') cancelados++; },
      e => util.log('fechar_falhou', { codigo: k, msg: String(e.message) }, 'erro'))));
  }
  const pagas = await contarPagas(ctx, meses, fechados, n);
  avisar(ctx, 'fechar', { de: dias[0], ate: dias[dias.length - 1], rodizio: n, pixCancelados: cancelados });
  return ok({ reservas: pagas, pixCancelados: cancelados });
}
/* confirmadas que já existem no período e continuam valendo */
async function contarPagas(ctx, meses, fechados, n) {
  const l = await ctx.tx(meses.map(m => ['HGETALL', ctx.k.oc(m)])), cods = {};
  meses.forEach((m, i) => { const h = banco.mapa(l[i]); Object.keys(h).forEach(k => { const p = k.split('|'); if (h[k][0] === 'C' && fechados[m + '-' + p[0]] && (n === 0 || p[1] === String(n))) cods[p[2]] = 1; }); });
  return Object.keys(cods).length;
}
async function abrirDias(ctx, c) {
  const dias = periodo(ctx, c), n = c.rodizio;
  if (!dias) return invalido('periodo ou rodizio invalido');
  const antes = (await base.ler(ctx, ctx.hoje)).dias, cmds = [];
  dias.forEach(d => {
    const x = antes[d] || {};
    if (!cal.casaAbre(d) && x.e !== '1') {                /* abertura especial: só o que a equipe pediu abre */
      cmds.push(['HSET', ctx.k.dias, d + '|e', 1].concat(n ? [d + '|f' + (3 - n), 1] : []), ['HDEL', ctx.k.dias].concat(n ? [d + '|f' + n] : [d + '|f1', d + '|f2']));
    } else cmds.push(['HDEL', ctx.k.dias].concat(n ? [d + '|f' + n] : [d + '|f1', d + '|f2']));
  });
  await ctx.tx(cmds);
  avisar(ctx, 'abrir', { de: dias[0], ate: dias[dias.length - 1], rodizio: n });
  return ok({});
}
async function cota(ctx, c) {
  if (!cal.valido(c.dia) || (c.rodizio !== 1 && c.rodizio !== 2) || !(c.cota === null || inteiro(c.cota, 0, 2000))) return invalido('dia, rodizio ou cota invalido');
  const campo = c.dia + '|c' + c.rodizio;
  await ctx.cmd(c.cota === null ? ['HDEL', ctx.k.dias, campo] : ['HSET', ctx.k.dias, campo, c.cota]);
  avisar(ctx, 'cota', { dia: c.dia, rodizio: c.rodizio, cota: c.cota });
  return ok({});
}
/* pessoas no TagMe por dia. Do arquivo: dia do período que não veio vira 0. À mão: só os dias enviados. Fora do período nada muda */
async function tagme(ctx, c) {
  const arquivo = c.fonte === 'arquivo';
  if ((!arquivo && c.fonte !== 'manual') || !cal.valido(c.de) || !cal.valido(c.ate) || c.ate < c.de || cal.distancia(c.de, c.ate) > 200 || !Array.isArray(c.dias) || c.dias.length > 400) return invalido('importacao invalida');
  const veio = {};
  for (const x of c.dias) {
    if (!x || !cal.valido(x.dia) || [x['1'], x['2']].some(v => v !== undefined && !inteiro(v, 0, 5000)) || veio[x.dia]) return invalido('dia da importacao invalido');
    veio[x.dia] = x;
  }
  const campos = []; let n = 0; const mexidos = [];
  cal.dias(c.de, c.ate).forEach(d => {
    const x = veio[d];
    if (!x && !arquivo) return;
    n++; mexidos.push(d);
    [1, 2].forEach(p => { const v = x && x[p] !== undefined ? x[p] : arquivo ? 0 : null; if (v !== null) campos.push(d + '|t' + p, v); });
  });
  if (!campos.length) return invalido('nenhum dia dentro do periodo');
  await ctx.tx([['HSET', ctx.k.dias].concat(campos), ['HSET', ctx.k.config, 'tagmeEm', reg.iso(ctx.agora), 'tagmeFonte', c.fonte]]);
  const b = await base.ler(ctx);
  const lotados = mexidos.filter(d => d >= ctx.hoje && d <= ctx.ate && base.contas(b, d).abre && [1, 2].some(p => !base.contas(b, d).r[p].pelaLotacao));
  avisar(ctx, 'tagme', { fonte: c.fonte, dias: n });
  return ok({ dias: n, lotados: lotados });
}

/* o preço de hoje para o mesmo pedido no dia novo (a equipe cobra ou devolve a diferença por fora) */
function preco(ctx, r) { try { return precos.calcular(Object.assign({}, r.dados.p, { data: r.dia }), ctx.hoje).total; } catch (e) { return null; } }
const RECUSAS = { ocupada: 409, estado_invalido: 409, ja_pago: 409, sem_vaga: 409, nao_encontrado: 404, indisponivel: 503 };
function resposta(ctx, x, extra) {
  if (!x.erro) return ok(Object.assign({ reserva: x.r ? reg.doPainel(ctx, x.r) : null }, extra));
  const mais = x.r ? { reserva: reg.doPainel(ctx, x.r) } : {};
  if (x.erro === 'sem_vaga') Object.assign(mais, { motivo: x.motivo, livres: x.livres, hora: x.hora });
  return erro(RECUSAS[x.erro] || 409, x.erro, 'acao recusada: ' + x.erro, mais);
}
const ACOES = {
  buscar: buscar, config: config, fechar: fechar, abrir: abrirDias, cota: cota, tagme: tagme,
  lancada: async (ctx, c) => (typeof c.valor !== 'boolean' ? invalido('valor') : resposta(ctx, await ag.lancar(ctx, c.codigo, c.valor))),
  cancelar: async (ctx, c) => resposta(ctx, await ag.cancelar(ctx, c.codigo)),
  mudar: async (ctx, c) => { if (!cal.valido(c.dia)) return invalido('dia invalido'); const x = await ag.mudar(ctx, c.codigo, c.dia, r => preco(ctx, r)); return resposta(ctx, x, { valorNovo: x.valorNovo == null ? null : x.valorNovo }); },
  sincronizar: async ctx => {
    if (!ctx.tagmeApi.ligada) return erro(409, 'tagme_desligado', 'a disponibilidade do TagMe ainda nao foi liberada');
    if (!(await ctx.tagmeApi.carregar(true))) return erro(503, 'indisponivel', 'o TagMe nao respondeu');
    ctx.aoMudar();
    return ok({});
  }
};
const COM_CODIGO = { lancada: 1, cancelar: 1, mudar: 1 };

/* ---------- a rota ---------- */
async function painel(ctx, entrada) {
  const s = senhaDe(ctx), c = entrada.corpo && typeof entrada.corpo === 'object' ? entrada.corpo : {}, post = entrada.metodo === 'POST';
  if (!s) { util.log('painel_desligado', { falta: 'PAINEL_SENHA' }, 'erro'); return erro(503, 'painel_desligado', 'falta PAINEL_SENHA com 8 caracteres ou mais'); }
  if (post && c.acao === 'sair') return ok({}, cookie(entrada, '', 0));
  if (post && c.acao === 'entrar') return entrar(ctx, s, Object.assign({}, entrada, { corpo: c }));
  if (!temSessao(ctx, s.senha, entrada.headers)) return erro(401, 'sem_sessao', 'entre com a senha da equipe', s.demo ? { demo: true } : {});
  if (!post) {
    const q = entrada.query;
    return q.dia !== undefined ? doDia(ctx, q.dia) : q.lista !== undefined ? lista(ctx, q.lista, q) : resumo(ctx);
  }
  if (!Object.prototype.hasOwnProperty.call(ACOES, c.acao)) return invalido('acao desconhecida');
  if (COM_CODIGO[c.acao] && !reg.ehCodigo(c.codigo)) return invalido('codigo invalido');
  return ACOES[c.acao](ctx, c);
}

module.exports = { painel };
