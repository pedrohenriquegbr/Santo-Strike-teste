/* Base da agenda de vagas: quando ela está ligada, as chaves no banco, a configuração da casa
   e as contas de ocupação (funções puras, sem gravar nada). Quem grava reserva é agenda.js.

   Chaves, com `amb` = ss:teste: ou ss:oficial: (os dois sites nunca se misturam) e `cx` = amb + sim: ou real:
     amb config              hash  configuração da casa e data da última importação do TagMe
     amb dias                hash  'AAAA-MM-DD|campo': f1 f2 fechado, c1 c2 cota do dia, e abertura especial, t1 t2 pessoas no TagMe
     cx oc:AAAA-MM           hash  ocupação do mês: 'DD|recurso|CODIGO' = 'S:n' segurada ou 'C:n' confirmada
     cx res:CODIGO           hash  o registro da reserva: é ele que manda (agenda-registro.js)
     cx seg                  hash  CODIGO = as seguradas de agora (limite contra abuso e varredura)
     cx dia:AAAA-MM-DD       hash  CODIGO = resumo cifrado das pagas daquele dia (lista e busca do painel)
     cx lancar | semvaga | recentes   hash  CODIGO = dia, ou quando confirmou
     cx trava:CODIGO         texto uma ação por vez em cada reserva
   Recursos de um dia: '1' e '2' lugares do rodízio, 'p18' a 'p22' pistas naquela hora, 'k1' e 'k2' Kit Festa. */
'use strict';
const util = require('./util');
const banco = require('./banco');
const cal = require('./calendario');

const HORAS = [18, 19, 20, 21, 22];
const PADRAO = { lotacao: { 1: 280, 2: 180 }, pistas: 4, grupoMax: 30, hojeMax: 21, hojeAte: '15:30', avisoUltimas: 15, usarTagme: true };
const COTA_PADRAO = { sim: { 1: 120, 2: 80 }, real: { 1: 30, 2: 30 } };

/* ---------- ligada, desligada ou com erro (contrato, seção 3) ----------
   Faltou variável com a agenda ligada = 'erro' (503, sem cobrar), nunca 'desligada'. */
function diagnostico(env) {
  const v = String(env.AGENDA == null ? '' : env.AGENDA).trim();
  if (v === '0' || (v === '' && env.SITE_TESTE !== '1')) return { modo: 'desligada' };
  const url = banco.urlRedis(env), token = banco.tokenRedis(env);
  if (url && token) return util.segredoAgenda(env) ? { modo: 'redis' } : { modo: 'erro', falta: 'AGENDA_SEGREDO' };
  if (url || token) return { modo: 'erro', falta: url ? 'KV_REST_API_TOKEN' : 'KV_REST_API_URL' };
  return util.modoMP(env) === 'simulado' ? { modo: 'memoria' } : { modo: 'erro', falta: 'KV_REST_API_URL' };
}
const modoAgenda = env => diagnostico(env).modo;

/* AGENDA_AGORA: só no modo memória, o relógio do servidor começa nesta hora e anda normalmente */
const NASCEU = Date.now();
function relogio(env) {
  const t = Date.parse(env.AGENDA_AGORA || '');
  return isNaN(t) || modoAgenda(env) !== 'memoria' ? null : () => t + (Date.now() - NASCEU);
}

/* ---------- uma chamada aberta à agenda ---------- */
const MEMORIA = {};                       /* o banco do modo memória, um por ambiente, enquanto a instância viver */
function abrir(env, deps) {
  const d = diagnostico(env);
  if (d.modo === 'erro') {
    util.log('agenda_indisponivel', { falta: d.falta }, 'erro');
    throw Object.assign(new Error('agenda: falta ' + d.falta), { tipo: 'agenda' });
  }
  if (d.modo === 'desligada') return null;
  const agora = deps && deps.agora ? deps.agora() : (relogio(env) || Date.now)();
  const sim = util.modoMP(env) === 'simulado', hoje = cal.hoje(agora);
  const amb = 'ss:' + (env.SITE_TESTE === '1' ? 'teste' : 'oficial') + ':', cx = amb + (sim ? 'sim' : 'real') + ':';
  const ctx = {
    env: env, deps: deps || {}, modo: d.modo, sim: sim, agora: agora, hoje: hoje, ate: cal.ultimoDia(hoje), minutos: cal.minutosSP(agora),
    segredo: util.segredoAgenda(env) || util.segredoPix(env), marca: (banco.urlRedis(env) || 'memoria') + '|' + cx,
    k: { config: amb + 'config', dias: amb + 'dias', tagme: amb + 'tagme-api', senha: ip => amb + 'senha:' + ip,
      oc: mes => cx + 'oc:' + mes, res: c => cx + 'res:' + c, trava: c => cx + 'trava:' + c, dia: dia => cx + 'dia:' + dia,
      seg: cx + 'seg', lancar: cx + 'lancar', semvaga: cx + 'semvaga', recentes: cx + 'recentes' }
  };
  if (d.modo === 'memoria') {
    const caixa = (deps && deps.memoria) || MEMORIA;
    const m = caixa[cx] || (caixa[cx] = { agora: agora, semeados: {}, banco: null });
    if (!m.banco) m.banco = banco.criarMemoria({ agora: () => m.agora });
    m.agora = agora;
    ctx.memoria = m; ctx.tx = m.banco.transacao; ctx.cmd = m.banco.comando;
  } else {
    ctx.tx = cmds => banco.transacao(env, cmds, deps);
    ctx.cmd = c => banco.comando(env, c, deps);
  }
  return ctx;
}

