/* Santo Strike: agenda de vagas da reserva automática.
   Usado pela reserva de 8 passos (/reserva/). Diz que dias, que horas de pista e
   que noites de Kit Festa ainda têm vaga, e pergunta ao servidor se um pedido cabe.
   Script clássico, sem módulo e sem dependência, e não mexe na tela: quem desenha é
   a página. Carregue depois do /assets/hoje.js e antes do script da página:
     <script src="/assets/vagas.js"></script>

   O navegador só fala com o próprio site: /api/central/?rota=vagas (GET e POST).
   Nenhuma função daqui lança erro. Quem decide se há vaga é sempre o servidor: a
   lista daqui serve para desenhar o calendário e pode ter até 1 minuto.

   window.SantoVagas
   -----------------
   Falar com o servidor:
     carregar(forcar)      Promise<estado>. Guarda a resposta: com menos de 60 s, devolve a
                           guardada sem chamar de novo (forcar = true chama sempre). Duas
                           chamadas ao mesmo tempo viram uma só.
     conferir(pedido)      Promise com o JSON do POST mais `http`: este pedido cabe?
                           { ok, auto, cabe, motivo, livres, hora, outrosDias }. Rede ou
                           servidor fora do ar: { ok:false, erro:'indisponivel', http }.
     acompanhar(onde)      em que parte da página a pessoa está:
                             'calendario'  renova ao voltar para a aba e sempre que passa de 60 s
                             'passos'      renova só ao voltar para a aba (é assim que começa)
                             null          não renova (tela do pagamento)

   O que se sabe agora:
     estado()              { situacao, dados, em }. situacao é uma destas:
                             'carregando'  ainda sem resposta: não desenhe dias
                             'auto'        reserva automática: use só dados.dias e dados.hoje
                             'desligada'   a página funciona como sempre funcionou (também
                                           quando a rota não existe neste servidor: 404)
                             'pausada'     a casa pausou o site: WhatsApp, sem Pix
                             'fora'        servidor ou internet fora do ar
                           Se a lista já carregou e uma renovação falha, a lista boa continua.
     aoMudar(fn)           avisa quando a situação ou a lista muda (não avisa se veio igual)
     aplicar(resposta)     outra rota contou que o site mudou de modo (ex.: 409 pausada)

   Contas sobre a lista (só em 'auto'; `p` é o pedido resumido):
     p = { tipo:'mesa'|'pista', piso:0|1|2, pessoas, pistas, horas, hora:'19:00'|null, kit }
     dia(iso)              o dia da lista, ou null se a casa não abre
     hoje()                'AAAA-MM-DD' pelo relógio do servidor
     situacaoDia(d, p)     { ok, motivo, livres }. motivo: '' | 'lotado' | 'nao_cabe' | 'pista' |
                           'fechado' | 'fechado_rodizio' | 'encerrado'
     horaLivre(d, hora, p) há pista para o pedido a partir desta hora?
     horasLivres(d, p)     ['18:00', ...] as horas de pista que servem
     kitLivre(d, piso)     o Kit Festa daquela noite ainda está livre neste rodízio?
     proximos(p, iso, n)   até n datas com vaga depois de iso (sem nenhuma depois, as mais
                           perto antes); iso vazio = desde o começo da lista
     limite(iso)           máximo de pessoas pelo site naquele dia (hoje tem limite próprio)

   Site de teste (só com SantoHoje.CONFIG.teste):
     simular('pausada'|null)  finge, só neste navegador, que a casa pausou o site
     simulando()              'pausada' ou null */
