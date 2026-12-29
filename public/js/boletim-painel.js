// Boletim de Preços — Painel (saúde da API externa).

function toast(msg, tipo) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'show' + (tipo ? ' ' + tipo : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 3200);
}

function fmtDataHora(iso) {
  if (!iso) return '—';
  // criado_em vem em UTC (datetime('now') do SQLite) — converte pra hora local.
  const d = new Date(iso.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return iso;
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function statusMercado(ultimaIso) {
  if (!ultimaIso) return { dot: 'bo-status-nunca', label: 'Nunca sincronizado' };
  const horas = (Date.now() - new Date(ultimaIso.replace(' ', 'T') + 'Z').getTime()) / 36e5;
  if (horas > 24) return { dot: 'bo-status-atraso', label: 'Atrasado' };
  return { dot: 'bo-status-ok', label: 'Em dia' };
}

async function carregarPainel() {
  let d;
  try { d = await (await fetch('/api/boletim/painel')).json(); } catch { toast('Erro ao carregar o painel.', 'erro'); return; }

  document.getElementById('bo-cards').innerHTML = `
    <div class="metric-card metric-cotacao">
      <div class="metric-card-top"><span class="metric-icon">🌎</span><span class="metric-label">Mercados</span></div>
      <div class="metric-value metric-val-cotacao">${d.mercados.length}</div>
      <div class="metric-hint">monitorados pela API</div>
    </div>
    <div class="metric-card metric-concluido">
      <div class="metric-card-top"><span class="metric-icon">🤝</span><span class="metric-label">Parceiros ativos</span></div>
      <div class="metric-value metric-val-concluido">${d.parceiros_ativos}</div>
      <div class="metric-hint">com chave válida</div>
    </div>
    <div class="metric-card metric-aprovacao">
      <div class="metric-card-top"><span class="metric-icon">📡</span><span class="metric-label">Requisições hoje</span></div>
      <div class="metric-value metric-val-aprovacao">${d.requisicoes_hoje}</div>
      <div class="metric-hint">na API externa</div>
    </div>
    <div class="metric-card ${d.falhas_recentes.length ? 'metric-parado' : 'metric-concluido'}">
      <div class="metric-card-top"><span class="metric-icon">${d.falhas_recentes.length ? '⚠️' : '✅'}</span><span class="metric-label">Falhas recentes</span></div>
      <div class="metric-value ${d.falhas_recentes.length ? 'metric-val-parado' : 'metric-val-concluido'}">${d.falhas_recentes.length}</div>
      <div class="metric-hint">${d.carga_inicial_em_andamento ? 'carga inicial em andamento' : 'últimas 10 tentativas'}</div>
    </div>
  `;

  document.getElementById('bo-mercados-tbody').innerHTML = d.mercados.map(m => {
    const s = statusMercado(m.ultima_sincronizacao);
    return `<tr>
      <td>${m.cidade}</td>
      <td>${fmtDataHora(m.ultima_sincronizacao)}</td>
      <td><span class="bo-status-dot ${s.dot}"></span>${s.label}</td>
    </tr>`;
  }).join('');

  document.getElementById('bo-falhas-tbody').innerHTML = d.falhas_recentes.length
    ? d.falhas_recentes.map(f => `<tr>
        <td>${f.cidade}</td>
        <td>${f.data_boletim}</td>
        <td>${f.tipo}</td>
        <td class="text-red">${f.erro || '—'}</td>
        <td>${fmtDataHora(f.criado_em)}</td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="text-muted">Nenhuma falha recente.</td></tr>`;
}

document.addEventListener('DOMContentLoaded', carregarPainel);
