/* Banco da agenda: Redis da Upstash pela API REST e um mini-Redis em memória com os
   mesmos comandos (modo memória do site de teste e testes).

   comando(env, ['GET', 'chave'], deps)          um comando
   transacao(env, [[...], [...]], deps)          POST /multi-exec: todos juntos, na ordem, sem ninguém no meio
   mapa(resposta)                                HGETALL em objeto (a Upstash devolve lista plana ou objeto)
   criarMemoria({ agora })                       o mini-Redis: { comando, transacao, chaves }

   Dentro de um multi-exec um comando pode falhar sozinho enquanto os outros são gravados.
   Por isso cada item é conferido: qualquer erro vira exceção com `e.respostas` (o que voltou),
   para quem chamou poder desfazer o que gravou. Sem Lua e sem WATCH: não existem na API REST. */
'use strict';
const util = require('./util');

const TEMPO_MS = 4000;

function erroBanco(msg, extra) { return Object.assign(new Error(msg), { tipo: 'banco' }, extra || {}); }
function urlRedis(env) { return String(env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''); }
function tokenRedis(env) { return env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || ''; }

/* ---------- Redis pela API REST ---------- */
async function pedir(env, caminho, corpo, deps) {
  let r;
  try {
    r = await util.buscar(urlRedis(env) + caminho, {
      method: 'POST', headers: { Authorization: 'Bearer ' + tokenRedis(env), 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), tempoMs: TEMPO_MS
    }, deps);
  } catch (e) { throw erroBanco('redis: ' + (e && e.name === 'TimeoutError' ? 'tempo esgotado' : 'sem resposta')); }
  if (!r.ok || r.json == null) throw erroBanco('redis: http ' + r.status);
  return r.json;
}
const texto = cmd => cmd.map(String);

async function comando(env, cmd, deps) {
  const j = await pedir(env, '', texto(cmd), deps);
  if (j.error || !('result' in j)) throw erroBanco('redis: erro no comando ' + cmd[0]);
  return j.result;
}
async function transacao(env, cmds, deps) {
  const j = await pedir(env, '/multi-exec', cmds.map(texto), deps);
  return conferir(cmds, j);
}
/* confere item por item; devolve só os resultados */
function conferir(cmds, itens) {
  if (!Array.isArray(itens) || itens.length !== cmds.length) throw erroBanco('redis: transacao recusada');
  const ruim = itens.findIndex(x => !x || x.error || !('result' in x));
  if (ruim >= 0) throw erroBanco('redis: erro no item ' + ruim + ' (' + cmds[ruim][0] + ')', { respostas: itens.map(x => (x && !x.error ? x.result : undefined)) });
  return itens.map(x => x.result);
}

function mapa(v) {
  const o = {};
  if (v == null) return o;
  if (Array.isArray(v)) {
    if (v.length % 2) throw erroBanco('redis: HGETALL com lista impar');
    for (let i = 0; i < v.length; i += 2) o[String(v[i])] = String(v[i + 1]);
    return o;
  }
  if (typeof v !== 'object') throw erroBanco('redis: HGETALL em formato desconhecido');
  Object.keys(v).forEach(k => { o[k] = String(v[k]); });
  return o;
}

