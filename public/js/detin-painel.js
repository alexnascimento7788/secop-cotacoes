// DETIN — Painel executivo (donuts animados + linha do tempo + KPIs + fila de ação).

function toast(msg, tipo) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'show' + (tipo ? ' ' + tipo : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 3200);
}

function fmtMoeda(v) {
  return (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Farol de urgência por dias restantes — usado na fila de ação e no
// contador "crítico" das métricas (5 níveis, granularidade fina pra ação).
function farolInfo(dias) {
  if (dias == null) return { cor: '#9ca3af', label: 'Normal' };
  if (dias <= 10) return { cor: '#c0392b', label: 'Crítico' };
  if (dias <= 15) return { cor: '#d97706', label: 'Urgente' };
  if (dias <= 30) return { cor: '#eab308', label: 'Atenção' };
  if (dias <= 60) return { cor: '#16a34a', label: 'Monitorar' };
  return { cor: '#9ca3af', label: 'Normal' };
}

// Farol da linha do tempo — 3 níveis só (pedido do Alex): vencido = vermelho,
// até 90 dias = amarelo, resto = verde. Mês sem nenhum vencimento usa azul
// (não cinza) pra marcar visualmente "sem pendência" em vez de "sem dado".
function farolTimeline(dias) {
  if (dias == null) return { cor: '#2563eb', label: 'Sem vencimento' };
  if (dias < 0) return { cor: '#c0392b', label: 'Vencido' };
  if (dias <= 90) return { cor: '#eab308', label: 'Atenção' };
  return { cor: '#16a34a', label: 'Normal' };
}

// Paleta cíclica pra segmentar donuts/gráficos por fornecedor — sem
// biblioteca, cores fixas o bastante pra distinguir visualmente até ~10
// fornecedores (mais que isso, repete, mas não é o caso real do DETIN hoje).
const PALETA_FORNECEDOR = ['#1A3F6B', '#2A5A94', '#5B8FC7', '#8FB3DA', '#C97A00', '#E08E00', '#1A6B35', '#2E8B47', '#9333ea', '#c0392b'];

const MESES_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

/* ── Animação: contador (count-up) e utilitário de donut ────────────────── */

// Anima um número de 0 até `valorFinal`, chamando `formatar(valorAtual)` a
// cada frame — usado nos KPIs grandes (valor mensal/anual, ativos, críticos)
// pra dar o "gráfico animado" pedido sem precisar de biblioteca de charts.
function animarNumero(el, valorFinal, formatar, duracao = 850) {
  if (!el) return;
  const inicio = performance.now();
  function passo(agora) {
    const decorrido = agora - inicio;
    let p = Math.min(decorrido / duracao, 1);
    p = 1 - Math.pow(1 - p, 3); // ease-out cúbico
    el.textContent = formatar(valorFinal * p);
    if (p < 1) requestAnimationFrame(passo);
  }
  requestAnimationFrame(passo);
}

// Monta os <circle> de um donut multi-segmento (SVG stroke-dasharray),
// devolvendo o HTML dos segmentos e a soma total. Cada <circle> nasce com
// dasharray "0 circunferência" e só ganha o valor final 1 frame depois
// (raf duplo) — é a transição CSS de stroke-dasharray que faz o "desenho"
// animar ao abrir a página, sem depender de lib de gráfico.
function montarDonut(itens, valorFn, corFn, raio, strokeW, centro) {
  const circunferencia = 2 * Math.PI * raio;
  const total = itens.reduce((s, it) => s + valorFn(it), 0) || 1;
  let acumulado = 0;
  const segmentos = itens.map((it, i) => {
    const valor = valorFn(it);
    const frac = valor / total;
    const dash = frac * circunferencia;
    const offset = -acumulado;
    acumulado += dash;
    return { cor: corFn(it, i), dash, offset };
  });
  const html = segmentos.map(s => `
    <circle cx="${centro}" cy="${centro}" r="${raio}" fill="none" stroke="${s.cor}" stroke-width="${strokeW}"
      stroke-dasharray="0 ${circunferencia.toFixed(1)}" stroke-dashoffset="${s.offset.toFixed(1)}"
      data-dash-final="${s.dash.toFixed(1)} ${(circunferencia - s.dash).toFixed(1)}"></circle>
  `).join('');
  return { html, total };
}

// Dispara as transições CSS: define o dasharray/width final 2 frames depois
// de inserir o HTML (precisa que o navegador pinte o estado "0" primeiro,
// senão a transição não roda).
function dispararAnimacoes(container) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    container.querySelectorAll('circle[data-dash-final]').forEach(c => {
      c.setAttribute('stroke-dasharray', c.dataset.dashFinal);
    });
    container.querySelectorAll('[data-width-final]').forEach(b => {
      b.style.width = b.dataset.widthFinal;
    });
    container.classList.add('in');
  }));
}

