// ── PAC: PDF do Relatório de Orçamento do DFD ───────────────────────────────
// Mesmo padrão de detin-pdf.js/secad-pdf.js (pdf-lib, Escritor com cursor de
// página) — duplicado aqui de propósito (cada módulo tem o próprio arquivo
// de PDF, nenhum módulo compartilhado novo). Pedido do Alex, 2026-09-24:
// "relatorio proprio para analise com todo detalhamento... com possibilidade
// de gerar ate pdf" — 1 seção por Natureza (Orçado/Consumido/Saldo/% + itens
// que compõem o valor), incluindo naturezas SEM nenhum gasto ainda (relatório
// completo, não só o que tem consumo).
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb, PDFName } = require('pdf-lib');

const PAGE_W = 595.28, PAGE_H = 841.89; // A4 em pontos (72dpi)
const MARGIN = 56;
const CONTENT_W = PAGE_W - MARGIN * 2;
const AZUL_PAC = rgb(0x1A / 255, 0x3F / 255, 0x6B / 255);
const VERDE_OK = rgb(0x15 / 255, 0x80 / 255, 0x3D / 255);
const VERMELHO_ESTOUROU = rgb(0xC0 / 255, 0x39 / 255, 0x2B / 255);

// Palavra sozinha mais larga que a coluna inteira (raro, mas acontece em
// cabeçalhos compactos de tabela estreita, tipo "prioridade"/"desejada" numa
// coluna de ~40pt) — quebra por caractere em vez de vazar pra coluna vizinha
// (bug visto na 1ª geração de teste do Plano Anual, v4.75.0).
function quebrarPalavraLarga(font, size, maxWidth, palavra) {
  const linhas = [];
  let resto = palavra;
  while (font.widthOfTextAtSize(resto, size) > maxWidth && resto.length > 1) {
    let corte = resto.length;
    while (corte > 1 && font.widthOfTextAtSize(resto.slice(0, corte), size) > maxWidth) corte--;
    linhas.push(resto.slice(0, corte));
    resto = resto.slice(corte);
  }
  if (resto) linhas.push(resto);
  return linhas;
}
function wrapText(texto, font, size, maxWidth) {
  const palavras = String(texto || '').split(/\s+/).filter(Boolean);
  const linhas = [];
  let atual = '';
  for (const p of palavras) {
    const tentativa = atual ? `${atual} ${p}` : p;
    if (atual && font.widthOfTextAtSize(tentativa, size) > maxWidth) {
      linhas.push(atual);
      if (font.widthOfTextAtSize(p, size) > maxWidth) {
        const partes = quebrarPalavraLarga(font, size, maxWidth, p);
        linhas.push(...partes.slice(0, -1));
        atual = partes[partes.length - 1] || '';
      } else {
        atual = p;
      }
    } else if (!atual && font.widthOfTextAtSize(p, size) > maxWidth) {
      const partes = quebrarPalavraLarga(font, size, maxWidth, p);
      linhas.push(...partes.slice(0, -1));
      atual = partes[partes.length - 1] || '';
    } else {
      atual = tentativa;
    }
  }
  if (atual) linhas.push(atual);
  return linhas;
}

function truncar(texto, font, size, maxWidth) {
  if (font.widthOfTextAtSize(texto, size) <= maxWidth) return texto;
  let t = texto;
  while (t.length > 1 && font.widthOfTextAtSize(t + '…', size) > maxWidth) t = t.slice(0, -1);
  return t + '…';
}

class Escritor {
  // onNovaPagina (opcional, só o Plano Anual usa): avisado toda vez que uma
  // página nova nasce, mesmo quando é o garantirEspaco() interno quem decide
  // (ex.: um parágrafo ou tabela que estoura a página sozinho) — é assim que
  // o Plano Anual sabe exatamente quais páginas são "corpo" pra numerar no
  // fim, sem precisar adivinhar quantas páginas cada seção vai ocupar.
  constructor(pdfDoc, regular, negrito, logoImg, onNovaPagina) {
    this.pdfDoc = pdfDoc;
    this.regular = regular;
    this.negrito = negrito;
    this.logoImg = logoImg;
    this.onNovaPagina = onNovaPagina || null;
    this.page = null;
    this.y = 0;
  }
  novaPagina() {
    this.page = this.pdfDoc.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN;
    if (this.onNovaPagina) this.onNovaPagina(this.page);
    return this.page;
  }
  espaco(h) { this.y -= h; }
  garantirEspaco(h) { if (this.y - h < MARGIN + 20) this.novaPagina(); }
  cabecalho(subtitulo) {
    if (this.logoImg) {
      const escala = 32 / this.logoImg.height;
      this.page.drawImage(this.logoImg, { x: MARGIN, y: this.y - 30, width: this.logoImg.width * escala, height: 32 });
    } else {
      this.page.drawText('CEASAMINAS', { x: MARGIN, y: this.y, size: 16, font: this.negrito, color: AZUL_PAC });
    }
    if (subtitulo) {
      const larguraSub = this.negrito.widthOfTextAtSize(subtitulo, 10);
      this.page.drawText(subtitulo, { x: PAGE_W - MARGIN - larguraSub, y: this.y - 6, size: 10, font: this.negrito, color: AZUL_PAC });
    }
    this.y -= 42;
    this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: PAGE_W - MARGIN, y: this.y }, thickness: 1, color: rgb(0.75, 0.75, 0.75) });
    this.y -= 22;
  }
  titulo(texto, size = 13) {
    this.garantirEspaco(26);
    this.page.drawText(texto, { x: MARGIN, y: this.y, size, font: this.negrito, color: AZUL_PAC });
    this.y -= size + 12;
  }
  subtitulo(texto, cor) {
    this.garantirEspaco(20);
    this.page.drawText(texto, { x: MARGIN, y: this.y, size: 11.5, font: this.negrito, color: cor || rgb(0, 0, 0) });
    this.y -= 18;
  }
  campo(label, valor, cor) {
    const size = 10;
    this.garantirEspaco(15);
    this.page.drawText(label, { x: MARGIN, y: this.y, size, font: this.negrito });
    const lw = this.negrito.widthOfTextAtSize(label + ' ', size);
    this.page.drawText(String(valor ?? '—'), { x: MARGIN + lw, y: this.y, size, font: this.regular, color: cor || rgb(0, 0, 0) });
    this.y -= 15;
  }
  // Vários campos numa linha só (Orçado | Consumido | Saldo | %) — cabe mais
  // informação por natureza sem gastar 4 linhas cada.
  camposLinha(campos) {
    const size = 9.5;
    this.garantirEspaco(15);
    let x = MARGIN;
    campos.forEach(({ label, valor, cor }) => {
      this.page.drawText(label, { x, y: this.y, size, font: this.negrito });
      x += this.negrito.widthOfTextAtSize(label, size) + 3;
      this.page.drawText(String(valor), { x, y: this.y, size, font: this.regular, color: cor || rgb(0, 0, 0) });
      x += this.regular.widthOfTextAtSize(String(valor), size) + 18;
    });
    this.y -= 16;
  }
  paragrafo(texto, size = 10.5, cor) {
    const linhas = wrapText(texto, this.regular, size, CONTENT_W);
    linhas.forEach(l => {
      this.garantirEspaco(size + 4);
      this.page.drawText(l, { x: MARGIN, y: this.y, size, font: this.regular, color: cor || rgb(0, 0, 0) });
      this.y -= size + 4;
    });
    this.y -= 6;
  }
  linha() {
    this.garantirEspaco(14);
    this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: PAGE_W - MARGIN, y: this.y }, thickness: 0.75, color: rgb(0.82, 0.82, 0.82) });
    this.y -= 14;
  }
}

