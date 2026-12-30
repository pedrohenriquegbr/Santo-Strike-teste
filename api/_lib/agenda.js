/* AGENDA DE VAGAS: segurar, confirmar, liberar, cancelar, mudar de dia e varrer.
   Regras em notas-time/2026-12-21-reserva-automatica-contrato.md, seção 6. O que decide aqui:
   nunca cobrar sem vaga, nunca vender a mesma vaga duas vezes, nunca perder quem pagou.

   Como a mesma vaga não é vendida duas vezes: quem segura GRAVA a ocupação e LÊ tudo na mesma transação.
   As transações entram em fila no Redis, então o primeiro a gravar só vê a si mesmo, e quem passou do
   limite se vê passando e desfaz o próprio. Nada é cobrado antes dessa conferência.

   Cada reserva tem uma trava: uma ação por vez. A trava cai sozinha em 20 s se a função morrer; por
   isso ninguém grava depois de 14 s com ela na mão. Não há trava da casa inteira.

   As funções recebem `ctx` (agenda-base.abrir) e lançam erro se o banco não responder. */
'use strict';
const crypto = require('crypto');
const util = require('./util');
const banco = require('./banco');
const cal = require('./calendario');
const mp = require('./mercadopago');
const base = require('./agenda-base');
const reg = require('./agenda-registro');
const pix = require('./agenda-pix');

const TRAVA_MS = 20000, GRAVAR_ATE_MS = 14000, ESPERA_MS = 2000, ESPERA_CRIAR_MS = 7000;
const NAO_PAGO_S = 72 * 3600, GUARDA_DIAS = 60;                          /* some 72 h depois de liberada, se não pago; 60 dias depois da visita se pago */
const SEM_ACERTO_S = 7 * 86400;                                          /* ninguém perguntou ao Mercado Pago ainda: pode estar paga, então não some em 72 h */
const MAX_FONE = 2, MAX_IP = 6, MAX_IP_LUGARES = 60;                     /* contra abuso: seguradas por telefone e por IP */
const VARREDURA_MS = 2500;
const cents = v => Math.round(Number(v) * 100 + 1e-6);
const pausa = ms => new Promise(r => setTimeout(r, ms));

/* espera no máximo `ms`; o que não terminou segue sozinho e a próxima visita confere */
function comTeto(promessa, ms) {
  let relogio;
  return Promise.race([promessa, new Promise(r => { relogio = setTimeout(r, ms); })]).finally(() => clearTimeout(relogio));
}

/* ---------- trava de uma reserva ---------- */
async function travar(ctx, codigo, espera) {
  const chave = ctx.k.trava(codigo), ficha = crypto.randomBytes(9).toString('base64url'), inicio = Date.now();
  for (;;) {
    const antes = Date.now();                  /* medido antes do pedido: a conta do prazo nunca é otimista */
    if (await ctx.cmd(['SET', chave, ficha, 'NX', 'PX', TRAVA_MS]) === 'OK') {
      const minha = () => Date.now() - antes < GRAVAR_ATE_MS;
      return {
        minha: minha,
        soltar: async () => { if (minha()) try { await ctx.cmd(['DEL', chave]); } catch (e) { /* cai sozinha */ } }
      };
    }
    if (Date.now() - inicio >= espera) return null;
    await pausa(70 + Math.random() * 130);
  }
}
function exigirTrava(t) { if (!t.minha()) throw Object.assign(new Error('agenda: a trava venceu no meio'), { tipo: 'agenda' }); }

/* ---------- pedaços de transação ---------- */
const campo = (dia, recurso, codigo) => dia.slice(8) + '|' + recurso + '|' + codigo;
const segundosAte = (ctx, ms) => Math.max(3600, Math.ceil((ms - ctx.agora) / 1000));
const guardaVisita = (ctx, dia) => segundosAte(ctx, cal.fimDoDia(dia) + GUARDA_DIAS * 86400000);
function ocupar(ctx, codigo, dia, rec, letra) {
  const chave = ctx.k.oc(cal.mesDe(dia));
  return reg.lerRecursos(rec).map(x => ['HSET', chave, campo(dia, x[0], codigo), letra + ':' + x[1]])
    .concat([['EXPIRE', chave, segundosAte(ctx, cal.fimDoDia(cal.somarDias(cal.mesDe(dia) + '-01', 45)))]]);
}
const desocupar = (ctx, codigo, dia, rec) => [['HDEL', ctx.k.oc(cal.mesDe(dia))].concat(reg.lerRecursos(rec).map(x => campo(dia, x[0], codigo)))];
const tirarDasListas = (ctx, codigo) => [ctx.k.seg, ctx.k.lancar, ctx.k.semvaga, ctx.k.recentes].map(k => ['HDEL', k, codigo]);
const semAcento = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/* o dia de uma reserva paga guarda um resumo cifrado (nome, telefone, rodízio, pessoas) para a busca do painel */
function entrarNoDia(ctx, r, dia) {
  const p = r.dados.p, chave = ctx.k.dia(dia);
  return [['HSET', chave, r.codigo, reg.fechar(ctx, 'dia:' + r.codigo, { n: semAcento(r.dados.nome), f: r.dados.fone, s: p.piso, q: reg.pessoas(p) })], ['EXPIRE', chave, guardaVisita(ctx, dia)]];
}
function mudou(ctx) { if (ctx.aoMudar) ctx.aoMudar(); }

