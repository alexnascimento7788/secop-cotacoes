// Boletim de Preços — Dados.

function toast(msg, tipo) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'show' + (tipo ? ' ' + tipo : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 3200);
}

function fmtMoeda(v) {
  return v == null ? '—' : 'R$ ' + Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function preencherMercados() {
  let mercados = [];
  try { mercados = await (await fetch('/api/boletim/mercados')).json(); } catch {}
  const sel = document.getElementById('bo-dados-mercado');
  mercados.forEach(m => sel.insertAdjacentHTML('beforeend', `<option value="${m.codigo}">${m.cidade}</option>`));
}

async function carregarDados() {
  const mercado_codigo = document.getElementById('bo-dados-mercado').value;
  const data = document.getElementById('bo-dados-data').value;
  const produto = document.getElementById('bo-dados-produto').value.trim();
  const qs = new URLSearchParams();
  if (mercado_codigo) qs.set('mercado_codigo', mercado_codigo);
  if (data) qs.set('data', data);
  if (produto) qs.set('produto', produto);

  let linhas;
  try { linhas = await (await fetch('/api/boletim/dados?' + qs)).json(); } catch { toast('Erro ao carregar.', 'erro'); return; }

  document.getElementById('bo-dados-tbody').innerHTML = linhas.length
    ? linhas.map(l => `<tr>
        <td>${l.mercado_nome_api || l.mercado_codigo}</td>
        <td>${l.data_boletim}</td>
        <td>${l.produto}</td>
        <td>${l.embalagem || '—'}</td>
        <td>${fmtMoeda(l.preco_min)}</td>
        <td>${fmtMoeda(l.preco_comum)}</td>
        <td>${fmtMoeda(l.preco_max)}</td>
      </tr>`).join('')
    : `<tr><td colspan="7" class="text-muted">Nenhum registro encontrado.</td></tr>`;
}

document.addEventListener('DOMContentLoaded', () => { preencherMercados(); carregarDados(); });