let _painelData = null;

async function carregarPainel() {
  try {
    const res = await fetch('/api/detin/painel');
    if (!res.ok) throw new Error();
    _painelData = await res.json();
    renderTermometro(_painelData);
    renderTimeline(_painelData.timeline);
    renderMetricas(_painelData);
    renderFilaAcao(_painelData.alertas);
  } catch {
    toast('Erro ao carregar o painel', 'error');
  }
}

// Mensal e Anual como 2 indicadores de verdade — cada um com seu próprio
// donut e legenda por fornecedor — pedido do Alex, 2026-12-28: "falamos 2
// valores e temos apenas um gráfico mostrando somente 1".
function renderDonutFornecedor(fornecedores, campo, groupId, valorId, legendaId, totalEl) {
  const raio = 56, strokeW = 17;
  const { html } = montarDonut(fornecedores, f => f[campo], (f, i) => PALETA_FORNECEDOR[i % PALETA_FORNECEDOR.length], raio, strokeW, 71);
  document.getElementById(groupId).innerHTML = html;
  animarNumero(document.getElementById(valorId), totalEl, v => `R$ ${fmtMoeda(v)}`);

  const maxFornecedor = Math.max(...fornecedores.map(f => f[campo]), 1);
  document.getElementById(legendaId).innerHTML = fornecedores.map((f, i) => {
    const cor = PALETA_FORNECEDOR[i % PALETA_FORNECEDOR.length];
    const pct = Math.max((f[campo] / maxFornecedor) * 100, 2);
    return `<div class="dt-legenda-linha">
      <span class="dt-legenda-dot" style="background:${cor};"></span>
      <span class="dt-legenda-nome" title="${f.fornecedor}">${f.fornecedor}</span>
      <span class="dt-legenda-track"><span class="dt-legenda-fill" style="background:${cor};" data-width-final="${pct}%"></span></span>
      <span class="dt-legenda-valor dt-tabular">R$ ${fmtMoeda(f[campo])}</span>
    </div>`;
  }).join('') || '<div class="text-muted" style="font-size:12px;">Sem contratos com valor cadastrado.</div>';
}

function renderTermometro(data) {
  const fornecedores = data.contratos_por_fornecedor || [];
  const card = document.getElementById('dt-termometro-card');

  renderDonutFornecedor(fornecedores, 'valor_mensal', 'dt-donut-mensal', 'dt-valor-mensal', 'dt-legenda-mensal', data.valor_mensal_total);
  renderDonutFornecedor(fornecedores, 'valor_anual', 'dt-donut-anual', 'dt-valor-anual-num', 'dt-legenda-anual', data.valor_anual_real_total);

  const badge = document.getElementById('dt-badge-pendencia');
  if (data.pendencias && data.pendencias.length) {
    badge.style.display = '';
    badge.textContent = `⚠️ ${data.pendencias.length} contrato(s) com cadastro incompleto`;
  } else {
    badge.style.display = 'none';
  }

  dispararAnimacoes(card);
}