/* grava e lê tudo na mesma transação. `b` vem sem a própria reserva na conta */
async function gravarLendo(ctx, cmds, codigo, dia) {
  const meses = [cal.mesDe(dia)], l = await ctx.tx(cmds.concat([['HGETALL', ctx.k.res(codigo)]], base.leituras(ctx, meses)));
  mudou(ctx);
  return { r: reg.abrir(ctx, codigo, l[cmds.length]), b: base.montar(ctx, meses, l.slice(cmds.length + 1), codigo) };
}
async function lerRegistro(ctx, codigo) { return reg.ehCodigo(codigo) ? reg.abrir(ctx, codigo, await ctx.cmd(['HGETALL', ctx.k.res(codigo)])) : null; }

/* as seguradas de agora: CODIGO = dia|vence|telefone|ip|lugares|recursos (telefone e IP em resumo) */
function lerSegurada(t) { const p = String(t).split('|'); return { dia: p[0], ate: Number(p[1]), fone: p[2], ip: p[3], lugares: Number(p[4]) || 0, rec: p[5] || '' }; }

/* ---------- segurar (regras 5 e 10) ----------
   d = { tentativa, pedido, nome, fone, det, linhas, total, resto, ip }
   cobrar(r, nova) cria ou recupera o Pix, já com a vaga segurada e a trava na mão. Devolve:
     { corpo, pix }  cobrança viva      { pago: pg }  já paga      { encerrar: pg }  esta cobrança acabou ou venceu
     { recusado: true }  o Mercado Pago recusou criar     { }  não se sabe: a vaga fica, e repetir recupera
   Resposta: { r, corpo } ou { erro, ... } (pausada, sem_vaga, muitas_reservas, muitas_tentativas,
   tentativa_encerrada, ja_pago com r, indisponivel). */
