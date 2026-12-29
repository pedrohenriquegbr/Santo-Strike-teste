/* Conexão da conta Mercado Pago da casa por OAuth ("Conectar Mercado Pago").
   A dona abre o link de convite, entra na conta dela e toca em "Permitir". O site recebe
   o acesso, guarda cifrado (AES-256-GCM) num Redis da Vercel (Upstash, API REST) e usa nas
   rotas do Pix. Ninguém copia nem cola o código da conta.

   Variáveis (todas no projeto da Vercel):
     MP_CLIENT_ID, MP_CLIENT_SECRET  da aplicação criada no painel de desenvolvedor (conta do Pedro)
     MP_CONVITE                      texto aleatório, longo; só quem tem o link com ele conecta
     KV_REST_API_URL / KV_REST_API_TOKEN  (ou UPSTASH_REDIS_REST_URL / _TOKEN) do Redis
   Se MP_ACCESS_TOKEN estiver definida, ela vale e a conexão é ignorada. */
'use strict';
const crypto = require('crypto');
const util = require('./util');

const CHAVE_REDIS = 'santo-strike:mp-conexao:v1';
const TRAVA_REDIS = 'santo-strike:mp-conexao:renovando';
const RENOVAR_ANTES_MS = 30 * 24 * 3600 * 1000;      /* o acesso vale 180 dias; renova quando faltam 30 */
const CACHE_MS = 60 * 1000;
const ESTADO_VALIDADE_MS = 15 * 60 * 1000;

const ativa = env => !!(env.MP_CLIENT_ID && env.MP_CLIENT_SECRET && urlRedis(env) && tokenRedis(env));
function urlRedis(env) { return env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || ''; }
function tokenRedis(env) { return env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || ''; }
function baseMP(env) { return String(env.MP_API_URL || 'https://api.mercadopago.com').replace(/\/+$/, ''); }
function baseAuth(env) { return String(env.MP_AUTH_URL || 'https://auth.mercadopago.com').replace(/\/+$/, ''); }
function segredoConexao(env) { return util.hmacHex(env.MP_CLIENT_SECRET, 'santo-strike:conexao:v1'); }
function erroConexao(msg) { const e = new Error(msg); e.tipo = 'conexao'; return e; }

/* ---------- Redis (Upstash REST: POST com o comando em JSON) ---------- */
async function redis(env, comando, deps) {
  const r = await util.buscar(String(urlRedis(env)).replace(/\/+$/, ''), {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokenRedis(env), 'Content-Type': 'application/json' }, body: JSON.stringify(comando), tempoMs: 5000
  }, deps);
  if (!r.ok || !r.json || r.json.error) throw erroConexao('redis: http ' + r.status);
  return r.json.result;
}

/* ---------- cifra ---------- */
function chaveCifra(env) { return crypto.createHash('sha256').update('cifra:' + segredoConexao(env)).digest(); }
function cifrar(env, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chaveCifra(env), iv);
  const dados = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), dados].map(b => b.toString('base64url')).join('.');
}
function decifrar(env, texto) {
  try {
    const p = String(texto).split('.');
    if (p.length !== 3) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', chaveCifra(env), Buffer.from(p[0], 'base64url'));
    d.setAuthTag(Buffer.from(p[1], 'base64url'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(p[2], 'base64url')), d.final()]).toString('utf8'));
  } catch (e) { return null; }
}

/* ---------- leitura com cache por instância ---------- */
let cache = null;     /* { reg, em } */
function limparCache() { cache = null; }
async function lerRegistro(env, deps, agora) {
  if (cache && agora - cache.em < CACHE_MS) return cache.reg;
  const bruto = await redis(env, ['GET', CHAVE_REDIS], deps);
  const reg = bruto ? decifrar(env, bruto) : null;
  if (bruto && !reg) util.log('conexao_ilegivel', {}, 'erro');     /* segredo trocado: precisa conectar de novo */
  cache = { reg: reg, em: agora };
  return reg;
}
async function salvarRegistro(env, reg, deps, agora) {
  await redis(env, ['SET', CHAVE_REDIS, cifrar(env, reg)], deps);
  cache = { reg: reg, em: agora };
}