function renderTimeline(timeline) {
  const lista = timeline || [];
  const maxValor = Math.max(...lista.map(m => m.total_valor || 0), 1);
  document.getElementById('dt-timeline').innerHTML = lista.map((m, i) => {
    const atual = i === 0 ? ' atual' : '';
    const pilulas = (m.contratos || []).map(c => {
      const f = farolTimeline(c.dias_restantes);
      return `<span class="dt-pilula" style="border-color:${f.cor};color:${f.cor};" title="${f.label} — ${c.dias_restantes} dia(s)" onclick="location.href='detin-contratos.html?id=${c.id}'">
        <span style="width:7px;height:7px;border-radius:50%;background:${f.cor};display:inline-block;"></span>
        ${c.numero_contrato || 'S/N'} — ${c.fornecedor}
      </span>`;
    }).join('');
    const vazio = !pilulas;
    // Cor do dot = farol mais urgente do mês (pior caso), ou azul (sem
    // vencimento) quando vazio — mesma leitura das pílulas, só resumida.
    const piorDias = vazio ? null : Math.min(...m.contratos.map(c => c.dias_restantes));
    const corDot = farolTimeline(piorDias).cor;
    const pctBarra = m.total_valor > 0 ? Math.max((m.total_valor / maxValor) * 100, 4) : 0;
    const valorTxt = m.total_valor > 0
      ? `<span class="dt-tl-mes-valor dt-tabular">R$ ${fmtMoeda(m.total_valor)}</span><span class="dt-tl-barra"><span class="dt-tl-barra-fill" style="background:${corDot};" data-width-final="${pctBarra}%"></span></span>`
      : '';
    return `<div class="dt-tl-mes${atual}${vazio ? ' vazio' : ''}" style="transition-delay:${Math.min(i * 35, 350)}ms;">
      <span class="dt-tl-dot" style="background:${corDot};"></span>
      <div class="dt-tl-mes-col">
        <div class="dt-tl-mes-label${vazio ? ' vazio' : ''}">${MESES_PT[m.mes - 1]}/${m.ano}</div>
        ${valorTxt}
      </div>
      <div class="dt-tl-pilulas">${pilulas || '<span class="dt-tl-vazio">Nenhum vencimento</span>'}</div>
      ${i === 0 ? '<span class="dt-tl-badge-atual">ESTE MÊS</span>' : ''}
    </div>`;
  }).join('');
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelectorAll('#dt-timeline .dt-tl-mes').forEach(el => {
      el.classList.add('in');
      const fill = el.querySelector('.dt-tl-barra-fill');
      if (fill && fill.dataset.widthFinal) fill.style.width = fill.dataset.widthFinal;
    });
  }));
}