async function segurar(ctx, d, cobrar) {
  for (let vez = 0; vez < 5; vez++) {
    const codigo = reg.codigoDe(ctx, d.tentativa, vez), t = await travar(ctx, codigo, ESPERA_CRIAR_MS);
    if (!t) return { erro: 'indisponivel' };              /* a mesma tentativa ainda está sendo atendida: repetir resolve */
    try { const x = await segurarCodigo(ctx, codigo, d, cobrar, t); if (x) return x; } finally { await t.soltar(); }
  }
  throw new Error('agenda: sem codigo livre');
}
const paga = f => f.estado === 'confirmada' || f.estado === 'sem_vaga';
async function segurarCodigo(ctx, codigo, d, cobrar, t) {
  const q = reg.consulta(d.pedido), rec = reg.recursos(q), chave = ctx.k.res(codigo), lugares = q.piso ? q.pessoas : 0;
  const tent = reg.resumo(ctx, 'tentativa', d.tentativa), imp = reg.resumo(ctx, 'pedido', JSON.stringify([d.pedido, d.fone, d.total]));
  const fone = reg.resumo(ctx, 'fone', d.fone), ip = d.ip ? reg.resumo(ctx, 'ip', d.ip) : '';
  const meses = [cal.mesDe(q.dia)], eu = { fone: fone, ip: ip, lugares: lugares };
  const l = await ctx.tx([['HGETALL', chave]].concat(base.leituras(ctx, meses))), antes = base.montar(ctx, meses, l.slice(1), codigo);
  let r = reg.abrir(ctx, codigo, l[0]);
  if (r && r.tent && r.tent !== tent) return null;        /* mesmo código, outra tentativa: tenta o próximo código */
  if (r) {
    if (r.estado === 'confirmada' || r.estado === 'sem_vaga') return { erro: 'ja_pago', r: r };
    if (r.estado !== 'segurada' || (r.imp && r.imp !== imp)) return { erro: 'tentativa_encerrada' };
    if (Number(r.ate) <= ctx.agora) {                     /* o Pix desta tentativa venceu: acerta com o Mercado Pago antes */
      const f = await soltarVaga(ctx, r, t);
      return paga(f) ? { erro: 'ja_pago', r: f.r } : { erro: 'tentativa_encerrada' };
    }
  }
  const nova = !r || !r.ok;
  if (nova) {
    const soltas = r ? 0 : await varrer(ctx, antes.seg, { max: 5, serve: s => s.dia === q.dia || s.fone === fone, fone: fone });
    const ate = ctx.agora + mp.VALIDADE_MS, dados = { p: d.pedido, nome: d.nome, fone: d.fone, det: d.det, linhas: d.linhas, total: d.total, resto: d.resto };
    const gravar = async () => {
      exigirTrava(t);
      const g = await gravarLendo(ctx, [
        ['HSETNX', chave, 'seg', ctx.agora],
        ['HSET', chave, 'd', reg.fechar(ctx, codigo, dados), 'dia', q.dia, 'rec', rec, 'ate', ate, 'ref', reg.referenciaDe(ctx, codigo, d.tentativa), 'total', d.total,
          'tent', tent, 'imp', imp, 'conta', ctx.sim ? '' : pix.contaMP(ctx.env)],
        ['EXPIRE', chave, SEM_ACERTO_S],
        ['HSET', ctx.k.seg, codigo, [q.dia, ate, fone, ip, lugares, rec].join('|')],
        ['HSET', ctx.k.dia(q.dia), codigo, ''], ['EXPIRE', ctx.k.dia(q.dia), guardaVisita(ctx, q.dia)]
      ].concat(ocupar(ctx, codigo, q.dia, rec, 'S')), codigo, q.dia), n = recusa(ctx, g.b, codigo, q, eu);
      if (!n) { r = g.r; return null; }
      /* nada foi cobrado: desfaz só o que esta tentativa gravou, e ela pode tentar de novo depois */
      exigirTrava(t);
      await ctx.tx(desocupar(ctx, codigo, q.dia, rec).concat([['HDEL', ctx.k.seg, codigo], ['HDEL', ctx.k.dia(q.dia), codigo], ['DEL', chave]]));
      return n;
    };
    /* se a leitura já diz que não cabe, nem grava: quem não vai entrar não atrapalha quem ainda cabe */
    let nao = (!r && !soltas && recusa(ctx, antes, codigo, q, eu)) || await gravar();
    for (let volta = 0; nao && nao.erro === 'sem_vaga'; volta++) {
      const b = await base.ler(ctx);
      /* cabe agora: a recusa foi por causa de outro pedido que também não ficou. Tenta mais duas vezes */
      if (volta === 2 || base.avaliar(b, q)) { nao.outrosDias = base.outrosDias(b, q); break; }
      await pausa(40 + Math.random() * 120);
      nao = await gravar();
    }
    if (nao) { util.log('vaga_recusada', { motivo: nao.motivo || nao.erro, dia: q.dia, pessoas: q.pessoas }); return nao; }
    await ctx.cmd(['HSET', chave, 'ok', 1]);
    r.ok = '1';
    util.log('vaga_segurada', { codigo: codigo, dia: q.dia, pessoas: q.pessoas });
  } else if (!r.pix && !ctx.sim) {
    /* a primeira chamada não chegou a saber se o Pix nasceu. Se nascer agora, vence depois: a vaga espera por ele */
    r.ate = String(ctx.agora + mp.VALIDADE_MS);
    exigirTrava(t);
    await ctx.tx([['HSET', chave, 'ate', r.ate], ['HSET', ctx.k.seg, codigo, [r.dia, r.ate, fone, ip, lugares, rec].join('|')]]);
  }
  exigirTrava(t);
  const c = await cobrar(r, nova);
  if (c.pago) { const f = await confirmarTravada(ctx, r, c.pago, t); return { erro: 'ja_pago', r: f.r }; }
  if (c.recusado) { await gravarLiberada(ctx, r, t); return { erro: 'indisponivel' }; }
  if (c.encerrar) {
    const f = await soltarVaga(ctx, r, t, { pg: c.encerrar });
    return paga(f) ? { erro: 'ja_pago', r: f.r } : { erro: nova || f.incerto ? 'indisponivel' : 'tentativa_encerrada' };
  }
  if (!c.corpo) return { erro: 'indisponivel' };
  if (c.pix && c.pix !== r.pix) {
    /* se esta gravação falhar, nada se perde: o Pix é achado pela referência, que já está no registro */
    try { if (t.minha()) await ctx.cmd(['HSET', chave, 'pix', c.pix]); r.pix = c.pix; } catch (e) { util.log('agenda_pix_sem_numero', { codigo: codigo }, 'erro'); }
  }
  /* a equipe pode ter fechado o dia enquanto o Pix nascia, e não conseguiu mexer nesta reserva (a trava está aqui).
     A pessoa ainda não viu o código: cancela o Pix antes de entregar */
  const b = await base.ler(ctx), v = base.contas(b, q.dia);
  if (!v.abre || v.fechado || (q.piso && v.r[q.piso].fechado)) {
    const f = await soltarVaga(ctx, r, t, { equipe: true });
    if (paga(f)) return { erro: 'ja_pago', r: f.r };
    util.log('dia_fechou_no_meio', { codigo: codigo, dia: q.dia, incerto: !!f.incerto });
    return f.incerto ? { erro: 'indisponivel' } : { erro: 'sem_vaga', motivo: 'dia_fechado', livres: null, hora: null, outrosDias: base.outrosDias(b, q) };
  }
  return { r: r, corpo: c.corpo };
}
/* a vaga recém-gravada passa? devolve o motivo da recusa, ou null */
function recusa(ctx, b, codigo, q, eu) {
  if (!b.cfg.ligada) return { erro: 'pausada' };
  const n = base.avaliar(b, q);
  if (n) return Object.assign({ erro: 'sem_vaga' }, n);
  let porFone = 0, porIp = 0, lugares = eu.lugares;
  Object.keys(b.seg).forEach(c => {
    if (c === codigo) return;
    const s = lerSegurada(b.seg[c]);
    if (s.fone === eu.fone) porFone++;
    if (eu.ip && s.ip === eu.ip) { porIp++; lugares += s.lugares; }
  });
  if (porFone >= MAX_FONE) return { erro: 'muitas_reservas' };
  return eu.ip && (porIp >= MAX_IP || lugares > MAX_IP_LUGARES) ? { erro: 'muitas_tentativas' } : null;
}

