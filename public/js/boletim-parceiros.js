// Boletim de Preços — Parceiros e Chaves.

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

function fmtData(iso) {
  if (!iso) return null;
  const [a, m, d] = iso.split('-');
  return `${d}/${m}/${a}`;
}

function validadeTexto(p) {
  if (!p.valido_de && !p.valido_ate) return '<span class="text-muted">sem limite</span>';
  const hoje = new Date().toISOString().slice(0, 10);
  const expirada = p.valido_ate && hoje > p.valido_ate;
  const aindaNao = p.valido_de && hoje < p.valido_de;
  const texto = p.valido_de && p.valido_ate ? `${fmtData(p.valido_de)} – ${fmtData(p.valido_ate)}`
    : p.valido_ate ? `até ${fmtData(p.valido_ate)}`
    : `a partir de ${fmtData(p.valido_de)}`;
  if (expirada) return `<span class="text-red">${texto} (expirada)</span>`;
  if (aindaNao) return `<span class="text-muted">${texto} (ainda não iniciada)</span>`;
  return texto;
}

async function carregarParceiros() {
  let lista;
  try { lista = await (await fetch('/api/boletim/parceiros')).json(); } catch { toast('Erro ao carregar.', 'erro'); return; }

  document.getElementById('bo-parceiros-tbody').innerHTML = lista.length
    ? lista.map(p => `<tr>
        <td>${p.nome}</td>
        <td><code>${p.chave_prefixo}…</code></td>
        <td>${p.ip_permitido || '<span class="text-muted">sem restrição</span>'}</td>
        <td>${p.limite_requisicoes_min}</td>
        <td>${validadeTexto(p)}</td>
        <td><span class="badge ${p.ativo ? 'badge-concluido' : 'badge-cancelado'}">${p.ativo ? 'Ativo' : 'Revogado'}</span></td>
        <td>${fmtDataHora(p.ultimo_uso)}</td>
        <td>${fmtDataHora(p.criado_em)}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-icon" title="Editar" onclick="abrirModalParceiro(${p.id})">✏️</button>
          <button class="btn btn-icon" title="${p.ativo ? 'Revogar' : 'Reativar'}" onclick="alternarAtivo(${p.id}, ${p.ativo ? 0 : 1})">${p.ativo ? '🚫' : '♻️'}</button>
          <button class="btn btn-icon" title="Excluir" onclick="excluirParceiro(${p.id}, '${p.nome.replace(/'/g, "\\'")}')">🗑️</button>
        </td>
      </tr>`).join('')
    : `<tr><td colspan="9" class="text-muted">Nenhum parceiro cadastrado ainda.</td></tr>`;
}

let _parceiros = [];

async function abrirModalParceiro(id) {
  document.getElementById('bo-modal-titulo').textContent = id ? 'Editar parceiro' : 'Novo parceiro';
  document.getElementById('bo-parceiro-id').value = id || '';
  document.getElementById('bo-parceiro-ativo-wrap').style.display = id ? 'flex' : 'none';
  if (id) {
    if (!_parceiros.length) { try { _parceiros = await (await fetch('/api/boletim/parceiros')).json(); } catch {} }
    const p = _parceiros.find(x => x.id === id);
    if (p) {
      document.getElementById('bo-parceiro-nome').value = p.nome;
      document.getElementById('bo-parceiro-ip').value = p.ip_permitido || '';
      document.getElementById('bo-parceiro-limite').value = p.limite_requisicoes_min;
      document.getElementById('bo-parceiro-valido-de').value = p.valido_de || '';
      document.getElementById('bo-parceiro-valido-ate').value = p.valido_ate || '';
      document.getElementById('bo-parceiro-ativo').checked = !!p.ativo;
    }
  } else {
    document.getElementById('bo-parceiro-nome').value = '';
    document.getElementById('bo-parceiro-ip').value = '';
    document.getElementById('bo-parceiro-limite').value = 60;
    document.getElementById('bo-parceiro-valido-de').value = '';
    document.getElementById('bo-parceiro-valido-ate').value = '';
  }
  document.getElementById('modal-parceiro').classList.add('open');
}
function fecharModalParceiro() { document.getElementById('modal-parceiro').classList.remove('open'); }

async function salvarParceiro() {
  const id = document.getElementById('bo-parceiro-id').value;
  const nome = document.getElementById('bo-parceiro-nome').value.trim();
  const ip_permitido = document.getElementById('bo-parceiro-ip').value.trim();
  const limite_requisicoes_min = document.getElementById('bo-parceiro-limite').value;
  const valido_de = document.getElementById('bo-parceiro-valido-de').value;
  const valido_ate = document.getElementById('bo-parceiro-valido-ate').value;
  if (!nome) return toast('Informe o nome do parceiro.', 'erro');
  if (valido_de && valido_ate && valido_de > valido_ate) return toast('"Válido a partir de" não pode ser depois de "Válido até".', 'erro');

  const body = { nome, ip_permitido, limite_requisicoes_min, valido_de, valido_ate };
  if (id) body.ativo = document.getElementById('bo-parceiro-ativo').checked;

  const r = await fetch(id ? `/api/boletim/parceiros/${id}` : '/api/boletim/parceiros', {
    method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return toast(d.error || 'Falha ao salvar.', 'erro');

  fecharModalParceiro();
  _parceiros = [];
  await carregarParceiros();

  if (!id && d.chave) {
    document.getElementById('bo-chave-valor').textContent = d.chave;
    document.getElementById('modal-chave').classList.add('open');
  } else {
    toast('Parceiro salvo.', 'sucesso');
  }
}

function fecharModalChave() { document.getElementById('modal-chave').classList.remove('open'); }
function copiarChave() {
  navigator.clipboard?.writeText(document.getElementById('bo-chave-valor').textContent);
  toast('Chave copiada.', 'sucesso');
}

async function alternarAtivo(id, novoAtivo) {
  const r = await fetch(`/api/boletim/parceiros/${id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ativo: novoAtivo }),
  });
  if (!r.ok) return toast('Falha ao atualizar.', 'erro');
  toast(novoAtivo ? 'Parceiro reativado.' : 'Chave revogada.', 'sucesso');
  _parceiros = [];
  carregarParceiros();
}

async function excluirParceiro(id, nome) {
  if (!confirm(`Excluir o parceiro "${nome}"? A chave dele deixa de funcionar imediatamente.`)) return;
  const r = await fetch(`/api/boletim/parceiros/${id}`, { method: 'DELETE' });
  if (!r.ok) return toast('Falha ao excluir.', 'erro');
  toast('Parceiro excluído.', 'sucesso');
  _parceiros = [];
  carregarParceiros();
}

document.addEventListener('DOMContentLoaded', carregarParceiros);
