// Boletim de Preços — Sincronização.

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
  const d = new Date(iso.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return iso;
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

const BADGE_STATUS = { ok: 'badge-concluido', sem_movimento: 'badge-cancelado', erro: 'badge-parado' };

let _mercados = [];

async function carregarSincronizacao() {
  let d;
  try { d = await (await fetch('/api/boletim/sincronizacao')).json(); } catch { toast('Erro ao carregar.', 'erro'); return; }
  _mercados = d.mercados;

  const selMercado = document.getElementById('bo-reproc-mercado');
  if (!selMercado.dataset.preenchido) {
    selMercado.innerHTML = _mercados.map(m => `<option value="${m.codigo}">${m.cidade}</option>`).join('');
    selMercado.dataset.preenchido = '1';
  }

  document.getElementById('bo-horarios').value = d.horarios;
  document.getElementById('bo-consumo-dias').value = d.consumo_log_dias;

  const ROTULO_EXEC = { ok: 'Rodou', falhou: 'Falhou', perdida: 'Não rodou', pendente: 'Ainda não chegou' };
  const ICONE_EXEC = { ok: '✅', falhou: '⚠️', perdida: '🚨', pendente: '🕐' };
  document.getElementById('bo-execucoes-hoje').innerHTML = d.execucoes_hoje.map(e => `
    <span class="bo-exec-pill bo-exec-${e.status}" title="${ROTULO_EXEC[e.status]}${e.executado_em ? ' às ' + e.executado_em : ''}">
      ${ICONE_EXEC[e.status]} <span class="bo-exec-hora">${e.horario}</span> ${ROTULO_EXEC[e.status]}
    </span>
  `).join('');

  const btnCarga = document.getElementById('bo-btn-carga-inicial');
  btnCarga.disabled = d.carga_inicial_em_andamento;
  document.getElementById('bo-carga-aviso').textContent = d.carga_inicial_em_andamento ? 'Carga inicial em andamento…' : '';

  const progressoPorMercado = Object.fromEntries(d.progresso_carga_inicial.map(p => [p.mercado_codigo, p]));
  document.getElementById('bo-progresso-tbody').innerHTML = _mercados.map(m => {
    const p = progressoPorMercado[m.codigo];
    if (!p) return `<tr><td>${m.cidade}</td><td colspan="2" class="text-muted">Ainda não iniciada</td><td>—</td></tr>`;
    const inicio = new Date(p.data_inicio), fim = new Date(p.data_fim);
    const atual = p.ultima_data_processada ? new Date(p.ultima_data_processada) : inicio;
    const totalDias = Math.max(1, Math.round((fim - inicio) / 86400000));
    const feitos = Math.max(0, Math.round((atual - inicio) / 86400000));
    const pct = p.concluido ? 100 : Math.min(100, Math.round((feitos / totalDias) * 100));
    return `<tr>
      <td>${m.cidade}</td>
      <td>${p.data_inicio} a ${p.data_fim}</td>
      <td><div class="bo-progresso-barra"><div class="bo-progresso-fill" style="width:${pct}%;"></div></div></td>
      <td>${p.concluido ? '<span class="badge badge-concluido">Concluída</span>' : `${pct}%`}</td>
    </tr>`;
  }).join('');

  document.getElementById('bo-log-tbody').innerHTML = d.log.length
    ? d.log.map(l => `<tr>
        <td>${l.cidade}</td>
        <td>${l.data_boletim}</td>
        <td>${l.tipo}</td>
        <td><span class="badge ${BADGE_STATUS[l.status] || ''}">${l.status}</span></td>
        <td>${l.linhas_lidas}</td>
        <td>${l.linhas_gravadas}</td>
        <td class="text-red">${l.erro || '—'}</td>
        <td>${fmtDataHora(l.criado_em)}</td>
      </tr>`).join('')
    : `<tr><td colspan="8" class="text-muted">Nenhuma execução registrada ainda.</td></tr>`;
}

async function dispararCarga() {
  const r = await fetch('/api/boletim/sincronizacao/carga-inicial', { method: 'POST' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return toast(d.error || 'Falha ao disparar a carga inicial.', 'erro');
  toast('Carga inicial disparada — acompanhe o progresso abaixo.', 'sucesso');
  carregarSincronizacao();
}

async function reprocessar() {
  const mercado_codigo = parseInt(document.getElementById('bo-reproc-mercado').value, 10);
  const data_inicio = document.getElementById('bo-reproc-inicio').value;
  const data_fim = document.getElementById('bo-reproc-fim').value;
  if (!data_inicio || !data_fim) return toast('Informe o período.', 'erro');
  const r = await fetch('/api/boletim/sincronizacao/reprocessar', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mercado_codigo, data_inicio, data_fim }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return toast(d.error || 'Falha ao reprocessar.', 'erro');
  toast('Reprocessamento disparado em segundo plano.', 'sucesso');
}

async function salvarParametros() {
  const horarios = document.getElementById('bo-horarios').value.trim();
  const consumo_log_dias = document.getElementById('bo-consumo-dias').value;
  const r = await fetch('/api/boletim/sincronizacao/parametros', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ horarios, consumo_log_dias }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return toast(d.error || 'Falha ao salvar.', 'erro');
  toast('Parâmetros salvos.', 'sucesso');
}

document.addEventListener('DOMContentLoaded', () => {
  carregarSincronizacao();
  setInterval(carregarSincronizacao, 15000); // acompanha a carga inicial/reprocessamento em andamento
});