/* ---------- confirmar (regra 8) ----------
   pg = { id, valor, pagoEm, devolvido, externalReference }. Pode ser chamada quantas vezes for, da tela, do aviso
   do Mercado Pago ou da varredura. Devolve { estado, r }, { estado: 'conferindo' } se outra chamada está com a
   trava, ou null se o registro não existe (ou se o pagamento não é desta reserva). */
async function confirmar(ctx, codigo, pg) {
  const quieta = r => r.num === String(pg.id) && cents(r.dev || 0) === cents(pg.devolvido || 0) && (r.estado === 'confirmada' || r.estado === 'sem_vaga' || r.estado === 'cancelada');
  let r = await lerRegistro(ctx, codigo);
  if (!r) { util.log('agenda_sem_registro', { codigo: codigo, pagamento: pg.id }, 'erro'); return null; }
  if (pg.externalReference && r.ref && pg.externalReference !== r.ref) { util.log('agenda_referencia_diferente', { codigo: codigo, pagamento: pg.id }, 'erro'); return null; }
  if (quieta(r)) return { estado: r.estado, r: r };       /* já estava certo: nem pede a trava */
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { estado: 'conferindo', r: r };
  try { r = await lerRegistro(ctx, codigo); return r ? await confirmarTravada(ctx, r, pg, t) : null; } finally { await t.soltar(); }
}
async function confirmarTravada(ctx, r, pg, t) {
  const chave = ctx.k.res(r.codigo), num = String(pg.id), devolvido = Number(pg.devolvido) || 0;
  exigirTrava(t);
  if (r.num && r.num !== num) {                           /* um segundo pagamento da mesma reserva: a equipe devolve */
    const rep = reg.repetidos(r);
    if (!rep.some(x => x.num === num)) {
      Object.assign(r, { alerta: 'pago_duas_vezes', num2: reg.gravarRepetidos(rep.concat({ num: num, valor: pg.valor, pagoEm: pg.pagoEm || '' })) });
      await ctx.cmd(['HSET', chave, 'alerta', r.alerta, 'num2', r.num2]);
      util.log('pago_duas_vezes', { codigo: r.codigo, pagamento: num }, 'erro');
    }
    return { estado: r.estado, r: r };
  }
  const total = r.total != null ? r.total : r.dados.total;
  const alerta = r.alerta === 'pago_duas_vezes' ? r.alerta : cents(pg.valor) !== cents(total) ? 'valor_diferente' : devolvido > 0 ? 'devolvido_parcial' : '';
  const pagamento = ['num', num, 'valor', pg.valor, 'pagoEm', pg.pagoEm || r.pagoEm || reg.iso(ctx.agora), 'dev', devolvido, 'alerta', alerta];
  const guarda = ['EXPIRE', chave, guardaVisita(ctx, r.dia)];
  if (r.estado !== 'segurada' && r.estado !== 'liberada') {
    /* já confirmada, sem vaga ou cancelada: só anota o pagamento. Cancelada nunca ressuscita */
    const tarde = r.estado === 'cancelada' && !r.num;     /* a equipe acha pelo nome e devolve */
    if (tarde) util.log('pago_depois_de_cancelada', { codigo: r.codigo, pagamento: num }, 'erro');
    const l = await ctx.tx([['HSET', chave].concat(pagamento), guarda, ['HGETALL', chave]].concat(tarde ? entrarNoDia(ctx, r, r.dia) : []));
    r = reg.abrir(ctx, r.codigo, l[2]);
    return { estado: r.estado, r: r };
  }
  const q = reg.consulta(r.dados.p, r.dia), atrasado = r.estado === 'liberada';
  const paga = lista => entrarNoDia(ctx, r, r.dia).concat([['HDEL', ctx.k.seg, r.codigo], ['HSET', ctx.k[lista], r.codigo, r.dia]], lista === 'lancar' ? [['HSET', ctx.k.recentes, r.codigo, ctx.agora]] : []);
  const conf = [['HSET', chave, 'conf', ctx.agora].concat(pagamento), guarda].concat(paga('lancar'));
  /* ainda segurada: a vaga é dela, confirma sempre. Já liberada: primeiro vê se ainda há lugar na casa */
  const g = await gravarLendo(ctx, ocupar(ctx, r.codigo, r.dia, r.rec, 'C').concat(atrasado ? [] : conf), r.codigo, r.dia);
  if (g.r.estado === 'cancelada') {                       /* cancelada no meio do caminho: a baixa vale */
    await ctx.tx(desocupar(ctx, r.codigo, r.dia, r.rec).concat(tirarDasListas(ctx, r.codigo)));
    return { estado: 'cancelada', r: g.r };
  }
  const nao = atrasado ? base.avaliar(g.b, q, true) : null, passou = q.piso && q.pessoas > base.contas(g.b, r.dia).r[q.piso].pelaCota;
  if (atrasado) {
    exigirTrava(t);
    if (nao) await ctx.tx(desocupar(ctx, r.codigo, r.dia, r.rec).concat([['HSET', chave, 'semv', ctx.agora].concat(pagamento), guarda], paga('semvaga')));
    else await ctx.tx(conf);
  }
  if (passou && !nao) await ctx.cmd(['HSET', chave, 'acima', 1]);
  mudou(ctx);
  r = await lerRegistro(ctx, r.codigo);
  util.log(r.estado === 'confirmada' ? 'reserva_confirmada' : 'reserva_paga_sem_vaga', { codigo: r.codigo, pagamento: num, atrasado: atrasado, acima: !!r.acima }, r.estado === 'confirmada' ? '' : 'erro');
  return { estado: r.estado, r: r };
}