function renderMetricas(data) {
  const criticos = (data.alertas || []).filter(a => a.dias_restantes <= 10).length;
  document.getElementById('dt-metricas').innerHTML = `
    <div class="dt-metrica-item" style="--cor-acento:#1A3F6B;">
      <div class="dt-metrica-icone" style="background:rgba(26,63,107,.14);">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#1A3F6B" stroke-width="2.3"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
      </div>
      <div>
        <div class="dt-metrica-num dt-tabular" id="dt-metrica-ativos">0</div>
        <div class="dt-metrica-label">contrato(s) ativo(s)</div>
      </div>
    </div>
    <div class="dt-metrica-item" style="--cor-acento:#1A6B35;">
      <div class="dt-metrica-icone" style="background:rgba(26,107,53,.14);">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#1A6B35" stroke-width="2.3"><path d="M12 1v22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
      </div>
      <div>
        <div class="dt-metrica-num dt-tabular" id="dt-metrica-comprometido">R$ 0,00</div>
        <div class="dt-metrica-label">comprometido por mês</div>
      </div>
    </div>
    <div class="dt-metrica-item" style="--cor-acento:${criticos > 0 ? '#c0392b' : 'var(--cinza-b)'};">
      <div class="dt-metrica-icone${criticos > 0 ? ' pulse' : ''}" style="background:${criticos > 0 ? 'rgba(192,57,43,.14)' : 'var(--surface)'};">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${criticos > 0 ? '#c0392b' : 'var(--text-muted)'}" stroke-width="2.3"><path d="M12 9v4"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 17h.01"/></svg>
      </div>
      <div>
        <div class="dt-metrica-num dt-tabular${criticos > 0 ? ' critico' : ''}" id="dt-metrica-criticos">0</div>
        <div class="dt-metrica-label">crítico(s) (≤ 10 dias)</div>
      </div>
    </div>
  `;
  animarNumero(document.getElementById('dt-metrica-ativos'), data.total_ativos, v => String(Math.round(v)));
  animarNumero(document.getElementById('dt-metrica-comprometido'), data.valor_mensal_total, v => `R$ ${fmtMoeda(v)}`);
  animarNumero(document.getElementById('dt-metrica-criticos'), criticos, v => String(Math.round(v)));

  const coresTipo = { servico_continuado: '#1A3F6B', licenca: '#C97A00', locacao: '#1A6B35', pagamento_unico: '#9333ea', aquisicao_eventual: '#0E7490' };
  const labelTipo = { servico_continuado: 'Serviço contínuo', licenca: 'Licença', locacao: 'Locação', pagamento_unico: 'Pagamento único', aquisicao_eventual: 'Aquisição eventual' };
  const porTipo = data.contratos_por_tipo || [];

  const card = document.getElementById('dt-donut-tipo-card');
  const { html } = montarDonut(porTipo, t => t.total, t => coresTipo[t.tipo] || '#888', 52, 17, 64);
  document.getElementById('dt-donut-tipo').innerHTML = html;
  const totalContratos = porTipo.reduce((s, t) => s + t.total, 0);
  animarNumero(document.getElementById('dt-donut-tipo-total'), totalContratos, v => String(Math.round(v)));
  document.getElementById('dt-legenda-tipo').innerHTML = porTipo.map(t => `
    <div class="dt-legenda-tipo-linha">
      <span class="dt-legenda-tipo-sq" style="background:${coresTipo[t.tipo] || '#888'};"></span>
      <span class="dt-legenda-tipo-nome">${labelTipo[t.tipo] || t.tipo}</span>
      <span class="dt-legenda-tipo-qtd dt-tabular">${t.total}</span>
    </div>
  `).join('') || '<div class="text-muted" style="font-size:12px;">Sem dados.</div>';
  dispararAnimacoes(card);

  const top5 = [...(data.contratos_por_fornecedor || [])].sort((a, b) => b.valor_mensal - a.valor_mensal).slice(0, 5);
  const maxTop = Math.max(...top5.map(f => f.valor_mensal), 1);
  const contBarras = document.getElementById('dt-bar-fornecedor');
  contBarras.innerHTML = top5.map((f, i) => {
    const cor = PALETA_FORNECEDOR[i % PALETA_FORNECEDOR.length];
    const pct = Math.max((f.valor_mensal / maxTop) * 100, 2);
    return `<div class="dt-mini-bar-row">
      <span class="dt-mini-bar-label" title="${f.fornecedor}">${f.fornecedor}</span>
      <span class="dt-mini-bar-track"><span class="dt-mini-bar-fill" style="background:${cor};" data-width-final="${pct}%"></span></span>
      <span class="dt-mini-bar-valor dt-tabular">R$ ${fmtMoeda(f.valor_mensal)}</span>
    </div>`;
  }).join('') || '<div class="text-muted" style="font-size:12px;">Sem dados.</div>';
  dispararAnimacoes(contBarras);
}

