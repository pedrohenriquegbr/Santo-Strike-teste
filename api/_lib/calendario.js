/* Calendário da casa no servidor. Dia é sempre texto 'AAAA-MM-DD' no fuso de São Paulo;
   nunca a data do celular nem a hora local do servidor.
   Mudou recesso ou dia de folga? A mesma data fica em reserva/index.html (RECESSO) e assets/hoje.js. */
'use strict';
const util = require('./util');
const precos = require('./precos');

const JANELA_DIAS = 60;                 /* a reserva abre com até 60 dias de antecedência */
const RECESSOS = [{ de: '2026-12-21', ate: '2027-01-07' }];
const DIA_MS = 86400000;

const valido = dia => !!precos.parseData(dia);
const utc = dia => Date.parse(dia + 'T00:00:00Z');
function somarDias(dia, n) { return new Date(utc(dia) + n * DIA_MS).toISOString().slice(0, 10); }
function distancia(de, ate) { return Math.round((utc(ate) - utc(de)) / DIA_MS); }
/* todos os dias de `de` a `ate`, inclusive nas duas pontas */
function dias(de, ate) {
  const l = [];
  for (let n = 0, t = distancia(de, ate); n <= t; n++) l.push(somarDias(de, n));
  return l;
}
const diaSemana = dia => new Date(utc(dia)).getUTCDay();       /* 0 = domingo */
const mesDe = dia => dia.slice(0, 7);
/* os meses ('AAAA-MM') que um período toca: 60 dias podem tocar até quatro */
function meses(de, ate) {
  const l = [], n = dia => Number(dia.slice(0, 4)) * 12 + Number(dia.slice(5, 7)) - 1;      /* conta em número: depois de 9999-12 o texto da data muda de forma */
  for (let i = n(de), fim = n(ate); i <= fim; i++) l.push(String(Math.floor(i / 12)).padStart(4, '0') + '-' + String(i % 12 + 1).padStart(2, '0'));
  return l;
}

/* a casa fecha às segundas, no 3º domingo do mês (dias 15 a 21) e no recesso */
function casaAbre(dia) {
  if (RECESSOS.some(r => dia >= r.de && dia <= r.ate)) return false;
  const w = diaSemana(dia), d = Number(dia.slice(8, 10));
  return w !== 1 && !(w === 0 && d >= 15 && d <= 21);
}

const hoje = agora => util.hojeSP(agora);
function ultimoDia(hojeSP) { return somarDias(hojeSP, JANELA_DIAS); }
/* minutos desde a meia-noite em São Paulo */
function minutosSP(agora) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(agora)).forEach(x => { p[x.type] = x.value; });
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}
function minutosDe(hora) { const p = String(hora).split(':'); return Number(p[0]) * 60 + Number(p[1]); }
/* fim do dia em São Paulo (sem horário de verão desde 2019), em ms */
const fimDoDia = dia => Date.parse(dia + 'T23:59:59.999-03:00');
/* tolerância de chegada do contrato: 19h aos sábados, domingos e feriados; 19h30 nos outros dias */
function chegadaAte(dia) {
  const w = diaSemana(dia);
  return w === 0 || w === 6 || precos.feriado(precos.parseData(dia)) ? '19:00' : '19:30';
}

module.exports = { JANELA_DIAS, RECESSOS, valido, somarDias, distancia, dias, diaSemana, mesDe, meses, casaAbre, hoje, ultimoDia, minutosSP, minutosDe, fimDoDia, chegadaAte };
