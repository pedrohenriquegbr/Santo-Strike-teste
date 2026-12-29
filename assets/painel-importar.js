/* Santo Strike: leitura do arquivo de reservas do TagMe, usada só pelo painel da equipe (/painel/).

   A equipe baixa no TagMe o relatório "Lista Geral de Reservas" (Excel ou CSV) e escolhe o arquivo no
   painel. TUDO é lido aqui, dentro do aparelho: nome e telefone de quem reservou pelo TagMe nunca saem
   dele. Para o servidor vão só os totais de pessoas por dia e rodízio (ver corpo()).

   NUNCA VIMOS UM ARQUIVO DE VERDADE (21/12/2026). Por isso as colunas são reconhecidas por sinônimos, em
   português e inglês, sem acento e sem caixa, e o que não dá para ter certeza é recusado ou perguntado,
   nunca chutado. Chegou o primeiro arquivo real e ele foi recusado? A tela mostra os nomes das colunas
   que encontrou: acrescente o nome em CAMPOS, aqui embaixo, e um caso em review/testes-painel/importador.js.

   Script clássico, sem módulo e sem dependência. No navegador vira window.SantoImportar; no Node,
   require() devolve o mesmo objeto (os testes usam o mesmo código que a equipe usa).

   As três etapas (texto ou bytes entram, objeto sai; nenhuma função mexe na tela nem na rede):
     ler(bytes)                Promise. Abre CSV ou XLSX e devolve { ok:true, formato, planilhas:[{ nome, linhas:[{ n, c:[…] }] }] }
                               ou { ok:false, motivo } (n = número da linha no arquivo; c = as células)
     entender(tabela)          acha o cabeçalho e as colunas; devolve { ok:true, colunas, registros, … } ou
                               { ok:false, motivo, faltam, encontradas, … }
     contar(lidas, opcoes)     separa o que conta do que não conta e soma por dia e rodízio. Pode ser chamada de novo
                               a cada escolha da pessoa. opcoes:
                                 hoje      'AAAA-MM-DD' do servidor (antes disso não conta)
                                 limite    último dia que interessa, 'AAAA-MM-DD' (opcional)
                                 doSite    itens de ?rota=painel&lista=importador, para não contar duas vezes
                                 escolhas  { <chave do ambiente>: 1 | 2 | 0 } para linhas sem rodízio (0 = deixar de fora)
   E mais:
     corpo(previa)             o corpo exato do POST {acao:"tagme"}: só datas e números
     explicar(erro)            { texto, detalhe, colunas } em português, para a tela
   Motivos de recusa: vazio, grande, pdf, xls_antigo, pagina, corrompido, sem_excel, formato, colunas, datas,
   sem_linhas, outra_casa, so_passado.

   Por que não DOMParser: ele não existe no Node, e aí o teste provaria um código e a equipe usaria outro.
   O XML de dentro do .xlsx é simples e bem formado; percorrer() lê o que precisamos, igual nos dois lugares
   (a suíte do navegador compara o resultado com o do DOMParser). */