/* ---------- liberar (regra 6) ----------
   Só solta com certeza de que o Pix não pode mais ser pago. Devolve { estado, r }: 'liberada'; 'confirmada' ou
   'sem_vaga' (estava pago); 'segurada' com incerto: true (não deu para saber, fica como está); 'ocupada'. */
async function liberar(ctx, codigo, op) {
  const o = op || {}, t = await travar(ctx, codigo, o.espera == null ? ESPERA_MS : o.espera);
  if (!t) return { estado: 'ocupada' };
  try {
    const r = await lerRegistro(ctx, codigo);
    if (r) return await soltarVaga(ctx, r, t, o);
    /* o registro já sumiu: a vaga dele ainda ocupava. O Pix valia 30 minutos, então pode soltar */
    if (o.orfa) await ctx.tx(desocupar(ctx, codigo, o.orfa.dia, o.orfa.rec).concat(tirarDasListas(ctx, codigo), [['HDEL', ctx.k.dia(o.orfa.dia), codigo]]));
    return { estado: 'liberada', r: null };
  } finally { await t.soltar(); }
}
/* com a trava na mão. o.pg = pagamento já consultado; o.equipe = a equipe cancelou (fica como cancelada, e não some da lista) */
async function soltarVaga(ctx, r, t, o) {
  const op = o || {};
  if (r.estado !== 'segurada') return { estado: r.estado, r: r };
  /* sem a marca `ok`, a vaga nem chegou a ser aceita e nenhum Pix foi pedido: não há o que perguntar */
  const s = r.ok ? await pix.encerrar(ctx, r, op.pg) : { s: 'morto' };
  if (s.s === 'pago') return confirmarTravada(ctx, r, s.pg, t);
  if (s.s === 'estornado') return cancelarTravada(ctx, r, t, 'estorno', s.pg);
  if (s.s === 'incerto') return { estado: 'segurada', r: r, incerto: true };
  return op.equipe ? cancelarTravada(ctx, r, t, 'equipe') : gravarLiberada(ctx, r, t);
}
async function gravarLiberada(ctx, r, t) {
  exigirTrava(t);
  const l = await ctx.tx([['HSET', ctx.k.res(r.codigo), 'lib', ctx.agora], ['EXPIRE', ctx.k.res(r.codigo), NAO_PAGO_S]].concat(desocupar(ctx, r.codigo, r.dia, r.rec), tirarDasListas(ctx, r.codigo), [['HDEL', ctx.k.dia(r.dia), r.codigo], ['HGETALL', ctx.k.res(r.codigo)]]));
  mudou(ctx);
  const f = reg.abrir(ctx, r.codigo, l[l.length - 1]);
  if (f && f.estado === 'confirmada') {                   /* não deveria acontecer com a trava; se acontecer, quem pagou fica com a vaga */
    await ctx.tx(ocupar(ctx, f.codigo, f.dia, f.rec, 'C').concat(entrarNoDia(ctx, f, f.dia), [['HSET', ctx.k.lancar, f.codigo, f.dia]]));
    util.log('liberada_depois_de_paga', { codigo: f.codigo }, 'erro');
    return { estado: 'confirmada', r: f };
  }
  util.log('vaga_liberada', { codigo: r.codigo, dia: r.dia });
  return { estado: 'liberada', r: Object.assign(r, { lib: ctx.agora, estado: 'liberada' }) };
}