(function (w) {
  'use strict';
  if (w.SantoVagas) return;
  var doc = w.document;

  var ENDERECO = '/api/central/?rota=vagas';
  var TEMPO_LIMITE = 12000;      /* 12 s por chamada, igual ao pix.js */
  var VALIDADE = 60000;          /* a lista vale 1 minuto */
  var FOLGA_VOLTA = 5000;        /* voltou para a aba: renova, menos se acabou de renovar */
  var ULTIMA_PISTA = 22;         /* a última pista começa às 22h */

  function ehTeste() { var h = w.SantoHoje; return !!(h && h.CONFIG && h.CONFIG.teste); }

  /* ---------- servidor ---------- */
  function chamar(metodo, corpo) {
    return new Promise(function (resolve) {
      var feito = false, timer = null, ctrl = null;
      function fim(r) { if (feito) return; feito = true; if (timer) clearTimeout(timer); resolve(r); }
      function falha(http) { return { ok: false, erro: 'indisponivel', http: http || 0 }; }
      try {
        if (typeof w.fetch !== 'function') { fim(falha()); return; }
        var op = { method: metodo, headers: { 'Accept': 'application/json' }, cache: 'no-store', credentials: 'same-origin' };
        if (corpo) { op.headers['Content-Type'] = 'application/json'; op.body = JSON.stringify(corpo); }
        if (w.AbortController) { ctrl = new w.AbortController(); op.signal = ctrl.signal; }
        timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (e) {} fim(falha()); }, TEMPO_LIMITE);
        w.fetch(ENDERECO, op).then(function (res) {
          return res.text().then(function (txt) {
            var j = null;
            try { j = JSON.parse(txt); } catch (e) { j = null; }
            if (!j || typeof j !== 'object') { fim(falha(res.status)); return; }
            if (j.ok !== true || !res.ok) { j.ok = false; if (!j.erro) j.erro = 'indisponivel'; }
            j.http = res.status;
            fim(j);
          });
        }).catch(function () { fim(falha()); });
      } catch (e) { fim(falha()); }
    });
  }

  /* o que a resposta quer dizer para a página */
  function classificar(r) {
    if (r && r.ok === true) {
      if (r.auto === true && Array.isArray(r.dias) && /^\d{4}-\d{2}-\d{2}$/.test(String(r.hoje))) return 'auto';
      if (r.auto === false) return r.motivo === 'pausada' ? 'pausada' : 'desligada';
      return 'fora';
    }
    /* a rota não existe neste servidor: a página fica como antes da reserva automática */
    if (r && (r.http === 404 || r.http === 405)) return 'desligada';
    return 'fora';
  }

  var atual = { situacao: 'carregando', dados: null, em: 0 };
  var texto = '';                /* a última resposta boa, para saber se mudou algo */
  var emCurso = null, onde = 'passos', usado = false, fingindo = null;
  var ouvintes = [];
  function avisar() { ouvintes.slice().forEach(function (fn) { try { fn(api.estado()); } catch (e) { if (w.console) w.console.error(e); } }); }

  function guardar(r) {
    var s = classificar(r), antes = api.estado().situacao;
    /* a renovação falhou e já havia resposta boa: ela continua, e o servidor confere de novo adiante */
    if (s === 'fora' && atual.situacao !== 'carregando' && atual.situacao !== 'fora') { atual.em = Date.now(); return; }
    var novo = s === 'auto' ? JSON.stringify(r) : s;
    var mudou = novo !== texto || s !== atual.situacao;
    texto = novo;
    atual = { situacao: s, dados: s === 'auto' ? r : null, em: Date.now() };
    if (mudou || antes !== api.estado().situacao) avisar();
  }

  var api = {};
  api.estado = function () {
    if (fingindo && atual.situacao !== 'carregando') return { situacao: fingindo, dados: null, em: atual.em };
    return { situacao: atual.situacao, dados: atual.dados, em: atual.em };
  };
  api.aoMudar = function (fn) { if (typeof fn === 'function') ouvintes.push(fn); };
  api.carregar = function (forcar) {
    usado = true;
    if (emCurso) return emCurso;
    var idade = Date.now() - atual.em;
    if (!forcar && atual.em && atual.situacao !== 'fora' && idade >= 0 && idade < VALIDADE) return Promise.resolve(api.estado());
    emCurso = chamar('GET').then(function (r) {
      emCurso = null;
      guardar(r);
      return api.estado();
    });
    return emCurso;
  };
  api.conferir = function (pedido) {
    if (fingindo) return Promise.resolve({ ok: true, auto: false, motivo: fingindo, http: 200 });
    return chamar('POST', { pedido: pedido }).then(function (r) {
      if (r.ok && r.auto === false) guardar(r);      /* a casa pausou ou desligou no meio do caminho */
      return r;
    });
  };
  api.aplicar = function (r) { guardar(r); };
  api.acompanhar = function (v) { onde = v || null; };

  /* ---------- contas sobre a lista ---------- */
  api.hoje = function () { return atual.dados ? atual.dados.hoje : null; };
  api.dia = function (iso) {
    var l = atual.dados ? atual.dados.dias : [];
    for (var i = 0; i < l.length; i++) if (l[i].dia === iso) return l[i];
    return null;
  };
  api.limite = function (iso) {
    var x = atual.dados;
    if (!x) return 0;
    return iso === x.hoje ? Math.min(x.hojeMax, x.grupoMax) : x.grupoMax;
  };
  function horaNum(h) { return parseInt(String(h), 10); }
  /* o jogo que começa às 22h só pode durar 1 hora: a conta não passa da última pista */
  api.horaLivre = function (d, hora, p) {
    var h = horaNum(hora), n = Math.min(p.horas || 1, ULTIMA_PISTA + 1 - h);
    if (!d || !d.p || n < 1) return false;
    for (var i = 0; i < n; i++) if (!(Number(d.p[h + i]) >= (p.pistas || 1))) return false;
    return true;
  };
  api.horasLivres = function (d, p) {
    var out = [];
    for (var h = 18; h <= ULTIMA_PISTA; h++) if (api.horaLivre(d, h, p)) out.push(h + ':00');
    return out;
  };
  api.kitLivre = function (d, piso) { return !!(d && d.k && d.k[piso]); };
  api.situacaoDia = function (d, p) {
    function nao(motivo, livres) { return { ok: false, motivo: motivo, livres: livres == null ? null : livres }; }
    if (!d || d.estado === 'fechado') return nao('fechado');
    if (d.estado === 'encerrado') return nao('encerrado');
    var livres = null;
    if (p.piso) {
      var r = d.r && d.r[p.piso];
      if (!r || r.estado === 'fechado') return nao('fechado_rodizio');
      if (r.estado === 'lotado') return nao('lotado', 0);
      if (r.estado === 'ultimas') {
        livres = Number(r.livres);
        if (livres < (p.pessoas || 1)) return nao(livres > 0 ? 'nao_cabe' : 'lotado', livres);
      }
    }
    if (p.tipo === 'pista') {
      if (p.hora ? !api.horaLivre(d, p.hora, p) : !api.horasLivres(d, p).length) return nao('pista', livres);
    }
    return { ok: true, motivo: '', livres: livres };
  };
  api.proximos = function (p, iso, n) {
    var l = atual.dados ? atual.dados.dias : [];
    var bons = l.filter(function (d) {
      return api.situacaoDia(d, p).ok && (!p.kit || api.kitLivre(d, p.piso)) && (p.pessoas || 1) <= api.limite(d.dia);
    }).map(function (d) { return d.dia; });
    var depois = iso ? bons.filter(function (x) { return x > iso; }) : bons;
    if (!depois.length && iso) depois = bons.filter(function (x) { return x < iso; }).slice(-(n || 3));
    return depois.slice(0, n || 3);
  };

  /* ---------- site de teste ---------- */
  api.simular = function (v) {
    if (!ehTeste()) return false;
    fingindo = v === 'pausada' ? 'pausada' : null;
    avisar();
    return true;
  };
  api.simulando = function () { return fingindo; };

  /* ---------- renovar sozinha ---------- */
  function voltou() {
    if (usado && onde && !doc.hidden && Date.now() - atual.em > FOLGA_VOLTA) api.carregar(true);
  }
  doc.addEventListener('visibilitychange', voltou);
  w.addEventListener('pageshow', function (ev) { if (ev.persisted) voltou(); });
  setInterval(function () {
    if (usado && onde === 'calendario' && !doc.hidden && Date.now() - atual.em > VALIDADE) api.carregar(true);
  }, 5000);

  w.SantoVagas = api;
})(window);
