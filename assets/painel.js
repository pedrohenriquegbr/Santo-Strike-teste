/* Painel da equipe do Santo Strike (/painel/). Script clássico, sem módulo e sem dependência.

   Quem usa: uma pessoa da casa, com pressa, no celular, sem treinamento. Por isso:
     - toda ação que muda algo abre uma caixa que diz o que vai acontecer e só grava no segundo toque
       (a exceção é Desfazer, que volta ao que era);
     - o número vem antes do enfeite, e nada é dito só com cor;
     - o que o cliente escreveu (nome, observação) entra na tela SEMPRE como texto, nunca como HTML:
       tudo é montado por el(), que só usa textContent.

   Rota: /api/central/?rota=painel. O formato de cada chamada está em
   notas-time/2026-12-21-reserva-automatica-contrato.md, seção 5. A sessão é um cookie que este script não lê.
   Nada fica gravado no aparelho: ao sair, ou se a sessão vencer, a tela e a memória são limpas.
   O arquivo do TagMe é lido por /assets/painel-importar.js, dentro do aparelho; daqui só saem os totais.

   Onde mudar:
     CADA        de quanto em quanto tempo a tela se atualiza (60 s, só com a aba à vista)
     VELHO       a partir de quando o arquivo do TagMe pede atenção (24 h)
     ERROS       o que a equipe lê quando o servidor recusa uma ação
     semLugar()  o que ela lê quando a data nova não serve

   Partes: 1. ferramentas  2. rota  3. caixa e recado  4. entrar e sair  5. atualizar  6. reserva na tela
           7. blocos  8. ações  9. importar  10. configuração  11. início */
