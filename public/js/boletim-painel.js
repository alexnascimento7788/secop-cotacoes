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

  const abertas = d.falhas_recentes.filter(f => !f.resolvido).length;
  const perdidas = d.execucoes_hoje.filter(e => e.status === 'perdida').length;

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
    <div class="metric-card ${abertas ? 'metric-parado' : 'metric-concluido'}">
      <div class="metric-card-top"><span class="metric-icon">${abertas ? '⚠️' : '✅'}</span><span class="metric-label">Mercados com falha</span></div>
      <div class="metric-value ${abertas ? 'metric-val-parado' : 'metric-val-concluido'}">${abertas}</div>
      <div class="metric-hint">${d.carga_inicial_em_andamento ? 'carga inicial em andamento' : 'de ' + d.mercados.length + ' monitorados'}</div>
    </div>
    <div class="metric-card ${perdidas ? 'metric-parado' : 'metric-concluido'}">
      <div class="metric-card-top"><span class="metric-icon">${perdidas ? '🚨' : '🕐'}</span><span class="metric-label">Cargas automáticas hoje</span></div>
      <div class="metric-value ${perdidas ? 'metric-val-parado' : 'metric-val-concluido'}">${perdidas ? perdidas + ' perdida' + (perdidas > 1 ? 's' : '') : 'em dia'}</div>
      <div class="metric-hint">${d.execucoes_hoje.length} horário(s) agendado(s)</div>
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

  document.getElementById('bo-falhas-grid').innerHTML = d.falhas_recentes.length
    ? d.falhas_recentes.map(f => `
        <div class="bo-falha-card ${f.resolvido ? 'resolvida' : 'aberta'}">
          <div class="bo-falha-top">
            <span class="bo-falha-cidade">${f.cidade}</span>
            <span class="badge ${f.resolvido ? 'badge-concluido' : 'badge-parado'}">${f.resolvido ? 'Resolvida' : f.qtd_falhas + (f.qtd_falhas === 1 ? ' falha' : ' falhas')}</span>
          </div>
          <div class="bo-falha-erro" title="${(f.ultimo_erro || '').replace(/"/g, '&quot;')}">${f.ultimo_erro || '—'}</div>
          <div class="bo-falha-periodo">${f.qtd_falhas === 1 ? fmtDataHora(f.primeira_falha) : fmtDataHora(f.primeira_falha) + ' → ' + fmtDataHora(f.ultima_falha)}</div>
        </div>
      `).join('')
    : `<div class="text-muted">Nenhuma falha recente.</div>`;
}

document.addEventListener('DOMContentLoaded', carregarPainel);