/* ---------- cancelar: pela equipe ou por estorno (regra 9) ---------- */
async function cancelarTravada(ctx, r, t, motivo, pg) {
  const chave = ctx.k.res(r.codigo), campos = r.canc ? [] : ['canc', ctx.agora, 'cancm', motivo];
  if (pg) campos.push('num', String(pg.id), 'valor', pg.valor, 'pagoEm', pg.pagoEm || r.pagoEm || reg.iso(ctx.agora), 'dev', Number(pg.devolvido) || Number(pg.valor) || 0,
    'alerta', r.alerta === 'devolvido_parcial' ? '' : r.alerta || '');     /* voltou tudo: o aviso de "voltou uma parte" sai */
  if (!campos.length) return { estado: r.estado, r: r };
  exigirTrava(t);
  const paga = pg || r.num, cmds = [['HSET', chave].concat(campos)].concat(desocupar(ctx, r.codigo, r.dia, r.rec), tirarDasListas(ctx, r.codigo));
  cmds.push(['EXPIRE', chave, paga ? guardaVisita(ctx, r.dia) : NAO_PAGO_S]);
  const l = await ctx.tx(cmds.concat(paga ? entrarNoDia(ctx, r, r.dia) : [['HSET', ctx.k.dia(r.dia), r.codigo, '']], [['HGETALL', chave]]));
  mudou(ctx);
  util.log('reserva_cancelada', { codigo: r.codigo, motivo: motivo });
  const f = reg.abrir(ctx, r.codigo, l[l.length - 1]);
  return { estado: f.estado, r: f };
}
/* o Mercado Pago devolveu tudo, ou a contestação foi perdida: cancela e devolve a vaga */
async function estornar(ctx, codigo, pg) {
  const r0 = await lerRegistro(ctx, codigo);
  if (!r0 || (pg.externalReference && r0.ref && pg.externalReference !== r0.ref)) return null;
  if (r0.canc && r0.num === String(pg.id) && cents(r0.dev || 0) === cents(Number(pg.devolvido) || pg.valor)) return { estado: 'cancelada', r: r0 };
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { estado: 'conferindo', r: r0 };
  try {
    const r = await lerRegistro(ctx, codigo);
    exigirTrava(t);
    const num = String(pg.id), rep = reg.repetidos(r), anotar = async (campos, resto) => {
      await ctx.cmd(['HSET', ctx.k.res(codigo), 'alerta', resto.length ? 'pago_duas_vezes' : '', 'num2', reg.gravarRepetidos(resto)].concat(campos)); mudou(ctx);
      const f = await lerRegistro(ctx, codigo); return { estado: f.estado, r: f };
    };
    /* era um pagamento a mais da mesma reserva: devolver ele não mexe na vaga. Aviso repetido de um que já saiu não muda nada */
    if (r.num && r.num !== num) return rep.some(x => x.num === num) ? await anotar([], rep.filter(x => x.num !== num)) : { estado: r.estado, r: r };
    /* devolveram o pagamento da reserva e outro continua pago: ele toma o lugar, também em reserva sem vaga ou cancelada */
    if (r.num && rep.length) return await anotar(['num', rep[0].num, 'valor', rep[0].valor, 'pagoEm', rep[0].pagoEm || r.pagoEm, 'dev', 0], rep.slice(1));
    return await cancelarTravada(ctx, r, t, 'estorno', pg);
  } finally { await t.soltar(); }
}
/* a equipe cancelou no painel. Não mexe em dinheiro; se era só segurada, o Pix é cancelado antes */
async function cancelar(ctx, codigo) {
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { erro: 'ocupada' };
  try {
    const r = await lerRegistro(ctx, codigo);
    if (!r) return { erro: 'nao_encontrado' };
    if (r.estado !== 'segurada') return r.estado === 'liberada' ? { r: r } : await cancelarTravada(ctx, r, t, 'equipe');
    const f = await soltarVaga(ctx, r, t, { equipe: true });
    if (f.incerto) return { erro: 'indisponivel' };
    return f.estado === 'cancelada' ? f : { erro: 'ja_pago', r: f.r };     /* foi paga no mesmo instante: a equipe vê e decide */
  } finally { await t.soltar(); }
}