/* ---------- troca do código e renovação ---------- */
async function pedirToken(env, corpo, deps) {
  const r = await util.buscar(baseMP(env) + '/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(Object.assign({ client_id: env.MP_CLIENT_ID, client_secret: env.MP_CLIENT_SECRET }, corpo))
  }, deps);
  const j = r.json || {};
  if (!r.ok || !j.access_token) throw erroConexao('oauth: http ' + r.status + (j.error ? ' ' + String(j.error).slice(0, 40) : ''));
  return j;
}
function registroDe(j, agora, anterior) {
  return {
    accessToken: j.access_token, refreshToken: j.refresh_token || (anterior && anterior.refreshToken) || null,
    expiraEm: agora + (Number(j.expires_in) || 15552000) * 1000, userId: j.user_id != null ? String(j.user_id) : (anterior && anterior.userId) || null,
    liveMode: j.live_mode !== false, conta: anterior ? anterior.conta : null, conectadoEm: anterior ? anterior.conectadoEm : new Date(agora).toISOString()
  };
}
async function dadosDaConta(env, accessToken, deps) {
  try {
    const r = await util.buscar(baseMP(env) + '/users/me', { method: 'GET', headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' } }, deps);
    if (!r.ok || !r.json) return null;
    const u = r.json;
    const nome = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
    return { id: u.id != null ? String(u.id) : null, nome: nome || u.nickname || null, apelido: u.nickname || null };
  } catch (e) { return null; }
}
async function renovar(env, reg, deps, agora) {
  if (!reg.refreshToken) return reg;
  const pegou = await redis(env, ['SET', TRAVA_REDIS, '1', 'NX', 'EX', '60'], deps);
  if (pegou !== 'OK') return reg;                        /* outra instância está renovando; o token atual ainda vale */
  try {
    const j = await pedirToken(env, { grant_type: 'refresh_token', refresh_token: reg.refreshToken }, deps);
    const novo = registroDe(j, agora, reg);
    await salvarRegistro(env, novo, deps, agora);
    util.log('conexao_renovada', { conta: novo.userId });
    return novo;
  } catch (e) {
    util.log('conexao_renovar_falhou', { msg: String(e.message) }, 'erro');
    return reg;
  } finally {
    try { await redis(env, ['DEL', TRAVA_REDIS], deps); } catch (e) { /* a trava expira sozinha */ }
  }
}

/* ---------- o que as rotas do Pix usam ----------
   Devolve o env com MP_ACCESS_TOKEN da conta conectada (e um PIX_SEGREDO estável, que não muda
   quando o acesso é renovado). Sem conexão, devolve o env como está. Se a conexão está ativa mas
   o Redis não responde, lança erro: melhor "indisponível" do que cair no modo simulado. */
async function envComConexao(env, deps) {
  if (env.MP_ACCESS_TOKEN || !ativa(env)) return env;
  const agora = deps && deps.agora ? deps.agora() : Date.now();
  let reg = await lerRegistro(env, deps, agora);
  if (!reg || !reg.accessToken) return env;
  if (reg.expiraEm - agora < RENOVAR_ANTES_MS) reg = await renovar(env, reg, deps, agora);
  if (reg.expiraEm <= agora) { util.log('conexao_vencida', {}, 'erro'); throw erroConexao('acesso vencido'); }
  /* com AGENDA_SEGREDO, o segredo do Pix deriva dela. MP_CONTA_ID: a agenda guarda de que conta é cada cobrança */
  const segredo = env.PIX_SEGREDO || (util.segredoAgenda(env) ? util.segredoPix(env) : util.hmacHex(segredoConexao(env), 'pix-segredo'));
  return Object.assign({}, env, { MP_ACCESS_TOKEN: reg.accessToken, PIX_SEGREDO: segredo, MP_CONTA_ID: reg.userId || '' });
}

/* ---------- páginas ---------- */
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function pagina(titulo, miolo) {
  return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>' + esc(titulo) + '</title><style>' +
    'body{margin:0;font:17px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0d0d0f;color:#f2f2f2;display:flex;min-height:100vh;align-items:center;justify-content:center}' +
    'main{max-width:440px;padding:28px 20px}h1{font-size:24px;line-height:1.25;margin:0 0 14px}p{margin:0 0 14px;color:#cfcfd4}' +
    '.b{display:block;text-align:center;background:#009ee3;color:#fff;font-weight:700;text-decoration:none;padding:15px 18px;border-radius:10px;margin:22px 0 12px}' +
    '.ok{color:#4ade80}.erro{color:#f87171}small{color:#8b8b93}</style></head><body><main>' + miolo + '</main></body></html>';
}
function urlRetorno(env, host) {
  const h = String(env.VERCEL_PROJECT_PRODUCTION_URL || host || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(h) ? 'http://' : 'https://') + h + '/api/mp-retorno/';
}
const COOKIE = 'ss_mp_estado';
function lerCookie(headers, nome) {
  const c = String((headers && headers.cookie) || '');
  const m = c.split(/;\s*/).find(p => p.indexOf(nome + '=') === 0);
  return m ? decodeURIComponent(m.slice(nome.length + 1)) : null;
}
const conviteOk = (env, q) => !!env.MP_CONVITE && String(env.MP_CONVITE).length >= 16 && typeof q.convite === 'string' && util.iguais(q.convite, env.MP_CONVITE);
const naoEncontrado = () => ({ status: 404, html: pagina('Página não encontrada', '<h1>Página não encontrada</h1>') });

/* GET /api/mp-conectar/?convite=...         página com o botão
   GET /api/mp-conectar/?convite=...&ver=1   JSON: está conectado? qual conta? */
async function conectar(entrada, env, deps) {
  if (!ativa(env) || !conviteOk(env, entrada.query)) return naoEncontrado();
  const agora = deps && deps.agora ? deps.agora() : Date.now();
  if (entrada.query.ver === '1') {
    let reg = null;
    try { reg = await lerRegistro(env, deps, agora); } catch (e) { return { status: 503, corpo: { ok: false, erro: 'redis_indisponivel' } }; }
    return { status: 200, corpo: { ok: true, conectado: !!(reg && reg.accessToken), conta: reg && reg.conta ? reg.conta.nome : null, contaId: reg ? reg.userId : null,
      expiraEm: reg ? new Date(reg.expiraEm).toISOString() : null, tokenFixo: !!env.MP_ACCESS_TOKEN } };
  }
  const nonce = crypto.randomBytes(16).toString('base64url');
  const estado = util.assinarObjeto({ n: nonce, e: agora + ESTADO_VALIDADE_MS }, segredoConexao(env));
  const destino = baseAuth(env) + '/authorization?client_id=' + encodeURIComponent(env.MP_CLIENT_ID) + '&response_type=code&platform_id=mp&state=' +
    encodeURIComponent(estado) + '&redirect_uri=' + encodeURIComponent(urlRetorno(env, entrada.host));
  return {
    status: 200,
    cabecalhos: { 'Set-Cookie': COOKIE + '=' + nonce + '; Path=/api/; Max-Age=900; HttpOnly; Secure; SameSite=Lax' },
    html: pagina('Conectar Mercado Pago', '<h1>Conectar o Mercado Pago da Santo Strike ao site</h1>' +
      '<p>Você vai entrar na conta do Mercado Pago da casa e tocar em <strong>Permitir</strong>. Com isso o site passa a gerar o Pix das reservas e a confirmar o pagamento sozinho.</p>' +
      '<p>O dinheiro cai direto na conta da casa. Ninguém precisa copiar nenhum código.</p>' +
      '<a class="b" href="' + esc(destino) + '">Entrar no Mercado Pago e permitir</a>' +
      '<small>Este link é só para a dona da conta. Não encaminhe.</small>')
  };
}

/* GET /api/mp-retorno/?code=...&state=...   o Mercado Pago volta para cá depois do "Permitir" */
async function retorno(entrada, env, deps) {
  if (!ativa(env)) return naoEncontrado();
  const q = entrada.query, agora = deps && deps.agora ? deps.agora() : Date.now();
  const falha = (msg, st) => ({ status: st || 400, cabecalhos: { 'Set-Cookie': COOKIE + '=; Path=/api/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' },
    html: pagina('Não deu certo', '<h1 class="erro">Não deu certo</h1><p>' + esc(msg) + '</p><p>Abra de novo o link que o Pedro mandou e tente outra vez.</p>') });
  const est = util.lerObjetoAssinado(q.state, segredoConexao(env));
  const nonce = lerCookie(entrada.headers, COOKIE);
  if (!est || !est.n || !nonce || !util.iguais(est.n, nonce)) { util.log('conexao_estado_invalido', {}); return falha('O link expirou ou foi aberto em outro navegador.'); }
  if (!(est.e > agora)) return falha('O link expirou (vale 15 minutos).');
  if (q.error || !q.code) return falha('A permissão não foi dada no Mercado Pago.');
  let reg;
  try {
    const j = await pedirToken(env, { grant_type: 'authorization_code', code: String(q.code).slice(0, 200), redirect_uri: urlRetorno(env, entrada.host), test_token: 'false' }, deps);
    reg = registroDe(j, agora, null);
    reg.conta = await dadosDaConta(env, reg.accessToken, deps);
    await salvarRegistro(env, reg, deps, agora);
  } catch (e) {
    util.log('conexao_falhou', { msg: String(e.message) }, 'erro');
    return falha('O Mercado Pago não confirmou a conexão.', 502);
  }
  util.log('conexao_ok', { conta: reg.userId, live: reg.liveMode });
  const nome = reg.conta && reg.conta.nome ? reg.conta.nome : 'conta nº ' + reg.userId;
  return {
    status: 200, cabecalhos: { 'Set-Cookie': COOKIE + '=; Path=/api/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' },
    html: pagina('Mercado Pago conectado', '<h1 class="ok">Pronto, conectado!</h1>' +
      '<p>Conta conectada: <strong>' + esc(nome) + '</strong>.</p>' +
      '<p>Se essa não é a conta da Santo Strike, avise o Pedro.</p><p>Pode fechar esta página.</p>')
  };
}

module.exports = { ativa, envComConexao, conectar, retorno, cifrar, decifrar, limparCache, urlRetorno, CHAVE_REDIS };