/* ---------- leitura ---------- */
function lerConfig(h, sim) {
  const n = (k, p) => (h[k] == null || h[k] === '' ? p : Number(h[k])), modo = sim ? 'sim' : 'real', cota = COTA_PADRAO[modo];
  return {
    /* 'ligada' é separada: ligar a venda de mentira nunca liga a de verdade quando a conta for conectada */
    ligada: h['ligada:' + modo] == null ? sim : h['ligada:' + modo] === '1',
    lotacao: { 1: n('lotacao1', PADRAO.lotacao[1]), 2: n('lotacao2', PADRAO.lotacao[2]) },
    cota: { 1: n('cota1', cota[1]), 2: n('cota2', cota[2]) },
    pistas: n('pistas', PADRAO.pistas), grupoMax: n('grupoMax', PADRAO.grupoMax), hojeMax: n('hojeMax', PADRAO.hojeMax),
    hojeAte: h.hojeAte || PADRAO.hojeAte, avisoUltimas: n('avisoUltimas', PADRAO.avisoUltimas), usarTagme: h.usarTagme == null ? PADRAO.usarTagme : h.usarTagme === '1'
  };
}
/* 'AAAA-MM-DD|campo' -> { dia: { campo: valor } } */
function lerDias(h) {
  const o = {};
  Object.keys(h).forEach(k => { const p = k.split('|'); (o[p[0]] = o[p[0]] || {})[p[1]] = h[k]; });
  return o;
}
/* soma a ocupação de um mês em oc[dia] = { usado: { recurso: { c, s } }, cods: { CODIGO: 'C' | 'S' } }.
   `menos` = código que fica de fora da conta (a própria reserva que está sendo avaliada) */
function lerOcupacao(oc, mes, h, menos) {
  Object.keys(h).forEach(k => {
    const p = k.split('|'), v = h[k].split(':'), n = Number(v[1]) || 0;
    if (p.length !== 3 || p[2] === menos) return;
    const dia = mes + '-' + p[0], x = oc[dia] = oc[dia] || { usado: {}, cods: {} }, u = x.usado[p[1]] = x.usado[p[1]] || { c: 0, s: 0 };
    if (v[0] === 'C') u.c += n; else u.s += n;
    if (x.cods[p[2]] !== 'C') x.cods[p[2]] = v[0];
  });
  return oc;
}

/* tudo que uma decisão precisa ler: configuração, dias, seguradas e a ocupação dos meses */
function leituras(ctx, meses) {
  return [['HGETALL', ctx.k.config], ['HGETALL', ctx.k.dias], ['HGETALL', ctx.k.seg]].concat(meses.map(m => ['HGETALL', ctx.k.oc(m)]));
}
function montar(ctx, meses, resp, menos) {
  const h = banco.mapa(resp[0]), oc = {};
  meses.forEach((m, i) => lerOcupacao(oc, m, banco.mapa(resp[3 + i]), menos));
  return { hoje: ctx.hoje, ate: ctx.ate, minutos: ctx.minutos, sim: ctx.sim, bruto: h, cfg: lerConfig(h, ctx.sim), dias: lerDias(banco.mapa(resp[1])), seg: banco.mapa(resp[2]), oc: oc, tagme: ctx.tagme || null };
}
/* `dia` = só o mês daquele dia; sem ele, a janela inteira */
async function ler(ctx, dia) {
  const meses = dia ? [cal.mesDe(dia)] : cal.meses(ctx.hoje, ctx.ate), l = leituras(ctx, meses);
  return montar(ctx, meses, await ctx.tx(l));
}

/* ---------- contas de um dia ---------- */
function contas(b, dia) {
  const m = b.dias[dia] || {}, x = b.oc[dia] || { usado: {}, cods: {} }, u = r => x.usado[r] || { c: 0, s: 0 };
  const casa = cal.casaAbre(dia), especial = !casa && m.e === '1';
  const v = { dia: dia, casaFecha: !casa, especial: especial, abre: casa || especial, r: {}, p: {}, k: {}, cods: x.cods, sabado: cal.diaSemana(dia) === 6 };
  [1, 2].forEach(n => {
    const uso = u(String(n)), vendidas = uso.c + uso.s, propria = m['c' + n] != null, cota = propria ? Number(m['c' + n]) : b.cfg.cota[n];
    const tagme = b.cfg.usarTagme ? Number(m['t' + n]) || 0 : 0, pelaCota = cota - vendidas, pelaLotacao = b.cfg.lotacao[n] - tagme - vendidas;
    v.r[n] = { site: uso.c, segurada: uso.s, tagme: tagme, cota: cota, cotaPropria: propria, livres: Math.max(0, Math.min(pelaCota, pelaLotacao)),
      fechado: m['f' + n] === '1', pelaCota: Math.max(0, pelaCota), pelaLotacao: Math.max(0, pelaLotacao) };
    const kit = u('k' + n); v.k[n] = kit.c + kit.s;
  });
  HORAS.forEach(h => { const pista = u('p' + h); v.p[h] = { usadas: pista.c + pista.s, total: b.cfg.pistas }; });
  v.fechado = v.r[1].fechado && v.r[2].fechado;         /* os dois rodízios fechados = o dia inteiro, pista inclusive */
  return v;
}