// Tabela simples (cabeçalho em negrito + linhas), reaproveitada por natureza
// (Setor/Nº PAC/Descrição/Valor).
function desenharTabela(w, negrito, regular, subtitulo, cols, linhas) {
  function cabecalhoTabela() {
    w.garantirEspaco(20);
    let x = MARGIN;
    cols.forEach(c => { w.page.drawText(c.label, { x, y: w.y, size: 9, font: negrito, color: c.cor || rgb(0.3, 0.3, 0.3) }); x += c.w; });
    w.y -= 14;
    w.linha();
  }
  cabecalhoTabela();
  linhas.forEach(linha => {
    if (w.y - 16 < MARGIN + 20) { w.novaPagina(); w.cabecalho(subtitulo); cabecalhoTabela(); }
    let x = MARGIN;
    cols.forEach((c, i) => {
      const texto = truncar(String(linha.valores[i]), regular, 8.5, c.w - 4);
      w.page.drawText(texto, { x, y: w.y, size: 8.5, font: regular, color: c.cor || rgb(0, 0, 0) });
      x += c.w;
    });
    w.y -= 15;
  });
}

function numerarPaginas(pdfDoc, regular) {
  const paginas = pdfDoc.getPages();
  paginas.forEach((p, i) => {
    const texto = `${i + 1} / ${paginas.length}`;
    const tw = regular.widthOfTextAtSize(texto, 8.5);
    p.drawText(texto, { x: PAGE_W - MARGIN - tw, y: MARGIN - 28, size: 8.5, font: regular, color: rgb(0.6, 0.6, 0.6) });
  });
}

