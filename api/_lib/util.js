/* Utilitários das funções: log sem dado pessoal, telefone, data de São Paulo,
   fetch com tempo limite, limite de chamadas por IP, HMAC. Sem dependências. */
'use strict';
const crypto = require('crypto');

/* ---------- log em JSON (CA-02, CA-17) ----------
   Nunca grava telefone inteiro, token, e-mail, nome, observação, IP, cookie ou chave.
   Só os 4 últimos dígitos do telefone. */
const PROIBIDOS = /^(t|token|access_token|authorization|email|nome|segredo|secret|senha|password|copiaecola|qr|ref|id_reserva|reserva_id|obs|observacao|ip|cookie|sessao|comprovante|linhas|texto|cliente|detalhes|pedido|corpo|itens|telefone|celular|cpf)$/i;
function fone4(v) { const d = soDigitos(v); return d ? '***' + d.slice(-4) : undefined; }
function log(evento, campos, nivel) {
  const o = { t: new Date().toISOString(), evento: evento };
  Object.keys(campos || {}).forEach(function (k) {
    if (PROIBIDOS.test(k)) return;
    if (/^fone/i.test(k)) { o[k] = fone4(campos[k]); return; }
    const v = campos[k];
    o[k] = typeof v === 'string' ? v.slice(0, 200) : v;
  });
  (nivel === 'erro' ? console.error : console.log)(JSON.stringify(o));
}

/* ---------- telefone ---------- */
function soDigitos(v) { return typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '') : ''; }
/* 10 a 11 dígitos nacionais (DDD + número), com ou sem 55. Devolve null se não parece telefone. */
function normalizarFone(v) {
  let d = soDigitos(v);
  if (d.length >= 12 && d.length <= 13 && d.slice(0, 2) === '55') d = d.slice(2);
  return d.length === 10 || d.length === 11 ? d : null;
}
/* os dois jeitos de mandar ao TagMe: sem 55 e com 55 */
function variantesFone(nacional) { return [nacional, '55' + nacional]; }