/* ---------- mini-Redis ---------- */
function criarMemoria(op) {
  const agora = (op && op.agora) || Date.now;
  const chaves = new Map();              /* chave -> { v: string | Map, ate: ms | null } */
  const erro = msg => { throw new Error(msg); };
  const tipoErrado = () => erro('WRONGTYPE Operation against a key holding the wrong kind of value');

  function ver(k) {
    const x = chaves.get(k);
    if (x && x.ate != null && x.ate <= agora()) { chaves.delete(k); return undefined; }
    return x;
  }
  function hash(k, criar) {
    let x = ver(k);
    if (!x) { if (!criar) return null; x = { v: new Map(), ate: null }; chaves.set(k, x); }
    if (!(x.v instanceof Map)) tipoErrado();
    return x.v;
  }
  function str(k) { const x = ver(k); if (!x) return null; if (x.v instanceof Map) tipoErrado(); return x.v; }
  const inteiro = v => (/^-?\d+$/.test(v) ? Number(v) : erro('ERR value is not an integer or out of range'));
  const args = (a, min, nome) => { if (a.length < min) erro("ERR wrong number of arguments for '" + nome + "' command"); };

  const comandos = {
    GET: a => { args(a, 1, 'get'); return str(a[0]); },
    MGET: a => { args(a, 1, 'mget'); return a.map(k => { const x = ver(k); return x && !(x.v instanceof Map) ? x.v : null; }); },
    SET: a => {
      args(a, 2, 'set');
      let nx = false, xx = false, ate = null;
      for (let i = 2; i < a.length; i++) {
        const o = a[i].toUpperCase();
        if (o === 'NX') nx = true;
        else if (o === 'XX') xx = true;
        else if (o === 'EX' || o === 'PX') {
          const n = inteiro(a[++i] === undefined ? '' : a[i]);
          if (n <= 0) erro("ERR invalid expire time in 'set' command");
          ate = agora() + n * (o === 'EX' ? 1000 : 1);
        } else erro('ERR syntax error');
      }
      if (nx && xx) erro('ERR syntax error');
      const existe = !!ver(a[0]);
      if ((nx && existe) || (xx && !existe)) return null;
      chaves.set(a[0], { v: a[1], ate: ate });
      return 'OK';
    },
    DEL: a => { args(a, 1, 'del'); return a.reduce((n, k) => n + (ver(k) && chaves.delete(k) ? 1 : 0), 0); },
    EXPIRE: a => {
      args(a, 2, 'expire');
      const n = inteiro(a[1]), x = ver(a[0]);
      if (!x) return 0;
      if (n <= 0) chaves.delete(a[0]); else x.ate = agora() + n * 1000;
      return 1;
    },
    TTL: a => { const x = ver(a[0]); return !x ? -2 : x.ate == null ? -1 : Math.ceil((x.ate - agora()) / 1000); },
    INCR: a => {
      args(a, 1, 'incr');
      const n = inteiro(str(a[0]) || '0') + 1, x = ver(a[0]);
      if (x) x.v = String(n); else chaves.set(a[0], { v: String(n), ate: null });
      return n;
    },
    HSET: a => {
      if (a.length < 3 || a.length % 2 === 0) erro("ERR wrong number of arguments for 'hset' command");
      const h = hash(a[0], true); let novos = 0;
      for (let i = 1; i < a.length; i += 2) { if (!h.has(a[i])) novos++; h.set(a[i], a[i + 1]); }
      return novos;
    },
    HSETNX: a => { args(a, 3, 'hsetnx'); const h = hash(a[0], true); if (h.has(a[1])) return 0; h.set(a[1], a[2]); return 1; },
    HGET: a => { args(a, 2, 'hget'); const h = hash(a[0]); return h && h.has(a[1]) ? h.get(a[1]) : null; },
    HDEL: a => {
      args(a, 2, 'hdel');
      const h = hash(a[0]); if (!h) return 0;
      const n = a.slice(1).reduce((s, f) => s + (h.delete(f) ? 1 : 0), 0);
      if (!h.size) chaves.delete(a[0]);       /* como no Redis: hash vazio deixa de existir */
      return n;
    },
    HGETALL: a => { args(a, 1, 'hgetall'); const h = hash(a[0]), l = []; if (h) h.forEach((v, f) => l.push(f, v)); return l; }
  };
  function executar(cmd) {
    const nome = String(cmd[0]).toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(comandos, nome)) erro("ERR unknown command '" + nome + "'");
    return comandos[nome](cmd.slice(1).map(String));
  }
  /* resposta crua, igual à do /multi-exec: [{ result } | { error }] */
  function transacaoCrua(cmds) {
    return cmds.map(c => { try { return { result: executar(c) }; } catch (e) { return { error: e.message }; } });
  }
  return {
    chaves: chaves, executar: executar, transacaoCrua: transacaoCrua,
    comando: async cmd => { try { return executar(cmd); } catch (e) { throw erroBanco('memoria: ' + e.message); } },
    transacao: async cmds => conferir(cmds, transacaoCrua(cmds))
  };
}

module.exports = { comando, transacao, conferir, mapa, criarMemoria, urlRedis, tokenRedis, erroBanco };
