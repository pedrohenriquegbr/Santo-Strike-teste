/* Disponibilidade direto do TagMe (API de parceiros), dormindo até existirem as variáveis TAGME_PARTNERS_*.
   Ela só IMPEDE de vender: "indisponível" para aquele dia, ambiente e tamanho de grupo = o site não vende.
   Sem resposta, dia que não veio ou formato diferente do esperado = "não sei", e vale a agenda própria.

   O formato saiu da documentação (notas-time/pesquisa-tagme-api.md); uma resposta de verdade nunca foi vista:
     POST /auth/login { username, password }  -> { accessToken }
     GET /{partner}/reservation/getAvailabilityForVenue/{storeCode}  (Bearer)
       -> dias com { reservationDay, sections: [{ label, schedules: [{ partySize, reservationTimes: [{ available }] }] }] } */
'use strict';
const util = require('./util');

const CACHE_MS = 5 * 60 * 1000, ESPERAR_MS = 60 * 1000, TEMPO_MS = 3000;
const ENDERECO = 'https://partnersapi-tagme.azurewebsites.net';
const ativa = env => !!(env.TAGME_PARTNERS_USER && env.TAGME_PARTNERS_PASSWORD && env.TAGME_PARTNERS_PARTNER && env.TAGME_PARTNERS_STORE);

/* ---------- da resposta para { 'AAAA-MM-DD': { 1: { '4': 1, '6': 0 }, 2: {…} } } (1 = tem horário livre) ---------- */
const lista = v => (Array.isArray(v) ? v : []);
function rodizioDe(rotulo) {
  const s = String(rotulo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(), t = s.indexOf('tradicional') >= 0, f = s.indexOf('fusion') >= 0;
  return t === f ? 0 : t ? 1 : 2;
}
function diasDe(json) {
  const serve = l => Array.isArray(l) && l.some(x => x && x.reservationDay);
  if (serve(json)) return json;
  return json && typeof json === 'object' ? Object.keys(json).map(k => json[k]).find(serve) || [] : [];
}
/* no exemplo da documentação o dia vem como T03:00:00.000Z (meia-noite de Brasília). Meia-noite em UTC só pode ser o dia escrito,
   e não 21h da véspera */
const diaDe = v => (/^\d{4}-\d{2}-\d{2}T00:00:00(\.0+)?Z$/.test(v) ? v.slice(0, 10) : util.diaSP(v));
function normalizar(json) {
  const dias = {};
  diasDe(json).forEach(d => {
    const dia = d && diaDe(d.reservationDay);
    if (!dia) return;
    lista(d.sections).forEach(s => {
      const piso = rodizioDe(s && s.label);
      if (!piso) return;
      lista(s.schedules).forEach(h => {
        const n = Number(h && h.partySize), livres = lista(h && h.reservationTimes).map(t => t && t.available).filter(v => typeof v === 'boolean');
        if (!Number.isInteger(n) || n < 1 || !livres.length) return;
        const r = (dias[dia] = dias[dia] || {}), x = (r[piso] = r[piso] || {});
        x[n] = x[n] || livres.indexOf(true) >= 0 ? 1 : 0;         /* dois ambientes do mesmo rodízio: basta um livre */
      });
    });
  });
  return Object.keys(dias).length ? dias : null;
}
/* (dia, rodízio, pessoas) -> true, false ou null (não sei). Sem `pessoas`: false só se nenhum tamanho de grupo tem horário */
function consulta(dado) {
  return (dia, piso, pessoas) => {
    const x = dado.dias[dia] && dado.dias[dia][piso];
    if (!x) return null;
    if (pessoas != null) return x[pessoas] == null ? null : x[pessoas] === 1;
    return Object.keys(x).some(n => x[n] === 1);
  };
}

/* ---------- chamadas ---------- */
const guardados = {};                     /* por ambiente: { dado: { em, dias }, falhou, voando, token } */
async function pedir(env, deps, g) {
  const url = String(env.TAGME_PARTNERS_URL || ENDERECO).replace(/\/+$/, '');
  const entrar = async () => {
    const r = await util.buscar(url + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: env.TAGME_PARTNERS_USER, password: env.TAGME_PARTNERS_PASSWORD }), tempoMs: TEMPO_MS }, deps);
    if (!r.ok || !r.json || typeof r.json.accessToken !== 'string') throw new Error('tagme: login http ' + r.status);
    g.token = r.json.accessToken;
  };
  const vagas = () => util.buscar(url + '/' + encodeURIComponent(env.TAGME_PARTNERS_PARTNER) + '/reservation/getAvailabilityForVenue/' + encodeURIComponent(env.TAGME_PARTNERS_STORE),
    { method: 'GET', headers: { Authorization: 'Bearer ' + g.token, Accept: 'application/json' }, tempoMs: TEMPO_MS }, deps);
  if (!g.token) await entrar();
  let r = await vagas();
  if (r.status === 401 || r.status === 403) { await entrar(); r = await vagas(); }       /* o acesso venceu */
  if (!r.ok) throw new Error('tagme: http ' + r.status);
  const dias = normalizar(r.json);
  if (!dias) throw new Error('tagme: formato desconhecido');
  return dias;
}
/* { em, dias } com no máximo 5 min, ou null. Várias chamadas ao mesmo tempo dividem o mesmo pedido */
async function carregar(ctx, forcar) {
  if (!ativa(ctx.env)) return null;
  const g = guardados[ctx.marca] || (guardados[ctx.marca] = {}), novo = d => !!d && ctx.agora >= d.em && ctx.agora - d.em < CACHE_MS;
  if (!forcar) {
    if (novo(g.dado)) return g.dado;
    if (g.falhou && ctx.agora >= g.falhou && ctx.agora - g.falhou < ESPERAR_MS) return null;
    try { const d = JSON.parse(await ctx.cmd(['GET', ctx.k.tagme])); if (novo(d)) return (g.dado = d); } catch (e) { /* o banco reclama por conta própria */ }
  }
  if (!g.voando) {
    g.voando = pedir(ctx.env, ctx.deps, g).then(async dias => {
      g.dado = { em: ctx.agora, dias: dias }; g.falhou = 0;
      try { await ctx.cmd(['SET', ctx.k.tagme, JSON.stringify(g.dado), 'EX', CACHE_MS / 1000]); } catch (e) { /* fica só nesta instância */ }
      util.log('tagme_vagas', { dias: Object.keys(dias).length });
      return g.dado;
    }).catch(e => { g.falhou = ctx.agora; g.token = null; util.log('tagme_vagas_falhou', { msg: String(e.message) }, 'erro'); return null; })
      .finally(() => { g.voando = null; });
  }
  return g.voando;
}
/* liga na agenda: `ctx.tagme` é a pergunta que avaliar() faz antes de vender */
async function ligar(ctx) {
  const dado = await carregar(ctx);
  if (dado) ctx.tagme = consulta(dado);
}

module.exports = { ativa, normalizar, consulta, carregar, ligar };
