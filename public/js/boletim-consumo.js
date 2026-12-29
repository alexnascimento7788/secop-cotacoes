// Boletim de Preços — Consumo.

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

async function carregarConsumo() {
  const de = document.getElementById('bo-cons-de').value;
  const ate = document.getElementById('bo-cons-ate').value;
  const qs = new URLSearchParams();
  if (de) qs.set('de', de);
  if (ate) qs.set('ate', ate);

  let d;
  try { d = await (await fetch('/api/boletim/consumo?' + qs)).json(); } catch { toast('Erro ao carregar.', 'erro'); return; }

  document.getElementById('bo-cons-parceiro-tbody').innerHTML = d.por_parceiro.length
    ? d.por_parceiro.map(p => `<tr><td>${p.nome || '<span class="text-muted">chave inválida/desconhecida</span>'}</td><td>${p.total}</td><td class="${p.erros ? 'text-red' : ''}">${p.erros}</td></tr>`).join('')
    : `<tr><td colspan="3" class="text-muted">Sem dados no período.</td></tr>`;

  document.getElementById('bo-cons-endpoint-tbody').innerHTML = d.por_endpoint.length
    ? d.por_endpoint.map(e => `<tr><td>${e.endpoint}</td><td>${e.total}</td></tr>`).join('')
    : `<tr><td colspan="2" class="text-muted">Sem dados no período.</td></tr>`;

  document.getElementById('bo-cons-cidade-tbody').innerHTML = d.por_cidade.length
    ? d.por_cidade.map(c => `<tr><td>${c.cidade || c.mercado_codigo}</td><td>${c.total}</td></tr>`).join('')
    : `<tr><td colspan="2" class="text-muted">Sem dados no período.</td></tr>`;

  document.getElementById('bo-cons-erros-tbody').innerHTML = d.erros.length
    ? d.erros.map(e => `<tr>
        <td>${e.nome || '<span class="text-muted">—</span>'}</td>
        <td>${e.endpoint}</td>
        <td><span class="badge badge-parado">${e.status_http}</span></td>
        <td>${e.erro || '—'}</td>
        <td>${fmtDataHora(e.criado_em)}</td>
      </tr>`).join('')
    : `<tr><td colspan="5" class="text-muted">Nenhum erro no período.</td></tr>`;
}

document.addEventListener('DOMContentLoaded', carregarConsumo);