/* ---------- mudar de dia ----------
   Dois passos: primeiro ocupa o dia novo e confere; só então troca o dia do registro e solta o antigo. Se cair no
   meio, a reserva segue no dia antigo e sobra uma ocupação a mais no novo, que a lista do dia limpa (sararDia). */
async function mudar(ctx, codigo, dia, precoNovo) {
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { erro: 'ocupada' };
  try {
    const r = await lerRegistro(ctx, codigo);
    if (!r) return { erro: 'nao_encontrado' };
    if (r.estado !== 'confirmada' && r.estado !== 'sem_vaga') return { erro: 'estado_invalido', r: r };
    if (r.estado === 'confirmada' && r.dia === dia) return { r: r, valorNovo: precoNovo(r) };
    const q = reg.consulta(r.dados.p, dia), chave = ctx.k.res(codigo);
    exigirTrava(t);
    const g = await gravarLendo(ctx, ocupar(ctx, codigo, dia, r.rec, 'C'), codigo, dia), nao = base.avaliar(g.b, q, true);
    exigirTrava(t);
    if (nao) { await ctx.tx(desocupar(ctx, codigo, dia, r.rec)); return Object.assign({ erro: 'sem_vaga' }, nao); }
    const passou = q.piso && q.pessoas > base.contas(g.b, dia).r[q.piso].pelaCota, outro = r.dia !== dia;
    const l = await ctx.tx([['HSET', chave, 'dia', dia, 'mud', ctx.agora, 'conf', r.conf || ctx.agora], ['HDEL', chave, 'lanc', 'semv', 'acima'], ['EXPIRE', chave, guardaVisita(ctx, dia)]]
      .concat(passou ? [['HSET', chave, 'acima', 1]] : [], outro ? desocupar(ctx, codigo, r.dia, r.rec).concat([['HDEL', ctx.k.dia(r.dia), codigo]]) : [], entrarNoDia(ctx, r, dia),
        [['HDEL', ctx.k.semvaga, codigo], ['HSET', ctx.k.lancar, codigo, dia], ['HSET', ctx.k.recentes, codigo, r.conf || ctx.agora], ['HGETALL', chave]]));
    mudou(ctx);
    util.log('reserva_mudou_de_dia', { codigo: codigo, dia: dia });
    const f = reg.abrir(ctx, codigo, l[l.length - 1]);
    return { r: f, valorNovo: precoNovo(f) };
  } finally { await t.soltar(); }
}
/* só no Pix simulado (?simular=semvaga): mostra a tela de quem pagou e ficou sem lugar */
async function simularSemVaga(ctx, codigo, pg) {
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { estado: 'conferindo' };
  try {
    const r = await lerRegistro(ctx, codigo);
    if (!r || !ctx.sim || (r.estado !== 'segurada' && r.estado !== 'liberada')) return r && { estado: r.estado, r: r };
    await ctx.tx(desocupar(ctx, codigo, r.dia, r.rec).concat([['HSET', ctx.k.res(codigo), 'semv', ctx.agora, 'num', pg.id, 'valor', pg.valor, 'pagoEm', pg.pagoEm, 'dev', 0], ['EXPIRE', ctx.k.res(codigo), guardaVisita(ctx, r.dia)]],
      entrarNoDia(ctx, r, r.dia), [['HDEL', ctx.k.seg, codigo], ['HSET', ctx.k.semvaga, codigo, r.dia]]));
    const f = await lerRegistro(ctx, codigo);
    return { estado: f.estado, r: f };
  } finally { await t.soltar(); }
}
/* modo memória: a Vercel trocou de instância e esta não conhece a reserva. Refaz a segurada com o que veio
   assinado no id do Pix simulado (sem nome nem telefone, que não vão na URL) */