(function (w, d) {
  'use strict';

  var ROTA = '/api/central/?rota=painel';
  var CADA = 60000, VELHO = 24 * 3600000;
  var LISTA_VELHA = 5 * 60000;            /* mesmo com os contadores parados, as listas são relidas a cada 5 min */
  var DIAS_DE_CARA = 14;
  var NOME = { '1': 'Tradicional', '2': 'Fusion' };

  /* código do servidor: o que a equipe lê depois de tentar gravar. Rede caída, demora e agenda sem resposta não
     dizem se gravou; por isso a frase manda conferir, e nunca afirma que nada mudou */
  var ERROS = {
    sem_rede: 'Sem internet. Não sei se gravou: quando a internet voltar, confira antes de repetir.',
    demorou: 'A resposta demorou demais. Não sei se gravou: confira antes de repetir.',
    indisponivel: 'A agenda não respondeu. Não sei se gravou: confira antes de repetir.',
    ocupada: 'Esta reserva está sendo alterada em outro aparelho. Espere alguns segundos e tente de novo.',
    nao_encontrado: 'Não encontrei esta reserva. Ela pode já ter saído da agenda.',
    estado_invalido: 'Esta reserva já mudou em outro aparelho. Volte e confira a situação dela.',
    ja_pago: 'O Pix desta reserva acabou de ser pago. Volte e confira.',
    cota_indefinida: 'Falta escolher a cota dos dois rodízios. Volte e abra a Configuração.',
    muitas_tentativas: 'Muitas ações seguidas. Espere um minuto e tente de novo.',
    tagme_desligado: 'A ligação direta com o TagMe ainda não foi liberada. Use o arquivo.'
  };
  var RECUSADO = 'O servidor não aceitou. Confira o que foi digitado e tente de novo.';

  var S;                                  /* tudo que a tela sabe; zerar() apaga */
  function zerar() {
    S = { sessao: (S ? S.sessao : 0) + 1, dentro: false, pedido: 0, resumo: null, porDia: {}, lidoEm: 0, falha: null, mostra: DIAS_DE_CARA,
          listas: { alancar: {}, semvaga: {} }, abertos: {}, busca: null, achados: null, conf: null };
  }

  /* ========== 1. ferramentas ========== */
  function $(id) { return d.getElementById(id); }
  /* el('p.peq', 'texto') · el('button.btn', { texto: 't', aoTocar: f }) · el('div', [filhos]) */
  function el(marca, ops, filhos) {
    var p = marca.split('.'), e = d.createElement(p[0]), k;
    if (p.length > 1) e.className = p.slice(1).join(' ');
    if (typeof ops === 'string' || typeof ops === 'number') e.textContent = ops;
    else if (Array.isArray(ops)) filhos = ops;
    else for (k in ops || {}) {
      if (k === 'texto') e.textContent = ops[k];
      else if (k === 'aoTocar') e.addEventListener('click', ops[k]);
      else if (ops[k] !== false && ops[k] !== null && ops[k] !== undefined) e.setAttribute(k, ops[k] === true ? '' : ops[k]);
    }
    (filhos || []).forEach(function (f) { if (f || f === 0) e.appendChild(f.nodeType ? f : d.createTextNode(String(f))); });
    return e;
  }
  /* k identifica o botão entre um desenho e outro, para o foco voltar ao lugar certo */
  function botao(texto, aoTocar, classe, k, nome) {
    return el('button.btn' + (classe ? '.' + classe : ''), { type: 'button', texto: texto, 'data-k': k, 'aria-label': nome ? texto + ', ' + nome : null, aoTocar: aoTocar });
  }
  function link(texto, aoTocar, k, nome) {
    return el('button.link', { type: 'button', texto: texto, 'data-k': k, 'aria-label': nome ? texto + ', ' + nome : null, aoTocar: aoTocar });
  }
  function seta() { var s = $('conf').querySelector('svg').cloneNode(true); return s; }
  function achar(alvo, k) {
    var l = alvo.querySelectorAll('[data-k]'), i;
    for (i = 0; i < l.length; i++) if (l[i].getAttribute('data-k') === k) return l[i].tagName === 'DETAILS' ? l[i].querySelector('summary') : l[i];
    return null;
  }
  /* Troca o conteúdo de um bloco só quando mudou (ass = tudo que entra no desenho). Assim a atualização de minuto em
     minuto não fecha o que está aberto, não tira o foco do botão e não faz o leitor de tela repetir a página.
     Com o dedo na tela, espera até 3 s: trocar o botão no meio do toque faria o toque se perder. */
  var apertado = 0, pendente = false;
  function trocar(alvo, ass, montar) {
    ass = JSON.stringify(ass);
    if (alvo.assinatura === ass) return;
    if (Date.now() - apertado < 3000) { pendente = true; return; }
    alvo.assinatura = ass;
    var ativo = d.activeElement, dono = ativo && ativo !== d.body && alvo.contains(ativo) ? ativo.closest('[data-k]') : null, x;
    var abertos = [].map.call(alvo.querySelectorAll('details[open][data-k]'), function (e) { return e.getAttribute('data-k'); });
    alvo.textContent = '';
    montar().forEach(function (n) { if (n) alvo.appendChild(n); });
    abertos.forEach(function (k) { var s = achar(alvo, k); if (s) s.parentNode.open = true; });
    if (!dono) return;
    x = achar(alvo, dono.getAttribute('data-k'));
    if (!x && alvo.closest('section')) x = alvo.closest('section').querySelector('h2');      /* o botão sumiu: título do bloco */
    if (x) x.focus({ preventScroll: true });
  }

  function pl(n, um, muitos) { return n + ' ' + (n === 1 ? um : muitos); }
  function pessoas(n) { return pl(n, 'pessoa', 'pessoas'); }
  function dinheiro(v) { return 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
  function centavos(v) { return Math.round(Number(v || 0) * 100); }

  /* dia é sempre texto 'AAAA-MM-DD', contado no servidor; a data do celular nunca entra na conta */
  var SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  var MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  function utc(dia) { return Date.parse(dia + 'T00:00:00Z'); }
  function somar(dia, n) { return new Date(utc(dia) + n * 86400000).toISOString().slice(0, 10); }
  function semana(dia) { return new Date(utc(dia)).getUTCDay(); }
  function dm(dia) { return dia.slice(8, 10) + '/' + dia.slice(5, 7); }
  function extenso(dia) { return SEMANA[semana(dia)] + ', ' + dm(dia); }
  function inicio(t) { return t.charAt(0).toUpperCase() + t.slice(1); }      /* começo de frase */
  function hora(h) { return String(h || '').replace(/^0/, '').replace(':00', 'h').replace(':', 'h'); }
  /* hora de São Paulo, seja qual for o fuso do aparelho */
  function emSP(iso) {
    var p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso)).forEach(function (x) { p[x.type] = x.value; });
    return { dia: p.year + '-' + p.month + '-' + p.day, hm: p.hour + ':' + p.minute };
  }
  function quando(iso) { var q = emSP(iso); return dm(q.dia) + ' às ' + hora(q.hm); }
  function relogio(iso) { return hora(emSP(iso).hm); }

  /* telefone inteiro vira só dígitos com DDD; no modo de demonstração vem "*******1234" e não serve para ligar */
  function foneInteiro(f) {
    f = String(f || ''); if (f.indexOf('*') >= 0) return '';
    f = f.replace(/\D/g, '').replace(/^0+/, ''); if (f.length > 11 && f.slice(0, 2) === '55') f = f.slice(2);
    return f.length === 10 || f.length === 11 ? f : '';
  }
  function foneBonito(f) {
    var n = foneInteiro(f);
    return n ? '(' + n.slice(0, 2) + ') ' + n.slice(2, -4) + '-' + n.slice(-4) : f ? 'telefone final ' + String(f).slice(-4) : 'sem telefone';
  }

  /* ========== 2. rota ==========
     chamar('&dia=…') lê; chamar('', { acao: … }) grava. Nunca lança erro: devolve sempre um objeto com ok, erro e http.
     Resposta que chega depois de sair (ou de entrar de novo) volta como erro 'velha' e ninguém a usa. */
  function chamar(extra, corpo, limite) {
    var minha = S.sessao, corta = new AbortController(), venceu = false;
    var alarme = setTimeout(function () { venceu = true; corta.abort(); }, limite || 15000);
    return fetch(ROTA + extra, {
      method: corpo ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', signal: corta.signal,
      headers: corpo ? { 'Content-Type': 'application/json' } : {}, body: corpo ? JSON.stringify(corpo) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (r) {
        r = r && typeof r === 'object' ? r : {};
        r.http = res.status;
        if (!res.ok || r.ok !== true) { r.ok = false; r.erro = venceu ? 'demorou' : r.erro || (res.status >= 500 || res.ok ? 'indisponivel' : 'recusado'); }
        return r;
      });
    }).catch(function () { return { ok: false, erro: venceu ? 'demorou' : 'sem_rede', http: 0 }; }).then(function (r) {
      clearTimeout(alarme);
      if (minha !== S.sessao) return { ok: false, erro: 'velha', http: 0 };
      if (r.erro === 'sem_sessao' && S.dentro) sair('A sessão terminou. Entre de novo para continuar.');
      return r;
    });
  }
  function calado(r) { return r.erro === 'velha' || r.erro === 'sem_sessao'; }
  function textoDeLeitura(r) {
    return r.erro === 'sem_rede' ? 'Sem internet.' : r.erro === 'demorou' ? 'A agenda está demorando para responder.' : 'A agenda não respondeu.';
  }

  /* ========== 3. caixa e recado ========== */
  function origemDe(e) {
    var s = e && e.closest ? e.closest('section') : null, k = e && e.closest ? e.closest('[data-k]') : null;
    return { e: e, k: k && k.getAttribute('data-k'), s: s };
  }
  function devolverFoco(o) {
    var e = o.e && o.e !== d.body && d.contains(o.e) && o.e.getClientRects().length ? o.e : null;
    if (!e && o.k) e = achar($('painel'), o.k);
    if (!e && o.s && !o.s.hidden) e = o.s.querySelector('h2');
    if (!e) e = $('painel').hidden ? $('senha') : $('pausar');
    if (e) e.focus({ preventScroll: true });
  }

  /* caixa({ titulo, corpo: [nós], sim, nao, perigo, foco, fazendo, travar, aoSim, erros, depois, mais })
       corpo     o que vai acontecer, em frases curtas
       aoSim     function (reclamar) -> promessa de resposta da rota; false = faltou algo (reclamar('texto') mostra)
       erros     function (r) -> frase própria para esta recusa, ou nada
       depois    function (r), chamada depois que gravou e a caixa fechou
       foco      elemento que recebe o foco; sem ele, o botão que não faz nada (Voltar), que é o mais seguro
       mais      nós extras no pé (ex.: link do WhatsApp)
     Devolve { travar(sim), botao(texto, perigo) }, para caixas em que o botão depende do que foi escolhido.
     Um <dialog> só, que troca de conteúdo. Esc e Voltar fecham sem gravar; enquanto grava, não fecha, e o erro
     aparece ali mesmo. Ao fechar, o foco volta para o botão de origem (ou para o título do bloco dele). */
  var C = null;
  function caixa(o) {
    var cx = $('caixa'), eu = { origem: C ? C.origem : origemDe(d.activeElement), ocupada: false };
    var erro = el('p.erro', { role: 'alert' }), pe = el('div.cx__pe'), sim, nao;
    if (o.sim) pe.appendChild(sim = el('button.btn.' + (o.perigo ? 'btn--perigo' : 'btn--cheio'), { type: 'submit', texto: o.sim, 'data-k': 'sim' }));
    (o.mais || []).forEach(function (n) { if (n) pe.appendChild(n); });
    pe.appendChild(nao = el('button.btn', { type: 'button', texto: o.nao || 'Voltar', 'data-k': 'nao', aoTocar: function () { fecharCaixa(); } }));
    var form = el('form', { novalidate: true }, [
      el('div.cx', [el('h2', { id: 'caixaTit', tabindex: '-1', texto: o.titulo })].concat(o.corpo || [], [erro])), pe]);
    eu.travar = function (v) { if (sim) sim.disabled = !!v; };
    eu.botao = function (texto, perigo) { o.sim = sim.textContent = texto; sim.className = 'btn ' + (perigo ? 'btn--perigo' : 'btn--cheio'); };
    eu.reclamar = function (t) { erro.textContent = t || ''; if (t) erro.scrollIntoView({ block: 'nearest' }); };

    /* corrigiu o campo: o aviso antigo sai da tela */
    ['input', 'change'].forEach(function (n) { form.addEventListener(n, function () { if (!eu.ocupada) eu.reclamar(''); }); });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (eu.ocupada || !sim || sim.disabled) return;
      eu.reclamar('');
      var p = o.aoSim ? o.aoSim(eu.reclamar) : null;
      if (p === false) return;
      if (!p) { fecharCaixa(); if (o.depois) o.depois({ ok: true }); return; }
      eu.ocupada = sim.disabled = nao.disabled = true; sim.textContent = o.fazendo || 'Salvando'; form.setAttribute('aria-busy', 'true');
      p.then(function (r) {
        eu.ocupada = sim.disabled = nao.disabled = false; sim.textContent = o.sim; form.removeAttribute('aria-busy');
        if (calado(r)) return;
        if (r.ok) { if (C === eu) fecharCaixa(); atualizar(true); if (o.depois) o.depois(r); return; }
        if (C === eu && o.outra && o.outra(r)) { atualizar(true); return; }        /* esse erro abre outra caixa no lugar desta */
        var t = (o.erros && o.erros(r)) || ERROS[r.erro] || (r.http >= 500 ? ERROS.indisponivel : RECUSADO);
        if (C === eu) { eu.reclamar(t); (o.foco && o.foco.isConnected ? o.foco : nao).focus({ preventScroll: true }); } else recado(t);
        atualizar(true);                  /* outro aparelho pode ter mudado: mostra como está agora */
      });
    });

    cx.textContent = ''; cx.appendChild(form); C = eu;
    if (!cx.open) cx.showModal();
    eu.travar(!!o.travar);
    form.firstChild.scrollTop = 0;
    (o.foco || nao).focus({ preventScroll: true });
    return eu;
  }
  function fecharCaixa(forca) {
    if (!C || (C.ocupada && !forca)) return;
    var o = C.origem, cx = $('caixa');
    C = null; if (cx.open) cx.close(); cx.textContent = '';
    devolverFoco(o);
  }

  /* O resultado de uma ação. Fica até a próxima, porque quem está com pressa não lê em 4 segundos. */
  function recado(texto, acao) {
    var r = $('recado'), b;
    r.textContent = '';
    if (!texto) return;
    if (acao) b = botao(acao.nome, function () { b.disabled = true; acao.fazer(); }, '', 'desfazer');
    r.appendChild(el('div', [el('p', texto), b, el('button.btn.x', { type: 'button', 'aria-label': 'Fechar o aviso', texto: '×', aoTocar: function () { recado(''); } })]));
  }

  function copiar(texto, avisoOk) {
    function naMao() {
      var t = el('textarea', { rows: 9, readonly: true, 'aria-label': 'Dados para copiar' }); t.value = texto;
      caixa({ titulo: 'Copie daqui', corpo: [el('p', 'O navegador não deixou copiar sozinho. Segure o dedo no texto e toque em Copiar.'), t], nao: 'Fechar', foco: t });
      t.select();
    }
    function antigo() {
      var t = el('textarea', { readonly: true, 'aria-hidden': 'true' }), ativo = d.activeElement, ok = false;
      t.value = texto; t.style.cssText = 'position:fixed;top:0;left:0;opacity:0'; d.body.appendChild(t); t.select();
      try { ok = d.execCommand('copy'); } catch (e) { ok = false; }
      t.remove(); if (ativo && ativo.focus) ativo.focus({ preventScroll: true });
      if (ok) recado(avisoOk); else naMao();
    }
    if (w.navigator.clipboard && w.isSecureContext) w.navigator.clipboard.writeText(texto).then(function () { recado(avisoOk); }, antigo);
    else antigo();
  }

  /* ========== 4. entrar e sair ========== */
  var demo = false;                       /* site de teste sem PAINEL_SENHA: a senha é pública e a tela mostra */
  function mostrarEntrada(texto, r) {
    var desligado = !!r && r.erro === 'painel_desligado', fora = !!r && !desligado && r.erro !== 'sem_sessao';
    if (r && r.erro === 'sem_sessao') demo = !!r.demo;
    $('abrindo').hidden = $('painel').hidden = true; $('entrada').hidden = false;
    $('entradaMsg').textContent = desligado ? 'O painel ainda não está ligado: falta criar a senha da equipe no servidor. Fale com quem cuida do site.'
      : fora ? textoDeLeitura(r) + ' Tente de novo em um minuto.'
      : [texto, demo ? 'Site de teste: a senha é strike.' : ''].filter(Boolean).join(' ') || 'Só para a equipe da casa.';
    $('formEntrar').hidden = desligado || fora;
    $('tentar').hidden = !fora;
    (desligado ? $('entradaTit') : fora ? $('tentar') : $('senha')).focus({ preventScroll: true });
  }
  function reclamarEntrada(t) { $('erroEntrar').textContent = t; $('senha').focus(); $('senha').select(); }
  function entrar(ev) {
    ev.preventDefault();
    var b = $('entrar'), senha = $('senha').value;
    if (b.disabled) return;
    $('erroEntrar').textContent = '';
    if (!senha) { reclamarEntrada('Digite a senha da equipe.'); return; }
    b.disabled = true; b.textContent = 'Entrando';
    chamar('', { acao: 'entrar', senha: senha }).then(function (r) {
      b.disabled = false; b.textContent = 'Entrar';
      if (r.erro === 'velha') return;
      if (r.ok) { $('senha').value = ''; $('verSenha').checked = false; $('senha').type = 'password'; entrou(); atualizar(true); return; }
      if (r.erro === 'painel_desligado') { mostrarEntrada('', r); return; }
      reclamarEntrada(r.erro === 'senha_errada' ? 'Senha errada. Confira e tente de novo.'
        : r.erro === 'muitas_tentativas' ? 'Muitas tentativas. Espere 15 minutos e tente de novo.' : textoDeLeitura(r) + ' Tente de novo em um minuto.');
    });
  }
  function entrou() {
    S.dentro = true;
    $('abrindo').hidden = $('entrada').hidden = true; $('painel').hidden = false; $('blocos').hidden = true; $('carregando').hidden = false;
    desenharTopo(); w.scrollTo(0, 0); $('titulo').focus({ preventScroll: true });
  }
  /* apaga da tela e da memória tudo que veio do servidor: o aparelho pode ser de outra pessoa daqui a pouco */
  function sair(texto) {
    zerar(); fecharCaixa(true); recado('');
    BLOCOS.forEach(function (id) { var a = $(id); a.textContent = ''; a.assinatura = null; });
    $('texto').value = ''; $('arquivo').value = ''; $('achadosTxt').textContent = ''; $('conf').open = false;
    mostrarEntrada(texto);
  }
  var BLOCOS = ['faixas', 'atencaoC', 'hojeC', 'lancarC', 'diasC', 'achados', 'importarC', 'confCorpo'];

  /* ========== 5. atualizar ==========
     O resumo vem a cada minuto. As listas (falta lançar, sem vaga, dia aberto na tela) só são relidas quando o número
     delas muda, depois de uma ação, ou de 5 em 5 minutos: cada leitura gasta a cota do banco. */
  function atualizar(tudo) {
    if (!S.dentro) return;
    var n = ++S.pedido;
    S.tudo = S.tudo || !!tudo;
    chamar('').then(function (r) {
      if (calado(r) || n !== S.pedido) return;      /* só vale a resposta do último pedido */
      if (r.ok) { receber(r); return; }
      S.falha = r; $('carregando').hidden = true; desenharTopo(); desenharFaixas();
    });
  }
  function receber(r) {
    var tudo = S.tudo; S.tudo = false;
    S.falha = null; S.resumo = r; S.lidoEm = Date.now(); S.porDia = {};
    r.dias.forEach(function (x) { S.porDia[x.dia] = x; });
    $('carregando').hidden = true; $('blocos').hidden = false;
    desenhar();
    lerLista('alancar', r.aLancar, tudo); lerLista('semvaga', r.semVaga, tudo);
    Object.keys(S.abertos).forEach(function (dia) { lerDia(dia, tudo); });
    if (tudo && S.busca) procurar(S.busca, true);
  }
  function lerLista(nome, conta, tudo) {
    var l = S.listas[nome], n;
    if (!conta) { S.listas[nome] = { itens: [], conta: 0, em: Date.now() }; desenharListas(); return; }
    if (!tudo && l.itens && l.conta === conta && Date.now() - l.em < LISTA_VELHA) return;
    n = l.n = (l.n || 0) + 1;
    chamar('&lista=' + nome).then(function (r) {
      if (calado(r) || S.listas[nome] !== l || l.n !== n) return;
      l.falha = !r.ok; if (r.ok) { l.itens = r.reservas || []; l.conta = conta; l.em = Date.now(); }
      desenharListas();
    });
  }
  function lerDia(dia, tudo) {
    var a = S.abertos[dia], x = S.porDia[dia], sinal = x ? JSON.stringify([x.reservas, x.r]) : '', n;
    if (!a || (!tudo && a.itens && a.sinal === sinal && Date.now() - a.em < LISTA_VELHA)) return;
    if (x && !abre(x) && !x.reservas) return;       /* a casa não abre e ninguém reservou: não há lista para ler */
    n = a.n = (a.n || 0) + 1;
    chamar('&dia=' + dia).then(function (r) {
      if (calado(r) || S.abertos[dia] !== a || a.n !== n) return;
      a.falha = !r.ok; if (r.ok) { a.itens = r.reservas || []; a.sinal = sinal; a.em = Date.now(); }
      desenharHoje(); desenharDias();
    });
  }
  function abrirDia(dia) {
    if (S.abertos[dia]) delete S.abertos[dia]; else S.abertos[dia] = {};
    desenharHoje(); desenharDias(); lerDia(dia, true);
  }

  /* ========== 6. uma reserva na tela ========== */
  var QUEM = { adultos: 'adulto', bari: 'adulto bariátrico', c35: 'criança de 3 a 5 anos', c68: 'criança de 6 a 8 anos', bebes: 'bebê' };
  function nomeDe(r) { return String(r.nome || '').trim() || 'Sem nome'; }
  function ondeDe(r) { return r.onde || (r.piso ? 'Rodízio ' + NOME[r.piso] : 'Boliche'); }
  function diaHora(r) { return extenso(r.dia) + ' às ' + hora(r.hora); }
  function lugarDe(r) { return ondeDe(r) + ' · ' + pessoas(r.pessoas); }
  /* a divisão do grupo só aparece quando diz alguma coisa: "6 pessoas, 6 adultos" é ruído */
  function grupoDe(r) {
    var g = r.grupo || {}, l = [];
    if (g.adultos === r.pessoas) return '';
    if (g.adultos) l.push(pl(g.adultos, 'adulto', 'adultos'));
    if (g.bari) l.push(pl(g.bari, 'bariátrico', 'bariátricos'));
    if (g.c35) l.push(pl(g.c35, 'criança', 'crianças') + ' de 3 a 5 anos');
    if (g.c68) l.push(pl(g.c68, 'criança', 'crianças') + ' de 6 a 8 anos');
    if (g.bebes) l.push(pl(g.bebes, 'bebê', 'bebês'));
    return l.join(', ');
  }
  function extrasDe(r) {
    var l = [], b = r.boliche;
    if (b) l.push(pl(b.pistas, 'pista', 'pistas') + ' de boliche, das ' + hora(b.hora) + ' às ' + (parseInt(b.hora, 10) + b.horas) + 'h');
    if (r.kit) l.push('Kit Festa');
    if (r.exclusiva) l.push('Mesa exclusiva, sem horário máximo de chegada');
    if (r.decor) l.push('Traz a própria decoração');
    if (r.aniv && r.aniv.dia) l.push('Aniversariante: ' + (QUEM[r.aniv.quem] || 'do grupo') + ', dia ' + ('0' + r.aniv.dia).slice(-2) + '/' + ('0' + r.aniv.mes).slice(-2));
    if (r.ocasiao && r.ocasiao !== 'Só comer' && !(r.aniv && r.ocasiao === 'Aniversário')) l.push('Ocasião: ' + r.ocasiao);
    return l;
  }
  /* o que a equipe precisa ver sem procurar, em palavras */
  function alertasDe(r) {
    var l = [], rep = r.repetidos || [];
    if (r.alerta === 'pago_duas_vezes') l.push('Pagou mais de uma vez. ' + (r.estado === 'cancelada' ? 'A reserva foi cancelada: confira no Mercado Pago e devolva todos.' : rep.length ? 'Devolva no Mercado Pago só ' + (rep.length > 1 ? 'os pagamentos ' : 'o pagamento ') + rep.join(' e ') + '. O ' + r.numero + ' é o desta reserva.' : 'Confira no Mercado Pago e devolva o que sobrou.'));
    if (r.alerta === 'valor_diferente') l.push('O valor pago é diferente do pedido. Confira no Mercado Pago.');
    if (r.alerta === 'devolvido_parcial' || (r.devolvido && r.estado === 'confirmada')) l.push('Parte do dinheiro já foi devolvida: ' + dinheiro(r.devolvido) + '.');
    if (r.acimaDaCota && r.estado === 'confirmada') l.push('Entrou acima da cota do site.');
    if (r.remarcada && r.estado === 'confirmada' && !r.lancadaEm) l.push('Mudou de data. Se já estava no TagMe, mude lá em vez de criar outra.');
    return l;
  }
  function situacaoDe(r) {
    if (r.estado === 'confirmada') return r.lancadaEm ? ['Paga e lançada', 'certo'] : ['Paga, falta lançar', ''];
    if (r.estado === 'sem_vaga') return ['Pago sem vaga', 'alerta'];
    if (r.estado === 'segurada') return ['Esperando o Pix', ''];
    if (r.estado === 'cancelada') return [r.valorPago && centavos(r.devolvido) >= centavos(r.valorPago) ? 'Cancelada, dinheiro devolvido' : 'Cancelada', ''];
    return ['Não paga', ''];
  }
  function etiqueta(t) { return el('span.tag' + (t[1] ? '.tag--' + t[1] : ''), t[0]); }
  function pagoDe(r) {
    return r.valorPago ? 'Pago ' + dinheiro(r.valorPago) + (r.pagoEm ? ' em ' + quando(r.pagoEm) : '') : 'Nada foi pago';
  }

  /* quem cancelou, quando, e se o dinheiro já voltou (o Mercado Pago avisa o servidor quando a devolução é feita lá) */
  function canceladaDe(r) {
    var por = { equipe: ' pela equipe', estorno: ' porque o pagamento foi devolvido' }[r.motivoCancelamento] || '';
    return 'Cancelada' + (r.canceladaEm ? ' em ' + quando(r.canceladaEm) : '') + por + '.' + (!r.valorPago ? ''
      : centavos(r.devolvido) >= centavos(r.valorPago) ? ' O dinheiro já foi devolvido.' : r.devolvido ? ' Devolvidos ' + dinheiro(r.devolvido) + ' de ' + dinheiro(r.valorPago) + '.' : ' O dinheiro ainda não foi devolvido.');
  }
  function linhasDe(r) {
    var x = extrasDe(r), g = grupoDe(r), l = [];
    if (g) l.push(el('p.peq', g));
    x.forEach(function (t) { l.push(el('p.peq', t)); });
    if (r.obs) l.push(el('p.obs', 'Observação: ' + r.obs));
    alertasDe(r).forEach(function (t) { l.push(el('p.aviso', t)); });
    if (r.estado === 'cancelada') l.push(el('p', canceladaDe(r)));
    l.push(el('p.peq', [el('span.cod', r.codigo), ' · ' + pagoDe(r)]));
    l.push(el('p.peq', foneBonito(r.fone)));
    return l;
  }

  /* Texto pronto no WhatsApp da pessoa. Sem o nome dela: a mensagem abre num endereço, e nome em endereço fica em histórico. */
  function mensagem(r, caso) {
    var oi = 'Olá, aqui é do Santo Strike. ', qual = r.codigo + ', de ' + extenso(r.dia), link_ = comprovanteDe(r) ? ' Comprovante: ' + w.location.origin + comprovanteDe(r) : '';
    if (caso === 'fechado') return oi + 'É sobre a sua reserva ' + qual + ': não vamos conseguir atender nesse dia. Você prefere trocar a data ou receber o valor de volta?';
    if (caso === 'mudou') return oi + 'Sua reserva ' + r.codigo + ' mudou para ' + extenso(r.dia) + ', às ' + hora(r.hora) + '.' + link_;
    if (r.estado === 'sem_vaga') return oi + 'Recebemos o Pix da reserva ' + qual + ', mas esse dia lotou. Você prefere trocar a data ou receber o valor de volta?';
    if (r.estado === 'cancelada') return oi + 'É sobre a reserva ' + qual + ', que foi cancelada.';
    if (r.estado === 'segurada') return oi + 'É sobre a sua reserva ' + qual + ': o Pix ainda não foi pago.';
    return oi + 'É sobre a sua reserva ' + qual + ', às ' + hora(r.hora) + '.' + link_;
  }
  function whats(r, k, caso, nome, classe) {
    var f = foneInteiro(r.fone);
    return f ? el('a.btn' + (classe ? '.' + classe : ''), { href: 'https://wa.me/55' + f + '?text=' + encodeURIComponent(mensagem(r, caso)), target: '_blank', rel: 'noopener noreferrer',
      texto: nome || 'WhatsApp', 'aria-label': (nome || 'WhatsApp') + ', ' + r.codigo, 'data-k': k }) : null;
  }
  /* só abre endereço do próprio site */
  function comprovanteDe(r) { return /^\/reserva\/comprovante\/\?/.test(r.comprovante || '') ? r.comprovante : ''; }

  function acoesDe(r, k) {
    var viva = r.estado === 'confirmada' || r.estado === 'sem_vaga', l = [];
    l.push(whats(r, k + ':whats', '', r.estado === 'sem_vaga' ? 'Chamar no WhatsApp' : '', r.estado === 'sem_vaga' ? 'btn--cheio' : ''));
    if (viva && comprovanteDe(r)) l.push(el('a.btn', { href: comprovanteDe(r), target: '_blank', rel: 'noopener', texto: 'Ver comprovante', 'aria-label': 'Ver comprovante, ' + r.codigo, 'data-k': k + ':comp' }));
    if (viva) l.push(botao('Remarcar', function () { remarcar(r); }, '', k + ':mudar', r.codigo));
    if (viva || r.estado === 'segurada') l.push(botao('Cancelar reserva', function () { cancelar(r); }, '', k + ':cancelar', r.codigo));
    l = l.filter(Boolean);
    return l.length ? el('div.botoes' + (l.length % 2 ? '.impar' : ''), l) : null;
  }
  function lancamentoDe(r, k) {
    if (r.estado !== 'confirmada') return null;
    return r.lancadaEm
      ? el('p.peq', ['Lançada no TagMe em ' + quando(r.lancadaEm) + '. ', link('Desfazer lançamento', function () { marcar(r, false); }, k + ':desl', r.codigo)])
      : link('Já lancei no TagMe', function () { lancei(r); }, k + ':lancei', r.codigo);
  }
  /* cartão aberto: busca e avisos */
  function ficha(r, k, titulo) {
    return el('article.res' + (r.estado === 'sem_vaga' ? '.res--alerta' : ''), { 'aria-label': nomeDe(r) + ', ' + r.codigo }, [
      titulo ? el('p.aviso.aviso--tit', titulo) : null,
      el('div.res__n', [el('b', nomeDe(r)), titulo ? null : etiqueta(situacaoDe(r))]), el('p', diaHora(r)), el('p', lugarDe(r))
    ].concat(linhasDe(r), [lancamentoDe(r, k), acoesDe(r, k)]));
  }
  /* linha que abre: lista de um dia. A observação fica do lado de fora, para ninguém deixar de ler */
  function linha(r, k) {
    return el('details.res' + (r.estado === 'sem_vaga' ? '.res--alerta' : ''), { 'data-k': k }, [
      el('summary', [el('div.res__n', [el('b', nomeDe(r)), etiqueta(situacaoDe(r))]),
        el('p', hora(r.hora) + ' · ' + lugarDe(r)), r.obs ? el('p.obs', 'Observação: ' + r.obs) : null].concat(alertasDe(r).map(function (t) { return el('p.aviso', t); }))),
      el('div', linhasDe(r).filter(function (n) { return n.className === 'peq'; }).concat([lancamentoDe(r, k), acoesDe(r, k)]))
    ]);
  }

  /* ========== 7. blocos ========== */
  function escrever(e, t) { if (e.textContent !== t) e.textContent = t; }
  function desenharListas() { desenharAtencao(); desenharLancar(); }
  function desenhar() { desenharTopo(); desenharFaixas(); desenharListas(); desenharHoje(); desenharDias(); desenharImportar(); desenharConfig(); }

  function desenharTopo() {
    var r = S.resumo, f = S.falha, semRede = !!f && f.erro === 'sem_rede', fora = !r || (!!f && !semRede), ligada = !!r && r.config.ligada, b = $('pausar');
    $('topo').setAttribute('data-estado', fora ? 'parado' : ligada ? 'vendendo' : 'pausado');
    escrever($('estadoTxt'), !r && !f ? 'Carregando' : !r && semRede ? 'Sem internet' : fora ? 'Agenda sem resposta' : ligada ? 'Site vendendo' : 'Site pausado');
    escrever($('estadoHora'), !r ? '' : (f ? 'Números de ' : 'Atualizado às ') + relogio(r.agora));
    b.hidden = fora; b.className = ligada ? 'btn' : 'btn btn--cheio';
    escrever(b, ligada ? 'Pausar site' : 'Voltar a vender');
  }

  function desenharFaixas() {
    var r = S.resumo, f = S.falha;
    trocar($('faixas'), [f && [f.erro, r && r.agora], r && [r.modo, r.armazenamento, r.config, r.tagme && r.tagme.em]], function () {
      var l = [];
      if (f) l.push(el('div.faixa.faixa--alerta', [
        el('p', textoDeLeitura(f) + (r ? ' Os números são de ' + relogio(r.agora) + '.' : '') + (f.erro === 'sem_rede' ? '' : ' Enquanto isso, o site não cobra ninguém.')),
        el('div.botoes', [botao('Tentar de novo', function () { atualizar(true); }, '', 'de-novo')])]));
      if (r && r.armazenamento === 'memoria') l.push(el('p.faixa', [el('b', 'Demonstração. '), 'O Pix é de teste, as reservas somem quando o site fica parado, e os nomes e telefones aparecem cortados.']));
      else if (r && r.modo === 'simulado') l.push(el('p.faixa', [el('b', 'Pix de teste. '), 'Ninguém é cobrado de verdade.']));
      if (r && !r.config.ligada) l.push(antesDeVender(r));
      return l;
    });
  }
  /* o que definir antes de ligar a venda: três linhas, com o valor de agora e o atalho para mudar */
  function antesDeVender(r) {
    var t = r.tagme || {};
    return el('div.cartao', [el('h3', 'Antes de voltar a vender'), el('ol.passos', [
      el('li', [el('span', [el('b', 'Cota: '), 'o site vende até ' + r.config.cota['1'] + ' lugares no Tradicional e ' + r.config.cota['2'] + ' no Fusion por dia.']), link('Mudar a cota padrão', irParaConfig, 'primeiro:cota')]),
      el('li', [el('span', [el('b', 'TagMe: '), !r.config.usarTagme ? 'as pessoas do TagMe não entram na conta.' : t.em ? 'números de ' + quando(t.em) + '.' : 'ainda não importado. Sem ele, o site não sabe quem reservou por telefone.']),
        r.config.usarTagme && !t.api ? link('Importar o arquivo', escolherArquivo, 'primeiro:importar') : null]),
      el('li', [el('span', [el('b', 'Quem olha: '), 'combine quem abre este painel todo dia, às 11h e às 15h30.'])])
    ])]);
  }

  /* TagMe nunca importado ou com mais de 1 dia. Número de exemplo e "não usar o TagMe" não pedem atenção */
  function tagmeVelho(r) {
    var t = r.tagme || {};
    if (!r.config.usarTagme || t.fonte === 'exemplo') return null;
    if (!t.em) return ['O TagMe ainda não foi importado', 'O site não sabe quem reservou por telefone e pode vender um lugar que já tem dono.'];
    if (Date.parse(r.agora) - Date.parse(t.em) <= VELHO) return null;
    return [t.api ? 'Números do TagMe com mais de 1 dia' : 'Arquivo do TagMe com mais de 1 dia', 'Última importação: ' + quando(t.em) + '. Quem reservou por telefone depois disso não está na conta.'];
  }
  function muitoSegurada(r) {
    var l = [];
    r.dias.forEach(function (x) { ['1', '2'].forEach(function (n) { var c = conta(x, n); if (c.seg > 0 && c.seg * 2 >= c.cota) l.push([x.dia, n, c.seg, c.cota]); }); });
    return l;
  }
  function desenharAtencao() {
    var r = S.resumo; if (!r) return;
    var l = S.listas.semvaga, velho = tagmeVelho(r), seg = muitoSegurada(r);
    $('atencao').hidden = !(r.semVaga || velho || seg.length);
    trocar($('atencaoC'), [r.semVaga, l.itens, l.falha, velho, seg, r.tagme && r.tagme.api], function () {
      var x = [];
      if (r.semVaga && l.itens && l.itens.length) l.itens.forEach(function (y) { x.push(ficha(y, 'aten:' + y.codigo, 'Pago sem vaga: chamar o cliente')); });
      else if (r.semVaga) x.push(el('div.cartao.cartao--alerta', [el('h3', 'Pago sem vaga: ' + r.semVaga), el('p', l.falha ? 'A lista não carregou.' : 'Carregando quem precisa ser chamado.'),
        l.falha ? el('div.botoes', [botao('Tentar de novo', function () { atualizar(true); }, '', 'aten:de-novo')]) : null]));
      if (velho) x.push(el('div.cartao.cartao--alerta', [el('h3', velho[0]), el('p', velho[1]), el('div.botoes', [r.tagme.api
        ? botao('Atualizar do TagMe', sincronizar, 'btn--cheio', 'aten:tagme') : botao('Importar o arquivo', escolherArquivo, 'btn--cheio', 'aten:tagme')])]));
      seg.forEach(function (s) {
        x.push(el('div.cartao.cartao--alerta', [el('h3', 'Muita vaga segurada sem pagar'),
          el('p', inicio(extenso(s[0])) + ', Rodízio ' + NOME[s[1]] + ': ' + s[2] + ' lugares esperando o Pix, de uma cota de ' + s[3] + '. Quem não pagar no prazo perde a vaga sozinho. Se parecer brincadeira, pause o site.'),
          el('div.botoes', [botao('Ver o dia', function () { verDia(s[0]); }, '', 'aten:' + s[0] + s[1], extenso(s[0]))])]));
      });
      return x;
    });
  }

  /* os números de um rodízio num dia. pessoas = quem vem com certeza (site pago + TagMe); casa = o que cabe na lotação */
  function conta(x, n) {
    var r = (x.r && x.r[n]) || {}, lot = S.resumo.config.lotacao[n], c = {
      site: r.site || 0, seg: r.segurada || 0, tagme: r.tagme || 0, cota: r.cota || 0, propria: !!r.cotaPropria, livres: Math.max(0, r.livres || 0), fechado: !!r.fechado, lot: lot };
    c.pessoas = c.site + c.tagme; c.casa = Math.max(0, lot - c.tagme - c.site - c.seg);
    return c;
  }
  function abre(x) { return !x.casaFecha || !!x.especial; }
  function fechadoTodo(x) { return conta(x, '1').fechado && conta(x, '2').fechado; }
  function barra(c, nome) {
    var total = Math.max(c.lot, c.pessoas + c.seg) || 1, b = el('span.ocup', { role: 'img', 'aria-label': nome + ': ' + c.site + ' do site, ' + c.seg + ' esperando o Pix, ' + c.tagme + ' do TagMe, de ' + c.lot + ' lugares' });
    [['s', c.site], ['g', c.seg], ['t', c.tagme]].forEach(function (p) {
      if (p[1] > 0) { var i = el('i.' + p[0]); i.style.width = (p[1] / total * 100) + '%'; b.appendChild(i); }
    });
    return b;
  }
  function semTagme() { var r = S.resumo; return !r.config.usarTagme ? 'TagMe: fora da conta' : !(r.tagme && (r.tagme.em || r.tagme.fonte)) ? 'TagMe: não importado' : ''; }
  function cartaoRodizio(x, n, k) {
    var c = conta(x, n), st = semTagme(), cheia = !c.fechado && !c.livres;
    return el('div.cartao', [
      el('div.res__n', [el('h3', 'Rodízio ' + NOME[n]), c.fechado ? etiqueta(['Fechado no site', 'alerta']) : cheia ? etiqueta(['Lotado no site', 'alerta']) : null]),
      el('div.rz__n', [el('span', [el('b', c.pessoas), c.pessoas === 1 ? ' pessoa' : ' pessoas']), c.fechado ? null : el('span.resta', ['restam ', el('b', c.livres)])]),
      barra(c, 'Rodízio ' + NOME[n]),
      el('ul.leg', [el('li.s', 'site ' + c.site), c.seg ? el('li.g', 'esperando o Pix ' + c.seg) : null, st ? el('li.sem', st) : el('li.t', 'TagMe ' + c.tagme)]),
      el('p.peq', 'Cota do site: ' + c.cota + (c.propria ? ' (só neste dia)' : '') + '. Lotação da casa: ' + c.lot + '.' +
        (!c.fechado && c.casa < c.cota - c.site - c.seg ? ' Quem limita agora é a lotação.' : '')),
      link('Mudar cota', function () { mudarCota(x.dia, n); }, k + ':cota' + n, 'Rodízio ' + NOME[n] + ', ' + extenso(x.dia))
    ]);
  }
  function pistasEKit(x) {
    var p = x.p || {}, k = x.k || {}, horas = Object.keys(p).sort(), l = [];
    if (horas.length) l.push(el('h3.sobe', 'Pistas vendidas pelo site'), el('ul.pistas', horas.map(function (h) {
      var cheia = p[h].usadas >= p[h].total;
      return el('li' + (cheia ? '.cheia' : ''), [el('span', h + 'h'), el('b', cheia ? 'cheio' : p[h].usadas + ' de ' + p[h].total)]);
    })), el('p.peq.sobe-pouco', 'Pista reservada por telefone não aparece aqui.'));
    l.push(el('p.sobe', [el('b', 'Kit Festa: '), semana(x.dia) === 6 ? 'não tem aos sábados.' : 'Tradicional ' + (k['1'] ? 'reservado' : 'livre') + ', Fusion ' + (k['2'] ? 'reservado' : 'livre') + '.']));
    return l;
  }

  var ORDEM = { sem_vaga: 0, confirmada: 1, segurada: 2 };
  function porHora(a, b) { return (a.dia + a.hora + nomeDe(a)).localeCompare(b.dia + b.hora + nomeDe(b), 'pt-BR'); }
  function listaDoDia(dia, k) {
    var a = S.abertos[dia] || {}, vivas, mortas;
    if (!a.itens) return a.falha ? [el('p.vazio', 'A lista de reservas não carregou.'), el('div.botoes', [botao('Tentar de novo', function () { lerDia(dia, true); }, '', k + ':de-novo')])] : [el('p.vazio', 'Carregando as reservas.')];
    vivas = a.itens.filter(function (r) { return ORDEM[r.estado] !== undefined; }).sort(function (x, y) { return ORDEM[x.estado] - ORDEM[y.estado] || porHora(x, y); });
    mortas = a.itens.filter(function (r) { return ORDEM[r.estado] === undefined; }).sort(porHora);
    return [el('h3.sobe', 'Reservas do site'), vivas.length ? null : el('p.vazio', 'Nenhuma reserva do site nesse dia.')]
      .concat(vivas.map(function (r) { return linha(r, k + ':' + r.codigo); }), [mortas.length ? el('details.guarda', { 'data-k': k + ':mortas' }, [el('summary', ['Canceladas e não pagas (' + mortas.length + ')', seta()])]
        .concat(mortas.map(function (r) { return linha(r, k + ':' + r.codigo); }))) : null]);
  }
  function acoesDoDia(x, k) {
    var f = fechadoTodo(x), um = conta(x, '1').fechado !== conta(x, '2').fechado, qual = NOME[conta(x, '1').fechado ? '1' : '2'];
    return el('div.botoes.sobe', [
      f || um ? botao(f ? 'Abrir o dia' : 'Abrir o ' + qual, function () { abrirVenda(x.dia); }, '', k + ':abrir', extenso(x.dia)) : null,
      f ? null : botao(um ? 'Fechar o ' + NOME[conta(x, '1').fechado ? '2' : '1'] : 'Fechar o dia', function () { fecharDia(x.dia); }, f || um ? '' : 'inteiro', k + ':fechar', extenso(x.dia)),
      S.resumo.config.usarTagme ? botao('Digitar números do TagMe', function () { digitarTagme(x.dia); }, 'inteiro', k + ':manual', extenso(x.dia)) : null]);
  }
  function detalheDoDia(x, k) {
    return [cartaoRodizio(x, '1', k), cartaoRodizio(x, '2', k)].concat(pistasEKit(x));
  }
  /* o que entra no desenho de um dia: serve para saber se mudou */
  function base() { var r = S.resumo; return [r.config, r.tagme && [r.tagme.em, r.tagme.fonte]]; }
  function aberto(dia) { var a = S.abertos[dia]; return a ? [a.itens || 0, !!a.falha] : null; }

  function desenharHoje() {
    var r = S.resumo; if (!r) return;
    var x = S.porDia[r.hoje], a = aberto(r.hoje), encerrou = emSP(r.agora).hm >= r.config.hojeAte;
    trocar($('hojeC'), [r.hoje, x, a, encerrou, base()], function () {
      var n = x ? x.reservas : 0, prox;
      if (!x || !abre(x)) {
        prox = r.dias.filter(function (y) { return y.dia > r.hoje && abre(y) && !fechadoTodo(y); })[0];
        return [el('p.sub', inicio(extenso(r.hoje)) + '. A casa não abre hoje.' + (prox ? ' Próximo dia aberto: ' + extenso(prox.dia) + '.' : '')),
          prox ? el('div.botoes', [botao('Ver ' + extenso(prox.dia), function () { verDia(prox.dia); }, '', 'hoje:prox')]) : null];
      }
      return [el('p.sub', inicio(extenso(r.hoje)) + '. ' + (fechadoTodo(x) ? 'Fechado no site.' : encerrou ? 'O site parou de vender para hoje às ' + hora(r.config.hojeAte) + '.' : 'O site vende para hoje até ' + hora(r.config.hojeAte) + '.'))]
        .concat(detalheDoDia(x, 'hoje'), [el('div.botoes', [el('button.btn.inteiro', { type: 'button', 'aria-expanded': a ? 'true' : 'false', 'data-k': 'hoje:lista', aoTocar: function () { abrirDia(r.hoje); },
          texto: a ? 'Esconder as reservas de hoje' : 'Ver as reservas de hoje' + (n ? ' (' + n + ')' : '') })])],
          a ? listaDoDia(r.hoje, 'hoje') : [], [acoesDoDia(x, 'hoje')]);
    });
  }

  /* o que colar na observação do TagMe: o código vem primeiro, porque é por ele que o importador não conta de novo */
  function paraTagme(r) {
    return [r.codigo + ' (reserva do site)', 'Nome: ' + nomeDe(r), 'Telefone: ' + foneBonito(r.fone), extenso(r.dia) + '/' + r.dia.slice(0, 4) + ', ' + hora(r.hora) + ', ' + ondeDe(r) + ', ' + pessoas(r.pessoas),
      grupoDe(r)].concat(extrasDe(r), [r.obs ? 'Observação: ' + r.obs : '', pagoDe(r) + ' pelo site']).filter(Boolean).join('\n');
  }
  function desenharLancar() {
    var r = S.resumo, l = S.listas.alancar, i = $('irLancar'); if (!r) return;
    escrever($('tLancar'), 'Falta lançar no TagMe' + (r.aLancar ? ' (' + r.aLancar + ')' : ''));
    trocar(i, r.aLancar, function () { return [d.createTextNode('Lançar'), r.aLancar ? el('b', r.aLancar) : null]; });
    trocar($('lancarC'), [r.aLancar, l.itens, l.falha, r.hoje], function () {
      if (!r.aLancar) return [el('p.vazio', 'Nada para lançar agora.')];
      if (!l.itens || !l.itens.length) return l.falha ? [el('p.vazio', 'A lista não carregou.'), el('div.botoes', [botao('Tentar de novo', function () { atualizar(true); }, '', 'lancar:de-novo')])] : [el('p.vazio', 'Carregando a lista.')];
      return [el('p.sub', 'Copie os dados, crie a reserva no TagMe e cole tudo na observação. O código SS evita contar a mesma mesa duas vezes.')]
        .concat(l.itens.slice().sort(porHora).map(function (y) {
          var k = 'lancar:' + y.codigo;
          return el('article.res', { 'aria-label': nomeDe(y) + ', ' + y.codigo }, [el('div.res__n', [el('b', nomeDe(y)), y.dia === r.hoje ? etiqueta(['É hoje', 'alerta']) : null]), el('p', diaHora(y)), el('p', lugarDe(y))].concat(linhasDe(y), [
            el('div.botoes', [botao('Copiar dados', function () { copiar(paraTagme(y), 'Dados copiados. Cole na observação da reserva no TagMe.'); }, 'btn--cheio', k + ':copiar', y.codigo),
              botao('Já lancei no TagMe', function () { lancei(y); }, '', k + ':lancei', y.codigo)]),
            el('div.par-links', [link('Copiar só o nome', function () { copiar(nomeDe(y), 'Nome copiado.'); }, k + ':nome', y.codigo),
              foneInteiro(y.fone) ? link('Copiar só o telefone', function () { copiar(foneInteiro(y.fone), 'Telefone copiado.'); }, k + ':fone', y.codigo) : null])]));
        }), [l.itens.length < r.aLancar ? el('p.vazio', 'Aqui estão as ' + l.itens.length + ' primeiras. As outras aparecem conforme você lança.') : null]);
    });
  }

  function coluna(x, n) {
    var c = conta(x, n);
    return el('span', [el('span', [NOME[n] + ' ', el('strong', c.pessoas)]), barra(c, 'Rodízio ' + NOME[n]), el('span', (c.fechado ? 'fechado' : c.livres ? 'restam ' + c.livres : 'lotado') + ' · cota ' + c.cota)]);
  }
  function linhaDoDia(x) {
    var casa = !abre(x), a = !!S.abertos[x.dia], k = 'd' + x.dia, amanha = x.dia === somar(S.resumo.hoje, 1);
    var lado = casa ? 'a casa não abre' : fechadoTodo(x) ? 'fechado no site' : x.reservas ? pl(x.reservas, 'reserva', 'reservas') : '';
    return el('div.dia' + (casa ? '.dia--casa' : ''), [
      el('button.dia__b', { type: 'button', 'aria-expanded': a ? 'true' : 'false', 'data-k': 'dia:' + x.dia, aoTocar: function () { abrirDia(x.dia); } }, [
        el('span.dia__l', [el('b', extenso(x.dia) + (amanha ? ', amanhã' : '')), el('span', [lado, seta()])]),
        casa ? null : el('span.par', [coluna(x, '1'), coluna(x, '2')])]),
      a ? el('div.det', (casa ? [el('p', 'O site não vende esse dia, porque a casa não abre.'), el('div.botoes', [botao('Abrir este dia', function () { abrirVenda(x.dia); }, '', k + ':abrir', extenso(x.dia))])]
        : [x.especial ? el('p', 'Abertura especial: a casa não costuma abrir nesse dia.') : null].concat(detalheDoDia(x, k))).concat(casa && !x.reservas ? [] : listaDoDia(x.dia, k), [casa ? null : acoesDoDia(x, k)])) : null
    ]);
  }
  function proximos() { var h = S.resumo.hoje; return S.resumo.dias.filter(function (x) { return x.dia > h; }); }
  function desenharDias() {
    var r = S.resumo; if (!r) return;
    var todos = proximos(), ver = todos.slice(0, S.mostra);
    trocar($('diasC'), [ver, todos.length, ver.map(function (x) { return aberto(x.dia); }), base()], function () {
      var l = [el('p.sub', 'Pessoas em cada rodízio (site e TagMe) e quantos lugares o site ainda vende. Toque no dia para abrir.')], mes = '';
      ver.forEach(function (x) {
        if (x.dia.slice(0, 7) !== mes) { mes = x.dia.slice(0, 7); l.push(el('h3.mes', MESES[+mes.slice(5) - 1])); }
        l.push(linhaDoDia(x));
      });
      l.push(el('div.botoes', [ver.length < todos.length ? botao('Ver mais dias', function () {
        var primeiro = todos[S.mostra].dia; S.mostra += 21; desenharDias(); achar($('diasC'), 'dia:' + primeiro).focus({ preventScroll: true });
      }, 'inteiro', 'mais-dias') : null, botao('Fechar ou abrir um período', periodo, 'inteiro', 'periodo')]));
      return l;
    });
  }
  /* abre o dia na lista e rola até ele */
  function verDia(dia) {
    var i, e, l = proximos();
    if (!S.abertos[dia]) { S.abertos[dia] = {}; lerDia(dia, true); }
    for (i = 0; i < l.length; i++) if (l[i].dia === dia && i >= S.mostra) S.mostra = i + 1;
    desenharHoje(); desenharDias();
    e = dia === S.resumo.hoje ? $('tHoje') : achar($('diasC'), 'dia:' + dia);
    if (e) { e.scrollIntoView({ block: 'start' }); e.focus({ preventScroll: true }); }
  }

  function desenharImportar() {
    var r = S.resumo, t = (r && r.tagme) || {}; if (!r) return;
    trocar($('importarC'), [t, r.config.usarTagme, S.lendo], function () {
      var de = { arquivo: 'Última importação: ', manual: 'Último ajuste à mão: ', api: 'Lido direto do TagMe em ' }[t.fonte];
      return [el('p.sub', t.fonte === 'exemplo' ? 'Os números do TagMe aqui são de exemplo.' : t.em ? (de || 'Última importação: ') + quando(t.em) + '.' : 'Nenhum arquivo importado ainda.'),
        r.config.usarTagme ? null : el('p.sub', 'A configuração está sem descontar as pessoas do TagMe.'),
        el('div.botoes', [t.api ? botao('Atualizar do TagMe', sincronizar, 'btn--cheio.inteiro', 'imp:api') : null,
          botao(S.lendo ? 'Lendo o arquivo' : 'Escolher o arquivo', escolherArquivo, (t.api ? '' : 'btn--cheio.') + 'inteiro', 'imp:arquivo')]),
        el('p.peq.sobe-pouco', 'No TagMe, baixe Relatórios, Lista Geral de Reservas, de hoje em diante, em Excel ou CSV.'),
        el('p.peq.sobe-pouco', 'Os nomes e telefones do arquivo não saem deste aparelho: só os totais por dia vão para a agenda.')];
    });
  }

  /* busca: nome e telefone vão no corpo do POST, nunca no endereço */
  function procurar(b, calada) {
    S.busca = b;
    if (!calada) { escrever($('achadosTxt'), 'Buscando.'); S.achados = null; desenharAchados(); }
    var n = S.nBusca = (S.nBusca || 0) + 1;
    (b.texto ? chamar('', { acao: 'buscar', texto: b.texto }) : chamar('&lista=recentes')).then(function (r) {
      if (calado(r) || n !== S.nBusca) return;
      if (!r.ok) { if (!calada) escrever($('achadosTxt'), textoDeLeitura(r) + ' Tente de novo.'); return; }
      S.achados = r.reservas || [];
      escrever($('achadosTxt'), S.achados.length ? (b.texto ? pl(S.achados.length, 'reserva encontrada', 'reservas encontradas') : pl(S.achados.length, 'última reserva', 'últimas reservas') + ' do site, da mais nova para a mais antiga') + '.'
        : b.texto ? 'Nada encontrado. A busca só acha reservas feitas pelo site, de hoje em diante. Quem reservou por telefone está no TagMe.' : 'O site ainda não vendeu nenhuma reserva.');
      desenharAchados();
    });
  }
  function desenharAchados() {
    trocar($('achados'), S.achados, function () { return (S.achados || []).map(function (r) { return ficha(r, 'busca:' + r.codigo); }); });
  }

  /* ========== 8. ações ==========
     Todas passam por caixa(): dizem o que acontece, gravam no segundo toque, mostram o resultado e recarregam os números. */
  function gravar(corpo, limite) { return chamar('', corpo, limite); }
  function p(texto, classe) { return el('p' + (classe ? '.' + classe : ''), texto); }
  function campo(rotulo, ops, dica) { var i = el('input', ops); return { e: el('label.fld', [el('span', rotulo), i, dica ? el('small', dica) : null]), i: i }; }
  function inteiro(i) { var t = i.value.trim(); return /^\d{1,4}$/.test(t) ? +t : null; }
  function escolha(rotulo, nome, ops, inicial, aoMudar, lado) {
    var f = el('fieldset', [el('legend', rotulo), el('div.ops' + (lado ? '.ops--lado' : ''), ops.map(function (o) {
      return el('label', [el('input', { type: 'radio', name: nome, value: o[0], checked: String(o[0]) === String(inicial) }), el('span', o[1])]);
    }))]);
    f.addEventListener('change', function () { aoMudar(); });
    f.valor = function () { var m = f.querySelector('input:checked'); return m ? m.value : null; };
    return f;
  }
  var RODIZIOS = [[0, 'Os dois rodízios'], [1, 'Só o Tradicional'], [2, 'Só o Fusion']];

  function pausar() {
    var r = S.resumo, t = (r && r.tagme) || {}; if (!r) return;
    if (r.config.ligada) {
      caixa({ titulo: 'Pausar o site?', corpo: [p('Ninguém paga pelo site até você voltar a vender. Pix já gerado ainda pode ser pago.')], sim: 'Pausar site', fazendo: 'Pausando',
        aoSim: function () { return gravar({ acao: 'config', config: { ligada: false } }); }, depois: function () { recado('Site pausado.'); } });
      return;
    }
    caixa({ titulo: 'Voltar a vender?', corpo: [p('O site volta a receber reservas e a cobrar o Pix sozinho.'), el('ul.lista', [
      el('li', 'Cota por dia: Tradicional ' + r.config.cota['1'] + ', Fusion ' + r.config.cota['2'] + '.'),
      el('li', !r.config.usarTagme ? 'As pessoas do TagMe não entram na conta.' : t.fonte === 'exemplo' ? 'Números do TagMe: de exemplo.' : t.em ? 'Números do TagMe: de ' + quando(t.em) + '.' : 'O TagMe ainda não foi importado: o site pode vender um lugar que já tem dono.')])],
      sim: 'Voltar a vender', nao: 'Deixar pausado', fazendo: 'Ligando', aoSim: function () { return gravar({ acao: 'config', config: { ligada: true } }); },
      outra: function (x) { if (x.erro !== 'cota_indefinida') return false; escolherCota(); return true; }, depois: function () { recado('Site vendendo.'); } });
  }
  /* Primeira vez com o Pix de verdade: o servidor só liga depois que alguém escolhe a cota (o 30 e 30 de fábrica não vale
     como escolha). Sem esta caixa, quem quisesse ficar com 30 e 30 não teria como salvar, porque "nada mudou". */
  function escolherCota() {
    var c = S.resumo.config, a = campo('Tradicional', { type: 'number', inputmode: 'numeric', min: 0, value: c.cota['1'] }), b = campo('Fusion', { type: 'number', inputmode: 'numeric', min: 0, value: c.cota['2'] });
    caixa({ titulo: 'Quantos lugares o site pode vender?', corpo: [p('Ninguém escolheu a cota ainda. É o máximo que o site vende por dia em cada rodízio. O resto fica para o telefone.'), el('div.dupla', [a.e, b.e])],
      sim: 'Salvar cota e vender', nao: 'Deixar pausado', fazendo: 'Ligando', foco: a.i, aoSim: function (reclamar) {
        var x = inteiro(a.i), y = inteiro(b.i);
        if (x === null || y === null || x > c.lotacao['1'] || y > c.lotacao['2']) { reclamar('A cota vai de 0 a ' + c.lotacao['1'] + ' no Tradicional e de 0 a ' + c.lotacao['2'] + ' no Fusion.'); return false; }
        return gravar({ acao: 'config', config: { ligada: true, cota: { '1': x, '2': y } } });
      }, depois: function () { recado('Cota salva. Site vendendo.'); } });
    a.i.select();
  }

  /* "antes para depois" muda enquanto a pessoa digita, com a mesma conta do servidor (contrato, regra 2 da seção 6) */
  function mudarCota(dia, n) {
    var c = conta(S.porDia[dia], n), padrao = S.resumo.config.cota[n], frase = el('p.nota', { role: 'status' });
    var i = el('input', { type: 'number', inputmode: 'numeric', min: 0, max: c.lot, step: 1, value: c.cota, 'aria-label': 'Lugares que o site pode vender' });
    function soma(q) { return function () { i.value = Math.min(c.lot, Math.max(0, (inteiro(i) || 0) + q)); i.dispatchEvent(new Event('input', { bubbles: true })); }; }
    function contar() {
      var v = inteiro(i), vendidas = c.site + c.seg, livres = Math.max(0, Math.min(v - vendidas, c.lot - c.tagme - vendidas));
      frase.textContent = v === null ? 'Digite quantos lugares o site pode vender.' : 'Cota de ' + extenso(dia) + ': ' + c.cota + ' para ' + v + '. Reservas já pagas continuam. ' +
        (c.fechado ? 'O dia continua fechado no site.' : (livres ? 'O site fica com ' + pl(livres, 'lugar', 'lugares') + ' para vender.' : 'O site não vende mais lugar nesse dia.') +
          (c.lot - c.tagme < v ? ' Quem limita é a lotação da casa: ' + c.lot + ' lugares, ' + c.tagme + ' já no TagMe.' : ''));
    }
    i.addEventListener('input', contar); contar();
    caixa({ titulo: 'Cota do Rodízio ' + NOME[n], corpo: [p('Quantos lugares o site pode vender ' + (dia === S.resumo.hoje ? 'hoje' : 'em ' + extenso(dia)) + '.'),
      el('div.mais', [el('button.btn', { type: 'button', texto: '−10', 'aria-label': 'Tirar 10', aoTocar: soma(-10) }), i, el('button.btn', { type: 'button', texto: '+10', 'aria-label': 'Pôr mais 10', aoTocar: soma(10) })]), frase,
      c.propria ? link('Usar a cota padrão (' + padrao + ')', function () { i.value = padrao; contar(); }) : null],
      sim: 'Salvar cota', foco: i, aoSim: function (reclamar) {
        var v = inteiro(i);
        if (v === null || v > c.lot) { reclamar('A cota vai de 0 a ' + c.lot + ', que é a lotação da casa.'); return false; }
        if (v === c.cota) { reclamar('A cota já é ' + v + '. Mude o número ou toque em Voltar.'); return false; }
        return gravar({ acao: 'cota', dia: dia, rodizio: +n, cota: v === padrao ? null : v });
      }, depois: function () { recado('Cota salva.'); } });
    i.select();
  }

  function continuam(n) { return n === 1 ? 'Há 1 reserva já paga: ela continua e você precisa chamar essa pessoa.' : 'Há ' + n + ' reservas já pagas: elas continuam e você precisa chamar essas pessoas.'; }
  function fecharDia(dia) {
    var x = S.porDia[dia], so = conta(x, '1').fechado ? '2' : conta(x, '2').fechado ? '1' : '', frase = el('p', { role: 'status' }), feito;
    var qual = so ? null : escolha('O que fechar', 'rodizio', RODIZIOS, 0, contar);
    function rod() { return +(qual ? qual.valor() : so); }
    function contar() {
      var r = rod(), n = x.reservas;            /* n é do dia inteiro: o resumo não separa por rodízio */
      frase.textContent = 'O site para de vender ' + (r ? 'o ' + NOME[r] + ' nesse dia. ' : 'esse dia. ') +
        (!n ? 'Nenhuma reserva paga até agora. ' : r ? 'O dia tem ' + pl(n, 'reserva já paga', 'reservas já pagas') + ': as do ' + NOME[r] + ' continuam e você precisa chamar essas pessoas. ' : continuam(n) + ' ') +
        'Pix gerado e ainda não pago é cancelado.';
    }
    contar();
    caixa({ titulo: 'Fechar ' + (so ? 'o ' + NOME[so] + ' de ' : '') + extenso(dia) + '?', corpo: [frase, qual], sim: so ? 'Fechar o ' + NOME[so] : 'Fechar o dia', perigo: true, fazendo: 'Fechando',
      aoSim: function () { feito = rod(); return gravar({ acao: 'fechar', de: dia, ate: dia, rodizio: feito }, 45000); },
      depois: function (r) { fechou(feito ? 'Rodízio ' + NOME[feito] + ' de ' + extenso(dia) + ' fechado.' : 'Fechado: ' + extenso(dia) + '.', [dia], feito, r); } });
  }
  /* depois de fechar: quem já pagou continua valendo e alguém precisa ligar. A lista sai pronta, com o WhatsApp */
  function fechou(titulo, dias, rodizio, r) {
    var pix = r.pixCancelados ? ' ' + pl(r.pixCancelados, 'Pix não pago foi cancelado.', 'Pix não pagos foram cancelados.') : '', lista = el('div', [p('Carregando quem precisa ser chamado.', 'vazio')]);
    if (!r.reservas) { recado(titulo + pix); return; }
    caixa({ titulo: titulo.replace(/\.$/, ''), corpo: [p(continuam(r.reservas) + pix), lista], nao: 'Entendi' });
    var alvo = dias.filter(function (x) { return S.porDia[x] && S.porDia[x].reservas; }), achadas = [], falhou = false;
    (function proximo(i) {
      if (i < alvo.length && i < 12) {
        chamar('&dia=' + alvo[i]).then(function (y) {
          if (calado(y)) return;
          if (y.ok) achadas = achadas.concat(y.reservas.filter(function (z) { return z.estado === 'confirmada' && (!rodizio || z.piso === rodizio); })); else falhou = true;
          proximo(i + 1);
        });
        return;
      }
      lista.textContent = '';
      achadas.sort(porHora).forEach(function (z) {
        lista.appendChild(el('div.res', [el('div.res__n', [el('b', nomeDe(z))]), p(diaHora(z)), p(lugarDe(z)), p(foneBonito(z.fone) + ' · ' + pagoDe(z), 'peq'), el('div.botoes', [whats(z, 'fechou:' + z.codigo, 'fechado', 'Chamar no WhatsApp', 'inteiro')])]));
      });
      if (falhou || alvo.length > 12) lista.appendChild(p('A lista não veio inteira. Veja as outras reservas em Próximos dias.', 'vazio'));
    })(0);
  }

  function abrirVenda(dia) {
    var x = S.porDia[dia], casa = !abre(x), um = !casa && !fechadoTodo(x) ? (conta(x, '1').fechado ? '1' : '2') : '';
    var qual = casa || um ? null : escolha('O que abrir', 'rodizio', RODIZIOS, 0, function () {});
    caixa({ titulo: 'Abrir ' + (um ? 'o ' + NOME[um] + ' de ' : '') + extenso(dia) + '?', corpo: [
      p(casa ? 'A casa não costuma abrir nesse dia. O site passa a vender os dois rodízios, com a cota padrão: Tradicional ' + S.resumo.config.cota['1'] + ', Fusion ' + S.resumo.config.cota['2'] + '.' : 'O site volta a vender esse dia, com a cota que já estava valendo.'), qual],
      sim: um ? 'Abrir o ' + NOME[um] : 'Abrir o dia', fazendo: 'Abrindo', aoSim: function () { return gravar({ acao: 'abrir', de: dia, ate: dia, rodizio: +(qual ? qual.valor() : um || 0) }); },
      depois: function () { recado(um ? 'Rodízio ' + NOME[um] + ' de ' + extenso(dia) + ' aberto.' : 'Aberto: ' + extenso(dia) + '.'); } });
  }

  /* Fechar ou abrir vários dias. Abrir só mexe no que a equipe fechou: as segundas e o recesso do meio do período continuam
     fechados (mandar o período inteiro criaria abertura especial neles). Por isso um "abrir" pode virar mais de uma chamada. */
  function periodo() {
    var r = S.resumo, ult = r.dias[r.dias.length - 1].dia, frase = el('p.nota', { role: 'status' }), feito;
    var acao = escolha('O que fazer', 'acao', [['fechar', 'Fechar'], ['abrir', 'Abrir']], 'fechar', contar, true), qual = escolha('Qual rodízio', 'rodizio', RODIZIOS, 0, contar);
    var de = campo('Do dia', { type: 'date', min: r.hoje, max: ult, required: true }), ate = campo('Até o dia', { type: 'date', min: r.hoje, max: ult, required: true });
    function lidos() { var a = de.i.value, b = ate.i.value; return a && b && a >= r.hoje && b <= ult && a <= b ? r.dias.filter(function (x) { return x.dia >= a && x.dia <= b; }) : null; }
    function trechos(l) {               /* dias seguidos que a equipe fechou e podem reabrir */
      var n = +qual.valor(), t = [], ultimo;
      l.forEach(function (x) {
        if (!abre(x) || !(n ? conta(x, n).fechado : conta(x, '1').fechado || conta(x, '2').fechado)) return;
        ultimo = t[t.length - 1];
        if (ultimo && somar(ultimo.ate, 1) === x.dia) { ultimo.ate = x.dia; ultimo.n++; } else t.push({ de: x.dia, ate: x.dia, n: 1 });
      });
      return t;
    }
    function contar() {
      var l = lidos(), fecha = acao.valor() === 'fechar', n, t;
      eu.botao(fecha ? 'Fechar o período' : 'Abrir o período', fecha);
      if (!l) { frase.textContent = de.i.value && ate.i.value ? 'Escolha dias entre ' + dm(r.hoje) + ' e ' + dm(ult) + ', do primeiro para o último.' : 'Escolha o primeiro e o último dia.'; return; }
      n = l.reduce(function (s, x) { return s + x.reservas; }, 0);
      if (fecha) { frase.textContent = 'O site para de vender de ' + extenso(l[0].dia) + ' a ' + extenso(l[l.length - 1].dia) + (l.length === 1 ? '' : ', ' + l.length + ' dias') + '. ' + (n ? continuam(n) + ' ' : 'Nenhuma reserva paga até agora. ') + 'Pix gerado e ainda não pago é cancelado.'; return; }
      t = trechos(l).reduce(function (s, x) { return s + x.n; }, 0);
      frase.textContent = t ? 'O site volta a vender ' + pl(t, 'dia que estava fechado', 'dias que estavam fechados') + '. Segundas e outros dias em que a casa não abre continuam fechados.' : 'Nenhum dia desse período está fechado pela equipe.';
    }
    var eu = caixa({ titulo: 'Fechar ou abrir um período', corpo: [acao, el('div.dupla', [de.e, ate.e]), qual, frase], sim: 'Fechar o período', perigo: true, aoSim: function (reclamar) {
      var l = lidos(), t, n = +qual.valor();
      if (!l) { reclamar(frase.textContent); return false; }
      feito = { fecha: acao.valor() === 'fechar', dias: l.map(function (x) { return x.dia; }), n: n };
      if (feito.fecha) return gravar({ acao: 'fechar', de: l[0].dia, ate: l[l.length - 1].dia, rodizio: n }, 50000);
      t = trechos(l);
      if (!t.length) { reclamar('Nenhum dia desse período está fechado pela equipe.'); return false; }
      return t.reduce(function (antes, x) { return antes.then(function (y) { return y.ok ? gravar({ acao: 'abrir', de: x.de, ate: x.ate, rodizio: n }) : y; }); }, Promise.resolve({ ok: true }));
    }, depois: function (y) {
      var a = feito.dias[0], b = feito.dias[feito.dias.length - 1], nome = feito.n ? 'Rodízio ' + NOME[feito.n] + ' ' : 'Período ';
      if (feito.fecha) fechou(nome + 'fechado de ' + dm(a) + ' a ' + dm(b) + '.', feito.dias, feito.n, y); else recado(nome + 'aberto de ' + dm(a) + ' a ' + dm(b) + '.');
    } });
    de.i.addEventListener('change', function () { if (!ate.i.value || ate.i.value < de.i.value) ate.i.value = de.i.value; contar(); });
    ate.i.addEventListener('change', contar); contar();
  }

  /* plano B do arquivo: digitar o total do dia. Vale até a próxima importação */
  function digitarTagme(dia) {
    var x = S.porDia[dia], a = conta(x, '1'), b = conta(x, '2');
    var c1 = campo('Tradicional', { type: 'number', inputmode: 'numeric', min: 0, value: a.tagme }), c2 = campo('Fusion', { type: 'number', inputmode: 'numeric', min: 0, value: b.tagme });
    caixa({ titulo: 'Pessoas do TagMe em ' + extenso(dia), corpo: [p('Digite quantas pessoas o TagMe tem nesse dia, sem contar as reservas que têm código SS. Vale até a próxima importação.'), el('div.dupla', [c1.e, c2.e])],
      sim: 'Salvar números', foco: c1.i, aoSim: function (reclamar) {
        var v = inteiro(c1.i), y = inteiro(c2.i);
        if (v === null || y === null) { reclamar('Digite um número em cada rodízio. Se não houver ninguém, digite 0.'); return false; }
        return gravar({ acao: 'tagme', fonte: 'manual', de: dia, ate: dia, dias: [{ dia: dia, '1': v, '2': y }] });
      }, depois: function (r) { recado('Números salvos.' + (r.lotados && r.lotados.length ? ' Ficou lotado no site: ' + extenso(dia) + '.' : '')); } });
    c1.i.select();
  }
  function sincronizar() {
    caixa({ titulo: 'Atualizar do TagMe?', corpo: [p('Busca agora, direto no TagMe, os números de cada dia. As reservas do site não mudam.')], sim: 'Atualizar', fazendo: 'Atualizando',
      aoSim: function () { return gravar({ acao: 'sincronizar' }, 45000); }, depois: function () { recado('Números do TagMe atualizados.'); } });
  }

  function marcar(r, valor) {
    gravar({ acao: 'lancada', codigo: r.codigo, valor: valor }).then(function (x) {
      if (calado(x)) return;
      recado(!x.ok ? ERROS[x.erro] || RECUSADO : valor ? 'Marcada como lançada.' : 'Voltou para a lista Falta lançar no TagMe.');
      atualizar(true);
    });
  }
  function lancei(r) {
    caixa({ titulo: 'Já lançou ' + r.codigo + ' no TagMe?', corpo: [p('A reserva de ' + nomeDe(r) + ' sai da lista Falta lançar. Só marque depois de criar a reserva no TagMe, com o código na observação.')],
      sim: 'Já lancei no TagMe', aoSim: function () { return gravar({ acao: 'lancada', codigo: r.codigo, valor: true }); },
      depois: function () { recado('Marcada como lançada.', { nome: 'Desfazer', fazer: function () { marcar(r, false); } }); } });
  }

  function cancelar(r) {
    var paga = r.estado !== 'segurada';
    caixa({ titulo: 'Cancelar ' + r.codigo + ' de ' + nomeDe(r) + '?', corpo: (paga ? [
      el('p', ['A vaga volta para venda. O dinheiro ', el('b', 'não'), ' é devolvido por aqui: faça no Mercado Pago, se for o caso.']),
      p(pagoDe(r) + '.' + (r.numero ? ' No Mercado Pago, é o pagamento ' + r.numero + '.' : ''), 'peq'),
      r.lancadaEm ? p('Ela já está no TagMe: apague lá também.', 'nota') : null] : [p('Nada foi pago ainda. O Pix dessa reserva é cancelado e a vaga volta para venda.')]),
      sim: 'Cancelar reserva', perigo: true, fazendo: 'Cancelando', aoSim: function () { return gravar({ acao: 'cancelar', codigo: r.codigo }, 30000); },
      outra: function (x) {
        if (x.erro !== 'ja_pago') return false;
        caixa({ titulo: 'O Pix acabou de ser pago', corpo: [p('A reserva de ' + nomeDe(r) + ' foi paga neste instante e está confirmada. Nada foi cancelado. Se for cancelar mesmo, abra a reserva de novo: o dinheiro terá de ser devolvido no Mercado Pago.')], nao: 'Entendi' });
        return true;
      },
      depois: function () { recado('Reserva cancelada.' + (paga ? ' Avise o cliente' + (r.lancadaEm ? ' e apague no TagMe.' : '.') : ' O Pix não vale mais.')); } });
  }

  /* Cabe neste dia? Conta da tela, só para ajudar a escolher; quem decide é o servidor.
     A equipe pode passar da cota do site, mas não da lotação da casa. */
  function cabe(x, r) {
    var c, h, i, q;
    if (r.piso) {
      c = conta(x, r.piso);
      if (c.fechado) return 'fechado';
      if (c.casa < r.pessoas) return 'sem lugar';
    } else if (fechadoTodo(x)) return 'fechado';
    if (r.boliche) for (i = 0, h = parseInt(r.boliche.hora, 10); i < r.boliche.horas; i++) { q = (x.p || {})[h + i]; if (q && q.total - q.usadas < r.boliche.pistas) return 'sem pista às ' + (h + i) + 'h'; }
    if (r.kit && semana(x.dia) === 6) return 'sem Kit Festa';
    if (r.kit && r.piso && (x.k || {})[r.piso]) return 'Kit Festa já reservado';
    return !c ? 'tem pista' : c.livres >= r.pessoas ? 'restam ' + c.livres : 'acima da cota';
  }
  function semLugar(r, dia, x) {
    var q = extenso(dia), Q = inicio(q);
    return r.motivo === 'pista' ? Q + ' não tem pista livre' + (r.hora ? ' às ' + hora(r.hora) : ' nesse horário') + '. Escolha outro dia.'
      : r.motivo === 'kit' ? (semana(dia) === 6 ? 'O Kit Festa não é feito aos sábados.' : 'O Kit Festa de ' + q + ' já foi reservado.') + ' Escolha outro dia.'
      : r.motivo === 'dia_fechado' ? Q + ' está fechado. Escolha outro dia ou abra esse dia antes.'
      : r.motivo === 'hoje_encerrado' ? 'O site já parou de vender para hoje. Escolha outro dia.'
      : r.motivo === 'grupo_grande' ? 'O grupo de ' + pessoas(x.pessoas) + ' passa do limite do site para ' + q + '. Escolha outro dia.'
      : Q + ' não tem lugar para ' + pessoas(x.pessoas) + '. Escolha outro dia.';
  }
  function remarcar(r) {
    var frase = el('p.nota', { role: 'status' }), novo, sel = el('select', [el('option', { value: '', texto: 'Escolha o dia novo' })]);
    S.resumo.dias.forEach(function (x) {
      if (abre(x) && x.dia !== r.dia) sel.appendChild(el('option', { value: x.dia, texto: extenso(x.dia) + ' (' + cabe(x, r) + ')' }));
    });
    function contar() {
      var x = S.porDia[sel.value], c = x && cabe(x, r);
      frase.textContent = !x ? r.codigo + ', marcada para ' + extenso(r.dia) + '. ' + pessoas(r.pessoas) + '.'
        : 'Passar ' + nomeDe(r) + ' de ' + extenso(r.dia) + ' para ' + extenso(x.dia) + '? ' + pessoas(r.pessoas) + '.' + (c === 'acima da cota' ? ' Passa da cota do site, mas ainda cabe na casa.' : '');
    }
    sel.addEventListener('change', contar); contar();
    caixa({ titulo: 'Mudar a data de ' + nomeDe(r), corpo: [el('label.fld', [el('span', 'Dia novo'), sel]), frase, p('Se o preço do dia novo for outro, o painel mostra a diferença depois de mudar.', 'peq')], sim: 'Mudar a data', foco: sel, fazendo: 'Mudando',
      aoSim: function (reclamar) { if (!sel.value) { reclamar('Escolha o dia novo.'); return false; } novo = sel.value; return gravar({ acao: 'mudar', codigo: r.codigo, dia: novo }); },
      erros: function (x) { return x.erro === 'sem_vaga' ? semLugar(x, novo, r) : ''; },
      depois: function (x) {
        var y = x.reserva || r, dif = x.valorNovo === undefined || x.valorNovo === null ? 0 : centavos(x.valorNovo) - centavos(r.valorPago), tagme = r.lancadaEm ? ' e mude no TagMe.' : '.';
        if (!dif) { recado('Data mudada. Avise o cliente' + tagme); return; }
        caixa({ titulo: 'Data mudada', corpo: [p('O preço do dia novo é diferente do que foi pago.'),
          el('ul.lista', [el('li', 'Pago: ' + dinheiro(r.valorPago)), el('li', 'Preço para ' + extenso(novo) + ': ' + dinheiro(x.valorNovo)), el('li', [el('b', dif > 0 ? 'Faltam ' + dinheiro(dif / 100) : 'Sobram ' + dinheiro(-dif / 100))])]),
          p('O site não cobra nem devolve a diferença. Combine com o cliente' + tagme)], mais: [whats(y, 'mudou:whats', 'mudou', 'Avisar no WhatsApp', 'btn--cheio')], nao: 'Entendi' });
      } });
  }

  /* ========== 9. importar o arquivo do TagMe ==========
     O arquivo é lido aqui no aparelho (painel-importar.js). Para a agenda vão só datas e quantidades de pessoas. */
  function escolherArquivo() { if (S.lendo) return; $('arquivo').value = ''; $('arquivo').click(); }
  function ultimoDia() { var l = S.resumo.dias; return l[l.length - 1].dia; }
  function lerArquivo() {
    var f = $('arquivo').files[0], minha = S.sessao, imp = w.SantoImportar;
    if (!f || !S.resumo || S.lendo) return;
    function fim() { S.lendo = false; desenharImportar(); }
    S.lendo = true; recado(''); desenharImportar();
    (f.size > 25 * 1024 * 1024 ? Promise.resolve({ ok: false, motivo: 'grande' })
      : f.arrayBuffer().then(function (b) { return imp.ler(new Uint8Array(b)); }).then(function (t) { return imp.entender(t, { hoje: S.resumo.hoje }); })
    ).catch(function () { return { ok: false, motivo: 'corrompido' }; }).then(function (lidas) {
      if (minha !== S.sessao) return null;
      if (!lidas.ok) { fim(); arquivoErrado(lidas); return null; }
      return chamar('&lista=importador&de=' + S.resumo.hoje + '&ate=' + ultimoDia()).then(function (r) {
        if (calado(r)) return;
        fim();
        if (r.ok) { previa(lidas, r.itens || [], f.lastModified); return; }
        caixa({ titulo: 'Falta conferir com o site', corpo: [p(textoDeLeitura(r) + ' Sem essa conferência, uma mesa poderia contar duas vezes. Nada mudou. Tente de novo em um minuto.')], nao: 'Entendi' });
      });
    });
  }
  function arquivoErrado(e) {
    var x = w.SantoImportar.explicar(e);
    caixa({ titulo: 'Este arquivo não serviu', corpo: [p(x.texto), p(x.detalhe, 'nota'), x.colunas.length ? p('Colunas que encontrei: ' + x.colunas.join(', ') + '.', 'peq') : null],
      sim: 'Escolher outro', depois: escolherArquivo });
  }

  var FORA = [['passadas', 'dias que já passaram'], ['canceladas', 'canceladas'], ['faltaram', 'não compareceram'], ['recusadas', 'recusadas'], ['depois', 'dias depois do que o site vende'],
    ['fora', 'deixadas de fora por você'], ['outraCasa', 'de outra casa'], ['semData', 'sem data que dê para ler'], ['semPessoas', 'sem número de pessoas']];
  /* A prévia: nada é gravado antes de Importar, e Importar fica travado enquanto houver ambiente sem rodízio escolhido. */
  function previa(lidas, itens, salvoEm) {
    var ult = ultimoDia(), hoje = S.resumo.hoje, escolhas = {}, P, corpo = el('div'), pergunta = el('p', { role: 'status' }), eu;
    function contar() { return w.SantoImportar.contar(lidas, { hoje: hoje, limite: ult, doSite: itens, escolhas: escolhas }); }
    P = contar();
    var grupos = P.semRodizio.map(function (g, i) {
      return escolha((g.nome ? '“' + g.nome + '”' : 'Sem ambiente escrito') + ': ' + pl(g.reservas, 'reserva', 'reservas') + ', ' + pessoas(g.pessoas) + '. Para qual rodízio?', 'amb' + i, [[1, 'Tradicional'], [2, 'Fusion'], [0, 'Deixar de fora']], '', function () {
        escolhas[g.chave] = +grupos[i].valor(); P = contar(); mostrar();
      }, true);
    });
    function tabela() {
      var novo = {}, linhas = [], soma = { a: 0, b: 0, aa: 0, bb: 0 };
      function celula(v, antes) { return el('td', [el('b', v), v === antes ? null : el('small', 'antes ' + antes)]); }
      P.dias.forEach(function (x) { novo[x.dia] = x; });
      S.resumo.dias.forEach(function (x) {
        if (x.dia < P.de || x.dia > P.ate) return;
        var a = (novo[x.dia] || {})['1'] || 0, b = (novo[x.dia] || {})['2'] || 0, aa = conta(x, '1').tagme, bb = conta(x, '2').tagme;
        soma.a += a; soma.b += b; soma.aa += aa; soma.bb += bb;
        if (a || b || aa || bb) linhas.push(el('tr', [el('th', { scope: 'row', texto: SEMANA[semana(x.dia)].slice(0, 3) + ' ' + dm(x.dia) }), celula(a, aa), celula(b, bb)]));
      });
      return { soma: soma, e: el('table', [el('caption.so-leitor', 'Pessoas por dia e rodízio'), el('thead', [el('tr', [el('th', { scope: 'col', texto: 'Dia' }), el('th', { scope: 'col', texto: 'Tradicional' }), el('th', { scope: 'col', texto: 'Fusion' })])]),
        el('tbody', linhas.concat([el('tr', [el('th', { scope: 'row', texto: 'Total' }), celula(soma.a, soma.aa), celula(soma.b, soma.bb)])]))]) };
    }
    function avisos(s) {
      var l = [];
      if (s.aa + s.bb >= 20 && (s.a + s.b) * 2 < s.aa + s.bb) l.push('O total cai de ' + (s.aa + s.bb) + ' para ' + pessoas(s.a + s.b) + '. Confira se o relatório saiu inteiro, sem filtro.');
      if (!P.pendentes && !s.a !== !s.b) l.push('O arquivo não tem ninguém no ' + (s.a ? 'Fusion' : 'Tradicional') + '. Confira se o relatório é dos dois rodízios.');
      if (lidas.semSituacao) l.push('O arquivo não diz a situação de cada reserva: as canceladas podem estar na conta.');
      if (lidas.semContato && itens.length) l.push('O arquivo não tem telefone nem observação: as reservas do site podem contar duas vezes.');
      if (lidas.mesPrimeiro) l.push('As datas do arquivo estão com o mês antes do dia. Confira os dias na tabela.');
      if (salvoEm && Date.now() - salvoEm > VELHO) l.push('Este arquivo foi salvo em ' + quando(salvoEm) + '. Se puder, baixe um novo.');
      if (P.soltos.length) l.push('No TagMe em outro dia, ou já canceladas no site: ' + P.soltos.slice(0, 6).join(', ') + '. Elas entraram na conta: confira.');
      P.diferentes.slice(0, 6).forEach(function (x) { l.push(x.codigo + ' está com ' + pessoas(x.arquivo) + ' no TagMe e ' + x.site + ' no site.'); });
      if (P.linhasRuins.length) l.push('Linhas do arquivo para olhar: ' + P.linhasRuins.slice(0, 10).join(', ') + (P.linhasRuins.length > 10 ? ' e outras' : '') + '.');
      return l;
    }
    function mostrar() {
      var n = P.contadas + P.doSite + P.pendentes + P.puladas.fora, t = tabela(), av = avisos(t.soma);
      escrever(pergunta, P.nada ? 'O arquivo não tem nenhuma reserva entre ' + dm(hoje) + ' e ' + dm(ult) + '.'
        : 'O arquivo tem ' + pl(n, 'reserva', 'reservas') + ' entre ' + dm(P.de) + ' e ' + dm(P.ate) + '. ' + (!P.doSite ? 'Nenhuma é do site. ' : (P.doSite === 1 ? '1 já é do site e não conta' : P.doSite + ' já são do site e não contam') + ' de novo. ') +
          (P.pendentes ? 'Falta escolher o rodízio de ' + pl(P.pendentes, 'reserva', 'reservas') + '.' : 'Trocar os números do TagMe por estes?'));
      corpo.textContent = '';
      if (!P.nada) {
        av.forEach(function (x) { corpo.appendChild(p(x, 'nota')); });
        corpo.appendChild(t.e);
        corpo.appendChild(p('Só mudam os dias de ' + dm(P.de) + ' a ' + dm(P.ate) + '. Os outros ficam como estão.', 'peq'));
      }
      corpo.appendChild(p('Linhas lidas: ' + P.lidas + '. ' + (FORA.some(function (x) { return P.puladas[x[0]]; }) ? 'Não contam: ' + FORA.filter(function (x) { return P.puladas[x[0]]; }).map(function (x) { return x[1] + ' (' + P.puladas[x[0]] + ')'; }).join(', ') + '.' : 'Nenhuma ficou de fora.'), 'peq'));
      if (P.situacoes.length && !lidas.semSituacao) corpo.appendChild(p('Situações que contam: ' + P.situacoes.slice(0, 8).map(function (x) { return x.nome + ' (' + x.reservas + ')'; }).join(', ') + '.', 'peq'));
      if (eu) eu.travar(P.nada || P.pendentes > 0);
    }
    mostrar();
    eu = caixa({ titulo: 'Importar este arquivo?', corpo: [pergunta].concat(grupos, [corpo]), sim: 'Importar', fazendo: 'Importando', travar: P.nada || P.pendentes > 0,
      aoSim: function () { return gravar(w.SantoImportar.corpo(P), 30000); },
      depois: function (r) {
        var l = r.lotados || [];
        recado('Arquivo importado. ' + (l.length ? 'Dias que ficaram lotados: ' + l.slice(0, 8).map(dm).join(', ') + (l.length > 8 ? ' e mais ' + (l.length - 8) : '') + '.' : 'Nenhum dia ficou lotado.'));
      } });
  }

  /* ========== 10. configuração ==========
     Só vai para o servidor o que a pessoa mudou, comparado com o que estava na tela quando ela começou. A atualização
     de minuto em minuto não mexe no formulário enquanto houver algo digitado e não salvo. */
  var CONF = [
    ['cota', '1', 'Cota padrão do Tradicional'], ['cota', '2', 'Cota padrão do Fusion'],
    ['lotacao', '1', 'Lotação do Tradicional'], ['lotacao', '2', 'Lotação do Fusion'],
    ['pistas', '', 'Pistas de boliche'], ['avisoUltimas', '', 'Avisar últimas vagas com'],
    ['grupoMax', '', 'Maior grupo pelo site'], ['hojeMax', '', 'Maior grupo para hoje'],
    ['hojeAte', '', 'Vender para hoje até']
  ];
  function valorDe(c, x) { return x[1] ? c[x[0]][x[1]] : c[x[0]]; }
  function mudancas() {
    return S.conf.campos.filter(function (y) { return y.i.type === 'checkbox' ? y.i.checked !== y.antes : y.i.value !== String(y.antes); });
  }
  function desenharConfig() {
    var c = S.resumo && S.resumo.config; if (!c) return;
    var ass = JSON.stringify([c.cota, c.lotacao, c.pistas, c.avisoUltimas, c.grupoMax, c.hojeMax, c.hojeAte, c.usarTagme]);
    /* com o dedo num campo, ou com algo digitado e não salvo, o formulário não é trocado */
    if (S.conf && (S.conf.ass === ass || mudancas().length || (d.activeElement && d.activeElement.closest('#confCorpo input')))) return;
    var campos = [], grade = el('div.dupla'), usar = el('input', { type: 'checkbox', checked: !!c.usarTagme }), erro = el('p.erro', { role: 'alert' });
    CONF.forEach(function (x) {
      var f = campo(x[2], x[0] === 'hojeAte' ? { type: 'time', value: c.hojeAte } : { type: 'number', inputmode: 'numeric', min: 0, value: valorDe(c, x) });
      campos.push({ x: x, i: f.i, antes: valorDe(c, x), nome: x[2] }); grade.appendChild(f.e);
    });
    campos.push({ x: ['usarTagme', ''], i: usar, antes: !!c.usarTagme, nome: 'Descontar as pessoas do TagMe' });
    S.conf = { ass: ass, campos: campos, erro: erro };
    var alvo = $('confCorpo'); alvo.textContent = '';
    alvo.appendChild(el('form', { novalidate: true, id: 'formConf' }, [
      p('Cota é quantos lugares o site pode vender por dia. Lotação é quantas pessoas cabem na casa, somando site e TagMe.', 'peq'), grade,
      el('label.marca-op', [usar, el('span', 'Descontar as pessoas do TagMe na conta de lugares')]), erro,
      el('div.botoes', [el('button.btn.btn--cheio', { type: 'submit', texto: 'Salvar configuração', 'data-k': 'conf:salvar' })])]));
    $('formConf').addEventListener('submit', function (ev) { ev.preventDefault(); salvarConfig(); });
    $('formConf').addEventListener('input', function (ev) { erro.textContent = ''; ev.target.removeAttribute('aria-invalid'); });
  }
  function salvarConfig() {
    var l = mudancas(), novo = {}, ruim = null, c = S.resumo.config;
    S.conf.campos.forEach(function (y) {
      var bom = y.i.type === 'checkbox' || (y.i.type === 'time' ? /^\d\d:\d\d$/.test(y.i.value) : inteiro(y.i) !== null);
      if (bom) y.i.removeAttribute('aria-invalid'); else { y.i.setAttribute('aria-invalid', 'true'); ruim = ruim || y; }
    });
    S.conf.erro.textContent = ruim ? ruim.nome + ': ' + (ruim.i.type === 'time' ? 'escolha um horário.' : 'digite um número inteiro, de até 4 algarismos.') : l.length ? '' : 'Nada mudou.';
    if (ruim) { ruim.i.focus(); return; }
    if (!l.length) return;
    l.forEach(function (y) {
      var v = y.i.type === 'checkbox' ? y.i.checked : y.i.type === 'time' ? y.i.value : inteiro(y.i);
      if (y.x[1]) { novo[y.x[0]] = novo[y.x[0]] || { '1': c[y.x[0]]['1'], '2': c[y.x[0]]['2'] }; novo[y.x[0]][y.x[1]] = v; } else novo[y.x[0]] = v;
    });
    caixa({ titulo: 'Salvar a configuração?', corpo: [el('ul.lista', l.map(function (y) {
      return el('li', y.i.type === 'checkbox' ? (y.i.checked ? 'As pessoas do TagMe passam a ser descontadas.' : 'As pessoas do TagMe deixam de ser descontadas: o site pode vender um lugar que já tem dono.')
        : y.nome + ': ' + (y.i.type === 'time' ? hora(y.antes) + ' para ' + hora(y.i.value) : y.antes + ' para ' + inteiro(y.i)));
    })), p('Vale para todos os dias, menos os que têm cota própria. Reservas já pagas continuam.')], sim: 'Salvar configuração',
      aoSim: function () { return gravar({ acao: 'config', config: novo }); }, depois: function () {
        /* o que foi salvo vira o ponto de partida; o formulário não é apagado, para não perder o que a pessoa já estiver digitando */
        l.forEach(function (y) { y.antes = y.i.type === 'checkbox' ? y.i.checked : y.i.value; }); recado('Configuração salva.');
      } });
  }
  function irParaConfig() { $('conf').open = true; $('config').scrollIntoView({ block: 'start' }); if (S.conf) S.conf.campos[0].i.focus({ preventScroll: true }); }

  /* ========== 11. início ========== */
  function comecar() {
    $('entrada').hidden = true; $('abrindo').hidden = false;
    chamar('').then(function (r) { if (r.erro === 'velha') return; if (!r.ok) { mostrarEntrada('', r); return; } entrou(); S.tudo = true; receber(r); });
  }
  zerar();
  $('formEntrar').addEventListener('submit', entrar);
  $('verSenha').addEventListener('change', function () { $('senha').type = this.checked ? 'text' : 'password'; });
  $('tentar').addEventListener('click', comecar);
  $('pausar').addEventListener('click', pausar);
  $('formBuscar').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var t = $('texto').value.trim();
    if (t.length < 3) { S.busca = null; S.achados = null; desenharAchados(); $('achadosTxt').textContent = 'Digite pelo menos 3 letras ou números.'; $('texto').focus(); return; }
    procurar({ texto: t });
  });
  $('recentes').addEventListener('click', function () { $('texto').value = ''; procurar({ texto: '' }); });
  $('arquivo').addEventListener('change', lerArquivo);
  $('sair').addEventListener('click', function () {
    var b = this; if (b.disabled) return;
    b.disabled = true;
    chamar('', { acao: 'sair' }).then(function (r) {
      b.disabled = false;
      if (r.ok) sair('Você saiu do painel.'); else if (!calado(r)) recado('Não consegui sair. ' + textoDeLeitura(r) + ' Tente de novo.');
    });
  });
  /* Esc fecha sem gravar; enquanto grava, não fecha. O navegador pode forçar o fechamento no segundo Esc (ou no segundo
     "voltar" do Android): aí a caixa é esquecida aqui, e o resultado da ação sai no recado */
  $('caixa').addEventListener('cancel', function (ev) { ev.preventDefault(); fecharCaixa(); });
  $('caixa').addEventListener('close', function () { if (C && !this.open) fecharCaixa(true); });
  d.addEventListener('pointerdown', function () { apertado = Date.now(); }, true);
  ['pointerup', 'pointercancel'].forEach(function (n) {
    d.addEventListener(n, function () { apertado = 0; setTimeout(function () { if (pendente && !apertado) { pendente = false; if (S.dentro) { desenhar(); desenharAchados(); } } }, 0); }, true);
  });
  setInterval(function () { if (!d.hidden) atualizar(); }, CADA);
  d.addEventListener('visibilitychange', function () { if (!d.hidden && Date.now() - S.lidoEm > 10000) atualizar(); });
  w.addEventListener('online', function () { atualizar(true); });
  w.addEventListener('offline', function () { if (S.dentro) { S.falha = { erro: 'sem_rede', http: 0 }; desenharTopo(); desenharFaixas(); } });
  comecar();
})(window, document);