(function (raiz, fabrica) {
  'use strict';
  var api = fabrica(raiz);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else raiz.SantoImportar = api;
})(typeof window !== 'undefined' ? window : globalThis, function (w) {
  'use strict';

  var TAMANHO_MAX = 20 * 1024 * 1024;     /* um mês de reservas tem menos de 1 MB */
  var EXPANDIDO_MAX = 120 * 1024 * 1024;  /* uma parte do .xlsx depois de aberta */
  var LINHAS_DE_TITULO = 30;              /* o cabeçalho é procurado nas primeiras 30 linhas */

  /* ---------- texto ---------- */
  function semAcento(t) { return String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
  /* "Nº de Pessoas", "partySize" e "PARTY_SIZE" viram "n de pessoas" e "party size" */
  function normal(t) {
    return semAcento(t).replace(/[\u00ba\u00aa\u00b0]/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function vazio(v) { return v == null || (typeof v === 'string' && v.trim() === ''); }
  function escrito(v) { return v == null ? '' : String(v).trim(); }
  function digitos(v) { return escrito(v).replace(/\D/g, ''); }
  function dois(n) { return (n < 10 ? '0' : '') + n; }

  /* UTF-8 com ou sem BOM, UTF-16 com BOM (o "Texto Unicode" do Excel) e, se não for UTF-8 válido, Windows-1252 */
  function decodificar(b) {
    if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { texto: new TextDecoder('utf-8').decode(b), nome: 'utf-8' };
    if (b[0] === 0xFF && b[1] === 0xFE) return { texto: new TextDecoder('utf-16le').decode(b), nome: 'utf-16' };
    if (b[0] === 0xFE && b[1] === 0xFF) return { texto: new TextDecoder('utf-16be').decode(b), nome: 'utf-16' };
    try { return { texto: new TextDecoder('utf-8', { fatal: true }).decode(b), nome: 'utf-8' }; }
    catch (e) { return { texto: new TextDecoder('windows-1252').decode(b), nome: 'windows-1252' }; }
  }

  /* ---------- CSV ----------
     Aspas dobradas, separador e quebra de linha dentro do campo (a observação costuma ter), CRLF, LF e CR.
     Aspas que abrem e nunca fecham engoliriam o resto do arquivo em silêncio: devolve `aberta` com a linha. */
  function separar(texto, sep, maximo) {
    var linhas = [], c = [], v = '', aspas = false, i = 0, n = texto.length, ch, linha = 1, inicio = 1;
    function fimCampo() { c.push(v.replace(/^="([\s\S]*)"$/, '$1')); v = ''; }     /* ="0219..." é o truque para o Excel não comer o zero */
    function fimLinha() { fimCampo(); if (c.some(function (x) { return !vazio(x); })) linhas.push({ n: inicio, c: c }); c = []; }
    for (; i < n; i++) {
      ch = texto.charAt(i);
      if (aspas) {
        if (ch === '"') { if (texto.charAt(i + 1) === '"') { v += '"'; i++; } else aspas = false; }
        else { if (ch === '\n') linha++; v += ch; }
      } else if (ch === '"' && v.trim() === '') { aspas = true; v = ''; }
      else if (ch === sep) fimCampo();
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && texto.charAt(i + 1) === '\n') i++;
        fimLinha(); linha++; inicio = linha;
        if (maximo && linhas.length >= maximo) return { linhas: linhas };
      } else v += ch;
    }
    if (aspas) return { linhas: linhas, aberta: inicio };
    if (v !== '' || c.length) fimLinha();
    return { linhas: linhas };
  }

  /* o separador é o que faz aparecer mais colunas conhecidas; empatou, o que cria mais colunas */
  function abrirCsv(texto) {
    var t = texto.replace(/^\uFEFF/, ''), dica = /^sep=(.)\r?\n/i.exec(t), melhor = null;
    if (dica) t = t.slice(dica[0].length);
    (dica ? [dica[1]] : [';', ',', '\t', '|']).forEach(function (sep) {
      var amostra = separar(t, sep, 40).linhas, cab = acharCabecalho(amostra);
      var colunas = amostra.reduce(function (m, l) { return Math.max(m, l.c.length); }, 0);
      var pontos = (cab ? cab.campos : 0) * 1000 + colunas;
      if (!melhor || pontos > melhor.pontos) melhor = { sep: sep, pontos: pontos };
    });
    var r = separar(t, melhor.sep);
    if (r.aberta) return { ok: false, motivo: 'corrompido', linha: r.aberta };
    return { ok: true, formato: 'csv', separador: melhor.sep, planilhas: [{ nome: '', linhas: r.linhas }] };
  }

  /* ---------- XML (o suficiente para o que existe dentro de um .xlsx) ---------- */
  var ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  function desfazer(t) {
    return t.indexOf('&') < 0 ? t : t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (tudo, e) {
      if (e.charAt(0) !== '#') return ENTIDADES[e.toLowerCase()] || tudo;
      var cod = e.charAt(1).toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cod); } catch (x) { return ''; }
    });
  }
  function atributos(t) {
    var o = {}, re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m;
    while ((m = re.exec(t))) o[m[1].replace(/^.*:/, '')] = desfazer(m[2] != null ? m[2] : m[3]);
    return o;
  }
  /* chama abre(nome, atributos), fecha(nome) e texto(t), na ordem. O prefixo do nome (x:row) é ignorado. */
  function percorrer(xml, abre, fecha, texto) {
    var i = 0, n = xml.length, a, f, m, re = /<(\/?)([^\s\/>]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
    while (i < n) {
      a = xml.indexOf('<', i);
      if (a < 0) break;
      if (a > i) texto(desfazer(xml.slice(i, a)));
      if (xml.substr(a, 4) === '<!--') { f = xml.indexOf('-->', a + 4); i = f < 0 ? n : f + 3; continue; }
      if (xml.substr(a, 9) === '<![CDATA[') { f = xml.indexOf(']]>', a + 9); texto(xml.slice(a + 9, f < 0 ? n : f)); i = f < 0 ? n : f + 3; continue; }
      if (xml.charAt(a + 1) === '?' || xml.charAt(a + 1) === '!') { f = xml.indexOf('>', a); i = f < 0 ? n : f + 1; continue; }
      re.lastIndex = a; m = re.exec(xml);
      if (!m || m.index !== a) throw erroDe('corrompido');
      var nome = m[2].replace(/^.*:/, '');
      if (m[1]) fecha(nome);
      else { var so = /\/\s*$/.test(m[3]); abre(nome, m[3] ? atributos(m[3]) : {}); if (so) fecha(nome); }
      i = re.lastIndex;
    }
  }
  function erroDe(motivo) { var e = new Error(motivo); e.motivo = motivo; return e; }

  /* ---------- ZIP: índice no fim do arquivo e cada parte com ou sem compressão ---------- */
  function partesDoZip(b) {
    var v = new DataView(b.buffer, b.byteOffset, b.byteLength), i = b.length - 22, piso = Math.max(0, b.length - 65557), partes = {}, p, k;
    for (; i >= piso; i--) if (v.getUint32(i, true) === 0x06054b50) break;
    if (i < piso) throw erroDe('corrompido');
    var total = v.getUint16(i + 10, true);
    p = v.getUint32(i + 16, true);
    if (total === 0xFFFF || p === 0xFFFFFFFF) throw erroDe('grande');      /* zip64: não é um relatório de um mês */
    for (k = 0; k < total; k++) {
      if (p + 46 > b.length || v.getUint32(p, true) !== 0x02014b50) throw erroDe('corrompido');
      var nomeTam = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), coment = v.getUint16(p + 32, true);
      var nome = new TextDecoder('utf-8').decode(b.subarray(p + 46, p + 46 + nomeTam)).replace(/\\/g, '/').replace(/^\//, '');
      partes[nome.toLowerCase()] = { metodo: v.getUint16(p + 10, true), cifrado: v.getUint16(p + 8, true) & 1,
        tam: v.getUint32(p + 20, true), aberto: v.getUint32(p + 24, true), em: v.getUint32(p + 42, true) };
      p += 46 + nomeTam + extra + coment;
    }
    return partes;
  }
  function inflar(pedaco) {
    var fluxo;
    try { fluxo = new w.DecompressionStream('deflate-raw'); } catch (e) { return Promise.reject(erroDe('sem_excel')); }   /* celular antigo: pede o CSV */
    return new w.Response(new w.Blob([pedaco]).stream().pipeThrough(fluxo)).arrayBuffer()
      .then(function (x) { return new Uint8Array(x); }, function () { throw erroDe('corrompido'); });
  }
  function textoDaParte(b, partes, nome) {
    var p = partes[nome.toLowerCase()];
    if (!p) return Promise.resolve(null);
    if (p.cifrado || (p.metodo !== 0 && p.metodo !== 8)) return Promise.reject(erroDe('corrompido'));
    if (p.aberto > EXPANDIDO_MAX) return Promise.reject(erroDe('grande'));
    var v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (p.em + 30 > b.length || v.getUint32(p.em, true) !== 0x04034b50) return Promise.reject(erroDe('corrompido'));
    var ini = p.em + 30 + v.getUint16(p.em + 26, true) + v.getUint16(p.em + 28, true);
    if (ini + p.tam > b.length) return Promise.reject(erroDe('corrompido'));
    var pedaco = b.subarray(ini, ini + p.tam);
    return (p.metodo === 0 ? Promise.resolve(pedaco) : inflar(pedaco)).then(function (x) { return decodificar(x).texto; });
  }

  /* ---------- XLSX ---------- */
  function nada() {}
  function semEscape(t) {      /* o Excel grava quebra de linha dentro do texto como _x000D_ */
    return t.indexOf('_x') < 0 ? t : t.replace(/_x([0-9A-Fa-f]{4})_/g, function (x, h) { return String.fromCharCode(parseInt(h, 16)); });
  }
  function lerTextos(xml) {    /* sharedStrings.xml: um <si> por texto, com ou sem formatação (<r>) */
    var textos = [], atual = null, lendo = false, fonetico = false;
    if (xml) percorrer(xml, function (nome) {
      if (nome === 'si') atual = '';
      else if (nome === 'rPh') fonetico = true;
      else if (nome === 't' && atual !== null && !fonetico) lendo = true;
    }, function (nome) {
      if (nome === 't') lendo = false;
      else if (nome === 'rPh') fonetico = false;
      else if (nome === 'si') { textos.push(semEscape(atual || '')); atual = null; }
    }, function (t) { if (lendo) atual += t; });
    return textos;
  }
  function numeroDaColuna(ref) {                                                    /* 'C12' é a coluna 2 */
    var m = /^([A-Za-z]{1,3})/.exec(ref || ''), n = 0, i;
    if (!m) return -1;
    for (i = 0; i < m[1].length; i++) n = n * 26 + (m[1].toUpperCase().charCodeAt(i) - 64);
    return n - 1;
  }
  function valorDaCelula(tipo, v, textos) {
    if (tipo === 's') return textos[+v] != null ? textos[+v] : '';
    if (tipo === 'n') { if (!v.trim()) return null; var x = Number(v); return isFinite(x) ? x : v; }
    if (tipo === 'b') return v.trim() === '1' ? 'sim' : 'não';
    if (tipo === 'e') return null;
    return semEscape(v);                                                            /* str, inlineStr, d */
  }
  function lerFolha(xml, textos) {
    var linhas = [], c = null, n = 0, cel = null, v = '', lendo = false, fonetico = false;
    percorrer(xml, function (nome, a) {
      if (nome === 'row') { n = +a.r || n + 1; c = []; }
      else if (nome === 'c' && c) { var k = numeroDaColuna(a.r); cel = { k: k < 0 ? c.length : k, t: a.t || 'n' }; v = ''; }
      else if (nome === 'rPh') fonetico = true;
      else if ((nome === 'v' || nome === 't') && cel && !fonetico) lendo = true;
    }, function (nome) {
      if (nome === 'v' || nome === 't') lendo = false;
      else if (nome === 'rPh') fonetico = false;
      else if (nome === 'c' && cel) {
        var valor = valorDaCelula(cel.t, v, textos);
        if (cel.k < 300) { while (c.length < cel.k) c.push(null); c[cel.k] = valor; }
        cel = null;
      } else if (nome === 'row' && c) {
        if (c.some(function (x) { return !vazio(x); })) linhas.push({ n: n, c: c });
        c = null;
      }
    }, function (t) { if (lendo) v += t; });
    return linhas;
  }
  function abrirXlsx(b) {
    var partes = partesDoZip(b);
    if (!partes['xl/workbook.xml']) throw erroDe('formato');                        /* .docx, .ods, .zip de fotos */
    return Promise.all([textoDaParte(b, partes, 'xl/workbook.xml'), textoDaParte(b, partes, 'xl/_rels/workbook.xml.rels')]).then(function (t) {
      var folhas = [], alvo = {}, d1904 = false, arqTextos = 'xl/sharedStrings.xml', planilhas = [];
      function caminho(x) { return x.charAt(0) === '/' ? x.slice(1) : 'xl/' + x.replace(/^\.\//, ''); }
      if (t[1]) percorrer(t[1], function (nome, a) {
        if (nome !== 'Relationship' || !a.Target) return;
        alvo[a.Id] = caminho(a.Target);
        if (/sharedStrings$/i.test(a.Type || '')) arqTextos = caminho(a.Target);
      }, nada, nada);
      percorrer(t[0], function (nome, a) {
        if (nome === 'workbookPr' && /^(1|true)$/i.test(a.date1904 || '')) d1904 = true;
        if (nome === 'sheet' && (!a.state || a.state === 'visible'))
          folhas.push({ nome: a.name || '', arq: alvo[a.id] || 'xl/worksheets/sheet' + (folhas.length + 1) + '.xml' });
      }, nada, nada);
      return textoDaParte(b, partes, arqTextos).then(function (xmlTextos) {
        var textos = lerTextos(xmlTextos);
        return folhas.reduce(function (antes, f) {
          return antes.then(function () { return textoDaParte(b, partes, f.arq); }).then(function (xml) {
            if (xml) planilhas.push({ nome: f.nome, linhas: lerFolha(xml, textos), d1904: d1904 });
          });
        }, Promise.resolve());
      }).then(function () {
        if (!planilhas.length) throw erroDe('corrompido');
        return { ok: true, formato: 'xlsx', planilhas: planilhas };
      });
    });
  }

  /* ---------- etapa 1: abrir o arquivo ---------- */
  function ler(entrada) {
    return Promise.resolve().then(function () {
      if (typeof entrada === 'string') { if (!entrada.replace(/^\uFEFF/, '').trim()) throw erroDe('vazio'); return abrirCsv(entrada); }
      var b = entrada instanceof Uint8Array ? entrada : new Uint8Array(entrada);
      if (!b.length) throw erroDe('vazio');
      if (b.length > TAMANHO_MAX) throw erroDe('grande');
      if (b[0] === 0x50 && b[1] === 0x4B) return abrirXlsx(b);
      if (b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0) throw erroDe('xls_antigo');   /* .xls, ou .xlsx com senha */
      if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) throw erroDe('pdf');
      var d = decodificar(b), t = d.texto.replace(/^\uFEFF/, '');
      if (!t.trim()) throw erroDe('vazio');
      if (t.slice(0, 5000).indexOf('\u0000') >= 0) throw erroDe('formato');                              /* foto, programa, outro tipo */
      if (/^\s*<(!doctype|html|head|meta|table|body|\?xml)/i.test(t)) throw erroDe('pagina');
      var r = abrirCsv(t);
      r.codificacao = d.nome;
      return r;
    }).catch(function (e) { return { ok: false, motivo: (e && e.motivo) || 'corrompido' }; });
  }

  /* ---------- colunas: É AQUI QUE SE ACRESCENTA O NOME DE UMA COLUNA NOVA ----------
     Os nomes já estão passados por normal(): minúsculas, sem acento, sem pontuação.
     certos = é essa coluna; bons = é essa, se não houver uma certa; padrao = parece ser; nunca = parece, mas não é. */
  var NAO_E_A_VISITA = /\b(cria\w*|cadastr\w*|solicit\w*|pedid\w*|inclu\w*|registr\w*|emi(ss|t)\w*|cancel\w*|confirm\w*|atualiz\w*|alter\w*|modific\w*|edit\w*|nasc\w*|aniver\w*|birth\w*|creat\w*|updat\w*|request\w*|pagament\w*|pago|paid|payment|semana|week\w*|check ?(in|out)|chegada|saida|fim|final|termino|end|feit[ao]|realizad\w*|limite)\b/;
  var CAMPOS = {
    data: { nome: 'data da reserva', obrigatoria: true,
      certos: ['data da reserva', 'data reserva', 'dt reserva', 'dt da reserva', 'dia da reserva', 'dia reserva', 'data da visita', 'data visita', 'dia da visita',
        'data do evento', 'data e hora da reserva', 'data hora da reserva', 'data e horario da reserva', 'data horario da reserva',
        'reservation date', 'reservation day', 'date of reservation', 'reservation date time', 'reservation datetime', 'visit date', 'booking date'],
      bons: ['data', 'dia', 'date', 'day', 'data e hora', 'data hora', 'data e horario', 'data horario', 'date time', 'datetime', 'data agendada', 'data do agendamento', 'agendado para', 'reservado para'],
      padrao: /\b(data|dia|dt|date|day)\b/, nunca: NAO_E_A_VISITA },
    horario: { nome: 'horário',
      certos: ['horario', 'hora', 'horario da reserva', 'hora da reserva', 'horario reserva', 'hora reserva', 'horario da visita', 'reservation time', 'reservation hour'],
      bons: ['time', 'hour'], padrao: /\b(horario|hora)\b/, nunca: NAO_E_A_VISITA },
    pessoas: { nome: 'número de pessoas', obrigatoria: true,
      certos: ['pessoas', 'n de pessoas', 'n pessoas', 'no de pessoas', 'num de pessoas', 'num pessoas', 'numero de pessoas', 'numero pessoas', 'qtd pessoas', 'qtd de pessoas', 'qtde pessoas',
        'qtde de pessoas', 'quant pessoas', 'quantidade de pessoas', 'quantidade pessoas', 'total de pessoas', 'total pessoas', 'pax', 'n de lugares', 'numero de lugares', 'qtd lugares',
        'qtd de lugares', 'n de convidados', 'numero de convidados', 'qtd convidados', 'qtd de convidados', 'tamanho do grupo', 'tamanho grupo', 'party size', 'guests', 'number of guests',
        'people', 'number of people', 'covers', 'group size'],
      bons: ['lugares', 'convidados', 'grupo', 'party', 'size', 'qtd', 'qtde', 'quantidade'],
      padrao: /\b(pessoas|people|guests|pax|convidados|covers|lugares)\b/,
      nunca: /\b(cria\w*|compareceram|presentes|vieram|atendid\w*|media|average|max\w*|min\w*|nomes?|names?|valor\w*|price|por pessoa|per person|adult\w*|crianc\w*|bebes?|kids|children|telefone|reservas)\b/ },
    ambiente: { nome: 'ambiente (rodízio)', obrigatoria: true,
      certos: ['ambiente', 'ambiente da reserva', 'nome do ambiente', 'salao', 'secao', 'setor', 'area', 'espaco', 'rodizio', 'tipo de rodizio', 'salao ambiente', 'salao ambiente ou atividade',
        'ambiente atividade', 'ambiente ou atividade', 'section', 'section name', 'room', 'environment', 'dining area', 'seating area'],
      bons: ['local', 'localizacao', 'atividade', 'experiencia', 'location', 'experience', 'activity', 'servico', 'tipo de reserva', 'tipo'],
      padrao: /\b(ambiente|salao|secao|setor|section|rodizio)\b/, nunca: /\b(id|codigo|code|endereco|cidade|bairro)\b/ },
    situacao: { nome: 'situação',
      certos: ['situacao', 'status', 'situacao da reserva', 'situacao reserva', 'status da reserva', 'status reserva', 'estado da reserva', 'reservation status'],
      bons: ['estado', 'state'], padrao: /\b(situacao|status)\b/, nunca: /\b(pagament\w*|payment|mesa|garantia|deposito|sinal|cliente|customer)\b/ },
    telefone: { nome: 'telefone',
      certos: ['telefone', 'celular', 'fone', 'tel', 'whatsapp', 'whats app', 'whats', 'telefone celular', 'telefone do cliente', 'telefone cliente', 'celular do cliente', 'numero de telefone',
        'n de telefone', 'telefone 1', 'telefone whatsapp', 'phone', 'phone number', 'mobile', 'mobile phone', 'customer phone'],
      bons: ['contato', 'contact'], padrao: /\b(telefone|celular|phone|fone|whatsapp|mobile)\b/, nunca: /\b(restaurante|loja|casa|venue|store)\b/ },
    observacao: { nome: 'observação',
      certos: ['observacao', 'observacoes', 'obs', 'nota', 'notas', 'comentario', 'comentarios', 'anotacao', 'anotacoes', 'observacao da reserva', 'observacoes da reserva', 'observacao do cliente',
        'observacoes do cliente', 'observacao interna', 'observacoes internas', 'note', 'notes', 'comment', 'comments', 'remarks', 'special requests', 'pedidos especiais'],
      bons: ['mensagem', 'detalhes'], padrao: /\b(observac\w*|obs|comentario\w*|anotac\w*|notes?|comments?)\b/ },
    casa: { nome: 'casa',
      certos: ['restaurante', 'estabelecimento', 'loja', 'unidade', 'filial', 'nome do restaurante', 'nome da loja', 'nome da casa', 'venue', 'venue name', 'store', 'store name', 'restaurant'],
      bons: ['casa'] }
  };
  var ORDEM = ['data', 'horario', 'pessoas', 'ambiente', 'situacao', 'telefone', 'observacao', 'casa'];

  /* 3 = certo, 2 = bom, 1 = parece, 0 = não é */
  function pontos(campo, nome) {
    var d = CAMPOS[campo];
    if (!nome || nome.length > 60) return 0;
    if (d.certos.indexOf(nome) >= 0) return 3;
    if (d.nunca && d.nunca.test(nome)) return 0;
    if (d.bons.indexOf(nome) >= 0) return 2;
    return d.padrao && d.padrao.test(nome) ? 1 : 0;
  }
  /* a linha com mais nomes de coluna conhecidos, entre as primeiras: antes dela pode haver título e período */
  function acharCabecalho(linhas) {
    var melhor = null;
    linhas.slice(0, LINHAS_DE_TITULO).forEach(function (l, i) {
      var nomes = l.c.map(function (v) { return typeof v === 'string' ? normal(v) : ''; }), exatos = 0, todos = 0;
      ORDEM.forEach(function (campo) {
        var p = nomes.reduce(function (m, n) { return Math.max(m, pontos(campo, n)); }, 0);
        if (p >= 2) exatos++;
        if (p >= 1) todos++;
      });
      if ((exatos >= 2 || todos >= 3) && (!melhor || exatos * 2 + todos > melhor.campos))
        melhor = { i: i, campos: exatos * 2 + todos, nomes: nomes };
    });
    return melhor;
  }

  /* ---------- valores ---------- */
  var RE_ISO = /(?:^|[^\d])(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[T ]+(\d{1,2}):(\d{2})(?::\d{2}(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/i;
  var RE_BR = /(?:^|[^\d])(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})(?!\d)/;
  var DIA_MS = 86400000;
  function dataDe(a, m, d) {                       /* só data que existe: 30/02 não passa */
    var t = new Date(Date.UTC(a, m - 1, d));
    if (a < 2000 || a > 2100 || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
    return a + '-' + dois(m) + '-' + dois(d);
  }
  function dataDoMs(ms) { var t = new Date(ms); return dataDe(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); }
  function somarDias(dia, n) { var p = dia.split('-'); return dataDoMs(Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * DIA_MS); }

  /* O jeito de escrever a data vale para a coluna inteira:
       mesPrimeiro  alguma data só existe como mês/dia (1/15/2027) e nenhuma só existe como dia/mês
       dataPura     todas vêm como meia-noite "Z": é o dia escrito, e não 21h do dia anterior em São Paulo */
  function modoDasDatas(valores, d1904) {
    var soDia = 0, soMes = 0, z = 0, zero = 0;
    valores.forEach(function (v) {
      if (typeof v !== 'string') return;
      var iso = RE_ISO.exec(v), br = iso ? null : RE_BR.exec(v);
      if (iso && iso[6]) { z++; if (+iso[4] === 0 && +iso[5] === 0) zero++; }
      if (br) { if (+br[1] > 12) soDia++; if (+br[2] > 12) soMes++; }
    });
    return { mesPrimeiro: soMes > 0 && soDia === 0, dataPura: z > 0 && z === zero, d1904: !!d1904 };
  }
  /* devolve 'AAAA-MM-DD' ou null. Aceita dd/mm/aaaa, aaaa-mm-dd, as duas com hora, e o número de série do Excel. */
  function lerData(v, modo) {
    var m, ms, fuso;
    modo = modo || {};
    if (typeof v === 'string' && /^\s*\d{5}([.,]\d+)?\s*$/.test(v)) v = Number(v.replace(',', '.'));
    if (typeof v === 'number') {
      v += modo.d1904 ? 1462 : 0;
      return v >= 36526 && v < 73416 ? dataDoMs(Date.UTC(1899, 11, 30) + Math.floor(v + 1e-6) * DIA_MS) : null;   /* 2000 a 2100 */
    }
    if (vazio(v)) return null;
    v = String(v);
    if ((m = RE_ISO.exec(v))) {
      if (!m[6] || modo.dataPura) return dataDe(+m[1], +m[2], +m[3]);
      fuso = /^z$/i.test(m[6]) ? 0 : (m[6].charAt(0) === '-' ? -1 : 1) * (+m[6].substr(1, 2) * 60 + +m[6].slice(-2));
      ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - fuso * 60000;
      return dataDoMs(ms - 3 * 3600000);                                  /* São Paulo: UTC-3 o ano todo desde 2019 */
    }
    if ((m = RE_BR.exec(v))) {
      var a = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      return modo.mesPrimeiro ? dataDe(a, +m[1], +m[2]) : dataDe(a, +m[2], +m[1]);
    }
    return null;
  }
  function lerPessoas(v) {
    var m;
    if (typeof v === 'number') return v >= 1 && v <= 999 && Math.floor(v) === v ? v : null;
    m = /^\D{0,12}?(\d{1,3})(?:[.,]0+)?(?![\d.,\/:-]*\d)/.exec(escrito(v));  /* "6", "6 pessoas", "6,0", "12 (10 adultos)" */
    return m && +m[1] >= 1 ? +m[1] : null;
  }
  /* só com certeza: o nome do rodízio escrito. Os dois juntos, ou nenhum: a pessoa decide. */
  function rodizioDe(v) {
    var t = ' ' + normal(v) + ' ', a = / (tradicional|trad) /.test(t), b = / (fusion|fusao|fuzion) /.test(t);
    return a && !b ? 1 : b && !a ? 2 : null;
  }
  function classeDe(v) {
    var t = normal(v);
    if (/\b(cancel\w*|desmarcad\w*|desist\w*)\b/.test(t)) return 'cancelada';
    if (/\bno ?show\b|\bnao (compareceu|comparec\w*|veio|apareceu)\b|\b(faltou|ausente)\b/.test(t)) return 'faltou';
    if (/\b(recus\w*|rejeit\w*|negad\w*|reprovad\w*|declin\w*|reject\w*|denied|refused)\b|\bnao (aprovad|aceit)\w*/.test(t)) return 'recusada';
    return 'conta';
  }
  var RE_SITUACAO = /^(nov[ao]|new|(re)?confirmad[ao]s?|confirmed|cancelad[ao].*|cancell?ed.*|sentad[ao]|seated|chegou|arrived|no ?show|nao compareceu|faltou|pendente|pending|aguardando.*|recusad[ao].*|rejected|finalizad[ao]|concluid[ao]|finished|completed|placeholder|atendid[ao]|expirad[ao])$/;
  /* "SS-7K2M9P", "ss 7k2m9p" e "SS7K2M9P" são o mesmo código (as letras que o servidor usa) */
  function codigosDe(celulas) {
    var t = celulas.filter(function (v) { return typeof v === 'string'; }).join(' | '), re = /\bSS[\s\-\u2013\u2014_.:]{0,3}([2-9A-HJKMNP-TV-Z]{6})\b/gi, m, r = [], c;
    while ((m = re.exec(t))) { c = 'SS-' + m[1].toUpperCase(); if (r.indexOf(c) < 0) r.push(c); }
    return r;
  }
  function foneNacional(v) {
    var d = digitos(v).replace(/^00/, '');
    if (d.length >= 12 && d.slice(0, 2) === '55') d = d.slice(2);
    if (d.length >= 11 && d.charAt(0) === '0') d = d.slice(1);
    return d.length >= 8 && d.length <= 11 ? d : '';
  }
  /* O arquivo pode vir sem o nono dígito ou sem o DDD. Na demonstração o servidor manda só os 4 últimos ("*******1234"). */
  function mesmoFone(doArquivo, doSite) {
    var a = foneNacional(doArquivo), b;
    if (!a) return false;
    if (String(doSite || '').indexOf('*') >= 0) { b = digitos(doSite); return b.length >= 4 && a.slice(-b.length) === b; }
    b = foneNacional(doSite);
    if (!b || a.slice(-8) !== b.slice(-8)) return false;
    return a.length < 10 || b.length < 10 || a.slice(0, 2) === b.slice(0, 2);
  }

  /* ---------- etapa 2: achar as colunas e ler as linhas ---------- */
  function daCasa(v) { return /strike/.test(normal(v)); }
  function acharColunas(nomes, linhas, hoje, d1904) {
    var amostra = linhas.slice(0, 500), usadas = {}, col = {}, modo = {}, exemplo = null, i;
    var largura = linhas.reduce(function (m, l) { return Math.max(m, l.c.length); }, nomes.length);
    function valores(k) { return amostra.map(function (l) { return l.c[k]; }).filter(function (v) { return !vazio(v); }); }
    function parte(k, teste) { var v = valores(k); return v.length ? v.filter(teste).length / v.length : 0; }
    function candidatas(campo) {
      var r = [], k, p;
      for (k = 0; k < largura; k++) if (!usadas[k] && (p = pontos(campo, nomes[k] || ''))) r.push({ k: k, p: p });
      return r.sort(function (a, b) { return b.p - a.p || a.k - b.k; });
    }
    function usar(campo, k) { col[campo] = k; usadas[k] = true; }
    function modoDe(k) { return modoDasDatas(valores(k), d1904); }
    function datasBoas(k) { var m = modoDe(k); return parte(k, function (v) { return lerData(v, m) !== null; }); }

    /* data: a coluna tem de ter datas. Se há duas, a visita é a que nunca vem antes da outra (a outra é o dia em que reservaram). */
    var nomeadas = candidatas('data'), datas = nomeadas.filter(function (c) { return datasBoas(c.k) >= 0.5; });
    if (!datas.length && nomeadas.length) exemplo = escrito(valores(nomeadas[0].k)[0]);
    if (!datas.length && hoje) {      /* nome desconhecido: serve se for a única coluna só de datas de um ano para cá ou para lá */
      var longe = [somarDias(hoje, -400), somarDias(hoje, 400)], soDatas = [];
      for (i = 0; i < largura; i++) {
        if (NAO_E_A_VISITA.test(nomes[i] || '')) continue;
        var mi = modoDe(i);
        if (valores(i).length > 1 && parte(i, function (v) { var d = lerData(v, mi); return d !== null && d >= longe[0] && d <= longe[1]; }) >= 0.8) soDatas.push({ k: i, p: 1 });
      }
      if (soDatas.length === 1) datas = soDatas;
    }
    if (datas.length) {
      var melhor = datas[0].k;
      datas.slice(1).forEach(function (c) {
        var ma = modoDe(melhor), mb = modoDe(c.k), depois = 0, antes = 0, n = 0;
        amostra.forEach(function (l) {
          var a = lerData(l.c[melhor], ma), b = lerData(l.c[c.k], mb);
          if (a && b) { n++; if (b > a) depois++; if (b < a) antes++; }
        });
        if (!antes && depois > n * 0.1) melhor = c.k;
      });
      usar('data', melhor); modo = modoDe(melhor);
    }
    var hor = candidatas('horario')[0]; if (hor) usar('horario', hor.k);
    var pes = candidatas('pessoas').filter(function (c) { return parte(c.k, function (v) { return lerPessoas(v) !== null || Number(v) === 0; }) >= 0.5; })[0];
    if (!pes && !linhas.length) pes = candidatas('pessoas')[0];
    if (pes) usar('pessoas', pes.k);

    /* ambiente: pelo nome, se ali aparece algum rodízio; senão, a coluna em que os rodízios estão escritos; senão, pelo nome mesmo */
    function temRodizio(v) { return String(v).length <= 60 && rodizioDe(v) !== null; }
    var amb = candidatas('ambiente'), escolhida = amb.filter(function (c) { return parte(c.k, temRodizio) > 0; })[0];
    if (!escolhida) for (i = 0; i < largura; i++)
      if (!usadas[i] && !pontos('observacao', nomes[i] || '') && parte(i, temRodizio) >= 0.5) { escolhida = { k: i }; break; }
    if (!escolhida) escolhida = amb.filter(function (c) { return c.p >= 2; })[0];
    if (escolhida) usar('ambiente', escolhida.k);

    function conhecida(v) { return RE_SITUACAO.test(normal(v)); }
    var sit = candidatas('situacao').filter(function (c) { return c.p === 3 || parte(c.k, conhecida) >= 0.3; })[0];
    if (!sit) for (i = 0; i < largura; i++)
      if (!usadas[i] && !CAMPOS.situacao.nunca.test(nomes[i] || '') && valores(i).length > 2 && parte(i, conhecida) >= 0.8) { sit = { k: i }; break; }
    if (sit) usar('situacao', sit.k);

    var fones = candidatas('telefone').map(function (c) { return c.k; });
    if (fones.length) { usar('telefone', fones[0]); fones.forEach(function (k) { usadas[k] = true; }); }
    var obs = candidatas('observacao')[0]; if (obs) usar('observacao', obs.k);
    var casa = candidatas('casa').filter(function (c) { return parte(c.k, function (v) { return /[a-z]{3}/i.test(semAcento(v)); }) >= 0.5; })[0];
    if (casa) usar('casa', casa.k);
    return { col: col, fones: fones, modo: modo, exemplo: exemplo };
  }

  function entenderPlanilha(p, op) {
    var linhas = p.linhas, cab = acharCabecalho(linhas), obrigatorias = ORDEM.filter(function (c) { return CAMPOS[c].obrigatoria; });
    function encontradas(l) {
      return l.c.map(escrito).filter(Boolean).slice(0, 40).map(function (t) { return t.length > 40 ? t.slice(0, 39) + '…' : t; });
    }
    if (!linhas.length) return { ok: false, motivo: 'vazio' };
    if (!cab) {
      var cheia = linhas.slice(0, 10).reduce(function (m, l) { return !m || encontradas(l).length > encontradas(m).length ? l : m; }, null);
      return { ok: false, motivo: 'colunas', faltam: obrigatorias.map(function (c) { return CAMPOS[c].nome; }), encontradas: encontradas(cheia) };
    }
    var nomes = cab.nomes, titulo = linhas[cab.i], abaixo = linhas.slice(cab.i + 1);
    var a = acharColunas(nomes, abaixo, op.hoje, p.d1904), col = a.col, colunas = {};
    if (!abaixo.length) return { ok: false, motivo: 'sem_linhas' };
    if (col.data === undefined && a.exemplo) return { ok: false, motivo: 'datas', exemplo: a.exemplo.slice(0, 40), encontradas: encontradas(titulo) };
    var faltam = obrigatorias.filter(function (c) { return col[c] === undefined; });
    if (faltam.length) return { ok: false, motivo: 'colunas', faltam: faltam.map(function (c) { return CAMPOS[c].nome; }), encontradas: encontradas(titulo) };

    var registros = [], muitas = nomes.filter(Boolean).length >= 4, ultimo = null;
    abaixo.forEach(function (l) {
      var c = l.c, dia = lerData(c[col.data], a.modo);
      if (!dia && normal(c[col.data]) === nomes[col.data] && nomes[col.data]) return;                         /* cabeçalho repetido no meio */
      if (!dia && muitas && c.filter(function (v) { return !vazio(v); }).length <= 2) return;                 /* rodapé: "Total: 45 reservas" */
      if (dia && (!ultimo || dia > ultimo)) ultimo = dia;
      registros.push({
        n: l.n, dia: dia, pessoas: lerPessoas(c[col.pessoas]), ambiente: escrito(c[col.ambiente]).slice(0, 60), piso: rodizioDe(c[col.ambiente]),
        situacao: col.situacao === undefined ? '' : escrito(c[col.situacao]).slice(0, 40), classe: col.situacao === undefined ? 'conta' : classeDe(c[col.situacao]),
        fones: a.fones.map(function (k) { return foneNacional(c[k]); }).filter(Boolean), codigos: codigosDe(c),
        casa: col.casa === undefined ? '' : escrito(c[col.casa])
      });
    });
    if (!registros.length) return { ok: false, motivo: 'sem_linhas' };
    var casas = registros.map(function (r) { return r.casa; }).filter(Boolean);
    if (casas.length && !casas.some(daCasa)) return { ok: false, motivo: 'outra_casa', casa: casas[0].slice(0, 60) };
    if (op.hoje && ultimo && ultimo < op.hoje) return { ok: false, motivo: 'so_passado', ate: ultimo };
    ORDEM.forEach(function (c) { if (col[c] !== undefined) colunas[c] = escrito(titulo.c[col[c]]) || '(sem nome)'; });
    return { ok: true, planilha: p.nome, colunas: colunas, registros: registros, mesPrimeiro: !!a.modo.mesPrimeiro,
             semSituacao: col.situacao === undefined, semContato: !a.fones.length && col.observacao === undefined };
  }
  /* a primeira planilha que serve; nenhuma serve: o motivo que mais ajuda quem vai corrigir */
  var PESO = { so_passado: 6, outra_casa: 5, datas: 4, sem_linhas: 3, colunas: 2, vazio: 1 };
  function entender(tabela, op) {
    if (!tabela || !tabela.ok) return tabela || { ok: false, motivo: 'corrompido' };
    var pior = null, i, r;
    for (i = 0; i < tabela.planilhas.length; i++) {
      r = entenderPlanilha(tabela.planilhas[i], op || {});
      if (r.ok) return r;
      if (!pior || PESO[r.motivo] > PESO[pior.motivo]) pior = r;
    }
    return pior || { ok: false, motivo: 'vazio' };
  }

  /* ---------- etapa 3: o que conta, por dia e rodízio ----------
     Cada linha cai em um lugar só, e a soma fecha:
       lidas = contadas + doSite + pendentes + tudo o que está em `puladas` */
  var PULADA = { cancelada: 'canceladas', faltou: 'faltaram', recusada: 'recusadas' };
  function contar(lidas, op) {
    var hoje = op.hoje, limite = op.limite || '9999-12-31', min = null, max = null;
    var pul = { passadas: 0, canceladas: 0, faltaram: 0, recusadas: 0, semData: 0, semPessoas: 0, outraCasa: 0, depois: 0, fora: 0 };
    var ativas = [], restantes = [], ruins = [], soltos = [], diferentes = [], ordem = [], situacoes = [];
    var grupos = Object.create(null), dias = Object.create(null), porSituacao = Object.create(null), escolhas = Object.create(null);
    var doSite = 0, contadas = 0, pessoas = 0, pendentes = 0;
    Object.keys(op.escolhas || {}).forEach(function (k) { escolhas[k] = op.escolhas[k]; });
    var site = (op.doSite || []).map(function (x) {
      return { codigo: escrito(x.codigo).toUpperCase(), dia: x.dia, piso: +x.piso || 0, pessoas: +x.pessoas, fone: x.fone, usado: false };
    });
    function chave(r) { return normal(r.ambiente) || '(vazio)'; }
    /* cada reserva do site desconta no máximo uma linha do arquivo */
    function gastar(teste) {
      for (var i = 0; i < site.length; i++) if (!site[i].usado && teste(site[i])) { site[i].usado = true; doSite++; return site[i]; }
      return null;
    }

    lidas.registros.forEach(function (r) {
      if (!r.dia) { pul.semData++; ruins.push(r.n); return; }
      if (r.casa && !daCasa(r.casa) && lidas.colunas.casa) { pul.outraCasa++; return; }
      if (!min || r.dia < min) min = r.dia;
      if (!max || r.dia > max) max = r.dia;
      if (r.dia < hoje) pul.passadas++;
      else if (r.classe !== 'conta') pul[PULADA[r.classe]]++;
      else if (r.dia > limite) pul.depois++;
      else if (!r.pessoas) { pul.semPessoas++; ruins.push(r.n); }
      else ativas.push(r);
    });

    /* 1º o código SS no mesmo dia; só depois o telefone, para uma linha não gastar a reserva da outra */
    ativas.forEach(function (r) {
      var item = null;
      r.codigos.some(function (c) { item = gastar(function (x) { return x.codigo === c && x.dia === r.dia; }); return !!item; });
      if (!item) { r.codigos.forEach(function (c) { if (soltos.indexOf(c) < 0) soltos.push(c); }); restantes.push(r); return; }
      if (item.pessoas !== r.pessoas) diferentes.push({ codigo: item.codigo, arquivo: r.pessoas, site: item.pessoas });
    });
    restantes.forEach(function (r) {
      var k = r.piso === null ? chave(r) : '', piso = r.piso === null ? (escolhas[k] || null) : r.piso, g;
      var repetida = gastar(function (x) {
        return x.dia === r.dia && x.pessoas === r.pessoas && (x.piso === piso || (!x.piso && r.piso === null)) &&
          r.fones.some(function (f) { return mesmoFone(f, x.fone); });
      });
      if (repetida) return;
      if (r.piso === null) {
        g = grupos[k];
        if (!g) { g = grupos[k] = { chave: k, nome: r.ambiente, reservas: 0, pessoas: 0, escolha: escolhas[k] === undefined ? null : escolhas[k] }; ordem.push(g); }
        g.reservas++; g.pessoas += r.pessoas;
        if (g.escolha === null) { pendentes++; return; }
        if (!piso) { pul.fora++; return; }
      }
      var d = dias[r.dia] || (dias[r.dia] = { dia: r.dia, '1': 0, '2': 0 });
      d[piso] += r.pessoas; pessoas += r.pessoas; contadas++;
      var s = r.situacao || '(em branco)';
      if (!porSituacao[s]) { porSituacao[s] = { nome: s, reservas: 0 }; situacoes.push(porSituacao[s]); }
      porSituacao[s].reservas++;
    });

    return {
      de: min && min > hoje ? min : hoje, ate: max && max < limite ? max : limite, nada: !min || min > limite || max < hoje,
      lidas: lidas.registros.length, contadas: contadas, pessoas: pessoas, doSite: doSite, pendentes: pendentes, puladas: pul, linhasRuins: ruins,
      dias: Object.keys(dias).sort().map(function (k) { return dias[k]; }), semRodizio: ordem, situacoes: situacoes,
      soltos: soltos, diferentes: diferentes
    };
  }

  /* o que vai para o servidor: datas e números, nada de quem reservou */
  function corpo(p) {
    return { acao: 'tagme', fonte: 'arquivo', de: p.de, ate: p.ate, dias: p.dias.map(function (d) { return { dia: d.dia, '1': d['1'], '2': d['2'] }; }) };
  }

  /* ---------- recusas, em português ---------- */
  var LEIA = 'Não consegui ler este arquivo. No TagMe, baixe Relatórios, Lista Geral de Reservas, em Excel ou CSV.';
  var PRINT = ' Mande um print desta tela para quem cuida do site.';
  function explicar(e) {
    var d = '', c = (e && e.encontradas) || [];
    switch (e && e.motivo) {
      case 'vazio': d = 'O arquivo está vazio.'; break;
      case 'grande': d = 'O arquivo é grande demais para ser a lista de reservas.'; break;
      case 'pdf': d = 'Este arquivo é um PDF.'; break;
      case 'xls_antigo': d = 'Este Excel é do tipo antigo (.xls) ou tem senha. Baixe em CSV.'; break;
      case 'pagina': d = 'Este arquivo é uma página da internet, não uma planilha. Baixe em CSV.'; break;
      case 'sem_excel': d = 'Este aparelho não abre Excel aqui no painel. Baixe em CSV.'; break;
      case 'formato': d = 'Este tipo de arquivo não é uma planilha.'; break;
      case 'colunas': d = 'Não achei a coluna de ' + e.faltam.join(', nem a de ') + '.' + PRINT; break;
      case 'datas': d = 'Não entendi as datas. Exemplo do arquivo: ' + e.exemplo + '.' + PRINT; break;
      case 'sem_linhas': d = 'O arquivo não tem nenhuma reserva.'; break;
      case 'outra_casa': d = 'O arquivo parece ser de outra casa: ' + e.casa + '.'; break;
      case 'so_passado': d = 'O arquivo só tem dias que já passaram, até ' + e.ate.split('-').reverse().join('/') + '. Baixe de novo, de hoje em diante.'; break;
      default: d = 'O arquivo veio cortado ou com defeito' + (e && e.linha ? ', perto da linha ' + e.linha : '') + '. Baixe de novo.';
    }
    return { texto: LEIA, detalhe: d, colunas: c };
  }

  return { ler: ler, entender: entender, contar: contar, corpo: corpo, explicar: explicar,
           normal: normal, lerData: lerData, modoDasDatas: modoDasDatas, lerPessoas: lerPessoas, rodizioDe: rodizioDe, classeDe: classeDe, codigosDe: codigosDe, mesmoFone: mesmoFone };
});
