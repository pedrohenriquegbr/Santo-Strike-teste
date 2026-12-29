/* Dias e reservas de exemplo do modo memória (site de teste sem Redis).
   A mesma data tem sempre a mesma ocupação: tudo sai de um resumo da própria data, sem sorteio. Alguns dias
   nascem lotados e outros com as últimas vagas, para dar para ver todas as telas. Todo nome começa com "Exemplo".
   AGENDA_SEM_EXEMPLO=1 deixa a agenda vazia. Nunca roda com Redis. */
'use strict';
const crypto = require('crypto');
const cal = require('./calendario');
const precos = require('./precos');
const mp = require('./mercadopago');
const reg = require('./agenda-registro');
const ag = require('./agenda');
const { lerConfig } = require('./agenda-base');

const NOMES = ['Ana', 'Bruno', 'Carla', 'Diego', 'Elaine', 'Fábio', 'Gisele', 'Hugo'];
const M = (x, det) => ({ p: Object.assign({ tipo: 'mesa', piso: 1, hora: '18:30', adultos: 2, bari: 0, c35: 0, c68: 0, bebes: 0, pistas: 1, horas: 1, exclusiva: false, aniv: { on: false }, extras: { kit: 0 } }, x), det: det || {} });
const MODELOS = [
  M({ adultos: 4 }),
  M({ adultos: 5, c35: 1, aniversario: true }, { ocasiao: 'Aniversário', obs: 'Exemplo: precisa de cadeira de bebê' }),
  M({ piso: 2, adultos: 2 }, { ocasiao: 'Encontro' }),
  M({ tipo: 'pista', hora: '19:00', adultos: 6 }),
  M({ piso: 2, adultos: 8, c68: 2, extras: { kit: 1 } }, { ocasiao: 'Confraternização' }),
  M({ tipo: 'pista', piso: 0, hora: '20:00', adultos: 10, pistas: 2, horas: 2 }),
  M({ adultos: 12, bari: 1, exclusiva: true, extras: { kit: 1 } }, { decor: true }),
  M({ adultos: 20, bebes: 1 })
];
const MOVIMENTO = [0.4, 0, 0.2, 0.25, 0.3, 0.45, 0.5];     /* domingo a sábado: parte da lotação já no TagMe */