/* ---------- este pedido cabe? ----------
   q = { dia, tipo, piso, pessoas, horas: [19, 20], pistas, kit }. Devolve null se cabe, ou { motivo, livres, hora }.
   equipe = true (painel e Pix pago depois de a vaga voltar): vale a lotação da casa, não a cota nem as regras do site. */
function avaliar(b, q, equipe) {
  const v = contas(b, q.dia), nao = (motivo, livres, hora) => ({ motivo: motivo, livres: livres == null ? null : livres, hora: hora || null });
  const ehHoje = q.dia === b.hoje;
  if (!equipe) {
    const max = ehHoje ? Math.min(b.cfg.hojeMax, b.cfg.grupoMax) : b.cfg.grupoMax;
    if (q.pessoas > max) return nao('grupo_grande', max);
  }
  if (q.dia < b.hoje || q.dia > b.ate || !v.abre || v.fechado || (q.piso && v.r[q.piso].fechado)) return nao('dia_fechado');
  if (!equipe && ehHoje && (b.minutos >= cal.minutosDe(b.cfg.hojeAte) || q.horas.some(h => h * 60 <= b.minutos))) return nao('hoje_encerrado');
  if (q.piso) {
    const livres = equipe ? v.r[q.piso].pelaLotacao : v.r[q.piso].livres;
    if (q.pessoas > livres) return nao(livres > 0 ? 'nao_cabe' : 'lotado', livres);
    if (!equipe && b.tagme && b.tagme(q.dia, q.piso, q.pessoas) === false) return nao('lotado', 0);
  }
  for (const h of q.horas) {
    const livres = Math.max(0, v.p[h].total - v.p[h].usadas);
    if (q.pistas > livres) return nao('pista', livres, h + ':00');
  }
  if (q.kit && (v.sabado || v.k[q.piso] >= 1)) return nao('kit');
  return null;
}
/* as próximas datas (até 3) em que o mesmo pedido cabe */
function outrosDias(b, q) {
  if (q.dia >= b.ate) return [];                         /* e nunca soma dias a uma data absurda, como 9999-12-31 */
  const l = [], de = q.dia < b.hoje ? b.hoje : cal.somarDias(q.dia, 1);
  for (let d = de; d <= b.ate && l.length < 3; d = cal.somarDias(d, 1)) if (!avaliar(b, Object.assign({}, q, { dia: d }))) l.push(d);
  return l;
}

/* ---------- calendário público: sem nenhum número além de `livres` nas últimas vagas ---------- */
function calendario(b) {
  const dias = [];
  cal.dias(b.hoje, b.ate).forEach(dia => {
    const v = contas(b, dia), ehHoje = dia === b.hoje;
    if (!v.abre) return;
    if (v.fechado) { dias.push(ehHoje ? { dia: dia, hoje: true, estado: 'fechado' } : { dia: dia, estado: 'fechado' }); return; }
    const o = { dia: dia }; if (ehHoje) o.hoje = true;
    o.estado = ehHoje && b.minutos >= cal.minutosDe(b.cfg.hojeAte) ? 'encerrado' : 'aberto';
    o.r = {}; o.p = {}; o.k = {};
    [1, 2].forEach(n => {
      const r = v.r[n], livres = b.tagme && b.tagme(dia, n, null) === false ? 0 : r.livres;
      o.r[n] = r.fechado ? { estado: 'fechado' } : !livres ? { estado: 'lotado' } : livres <= b.cfg.avisoUltimas ? { estado: 'ultimas', livres: livres } : { estado: 'livre' };
      o.k[n] = !v.sabado && !v.k[n];
    });
    HORAS.forEach(h => { o.p[h] = ehHoje && h * 60 <= b.minutos ? 0 : Math.max(0, v.p[h].total - v.p[h].usadas); });
    dias.push(o);
  });
  return { ok: true, auto: true, modo: b.sim ? 'simulado' : 'real', hoje: b.hoje, ate: b.ate, hojeAte: b.cfg.hojeAte, hojeMax: b.cfg.hojeMax, grupoMax: b.cfg.grupoMax, dias: dias };
}

module.exports = { HORAS, diagnostico, modoAgenda, relogio, abrir, lerConfig, leituras, montar, ler, contas, avaliar, outrosDias, calendario };