async function refazer(ctx, x) {
  if (ctx.modo !== 'memoria' || await ctx.cmd(['HGET', ctx.k.res(x.codigo), 'seg'])) return;
  const q = reg.consulta(x.pedido), rec = reg.recursos(q), chave = ctx.k.res(x.codigo), seg = x.ate - mp.VALIDADE_MS;
  await ctx.tx([['HSET', chave, 'd', reg.fechar(ctx, x.codigo, { p: x.pedido, nome: '', fone: '', det: { ocasiao: '', obs: '', decor: x.decor }, linhas: x.linhas, total: x.total, resto: x.resto }),
    'dia', q.dia, 'rec', rec, 'seg', seg, 'ok', 1, 'ate', x.ate, 'total', x.total], ['EXPIRE', chave, NAO_PAGO_S], ['HSET', ctx.k.seg, x.codigo, [q.dia, x.ate, '', '', q.piso ? q.pessoas : 0, rec].join('|')],
  ['HSET', ctx.k.dia(q.dia), x.codigo, ''], ['EXPIRE', ctx.k.dia(q.dia), guardaVisita(ctx, q.dia)]].concat(ocupar(ctx, x.codigo, q.dia, rec, 'S')));
}

/* lançada (ou não) no TagMe */
async function lancar(ctx, codigo, sim) {
  const t = await travar(ctx, codigo, ESPERA_MS);
  if (!t) return { erro: 'ocupada' };
  try {
    const r = await lerRegistro(ctx, codigo), chave = ctx.k.res(codigo);
    if (!r) return { erro: 'nao_encontrado' };
    if (r.estado !== 'confirmada') return { erro: 'estado_invalido', r: r };
    exigirTrava(t);
    const l = await ctx.tx((sim ? [['HSETNX', chave, 'lanc', ctx.agora], ['HDEL', ctx.k.lancar, codigo]] : [['HDEL', chave, 'lanc'], ['HSET', ctx.k.lancar, codigo, r.dia]]).concat([['HGETALL', chave]]));
    return { r: reg.abrir(ctx, codigo, l[2]) };
  } finally { await t.soltar(); }
}

/* ---------- varredura (regra 7) ----------
   Vaga vencida (vencimento do Pix + 10 min) continua ocupando até passar por liberar(). Várias em paralelo,
   escolhidas ao acaso (uma que dá erro não trava a fila), com teto de tempo. */
async function varrer(ctx, seg, op) {
  const l = Object.keys(seg).filter(c => {
    const s = lerSegurada(seg[c]);
    /* as vencidas do próprio telefone não esperam a folga: soltar continua exigindo a certeza do Mercado Pago */
    return ctx.agora > s.ate + (op.fone && s.fone === op.fone ? 0 : pix.FOLGA_MS) && (!op.serve || op.serve(s));
  }).map(c => [Math.random(), c]).sort((a, b) => a[0] - b[0]).slice(0, op.max).map(x => x[1]);
  if (!l.length) return 0;
  let n = 0;
  await comTeto(Promise.all(l.map(c => liberar(ctx, c, { espera: 0, orfa: lerSegurada(seg[c]) }).then(f => { if (f.estado !== 'segurada' && f.estado !== 'ocupada') n++; },
    e => util.log('varredura_falhou', { codigo: c, msg: String(e.message) }, 'erro')))), VARREDURA_MS);
  return n;
}
/* estorno sem aviso do Mercado Pago: pergunta de novo por confirmadas que ainda vão acontecer */
async function reconferir(ctx, codigos, max) {
  if (ctx.sim) return;
  const l = codigos.map(c => [Math.random(), c]).sort((a, b) => a[0] - b[0]).slice(0, max).map(x => x[1]);
  await comTeto(Promise.all(l.map(async c => {
    try {
      const r = await lerRegistro(ctx, c);
      if (!r || !r.num || r.estado !== 'confirmada') return;
      const pg = await mp.buscarPagamento(ctx.env, r.num, util.comTempo(ctx.deps, 2000));
      if (pg) await acertar(ctx, c, pg);
    } catch (e) { util.log('reconferir_falhou', { codigo: c, msg: String(e.message) }, 'erro'); }
  })), VARREDURA_MS);
}
/* leva para a agenda o que o Mercado Pago disse de um pagamento. É o caminho comum da tela e do aviso.
   Pendente não mexe em nada: Pix pendente quer dizer vaga segurada. */
async function acertar(ctx, codigo, pg) {
  if (pix.pago(pg)) return confirmar(ctx, codigo, pg);
  if (pix.estornado(pg)) return estornar(ctx, codigo, pg);
  if (pix.vivo(pg) && !(pg.expiraEm && ctx.agora > Date.parse(pg.expiraEm))) return { estado: 'segurada', r: null };
  const f = await liberar(ctx, codigo, { pg: pg });
  return f.estado === 'ocupada' ? { estado: 'conferindo', r: null } : f;
}

module.exports = { FOLGA_MS: pix.FOLGA_MS, TRAVA_MS, NAO_PAGO_S, travar, segurar, confirmar, liberar, cancelar, estornar, mudar, lancar, simularSemVaga, refazer, varrer, reconferir, acertar, lerRegistro, lerSegurada,
                   ocupar, desocupar, tirarDasListas, entrarNoDia, guardaVisita, semAcento, comTeto };