function dataHojeBr() {
  const h = new Date();
  return `${String(h.getDate()).padStart(2, '0')}/${String(h.getMonth() + 1).padStart(2, '0')}/${h.getFullYear()}`;
}
// Formata um datetime já gravado no banco (formato 'YYYY-MM-DD HH:MM:SS',
// sem timezone — mesmo padrão datetime('now') do SQLite) — diferente de
// dataHojeBr(), que é sempre "agora".
function dataHojeBrDe(dataStr) {
  if (!dataStr) return '—';
  const [data] = String(dataStr).split(' ');
  const [ano, mes, dia] = data.split('-');
  return `${dia}/${mes}/${ano}`;
}
function fmtMoeda(v) {
  return 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function codigoDfd(dfd) {
  return `DFD-${String(dfd.id).padStart(3, '0')}-${dfd.ano_base}`;
}

async function carregarLogo(pdfDoc) {
  try {
    const bytes = fs.readFileSync(path.join(__dirname, 'public', 'img', 'Logo Ceasa TI_transp.png'));
    return await pdfDoc.embedPng(bytes);
  } catch { return null; }
}

const TITULOS_TIPO = {
  tu_mlp: 'Orçamento — TU e MLP',
  rdc: 'Orçamento — RDC',
  combinado: 'Orçamento — TU+MLP e RDC',
};

// dados: { dfd: {id, titulo, ano_base}, orcamento_nome, naturezas: [{natureza,
// valor_orcado, valor_usado (TU+MLP), valor_rdc, saldo, itens: [{setor_nome,
// numero_pac, codigo_pac, descricao, valor_tu_mlp, valor_rdc}]}] } — vem de
// montarRelatorioOrcamentoDfd() em routes/pac.js (mesma função monta os
// dados pra tela E pro PDF).
//
// tipo (pedido do Alex, 2026-09-30 — só TU+MLP entra no cálculo comparado ao
// Orçado, RDC é rateio de outra natureza de despesa e fica só informativo):
// 'tu_mlp' (padrão de análise) mostra Orçado/Consumido/Saldo/% normalmente e
// acrescenta o total de RDC como informação à parte no cabeçalho de cada
// conta; 'rdc' mostra só o total RDC, sem teto/saldo/%; 'combinado' junta os
// dois num relatório só, com as duas colunas de valor lado a lado na tabela
// de itens.
async function gerarPdfOrcamentoDfd(dados, nomeGerador, tipo = 'combinado') {
  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const negrito = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const logoImg = await carregarLogo(pdfDoc);
  const w = new Escritor(pdfDoc, regular, negrito, logoImg);
  const subtituloPagina = `${TITULOS_TIPO[tipo]} — ${codigoDfd(dados.dfd)}`;

  w.novaPagina();
  w.cabecalho(subtituloPagina);
  w.titulo(`Relatório de ${TITULOS_TIPO[tipo]} — ${codigoDfd(dados.dfd)} — ${dados.dfd.titulo}`);
  w.paragrafo(`Orçamento: ${dados.orcamento_nome || '—'}`, 10);
  w.paragrafo(`Gerado em ${dataHojeBr()} por ${nomeGerador}.`, 9);
  w.espaco(4);

  const totalOrcado = dados.naturezas.reduce((s, n) => s + (Number(n.valor_orcado) || 0), 0);
  const totalUsado = dados.naturezas.reduce((s, n) => s + (Number(n.valor_usado) || 0), 0);
  const totalRdc = dados.naturezas.reduce((s, n) => s + (Number(n.valor_rdc) || 0), 0);
  const saldoGeral = totalOrcado - totalUsado;
  w.linha();
  if (tipo === 'rdc') {
    w.camposLinha([{ label: 'Total RDC:', valor: fmtMoeda(totalRdc) }]);
  } else {
    w.camposLinha([
      { label: 'Total Orçado:', valor: fmtMoeda(totalOrcado) },
      { label: 'Total Consumido:', valor: fmtMoeda(totalUsado) },
      { label: 'Saldo Geral:', valor: fmtMoeda(saldoGeral), cor: saldoGeral >= 0 ? VERDE_OK : VERMELHO_ESTOUROU },
      { label: 'Total RDC:', valor: fmtMoeda(totalRdc), cor: VERMELHO_ESTOUROU },
    ]);
  }
  w.espaco(10);

  const COLS_TU_MLP = [
    { label: 'Setor', w: 90 }, { label: 'Nº PAC', w: 55 }, { label: 'Descrição', w: 290 }, { label: 'Valor', w: 79 },
  ];
  const COLS_RDC = COLS_TU_MLP;
  // Coluna RDC sempre em vermelho no relatório combinado — nos 2 relatórios
  // que não são "só RDC", RDC é informação à parte e precisa chamar atenção
  // (pedido do Alex, 2026-09-30).
  const COLS_COMBINADO = [
    { label: 'Setor', w: 70 }, { label: 'Nº PAC', w: 45 }, { label: 'Descrição', w: 200 },
    { label: 'TU+MLP', w: 78 }, { label: 'RDC', w: 78, cor: VERMELHO_ESTOUROU },
  ];

  dados.naturezas.forEach(n => {
    w.garantirEspaco(60);
    const estourou = n.saldo < 0;
    const pct = n.valor_orcado > 0 ? (n.valor_usado / n.valor_orcado) * 100 : (n.valor_usado > 0 ? Infinity : 0);
    w.subtitulo(n.natureza, tipo !== 'rdc' && estourou ? VERMELHO_ESTOUROU : undefined);

    if (tipo === 'rdc') {
      w.camposLinha([{ label: 'RDC:', valor: fmtMoeda(n.valor_rdc) }]);
      const itensRdc = n.itens.filter(i => i.valor_rdc > 0);
      if (itensRdc.length) {
        const linhas = itensRdc.map(i => ({
          valores: [i.setor_nome, i.numero_pac ?? '—', i.descricao || '—', fmtMoeda(i.valor_rdc)],
        }));
        desenharTabela(w, negrito, regular, `${subtituloPagina} (continuação)`, COLS_RDC, linhas);
      } else {
        w.paragrafo('Nenhum item com rateio RDC nesta natureza.', 9, rgb(0.5, 0.5, 0.5));
      }
    } else {
      // 'tu_mlp' e 'combinado' comparam Usado x Orçado do mesmo jeito — RDC
      // entra só como informação à parte, sempre depois do % usado (pedido
      // literal do Alex).
      w.camposLinha([
        { label: 'Orçado:', valor: fmtMoeda(n.valor_orcado) },
        { label: 'Consumido:', valor: fmtMoeda(n.valor_usado) },
        { label: 'Saldo:', valor: fmtMoeda(n.saldo), cor: estourou ? VERMELHO_ESTOUROU : VERDE_OK },
        { label: '% usado:', valor: pct === Infinity ? '—' : `${pct.toFixed(1)}%` },
        { label: 'RDC:', valor: fmtMoeda(n.valor_rdc), cor: VERMELHO_ESTOUROU },
      ]);
      if (n.itens.length) {
        const linhas = tipo === 'combinado'
          ? n.itens.map(i => ({ valores: [i.setor_nome, i.numero_pac ?? '—', i.descricao || '—', fmtMoeda(i.valor_tu_mlp), fmtMoeda(i.valor_rdc)] }))
          : n.itens.map(i => ({ valores: [i.setor_nome, i.numero_pac ?? '—', i.descricao || '—', fmtMoeda(i.valor_tu_mlp)] }));
        desenharTabela(w, negrito, regular, `${subtituloPagina} (continuação)`, tipo === 'combinado' ? COLS_COMBINADO : COLS_TU_MLP, linhas);
      } else {
        w.paragrafo('Nenhum item lançado com esta natureza neste DFD.', 9, rgb(0.5, 0.5, 0.5));
      }
    }
    w.linha();
  });

  w.page.drawText('PAC — Departamento de Planejamento (DEPLA)', { x: MARGIN, y: MARGIN - 28, size: 8.5, font: regular, color: rgb(0.6, 0.6, 0.6) });
  numerarPaginas(pdfDoc, regular);
  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

// ── PAC: PDF do relatório de lançamentos ────────────────────────────────────
// Pedido do Odiston via PDF, 2026-10-20: "inclusão de um relatório em PDF
// após os lançamentos, para posterior acompanhamento". dados vem de
// montarRelatorioLancamentosDfd() em routes/pac.js — { dfd, setores: [{nome,
// itens: [{codigo_pac, numero_pac, objeto, quantidade, unidade_medida,
// valor_estimado, status, criado_por_nome}]}], total_itens }. 1 seção por
// setor (mesmo padrão de "1 seção por Natureza" do relatório de Orçamento
// acima), coluna "Status" só aparece quando o item veio de sub-gestor
// (status != null) — item de gestor comum não tem o que mostrar ali.
const COLS_LANCAMENTOS = [
  { label: 'Nº PAC', w: 48 }, { label: 'Objeto', w: 215 }, { label: 'Qtd', w: 42 },
  { label: 'Unid.', w: 55 }, { label: 'Valor Est.', w: 75 }, { label: 'Lançado por', w: 90 },
];

async function gerarPdfLancamentosDfd(dados, nomeGerador) {
  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const negrito = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const logoImg = await carregarLogo(pdfDoc);
  const w = new Escritor(pdfDoc, regular, negrito, logoImg);
  const subtituloPagina = `Lançamentos — ${codigoDfd(dados.dfd)}`;

  w.novaPagina();
  w.cabecalho(subtituloPagina);
  w.titulo(`Relatório de Lançamentos — ${codigoDfd(dados.dfd)} — ${dados.dfd.titulo}`);
  w.paragrafo(`Gerado em ${dataHojeBr()} por ${nomeGerador}.`, 9);
  w.linha();
  w.camposLinha([
    { label: 'Total de itens:', valor: dados.total_itens },
    { label: 'Setores:', valor: dados.setores.length },
  ]);
  w.espaco(10);

  if (!dados.setores.length) {
    w.paragrafo('Nenhum item lançado neste DFD ainda.', 10, rgb(0.5, 0.5, 0.5));
  }

  dados.setores.forEach(s => {
    w.garantirEspaco(50);
    const totalSetor = s.itens.reduce((acc, i) => acc + (Number(i.valor_estimado) || 0), 0);
    w.subtitulo(`${s.nome} — ${s.itens.length} item(ns) — ${fmtMoeda(totalSetor)}`);
    const linhas = s.itens.map(i => ({
      valores: [
        i.numero_pac ?? '—', i.objeto || '—', i.quantidade ?? '—', i.unidade_medida || '—',
        fmtMoeda(i.valor_estimado), i.status ? `${i.criado_por_nome} (${i.status})` : i.criado_por_nome,
      ],
    }));
    desenharTabela(w, negrito, regular, `${subtituloPagina} (continuação)`, COLS_LANCAMENTOS, linhas);
    w.linha();
  });

  w.page.drawText('PAC — Departamento de Planejamento (DEPLA)', { x: MARGIN, y: MARGIN - 28, size: 8.5, font: regular, color: rgb(0.6, 0.6, 0.6) });
  numerarPaginas(pdfDoc, regular);
  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

// ── PAC: PDF do Plano Anual de Contratações (documento final do PAC) ───────
// Pedido do Alex, 2026-12-24: nova aba "Plano Anual de Contratação" abaixo de
// Consolidação, com um PDF "fidedigno" a um modelo de referência real que ele
// recebeu (37 páginas — capa, página de título, sumário com hiperlink,
// Apresentação/Objetivo/Metodologia, Perspectiva Orçamentária, Alinhamento a
// Projetos Estratégicos, Disposições Finais, e um Anexo em PAISAGEM com
// Resumo + Detalhamento item a item). dados vem de montarDadosPlanoAnual()
// em routes/pac.js — mesma função monta os dados pra tela E pro PDF.
//
// 2026-12-24, 2ª rodada (v4.75.0): o Alex testou a v4.74.0 e pediu fidelidade
// de verdade ao desenho original — o documento de referência tem 37 páginas,
// a nossa tinha 18. O que mudou aqui:
//   - Capa + página de título + divisor "ANEXO I", usando as FOTOS REAIS do
//     documento de referência (extraídas do próprio PDF dele com pdfimages,
//     ver assets/plano-anual/ — são institucionais e fixas, não vêm do PAC).
//   - Sumário com hiperlink de verdade (anotação /Link + /Dest, não só
//     texto) — ver criarIndiceSumario()/inserirSumario() abaixo.
//   - O Anexo (Resumo + Detalhamento) foi feito em PAISAGEM nessa rodada,
//     igual ao documento de referência — era por isso que a coluna
//     "Natureza" cortava texto na v4.74.0.
//   - Tabelas desenhadas de verdade (grade com bordas + fundo verde no
//     cabeçalho/total), texto QUEBRA em várias linhas em vez de truncar com
//     "…" — ver desenharTabelaGrade() (substitui o desenharTabela() simples
//     usado nos outros 2 relatórios deste arquivo, que não tem grade).
//   - 2 gráficos de rosca (indicadores) na Perspectiva Orçamentária — o
//     documento de referência não tinha, foi pedido do Alex ("vamos tentar
//     ir um pouco além"). Mesmo padrão visual do donut de detin-pdf.js
//     (duplicado aqui de propósito, ver nota no topo do arquivo).
//
// 2026-12-26, 3ª rodada: o Alex revisou de novo e pediu pra ABANDONAR a
// paisagem no Anexo — nenhuma coluna de fato precisava da largura extra, era
// só má distribuição de largura (ver FRACOES_DETALHAMENTO). O documento
// inteiro agora flui num Escritor só, em retrato, do início ao fim —
// Resumo/Detalhamento ganharam entrada própria no Sumário (com página real),
// e a numeração de página deixou de reiniciar do 1 depois do divisor
// "ANEXO I" (era 2 numerações separadas antes, uma pro corpo e outra local
// do Anexo). Também: "Unidade" no Detalhamento passou a mostrar só a cidade
// (ver cidadeUnidade() em routes/pac.js), e capa/logo da capa agora aceitam
// upload (ver imagensCustom em carregarAssetsPlanoAnual() — default
// continua sendo a foto/cata-vento extraídos do documento de referência).
//
// plano.status ('esboco'|'fechado') é quem decide o selo da capa — não
// dfd.status: o Plano pode ficar em esboço por um tempo mesmo depois do DFD
// fechado (fechar o Plano é ação separada, de uso único, só liberada nesse
// ponto). Os números (resumo/detalhamento) já chegam prontos (ao vivo ou
// snapshot congelado, dependendo do status) — este arquivo só desenha.

const VERDE_CEASA = rgb(0x1B / 255, 0x73 / 255, 0x3C / 255);
const AMARELO_CEASA = rgb(0xF5 / 255, 0xB8 / 255, 0x00 / 255);
const PRETO_CEASA = rgb(0x23 / 255, 0x1F / 255, 0x20 / 255);
const VERDE_HEADER_TABELA = rgb(0xD9 / 255, 0xEA / 255, 0xD3 / 255);
const VERDE_TOTAL_TABELA = rgb(0x93 / 255, 0xC4 / 255, 0x7D / 255);
const CINZA_HEADER_TABELA = rgb(0.90, 0.90, 0.90);
const CINZA_BORDA_TABELA = rgb(0.55, 0.55, 0.55);
const PALETA_DONUT = [VERDE_CEASA, AMARELO_CEASA, AZUL_PAC, VERMELHO_ESTOUROU, rgb(0.55, 0.35, 0.75)];
const MESES_PT_LONGO = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
function mesAnoLongoBr() {
  const h = new Date();
  return `${MESES_PT_LONGO[h.getMonth()]} de ${h.getFullYear()}`;
}

// imagensCustom ({capa, logo}, caminhos absolutos em disco ou null) — upload
// feito pela tela (pedido do Alex, 2026-12-26: "deixa uma [opção] pra
// importar a imagem que fara parte e o logo do Ceasa Minas, Default pode
// deixar a que esta"). Título/mapa não têm opção de troca — são conteúdo
// fixo do documento (marca d'água da pág. de título/divisor e a figura do
// Mapa Estratégico), só a capa e o logo são personalizáveis.
async function embedImagemArquivo(pdfDoc, caminho) {
  const bytes = fs.readFileSync(caminho);
  return /\.png$/i.test(caminho) ? pdfDoc.embedPng(bytes) : pdfDoc.embedJpg(bytes);
}
async function carregarAssetsPlanoAnual(pdfDoc, imagensCustom = {}) {
  const dir = path.join(__dirname, 'assets', 'plano-anual');
  let capa = null, titulo = null, mapa = null, logo = null;
  try {
    capa = imagensCustom.capa
      ? await embedImagemArquivo(pdfDoc, imagensCustom.capa)
      : await pdfDoc.embedJpg(fs.readFileSync(path.join(dir, 'capa-000.jpg')));
  } catch { capa = null; }
  try { titulo = await pdfDoc.embedJpg(fs.readFileSync(path.join(dir, 'titulo-000.jpg'))); } catch { titulo = null; }
  try { mapa = await pdfDoc.embedPng(fs.readFileSync(path.join(dir, 'mapa-000.png'))); } catch { mapa = null; }
  if (imagensCustom.logo) {
    try { logo = await embedImagemArquivo(pdfDoc, imagensCustom.logo); } catch { logo = null; }
  }
  return { capa, titulo, mapa, logo }; // assets ausentes/corrompidos não podem derrubar a geração do PDF
}

// drawSvgPath do pdf-lib interpreta o path em convenção SVG (Y cresce pra
// BAIXO) — diferente do resto deste arquivo, que usa a convenção normal de
// página do pdf-lib (Y cresce pra cima, origem no canto inferior esquerdo).
// Pra poder desenhar polígonos usando as MESMAS coordenadas de página de
// sempre, aplicamos translate (0, altura da página) e escrevemos
// "altura - y" em cada ponto — assim quem chama nunca precisa pensar em eixo
// invertido.
function desenharPoligono(page, alturaPagina, pontos, cor) {
  const d = pontos.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(2)},${(alturaPagina - y).toFixed(2)}`).join(' ') + ' Z';
  page.drawSvgPath(d, { x: 0, y: alturaPagina, color: cor });
}

// Faixa diagonal de triângulos (zigue-zague) — aproximação geométrica do
// efeito "verde/amarelo/preto" da capa do documento de referência (não é um
// traçado vetorial exato, já que não temos o arquivo-fonte do design).
function desenharFaixaTriangulos(page, yBase, altura, cores) {
  const n = cores.length;
  const largura = PAGE_W / n;
  cores.forEach((cor, i) => {
    const x0 = i * largura, x1 = x0 + largura;
    const pontos = (i % 2 === 0)
      ? [[x0, yBase], [x1, yBase], [x0, yBase + altura]]
      : [[x0, yBase], [x1, yBase], [x1, yBase + altura]];
    desenharPoligono(page, PAGE_H, pontos, cor);
  });
}

// Ícone "cata-vento" (losango verde/amarelo) — mesmo espírito do ícone da
// marca CEASAMINAS; não temos o vetor original pra embutir, então é
// recriado com 4 triângulos.
function desenharLogoCeasaminas(page, cx, cy, raio) {
  const p = (ax, ay, bx, by) => desenharPoligono(page, PAGE_H, [[cx, cy], [ax, ay], [bx, by]], undefined);
  desenharPoligono(page, PAGE_H, [[cx, cy], [cx, cy + raio], [cx - raio * 0.55, cy + raio * 0.55]], VERDE_CEASA);
  desenharPoligono(page, PAGE_H, [[cx, cy], [cx + raio, cy], [cx + raio * 0.55, cy + raio * 0.55]], AMARELO_CEASA);
  desenharPoligono(page, PAGE_H, [[cx, cy], [cx, cy - raio], [cx + raio * 0.55, cy - raio * 0.55]], VERDE_CEASA);
  desenharPoligono(page, PAGE_H, [[cx, cy], [cx - raio, cy], [cx - raio * 0.55, cy - raio * 0.55]], AMARELO_CEASA);
}

// ── Página 1: Capa ───────────────────────────────────────────────────────
function desenharCapaPlanoAnual(pdfDoc, regular, negrito, assets) {
  const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
  if (assets.capa) {
    const esc = Math.max(PAGE_W / assets.capa.width, PAGE_H / assets.capa.height);
    const w = assets.capa.width * esc, h = assets.capa.height * esc;
    page.drawImage(assets.capa, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h });
  }
  const yDivisao = PAGE_H * 0.56;
  page.drawRectangle({ x: 0, y: yDivisao, width: PAGE_W, height: PAGE_H - yDivisao, color: rgb(1, 1, 1) });
  desenharFaixaTriangulos(page, yDivisao - 34, 68, [VERDE_CEASA, AMARELO_CEASA, PRETO_CEASA, VERDE_CEASA, AMARELO_CEASA]);
  page.drawRectangle({ x: 24, y: PAGE_H - 36, width: 34, height: 18, color: AMARELO_CEASA });

  if (assets.logo) {
    // Logo personalizado (upload) — object-contain numa caixa de ~220x70pt,
    // sem recriar o cata-vento/wordmark vetorial (aquele é só o padrão).
    const caixaW = 220, caixaH = 70;
    const escLogo = Math.min(caixaW / assets.logo.width, caixaH / assets.logo.height);
    const wL = assets.logo.width * escLogo, hL = assets.logo.height * escLogo;
    page.drawImage(assets.logo, { x: (PAGE_W - wL) / 2, y: PAGE_H * 0.80 - hL / 2, width: wL, height: hL });
  } else {
    desenharLogoCeasaminas(page, PAGE_W / 2, PAGE_H * 0.80, 34);
    const nomeVerde = 'CEASA', nomeAmarelo = 'MINAS', sizeNome = 34;
    const wVerde = negrito.widthOfTextAtSize(nomeVerde, sizeNome), wAmarelo = negrito.widthOfTextAtSize(nomeAmarelo, sizeNome);
    const xNome = (PAGE_W - wVerde - wAmarelo) / 2;
    page.drawText(nomeVerde, { x: xNome, y: PAGE_H * 0.80 - 58, size: sizeNome, font: negrito, color: VERDE_CEASA });
    page.drawText(nomeAmarelo, { x: xNome + wVerde, y: PAGE_H * 0.80 - 58, size: sizeNome, font: negrito, color: AMARELO_CEASA });
    const subt = 'CENTRAIS DE ABASTECIMENTO DE MINAS GERAIS';
    const wSubt = regular.widthOfTextAtSize(subt, 9.5);
    page.drawText(subt, { x: (PAGE_W - wSubt) / 2, y: PAGE_H * 0.80 - 76, size: 9.5, font: regular, color: rgb(0.35, 0.35, 0.35) });
  }
  return page;
}

// ── Página 2: Título (com marca d'água) ─────────────────────────────────
function desenharTituloPlanoAnual(pdfDoc, regular, negrito, assets, ano) {
  const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
  if (assets.titulo) {
    const esc = Math.max(PAGE_W / assets.titulo.width, PAGE_H / assets.titulo.height);
    const w = assets.titulo.width * esc, h = assets.titulo.height * esc;
    page.drawImage(assets.titulo, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h, opacity: 0.16 });
  }
  const linha1 = 'Plano Anual de', linha2 = `Contratações ${ano}`;
  const size = 34;
  [linha1, linha2].forEach((linha, i) => {
    const w = negrito.widthOfTextAtSize(linha, size);
    const x = (PAGE_W - w) / 2, y = PAGE_H * 0.46 - i * (size + 10);
    page.drawText(linha, { x: x + 1, y: y - 1, size, font: negrito, color: rgb(0.78, 0.78, 0.78) }); // sombra sutil
    page.drawText(linha, { x, y, size, font: negrito, color: rgb(0.15, 0.15, 0.15) });
  });
  return page;
}

// ── Divisor "ANEXO I" ────────────────────────────────────────────────────
function desenharDivisorAnexoPlanoAnual(pdfDoc, regular, negrito, assets) {
  const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
  if (assets.titulo) {
    const esc = Math.max(PAGE_W / assets.titulo.width, PAGE_H / assets.titulo.height);
    const w = assets.titulo.width * esc, h = assets.titulo.height * esc;
    page.drawImage(assets.titulo, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h, opacity: 0.16 });
  }
  page.drawText('7. ANEXOS', { x: MARGIN, y: PAGE_H - 70, size: 11, font: negrito, color: rgb(0.75, 0.75, 0.75) });
  const texto = 'ANEXO I', size = 56;
  const w = negrito.widthOfTextAtSize(texto, size);
  const x = (PAGE_W - w) / 2, y = PAGE_H * 0.56;
  page.drawText(texto, { x: x + 2, y: y - 3, size, font: negrito, color: rgb(0.80, 0.80, 0.80) }); // sombra
  page.drawText(texto, { x, y, size, font: negrito, color: VERDE_CEASA });
  return page;
}

// ── Tabela com grade real (bordas + fundo por linha, texto que QUEBRA em
// várias linhas em vez de truncar) — é a que dá o acabamento "desenhado" do
// documento de referência. ctx precisa de: .page, .y (gravável),
// .novaPagina(), .garantirEspaco(h), .regular, .negrito — é o Escritor
// normal (retrato), o mesmo usado pro resto do documento inteiro (nenhuma
// seção muda de orientação — ver nota no topo sobre a 3ª rodada do Alex).
function desenharTabelaGrade(ctx, marginX, contentW, cols, linhas, opcoes = {}) {
  const size = opcoes.size || 9;
  const alturaMin = size + 7;
  const corHeaderBg = opcoes.corHeader || VERDE_HEADER_TABELA;
  function linhasColuna(valor, col, fonte) { return wrapText(String(valor ?? '—'), fonte, size, col.w - 8); }
  function bordasLinha(yTopo, altura) {
    let x = marginX;
    cols.forEach(c => { ctx.page.drawLine({ start: { x, y: yTopo }, end: { x, y: yTopo - altura }, thickness: 0.5, color: CINZA_BORDA_TABELA }); x += c.w; });
    ctx.page.drawLine({ start: { x, y: yTopo }, end: { x, y: yTopo - altura }, thickness: 0.5, color: CINZA_BORDA_TABELA });
    ctx.page.drawLine({ start: { x: marginX, y: yTopo - altura }, end: { x: marginX + contentW, y: yTopo - altura }, thickness: 0.5, color: CINZA_BORDA_TABELA });
  }
  function desenharCabecalho() {
    // Cabeçalhos longos (ex.: "Natureza Orçamentária / Financeira", "Grau de
    // prioridade") precisam quebrar linha igual às células do corpo — sem
    // isso o texto vaza pra cima da coluna vizinha (bug visto na 1ª geração
    // de teste da v4.75.0: cabeçalhos sobrepostos e ilegíveis no Anexo).
    const labelLinhas = cols.map(c => wrapText(c.label, ctx.negrito, size, c.w - 8));
    const nLinhasHeader = Math.max(1, ...labelLinhas.map(l => l.length));
    const alturaHeader = Math.max(alturaMin, nLinhasHeader * (size + 2.5) + 5);
    ctx.garantirEspaco(alturaHeader + 4);
    const yTopo = ctx.y;
    ctx.page.drawRectangle({ x: marginX, y: yTopo - alturaHeader, width: contentW, height: alturaHeader, color: corHeaderBg });
    let x = marginX;
    cols.forEach((c, i) => {
      let ty = yTopo - size - 3;
      labelLinhas[i].forEach(l => {
        ctx.page.drawText(l, { x: x + 4, y: ty, size, font: ctx.negrito, color: rgb(0, 0, 0) });
        ty -= size + 2.5;
      });
      x += c.w;
    });
    ctx.page.drawLine({ start: { x: marginX, y: yTopo }, end: { x: marginX + contentW, y: yTopo }, thickness: 0.6, color: CINZA_BORDA_TABELA });
    bordasLinha(yTopo, alturaHeader);
    ctx.y = yTopo - alturaHeader;
  }
  desenharCabecalho();
  linhas.forEach(linha => {
    const fonte = linha.bold ? ctx.negrito : ctx.regular;
    const colLinhas = cols.map((c, i) => linhasColuna(linha.valores[i], c, fonte));
    const nLinhas = Math.max(1, ...colLinhas.map(l => l.length));
    const alturaLinha = Math.max(alturaMin, nLinhas * (size + 2.5) + 5);
    const paginaAntes = ctx.page;
    ctx.garantirEspaco(alturaLinha);
    if (ctx.page !== paginaAntes) desenharCabecalho();
    const yTopo = ctx.y;
    if (linha.bg) ctx.page.drawRectangle({ x: marginX, y: yTopo - alturaLinha, width: contentW, height: alturaLinha, color: linha.bg });
    let x = marginX;
    cols.forEach((c, i) => {
      let ty = yTopo - size - 3;
      colLinhas[i].forEach(l => {
        const indent = (i === 0 && linha.indent) ? 10 : 0;
        const tx = c.align === 'right' ? (x + c.w - 4 - fonte.widthOfTextAtSize(l, size)) : (x + 4 + indent);
        ctx.page.drawText(l, { x: tx, y: ty, size, font: fonte, color: rgb(0, 0, 0) });
        ty -= size + 2.5;
      });
      x += c.w;
    });
    bordasLinha(yTopo, alturaLinha);
    ctx.y = yTopo - alturaLinha;
  });
}

// ── Sumário com hiperlink real (anotação /Link + /Dest — clique pula pra
// página de verdade, não é só texto). Só dá pra desenhar depois que TODAS as
// páginas-alvo já existem (sabemos o número final delas), por isso o Sumário
// é a ÚLTIMA página a ganhar conteúdo, embora termine inserida na posição 3
// do documento (pdfDoc.insertPage não muda a identidade/ref das páginas que
// já existem, só a posição delas — por isso capturar page.ref ANTES de
// inserir continua válido).
function inserirSumario(pdfDoc, regular, negrito, entradas, geradoEm) {
  const pagina = pdfDoc.insertPage(2, [PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;
  pagina.drawText('SUMÁRIO', { x: MARGIN, y, size: 15, font: negrito, color: AZUL_PAC });
  y -= 34;
  entradas.forEach(({ label, pagina: paginaAlvo }) => {
    const numero = pdfDoc.getPages().indexOf(paginaAlvo) + 1;
    const size = 10.5;
    const wLabel = negrito.widthOfTextAtSize(label, size);
    const wNumero = regular.widthOfTextAtSize(String(numero), size);
    pagina.drawText(label, { x: MARGIN, y, size, font: negrito, color: AZUL_PAC });
    const xPontos0 = MARGIN + wLabel + 4, xPontos1 = PAGE_W - MARGIN - wNumero - 4;
    if (xPontos1 > xPontos0) {
      const pontos = '.'.repeat(Math.max(0, Math.floor((xPontos1 - xPontos0) / regular.widthOfTextAtSize('.', size))));
      pagina.drawText(pontos, { x: xPontos0, y, size, font: regular, color: rgb(0.6, 0.6, 0.6) });
    }
    pagina.drawText(String(numero), { x: PAGE_W - MARGIN - wNumero, y, size, font: regular, color: rgb(0, 0, 0) });

    const alturaLinha = 16;
    const annotDict = pdfDoc.context.obj({
      Type: 'Annot', Subtype: 'Link',
      Rect: [MARGIN, y - 3, PAGE_W - MARGIN, y + size + 1],
      Border: [0, 0, 0],
      Dest: [paginaAlvo.ref, 'XYZ', null, null, null],
    });
    const annotRef = pdfDoc.context.register(annotDict);
    const existentes = pagina.node.Annots();
    pagina.node.set(PDFName.of('Annots'), pdfDoc.context.obj([...(existentes ? existentes.asArray() : []), annotRef]));

    y -= 36;
  });
  const dataTxt = geradoEm;
  const wData = regular.widthOfTextAtSize(dataTxt, 9);
  pagina.drawText(dataTxt, { x: (PAGE_W - wData) / 2, y: MARGIN - 28, size: 9, font: regular, color: rgb(0.5, 0.5, 0.5) });
  return pagina;
}

// ── Gráfico de rosca + legenda (indicador — não existe no documento de
// referência, foi pedido do Alex: "vamos tentar ir um pouco além e trazer
// indicadores"). svgArcoPizza/desenharDonutPdf duplicados de detin-pdf.js de
// propósito (ver nota no topo do arquivo — cada módulo tem o próprio .js).
function svgArcoPizzaPlano(raio, fracInicio, fracFim) {
  const ang0 = (-90 + 360 * fracInicio) * Math.PI / 180, ang1 = (-90 + 360 * fracFim) * Math.PI / 180;
  const x0 = raio * Math.cos(ang0), y0 = raio * Math.sin(ang0);
  const x1 = raio * Math.cos(ang1), y1 = raio * Math.sin(ang1);
  const largeArc = (fracFim - fracInicio) > 0.5 ? 1 : 0;
  return `M 0,0 L ${x0.toFixed(2)},${y0.toFixed(2)} A ${raio},${raio} 0 ${largeArc} 1 ${x1.toFixed(2)},${y1.toFixed(2)} Z`;
}
function desenharDonutPlano(page, cx, cy, raioExt, raioInt, itens, valorFn, corFn) {
  const total = itens.reduce((s, it) => s + valorFn(it), 0) || 1;
  let acumulado = 0;
  itens.forEach((it, i) => {
    const frac = valorFn(it) / total;
    if (frac <= 0) return;
    const cor = corFn(it, i);
    if (frac >= 0.999) page.drawCircle({ x: cx, y: cy, size: raioExt, color: cor });
    else page.drawSvgPath(svgArcoPizzaPlano(raioExt, acumulado, acumulado + frac), { x: cx, y: cy, color: cor });
    acumulado += frac;
  });
  page.drawCircle({ x: cx, y: cy, size: raioInt, color: rgb(1, 1, 1) });
}
function desenharDonutComLegenda(w, titulo, itens, labelFn, valorFn) {
  w.garantirEspaco(118);
  w.subtitulo(titulo);
  const yTopo = w.y, cx = MARGIN + 52, cy = yTopo - 54, raioExt = 44, raioInt = 23;
  const total = itens.reduce((s, it) => s + valorFn(it), 0) || 1;
  desenharDonutPlano(w.page, cx, cy, raioExt, raioInt, itens, valorFn, (it, i) => PALETA_DONUT[i % PALETA_DONUT.length]);
  let ly = yTopo - 14;
  itens.forEach((it, i) => {
    const valor = valorFn(it), pct = (valor / total) * 100;
    w.page.drawRectangle({ x: MARGIN + 120, y: ly - 8, width: 9, height: 9, color: PALETA_DONUT[i % PALETA_DONUT.length] });
    w.page.drawText(`${labelFn(it)} — ${fmtMoeda(valor)} (${pct.toFixed(1)}%)`, { x: MARGIN + 134, y: ly - 7, size: 9, font: w.regular });
    ly -= 16;
  });
  w.y = yTopo - 118;
}

// ── Colunas das tabelas (larguras em fração do espaço útil disponível —
// calculadas na hora, já que o Anexo usa uma página mais larga, em
// paisagem, que o corpo do documento) ───────────────────────────────────
function colsTipoValorPct(contentW, labelTipo = 'Tipo') {
  return [
    { label: labelTipo, w: contentW * 0.52 },
    { label: 'Valor Estimado', w: contentW * 0.30, align: 'right' },
    { label: '%', w: contentW * 0.18, align: 'right' },
  ];
}
function colsNaturezaQtdValorPct(contentW) {
  return [
    { label: 'Natureza', w: contentW * 0.42 },
    { label: 'Qtd. Itens', w: contentW * 0.15, align: 'right' },
    { label: 'Valor', w: contentW * 0.28, align: 'right' },
    { label: '%', w: contentW * 0.15, align: 'right' },
  ];
}
function colsAlinhamento(contentW) {
  return [
    { label: 'Objeto', w: contentW * 0.27 },
    { label: 'Tipo', w: contentW * 0.14 },
    { label: 'Valor Estimado', w: contentW * 0.16, align: 'right' },
    { label: 'Perspectiva', w: contentW * 0.20 },
    { label: 'Alinhamento Estratégico', w: contentW * 0.23 },
  ];
}
// Larguras recalibradas pra RETRATO (pedido do Alex, 2026-12-26: nenhuma
// coluna precisa de paisagem, o Anexo inteiro ficava largo à toa — era só má
// distribuição). "Área Requisitante" ganhou mais espaço (vazava em 3 linhas
// antes, nomes reais de setor vão até 23 car. — "Gerência Gov. Valadares");
// "Unidade" agora só mostra a cidade (ver cidadeUnidade() em routes/pac.js,
// no máx. 21 car. — "Governador Valadares"), então precisa de bem menos do
// que quando carregava "CeasaMinas - Unidade X" por inteiro; "Descrição"
// perdeu um pouco (sobrava espaço vazio) em favor de "Natureza" (nomes reais
// chegam a 40 car., estava quebrando em 2 linhas desproporcional às vizinhas).
const FRACOES_DETALHAMENTO = [0.05, 0.135, 0.12, 0.145, 0.14, 0.085, 0.045, 0.12, 0.085, 0.075];
const LABELS_DETALHAMENTO = [
  'Nº', 'Área Requisitante', 'Unidade', 'Natureza Orçamentária / Financeira', 'Descrição sucinta do objeto',
  'Unidade de medida', 'Qtd.', 'Estimativa preliminar do valor (Anual)', 'Grau de prioridade', 'Data desejada',
];
function colsDetalhamento(contentW) {
  return LABELS_DETALHAMENTO.map((label, i) => ({ label, w: FRACOES_DETALHAMENTO[i] * contentW, align: (i === 6 || i === 7) ? 'right' : undefined }));
}
// Ordem fixa de exibição (Investimento → Materiais → Serviços), igual ao
// documento de referência — nunca por valor, senão a ordem pularia de ano
// pra ano conforme o que pesa mais naquele PAC.
const ORDEM_LABEL_TIPO_PLANO = ['Investimento', 'Materiais', 'Serviços'];
function ordenarPorTipoPlano(porTipo) {
  return porTipo.slice().sort((a, b) => ORDEM_LABEL_TIPO_PLANO.indexOf(a.label) - ORDEM_LABEL_TIPO_PLANO.indexOf(b.label));
}
function linhasTipoComTotal(porTipo, totalValor) {
  const linhas = ordenarPorTipoPlano(porTipo).map(t => ({ valores: [t.label, fmtMoeda(t.valor), `${t.pct.toFixed(2)}%`] }));
  linhas.push({ valores: ['Total Geral', fmtMoeda(totalValor), '100,00%'], bold: true, bg: VERDE_TOTAL_TABELA });
  return linhas;
}
function itemParaLinhaDetalhamento(i) {
  return {
    valores: [i.numero, i.setor, i.unidade, i.natureza, i.objeto, i.unidade_medida, i.quantidade, fmtMoeda(i.valor), i.prioridade, i.data_desejada_fmt],
  };
}

async function gerarPdfPlanoAnual(dados, nomeGerador) {
  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const negrito = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const assets = await carregarAssetsPlanoAnual(pdfDoc, dados.imagensCustom);
  const { plano, resumo, detalhamento, alinhamentos, dfd } = dados;
  const ano = dfd.ano_base;
  const geradoEmTxt = mesAnoLongoBr();
  const sumario = []; // { label, pagina } — preenchido ao longo do corpo, desenhado só no fim

  desenharCapaPlanoAnual(pdfDoc, regular, negrito, assets);
  desenharTituloPlanoAnual(pdfDoc, regular, negrito, assets, ano);

  // Corpo: SEM o cabeçalho com logo dos outros 2 relatórios deste arquivo —
  // o documento de referência não tem header repetido, só título + rodapé
  // com data/página. paginasCorpo junta TODA página criada (inclusive pela
  // paginação automática do garantirEspaco interno) pra numerar no fim.
  const paginasCorpo = [];
  const w = new Escritor(pdfDoc, regular, negrito, null, p => paginasCorpo.push(p));
  w.novaPagina();
  w.titulo(`Plano Anual de Contratações de ${ano}`);
  if (plano.status === 'fechado') {
    w.paragrafo(`Plano Final — fechado em ${dataHojeBrDe(plano.fechado_em)} por ${plano.fechado_por_nome}.`, 10.5, VERDE_OK);
  } else {
    w.paragrafo('ESBOÇO — documento ainda não fechado. Números e texto podem mudar.', 11, VERMELHO_ESTOUROU);
  }
  w.paragrafo(`Gerado em ${dataHojeBr()} por ${nomeGerador}.`, 9, rgb(0.5, 0.5, 0.5));
  w.espaco(4);

  w.titulo('1. APRESENTAÇÃO');
  sumario.push({ label: '1. APRESENTAÇÃO', pagina: w.page });
  plano.texto_apresentacao.split('\n\n').forEach(p => w.paragrafo(p));

  w.titulo('2. OBJETIVO');
  sumario.push({ label: '2. OBJETIVO', pagina: w.page });
  plano.texto_objetivo.split('\n\n').forEach(p => w.paragrafo(p));

  w.titulo('3. METODOLOGIA');
  sumario.push({ label: '3. METODOLOGIA', pagina: w.page });
  plano.texto_metodologia.split('\n\n').forEach(p => w.paragrafo(p));

  w.titulo(`4. PERSPECTIVA ORÇAMENTÁRIA DO PAC-${ano}`);
  sumario.push({ label: `4. PERSPECTIVA ORÇAMENTÁRIA DO PAC-${ano}`, pagina: w.page });
  w.paragrafo(`De acordo com os valores apurados, o PAC-${ano} está estimado em ${fmtMoeda(resumo.total_valor)}, para ${resumo.total_itens} demanda(s).`);

  w.subtitulo('Tabela 1 — Tipo de Contratação');
  desenharTabelaGrade(w, MARGIN, CONTENT_W, colsTipoValorPct(CONTENT_W, 'Tipo de Contratação'), linhasTipoComTotal(resumo.por_tipo, resumo.total_valor));
  w.espaco(10);
  if (resumo.por_tipo.length) {
    desenharDonutComLegenda(w, 'Indicador — distribuição por tipo', ordenarPorTipoPlano(resumo.por_tipo), t => t.label, t => t.valor);
  }
  w.linha();

  w.subtitulo('Tabela 2 — Novas Contratações');
  w.camposLinha([
    { label: 'Itens:', valor: `${resumo.novas.total_itens} (${resumo.novas.pct_do_geral.toFixed(1)}% do total)` },
    { label: 'Valor:', valor: fmtMoeda(resumo.novas.total_valor) },
  ]);
  if (resumo.novas.total_itens) {
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsTipoValorPct(CONTENT_W), linhasTipoComTotal(resumo.novas.por_tipo, resumo.novas.total_valor));
  } else {
    w.paragrafo('Nenhuma nova contratação nesta edição do Plano.', 9, rgb(0.5, 0.5, 0.5));
  }
  w.linha();

  w.subtitulo('Tabela 3 — Manutenção de Contrato (Aditivos)');
  w.camposLinha([
    { label: 'Itens:', valor: `${resumo.manutencao.total_itens} (${resumo.manutencao.pct_do_geral.toFixed(1)}% do total)` },
    { label: 'Valor:', valor: fmtMoeda(resumo.manutencao.total_valor) },
  ]);
  if (resumo.manutencao.total_itens) {
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsTipoValorPct(CONTENT_W), linhasTipoComTotal(resumo.manutencao.por_tipo, resumo.manutencao.total_valor));
  } else {
    w.paragrafo('Nenhuma manutenção de contrato (aditivo) nesta edição do Plano.', 9, rgb(0.5, 0.5, 0.5));
  }
  w.linha();

  w.subtitulo('Tabela 4 — Representatividade do Investimento');
  if (resumo.representatividade_investimento.length) {
    const linhasRepr = resumo.representatividade_investimento.map(r => ({ valores: [r.natureza, r.total_itens, fmtMoeda(r.valor), `${r.pct.toFixed(2)}%`] }));
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsNaturezaQtdValorPct(CONTENT_W), linhasRepr);
    w.espaco(10);
    desenharDonutComLegenda(w, 'Indicador — representatividade do investimento', resumo.representatividade_investimento,
      r => r.natureza.replace(/^Investimento - /, ''), r => r.valor);
  } else {
    w.paragrafo('Nenhum item de Investimento.', 9, rgb(0.5, 0.5, 0.5));
  }
  w.linha();

  w.titulo('5. ALINHAMENTO AOS PROJETOS ESTRATÉGICOS');
  sumario.push({ label: '5. ALINHAMENTO AOS PROJETOS ESTRATÉGICOS', pagina: w.page });
  if (assets.mapa) {
    w.garantirEspaco(180);
    const escMapa = Math.min(CONTENT_W / assets.mapa.width, 170 / assets.mapa.height);
    const wM = assets.mapa.width * escMapa, hM = assets.mapa.height * escMapa;
    w.page.drawImage(assets.mapa, { x: MARGIN + (CONTENT_W - wM) / 2, y: w.y - hM, width: wM, height: hM });
    w.y -= hM + 8;
    w.paragrafo('Figura 1: Mapa Estratégico CeasaMinas', 8.5, rgb(0.4, 0.4, 0.4));
  }
  if (alinhamentos.length) {
    const linhasAlinh = alinhamentos.map(a => ({ valores: [a.objeto, a.tipo_contratacao, fmtMoeda(a.valor_estimado), a.perspectiva || '—', a.alinhamento || '—'] }));
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsAlinhamento(CONTENT_W), linhasAlinh, { corHeader: AZUL_PAC, size: 8.5 });
  } else {
    w.paragrafo('Nenhuma contratação destacada para esta edição do Plano.', 10, rgb(0.5, 0.5, 0.5));
  }

  w.titulo('6. DISPOSIÇÕES FINAIS');
  sumario.push({ label: '6. DISPOSIÇÕES FINAIS', pagina: w.page });
  plano.texto_disposicoes_finais.split('\n\n').forEach(p => w.paragrafo(p));

  // ── Anexo I — Resumo + Detalhamento ──────────────────────────────────────
  // 2026-12-26, 3ª rodada: o Alex revisou e pediu pra abandonar a paisagem —
  // nenhuma coluna da tabela realmente precisava da largura extra, era má
  // distribuição (ver FRACOES_DETALHAMENTO acima). Documento inteiro passa a
  // fluir num Escritor só, em retrato, do início ao fim — o que também
  // resolve de quebra os 2 outros problemas que ele apontou: a numeração de
  // página não reinicia mais do 1 depois do divisor (continua o mesmo
  // rodapé contínuo do corpo), e "Resumo"/"Detalhamento" agora entram no
  // Sumário com página de verdade, igual qualquer outra seção.
  const paginaDivisor = desenharDivisorAnexoPlanoAnual(pdfDoc, regular, negrito, assets);
  sumario.push({ label: '7. ANEXOS', pagina: paginaDivisor });
  w.novaPagina();

  w.garantirEspaco(30);
  w.page.drawText('RESUMO DO PLANO', { x: (PAGE_W - negrito.widthOfTextAtSize('RESUMO DO PLANO', 14)) / 2, y: w.y, size: 14, font: negrito, color: AZUL_PAC });
  sumario.push({ label: 'RESUMO DO PLANO', pagina: w.page });
  w.y -= 24;

  const LABEL_RESUMO_TIPO = { Investimento: '1. Investimento', Materiais: '2. Custeio - Materiais', Serviços: '3. Custeio - Serviços' };
  const linhasResumo = [];
  ordenarPorTipoPlano(resumo.por_tipo).forEach(t => {
    linhasResumo.push({ valores: [LABEL_RESUMO_TIPO[t.label] || t.label, fmtMoeda(t.valor), `${t.pct.toFixed(2)}%`], bold: true, bg: VERDE_HEADER_TABELA });
    if (t.label === 'Investimento') {
      resumo.representatividade_investimento.forEach(r => {
        linhasResumo.push({ valores: [r.natureza.replace(/^Investimento - /, ''), fmtMoeda(r.valor), `${r.pct.toFixed(2)}%`], indent: true });
      });
    }
  });
  linhasResumo.push({ valores: ['Total Geral', fmtMoeda(resumo.total_valor), '100,00%'], bold: true, bg: VERDE_TOTAL_TABELA });
  desenharTabelaGrade(w, MARGIN, CONTENT_W,
    [{ label: 'Tipo de Item', w: CONTENT_W * 0.52 }, { label: 'Estimativa preliminar do valor (Anual)', w: CONTENT_W * 0.30, align: 'right' }, { label: '% (Total)', w: CONTENT_W * 0.18, align: 'right' }],
    linhasResumo, { size: 9.5 });
  w.y -= 22;

  const tituloDetalhamento = 'DETALHAMENTO DO PLANO ANUAL DE CONTRATAÇÕES';
  w.garantirEspaco(30);
  w.page.drawText(tituloDetalhamento, { x: (PAGE_W - negrito.widthOfTextAtSize(tituloDetalhamento, 14)) / 2, y: w.y, size: 14, font: negrito, color: AZUL_PAC });
  sumario.push({ label: tituloDetalhamento, pagina: w.page });
  w.y -= 26;

  const colsDet = colsDetalhamento(CONTENT_W);
  if (detalhamento.imobilizado.length) {
    w.garantirEspaco(18);
    w.page.drawText('1 - Ativo Imobilizado - Investimento', { x: MARGIN, y: w.y, size: 11, font: negrito });
    w.y -= 18;
    detalhamento.imobilizado.forEach((grupo, i) => {
      w.garantirEspaco(16);
      w.page.drawText(`1.1.${i + 1} - ${grupo.natureza.replace(/^Investimento - /, '')}`, { x: MARGIN, y: w.y, size: 10, font: negrito });
      w.y -= 16;
      desenharTabelaGrade(w, MARGIN, CONTENT_W, colsDet, grupo.itens.map(itemParaLinhaDetalhamento), { size: 8, corHeader: CINZA_HEADER_TABELA });
      w.y -= 10;
    });
  }
  if (detalhamento.material.length) {
    w.garantirEspaco(18);
    w.page.drawText('2 - Material', { x: MARGIN, y: w.y, size: 11, font: negrito });
    w.y -= 18;
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsDet, detalhamento.material.map(itemParaLinhaDetalhamento), { size: 8, corHeader: CINZA_HEADER_TABELA });
    w.y -= 10;
  }
  if (detalhamento.servico.length) {
    w.garantirEspaco(18);
    w.page.drawText('3 - Serviço', { x: MARGIN, y: w.y, size: 11, font: negrito });
    w.y -= 18;
    desenharTabelaGrade(w, MARGIN, CONTENT_W, colsDet, detalhamento.servico.map(itemParaLinhaDetalhamento), { size: 8, corHeader: CINZA_HEADER_TABELA });
  }

  // ── Sumário (inserido por último, já sabendo em qual página real cada
  // seção caiu) + rodapé do corpo (data + nº de página, só nas páginas sem
  // cabeçalho/rodapé próprio) ──────────────────────────────────────────────
  inserirSumario(pdfDoc, regular, negrito, sumario, geradoEmTxt);
  paginasCorpo.forEach(p => {
    const numero = pdfDoc.getPages().indexOf(p) + 1;
    const wData = regular.widthOfTextAtSize(geradoEmTxt, 9);
    p.drawText(geradoEmTxt, { x: (PAGE_W - wData) / 2, y: MARGIN - 28, size: 9, font: regular, color: rgb(0.5, 0.5, 0.5) });
    p.drawText(String(numero), { x: PAGE_W - MARGIN - regular.widthOfTextAtSize(String(numero), 9), y: MARGIN - 28, size: 9, font: regular, color: rgb(0.5, 0.5, 0.5) });
  });

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

module.exports = { gerarPdfOrcamentoDfd, gerarPdfLancamentosDfd, gerarPdfPlanoAnual };