// rgba translúcida a partir de um hex — só pra tingir o fundo do card com a
// cor do farol (bem sutil), sem precisar de nova lib de cor.
function hexRgba(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16), g = parseInt(h.substring(2, 4), 16), b = parseInt(h.substring(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

// Agrupa a fila por farol (pedido do Alex, 2026-12-28: "pode ser melhorada")
// — em vez de uma lista plana, separa em seções por urgência com contagem,
// cada seção mais vistosa quanto mais crítica.
const GRUPOS_FILA = [
  { label: 'Crítico', max: 10 },
  { label: 'Urgente', max: 15 },
  { label: 'Atenção', max: 30 },
  { label: 'Monitorar', max: 60 },
];

function renderFilaAcao(alertas) {
  const el = document.getElementById('dt-fila-acao');
  if (!alertas || !alertas.length) {
    el.innerHTML = `<div style="display:flex;align-items:center;gap:8px;color:var(--verde,#1A6B35);font-size:13px;">✅ Nenhum contrato crítico nos próximos 60 dias.</div>`;
    return;
  }
  const raio = 16, strokeW = 5, circunferencia = 2 * Math.PI * raio;
  const cardHtml = c => {
    const f = farolInfo(c.dias_restantes);
    const txtDias = c.dias_restantes === 0 ? 'Vence hoje' : c.dias_restantes < 0 ? `Venceu há ${-c.dias_restantes}d` : `${c.dias_restantes} dia(s)`;
    const filled = Math.max(Math.min(c.dias_restantes / 60, 1), 0);
    const dash = filled * circunferencia;
    return `<div class="dt-acao-card" style="border-left-color:${f.cor};background:${hexRgba(f.cor, .05)};">
      <div class="dt-acao-ring-wrap">
        <svg width="38" height="38" viewBox="0 0 38 38">
          <circle cx="19" cy="19" r="${raio}" fill="none" stroke="var(--surface-2)" stroke-width="${strokeW}"/>
          <circle cx="19" cy="19" r="${raio}" fill="none" stroke="${f.cor}" stroke-width="${strokeW}" stroke-linecap="round"
            transform="rotate(-90 19 19)" stroke-dasharray="0 ${circunferencia.toFixed(1)}"
            data-dash-final="${dash.toFixed(1)} ${(circunferencia - dash).toFixed(1)}"></circle>
        </svg>
        <span class="dt-acao-ring-dias" style="color:${f.cor};">${c.dias_restantes ?? '—'}</span>
      </div>
      <span class="dt-acao-fornecedor" title="${c.fornecedor}">${c.fornecedor}</span>
      <span class="dt-acao-objeto" title="${c.objeto || ''}">${c.objeto || '—'}</span>
      <span class="dt-acao-dias" style="color:${f.cor};">${txtDias}</span>
      <button class="btn btn-secondary btn-sm" onclick="location.href='detin-contratos.html?id=${c.id}'">Ver contrato</button>
    </div>`;
  };

  let restante = [...alertas];
  const blocos = [];
  GRUPOS_FILA.forEach(g => {
    const doGrupo = restante.filter(c => c.dias_restantes <= g.max);
    restante = restante.filter(c => c.dias_restantes > g.max);
    if (!doGrupo.length) return;
    const cor = farolInfo(doGrupo[0].dias_restantes).cor;
    blocos.push(`
      <div class="dt-acao-grupo-titulo">
        <span class="dt-acao-grupo-dot" style="background:${cor};"></span>
        ${g.label}
        <span class="dt-acao-grupo-count">${doGrupo.length}</span>
      </div>
      ${doGrupo.map(cardHtml).join('')}
    `);
  });
  el.innerHTML = blocos.join('');

  dispararAnimacoes(el);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.querySelectorAll('.dt-acao-card').forEach((card, i) => {
      card.style.transitionDelay = `${Math.min(i * 35, 350)}ms`;
      card.classList.add('in');
    });
  }));
}

document.addEventListener('DOMContentLoaded', carregarPainel);