/* ---------- data de São Paulo ---------- */
function hojeSP(agora) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(agora == null ? Date.now() : agora));
  return p;                                  /* AAAA-MM-DD */
}
/* '2025-01-28T03:00:00.000Z' (meia-noite de Brasília em UTC) vira '2025-01-28'. Só data, fica como está. */
function diaSP(v) {
  if (typeof v !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const t = new Date(v);
  if (isNaN(t.getTime())) return null;
  return hojeSP(t.getTime());
}
/* ISO com o deslocamento de São Paulo (-03:00), no formato que o Mercado Pago aceita em date_of_expiration */
function isoSP(ms) {
  const t = new Date(ms - 3 * 3600000);
  return t.toISOString().replace('Z', '-03:00');
}

/* ---------- fetch de saída com tempo limite de 8 s ---------- */
async function buscar(url, opcoes, deps) {
  const f = (deps && deps.fetch) || fetch;
  const ms = Math.min((opcoes && opcoes.tempoMs) || 8000, (deps && deps.tempoMax) || Infinity);
  const o = Object.assign({}, opcoes); delete o.tempoMs;
  o.signal = AbortSignal.timeout(ms);
  const r = await f(url, o);
  const txt = await r.text();
  let json = null;
  if (txt) { try { json = JSON.parse(txt); } catch (e) { json = null; } }
  return { status: r.status, ok: r.status >= 200 && r.status < 300, json: json, texto: txt };
}

/* as mesmas deps com um tempo limite menor por chamada */
function comTempo(deps, ms) { return Object.assign({}, deps, { tempoMax: Math.min(ms, (deps && deps.tempoMax) || Infinity) }); }

/* ---------- HMAC ---------- */
function hmacB64(segredo, texto) { return crypto.createHmac('sha256', segredo).update(texto).digest('base64url'); }
function hmacHex(segredo, texto) { return crypto.createHmac('sha256', segredo).update(texto).digest('hex'); }
function iguais(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
/* AGENDA_SEGREDO só vale com 32 caracteres ou mais; menor que isso é como se não existisse */
function segredoAgenda(env) { const s = String(env.AGENDA_SEGREDO || ''); return s.length >= 32 ? s : null; }
/* o Pix deste ambiente: 'mp' (de verdade), 'simulado' (site de teste sem conta) ou null (não há Pix) */
function modoMP(env) { return env.MP_ACCESS_TOKEN ? 'mp' : env.SITE_TESTE === '1' ? 'simulado' : null; }
/* Segredo para assinar `token` e `ref`: PIX_SEGREDO; senão derivado de AGENDA_SEGREDO (não muda quando a
   conta do Mercado Pago é trocada); senão derivado do token do Mercado Pago; no modo de teste sem nenhum
   deles, um valor fixo (nada de valor real fica protegido por ele). */
function segredoPix(env) {
  if (env.PIX_SEGREDO) return env.PIX_SEGREDO;
  if (segredoAgenda(env)) return hmacHex(segredoAgenda(env), 'santo-strike:pix-segredo:v1');
  if (env.MP_ACCESS_TOKEN) return hmacHex(env.MP_ACCESS_TOKEN, 'santo-strike:pix-segredo:v1');
  if (env.SITE_TESTE === '1') return 'segredo-fixo-so-para-o-modo-simulado';
  return null;
}
/* objeto assinado: base64url(json) + '.' + assinatura */
function assinarObjeto(obj, segredo) {
  const corpo = Buffer.from(JSON.stringify(obj)).toString('base64url');
  return corpo + '.' + hmacB64(segredo, 'obj:' + corpo);
}
function lerObjetoAssinado(texto, segredo) {
  if (typeof texto !== 'string' || texto.length > 2000) return null;
  const i = texto.lastIndexOf('.');
  if (i < 1) return null;
  const corpo = texto.slice(0, i), sig = texto.slice(i + 1);
  if (!iguais(sig, hmacB64(segredo, 'obj:' + corpo))) return null;
  try { return JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8')); } catch (e) { return null; }
}
function tokenDe(id, segredo) { return hmacB64(segredo, 'tok:' + id); }
function tokenConfere(id, token, segredo) { return typeof token === 'string' && typeof id === 'string' && iguais(token, tokenDe(id, segredo)); }

/* ---------- cifra AES-256-GCM: 'iv.selo.dados' ----------
   `contexto` (o código da reserva) amarra o texto cifrado ao lugar dele: copiado para outro registro, não abre. */
function chaveDe(segredo, uso) { return crypto.createHmac('sha256', segredo).update('santo-strike:' + uso + ':v1').digest(); }
function cifrar(chave, obj, contexto) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  c.setAAD(Buffer.from(String(contexto)));
  const dados = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), dados].map(function (b) { return b.toString('base64url'); }).join('.');
}
function decifrar(chave, texto, contexto) {
  try {
    const p = String(texto).split('.').map(function (x) { return Buffer.from(x, 'base64url'); });
    if (p.length !== 3 || p[1].length !== 16) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', chave, p[0]);
    d.setAAD(Buffer.from(String(contexto))); d.setAuthTag(p[1]);
    return JSON.parse(Buffer.concat([d.update(p[2]), d.final()]).toString('utf8'));
  } catch (e) { return null; }
}

/* ---------- limite simples por IP, em memória ----------
   Em função serverless cada instância tem a sua memória e ela some quando a
   instância é reciclada: isto é só um freio contra repetição acidental, não
   uma proteção de verdade. */
const baldes = new Map();
function limitar(chave, max, janelaMs, agora) {
  const t = agora == null ? Date.now() : agora;
  let l = (baldes.get(chave) || []).filter(function (x) { return t - x < janelaMs; });
  if (l.length >= max) { baldes.set(chave, l); return false; }
  l.push(t); baldes.set(chave, l);
  if (baldes.size > 5000) { baldes.forEach(function (v, k) { if (!v.length || t - v[v.length - 1] > janelaMs) baldes.delete(k); }); }
  return true;
}

module.exports = { log, fone4, soDigitos, normalizarFone, variantesFone, hojeSP, diaSP, isoSP, buscar, comTempo, hmacHex, hmacB64, iguais, segredoPix, segredoAgenda, modoMP,
                   assinarObjeto, lerObjetoAssinado, tokenDe, tokenConfere, chaveDe, cifrar, decifrar, limitar };