function doDia(ctx, cfg, dia) {
  const b = crypto.createHash('sha256').update('santo-strike-exemplo:' + dia).digest(), w = cal.diaSemana(dia), cheio = w === 0 || w >= 5;
  const site = { 1: 0, 2: 0 }, cmds = [];
  for (let i = 0, n = b[2] % 4; i < n; i++) {
    const m = MODELOS[(b[3] + i * 3) % MODELOS.length], p = Object.assign({}, m.p, { data: dia });
    if (p.aniversario) { delete p.aniversario; p.aniv = { on: true, dia: Number(dia.slice(8)), mes: Number(dia.slice(5, 7)), quem: 'adultos' }; }
    if (w === 6) p.extras = { kit: 0 };
    /* a maioria já lançada no TagMe; de vez em quando uma por lançar, uma cancelada ou uma paga sem vaga */
    const sorte = b[8 + i], estado = sorte % 52 === 7 ? 'semv' : sorte % 26 === 3 ? 'canc' : 'conf';
    if (estado === 'conf' && p.piso) site[p.piso] += reg.pessoas(p);
    const criada = Math.min(cal.fimDoDia(dia) - (3 + b[11 + i] % 12) * 86400000 - b[14 + i] * 180000, ctx.agora - (1 + b[17 + i] % 70) * 3600000);
    cmds.push(...reserva(ctx, dia, i, p, m.det, estado, criada, sorte % 10 !== 1, NOMES[(b[20] + i * 3) % NOMES.length], '219' + String(90000000 + b.readUInt16BE(22 + i * 2))));
  }
  /* 0 e 1: um rodízio lotado; 2 e 3: últimas vagas; 4: os dois lotados. Fim de semana enche mais */
  const s = b[0] % (cheio ? 12 : 24), sobra = { 1: s === 0 || s === 4 ? 0 : s === 2 ? 3 + b[1] % 12 : null, 2: s === 1 || s === 4 ? 0 : s === 3 ? 2 + b[1] % 12 : null };
  [1, 2].forEach(n => {
    const t = sobra[n] == null ? Math.round(cfg.lotacao[n] * (MOVIMENTO[w] + (b[4 + n] / 255 - 0.5) * 0.2)) : cfg.lotacao[n] - site[n] - sobra[n];
    cmds.push(['HSET', ctx.k.dias, dia + '|t' + n, t]);
  });
  return cmds;
}
function reserva(ctx, dia, i, p, det, estado, criada, lancada, nome, fone) {
  const tentativa = 'exemplo-' + dia + '-' + i, codigo = reg.codigoDe(ctx, tentativa), rec = reg.recursos(reg.consulta(p)), pagoEm = criada + 180000, chave = ctx.k.res(codigo);
  const c = precos.calcular(p, cal.hoje(Math.min(criada, cal.fimDoDia(dia))));
  const dados = { p: p, nome: 'Exemplo ' + nome, fone: fone, det: Object.assign({ ocasiao: 'Só comer', obs: '', decor: false }, det), linhas: c.linhas, total: c.total, resto: c.pagaResto };
  const r = { codigo: codigo, dia: dia, dados: dados }, campos = [estado, pagoEm];
  if (estado === 'canc') campos.push('conf', pagoEm, 'cancm', 'equipe', 'canc', Math.min(pagoEm + 7200000, ctx.agora));
  if (estado === 'conf' && lancada) campos.push('lanc', Math.min(pagoEm + 5400000, ctx.agora));
  return [
    ['HSET', chave, 'd', reg.fechar(ctx, codigo, dados), 'dia', dia, 'rec', rec, 'seg', criada, 'ok', 1, 'ate', criada + mp.VALIDADE_MS, 'ref', reg.referenciaDe(ctx, codigo, tentativa), 'total', c.total,
      'num', 'EXEMPLO-' + codigo.slice(3), 'valor', c.total, 'pagoEm', reg.iso(pagoEm), 'dev', 0].concat(campos),
    ['EXPIRE', chave, ag.guardaVisita(ctx, dia)]
  ].concat(ag.entrarNoDia(ctx, r, dia), estado === 'conf' ? ag.ocupar(ctx, codigo, dia, rec, 'C').concat([['HSET', ctx.k.recentes, codigo, pagoEm]]) : [],
    estado === 'semv' ? [['HSET', ctx.k.semvaga, codigo, dia]] : [], estado === 'conf' && !lancada ? [['HSET', ctx.k.lancar, codigo, dia]] : []);
}

/* preenche os dias da janela que ainda não têm exemplo (na primeira chamada e a cada dia que vira) */
async function semear(ctx) {
  const m = ctx.memoria;
  if (!m || ctx.env.AGENDA_SEM_EXEMPLO === '1' || (m.semeadoAte && m.semeadoAte >= ctx.ate)) return;
  const de = m.semeadoAte ? cal.somarDias(m.semeadoAte, 1) : ctx.hoje, cfg = lerConfig({}, true);
  const primeira = !m.semeadoAte;
  m.semeadoAte = ctx.ate;
  let cmds = primeira ? [['HSET', ctx.k.config, 'tagmeEm', reg.iso(ctx.agora - 5 * 3600000), 'tagmeFonte', 'exemplo']] : [];
  cal.dias(de < ctx.hoje ? ctx.hoje : de, ctx.ate).forEach(dia => { if (cal.casaAbre(dia)) cmds = cmds.concat(doDia(ctx, cfg, dia)); });
  await ctx.tx(cmds);
}

module.exports = { semear };
