// ── Admin: usuários/departamentos/rotinas/perfis/módulos, backup dos 3 bancos,
// logs, e catálogos "transversais" geridos pelo admin.html ───────────────────
// Extraído de server.js na modularização por módulo — zero mudança de
// comportamento. O antigo `app.use('/api/admin', requireAdminAny)` blanket
// virou `requireAdminAny` explícito por rota (mesma decisão dos outros 3
// arquivos de rotas — ver plano em
// C:\Users\alex.nascimento\.claude\plans\linear-puzzling-rain.md). Rotas que já
// tinham `requireAdminSistema` próprio continuam só com ele (é um subconjunto
// mais restrito de requireAdminAny, então nada muda).
//
// Também vivem aqui, de propósito, 4 famílias de rotas que NÃO são gateadas
// por módulo hoje (por isso não foram para routes/secop.js ou routes/secad.js,
// apesar de darem suporte a esses módulos específicos):
//   - GET /api/config (nenhum gate — qualquer usuário autenticado lê;
//     PUT /api/admin/config é que é admin-only) e /api/tipos-contratacao*,
//     /api/tipos-extra* (GET sem gate, escrita com requireAdminSistema) —
//     catálogos do SECOP geridos pelo admin.html indepen­dente do módulo ativo
//     na sessão (comentário original explica: senão um admin no PAC tomaria
//     403 ao abrir essas abas)
//   - /api/admin/lixeira* — SECOP (soft-delete de processos)
//   - /api/admin/concessionarios-removidos*, /api/admin/cpfhub,
//     /api/admin/export|import-depop-db — SECAD
// Se você está procurando lógica do SECOP/SECAD e não achou em routes/secop.js
// ou routes/secad.js, é aqui que ela está.
//
// GET /api/usuarios/:id/foto também mora aqui (é sobre "usuários", mas não é
// admin-gated — qualquer usuário autenticado vê o avatar de qualquer outro).
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, depopDb, anexosDb, setupDb, setupDepop, setupAnexos, depopFilePath, anexosFilePath } = require('../database');
const { n, registrarLog, requireAdminAny, requireAdminSistema, getLixeiraDias, ROTINA_FLAGS_VALIDAS } = require('../middleware');
const { gerarPdfRelatorioAcessos } = require('../admin-pdf');

const router = express.Router();

// Ambiente HOMOLOG: existe só onde há o arquivo-marcador `.homolog` (gitignored).
// Gateia a aba "Atualização na base de produção" (ferramenta interna do master
// p/ acumular os comandos SQL a rodar manualmente na produção). Em produção o
// arquivo não existe → a aba nunca aparece, mesmo que o código chegue lá pelo git.
const IS_HOMOLOG = fs.existsSync(path.join(__dirname, '..', '.homolog'));
const MIGRACOES_FILE = path.join(__dirname, '..', 'migracoes-homolog.json');

// ── Backup automático antes de importar um banco (retenção de 5 por tipo) ─────
// Pedido do Alex 2026-09-16: poder reverter uma importação errada sem precisar
// ter feito export manual antes. Guarda uma cópia do arquivo ATUAL sempre que
// for importar OU restaurar um dos 3 bancos (secop/depop/anexos) — apaga o
// mais antigo quando já tem 5. Nome do arquivo carrega tipo+timestamp, então
// dá pra listar/filtrar por tipo sem precisar de subpasta nem de banco próprio.
const BACKUPS_DIR = path.join(__dirname, '..', 'data', 'backups');
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
const NOME_BACKUP_RE = /^(secop|depop|anexos)_\d{8}_\d{6}\.db$/;

function timestampArquivo() {
  const d = new Date();
  const p2 = v => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

function backupBanco(tipo, arquivoAtual) {
  if (!fs.existsSync(arquivoAtual)) return;
  fs.copyFileSync(arquivoAtual, path.join(BACKUPS_DIR, `${tipo}_${timestampArquivo()}.db`));
  const existentes = fs.readdirSync(BACKUPS_DIR)
    .filter(f => f.startsWith(`${tipo}_`) && NOME_BACKUP_RE.test(f))
    .sort(); // timestamp no nome já ordena cronologicamente
  while (existentes.length > 5) fs.unlinkSync(path.join(BACKUPS_DIR, existentes.shift()));
}

// ── Lixeira (Configurações → Lixeira, restrito por requireAdminAny) ───────────

router.get('/api/admin/lixeira', requireAdminAny, (req, res) => {
  const rows = db.prepare(`
    SELECT p.id, p.numero_processo, p.objeto, p.excluido_em, u.username AS criado_por_username,
      CAST(julianday(excluido_em, '+' || ? || ' days') - julianday('now') AS INTEGER) AS dias_restantes
    FROM processos p
    LEFT JOIN users u ON u.id = p.criado_por_id
    WHERE p.excluido_em IS NOT NULL
    ORDER BY p.excluido_em DESC
  `).all(getLixeiraDias());
  res.json(rows);
});

router.post('/api/admin/lixeira/:id/restaurar', requireAdminAny, (req, res) => {
  const proc = db.prepare(`SELECT numero_processo, objeto FROM processos WHERE id = ? AND excluido_em IS NOT NULL`).get(req.params.id);
  if (!proc) return res.status(404).json({ error: 'Não encontrado na lixeira' });
  db.prepare(`UPDATE processos SET excluido_em = NULL WHERE id = ?`).run(req.params.id);
  registrarLog(req, 'PROCESSO', 'RESTAUROU', `Restaurou processo ${proc.numero_processo}: ${proc.objeto} da lixeira`);
  res.json({ ok: true });
});

// ── SECAD: concessionários removidos da listagem (soft-remove, sem DELETE) ────
// O registro em ClienteConcessionario/AvaliacaoAreaRenovacao nunca é apagado —
// só marcado aqui (secop.db, ligado por `codigo`) e ignorado por
// dashboard/listagem/comunicados (ver codigosRemovidos() em routes/secad.js).

router.get('/api/admin/concessionarios-removidos', requireAdminAny, (req, res) => {
  const rows = db.prepare(`
    SELECT r.codigo, r.motivo, r.removido_em, u.username AS removido_por_username
    FROM concessionario_removido r
    LEFT JOIN users u ON u.id = r.removido_por
    ORDER BY r.removido_em DESC
  `).all();
  const clientes = new Map(depopDb.prepare(`SELECT codigo, cliente FROM ClienteConcessionario`).all().map(c => [c.codigo, c.cliente]));
  res.json(rows.map(r => ({ ...r, cliente: clientes.get(r.codigo) || null })));
});

router.post('/api/admin/concessionarios-removidos', requireAdminAny, (req, res) => {
  const codigo = parseInt(req.body.codigo, 10);
  if (!codigo) return res.status(400).json({ error: 'Informe o código do concessionário.' });
  const cliente = depopDb.prepare(`SELECT codigo, cliente FROM ClienteConcessionario WHERE codigo = ?`).get(codigo);
  if (!cliente) return res.status(404).json({ error: 'Código não encontrado em ClienteConcessionario.' });
  db.prepare(`
    INSERT INTO concessionario_removido (codigo, motivo, removido_por) VALUES (?, ?, ?)
    ON CONFLICT(codigo) DO UPDATE SET motivo = excluded.motivo, removido_em = datetime('now'), removido_por = excluded.removido_por
  `).run(codigo, req.body.motivo || null, req.user.user_id);
  registrarLog(req, 'SECAD', 'CONCESSIONARIO_REMOVEU', `Removeu concessionário ${codigo} (${cliente.cliente}) da listagem`);
  res.json({ ok: true });
});

router.post('/api/admin/concessionarios-removidos/:codigo/restaurar', requireAdminAny, (req, res) => {
  const codigo = parseInt(req.params.codigo, 10);
  const row = db.prepare(`SELECT codigo FROM concessionario_removido WHERE codigo = ?`).get(codigo);
  if (!row) return res.status(404).json({ error: 'Não está removido.' });
  db.prepare(`DELETE FROM concessionario_removido WHERE codigo = ?`).run(codigo);
  registrarLog(req, 'SECAD', 'CONCESSIONARIO_RESTAUROU', `Restaurou concessionário ${codigo} na listagem`);
  res.json({ ok: true });
});

// ── SECAD: cidades por usuário (escopo de Comunicados) ────────────────────────
// José só pode gerar/ver comunicados de Caratinga, Maria de todas — vínculo
// mora no secop.db (o `cidade_id` é o id de depop.db/Cidade, mas depop.db é
// recriado do zero em re-imports, não pode guardar nada lá que precise
// sobreviver, mesmo motivo de concessionario_removido acima). Sem NENHUMA
// linha pra um usuário = sem restrição (vê todas) — não quebra ninguém que já
// usa Comunicados hoje quando esta função entra no ar.

router.get('/api/admin/secad-cidades', requireAdminAny, (req, res) => {
  res.json(depopDb.prepare(`SELECT id, descricao FROM Cidade ORDER BY descricao`).all());
});

router.get('/api/admin/usuarios/:id/secad-cidades', requireAdminAny, (req, res) => {
  const user = db.prepare(`SELECT departamento_id FROM users WHERE id = ?`).get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Fora do seu departamento.' });
  }
  res.json(db.prepare(`SELECT cidade_id FROM secad_cidade_usuarios WHERE user_id = ?`).all(req.params.id).map(r => r.cidade_id));
});

router.put('/api/admin/usuarios/:id/secad-cidades', requireAdminAny, (req, res) => {
  const { cidade_id, concedido } = req.body || {};
  if (cidade_id == null) return res.status(400).json({ error: 'Cidade não informada' });
  const user = db.prepare(`SELECT username, departamento_id FROM users WHERE id = ?`).get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Fora do seu departamento.' });
  }
  if (concedido) {
    db.prepare(`INSERT OR IGNORE INTO secad_cidade_usuarios (user_id, cidade_id) VALUES (?, ?)`).run(req.params.id, cidade_id);
  } else {
    db.prepare(`DELETE FROM secad_cidade_usuarios WHERE user_id = ? AND cidade_id = ?`).run(req.params.id, cidade_id);
  }
  registrarLog(req, 'SECAD', 'CIDADE_USUARIO', `${concedido ? 'Liberou' : 'Removeu'} a cidade #${cidade_id} (Comunicados) para "${user.username}"`);
  res.json({ ok: true });
});

// ── Configurações (parâmetros do sistema) ─────────────────────────────────────

// Chaves de config que NUNCA podem ir pro frontend (segredos). Este endpoint é
// consumido por qualquer usuário logado (auth.js), então segredos ficam de fora.
const CONFIG_SECRETA = new Set(['cpfhub_api_key', 'pac_senha_mestra_hash', 'pac_senha_mestra_salt', 'secad_gateway_api_key']);

router.get('/api/config', (req, res) => {
  const rows = db.prepare(`SELECT chave, valor FROM config`).all();
  const cfg = {};
  rows.forEach(r => { if (!CONFIG_SECRETA.has(r.chave)) cfg[r.chave] = r.valor; });
  res.json(cfg);
});

router.put('/api/admin/config', requireAdminAny, (req, res) => {
  const entries = Object.entries(req.body || {});
  if (!entries.length) return res.status(400).json({ error: 'Nenhum parâmetro informado' });
  const upsert = db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?)
    ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`);
  entries.forEach(([chave, valor]) => upsert.run(chave, String(valor)));
  // Redige segredos (ex.: cpfhub_api_key) no log — nunca gravar o valor em claro.
  const resumo = entries.map(([c, v]) => `${c}=${CONFIG_SECRETA.has(c) ? '***' : v}`).join(', ');
  registrarLog(req, 'CONFIG', 'ALTEROU', `Parâmetros atualizados: ${resumo}`);
  res.json({ ok: true });
});

// Senha mestra do PAC (gate extra pra reabrir um DFD já fechado/em análise —
// ver PATCH /api/pac/dfds/:id/status) — nunca fica em texto puro, mesmo
// esquema de hash+salt já usado pra senha de usuário (crypto.pbkdf2Sync).
// Write-only por design: não existe rota de leitura (CONFIG_SECRETA já
// esconde as 2 chaves do GET /api/config genérico).
router.put('/api/admin/senha-mestra-pac', requireAdminAny, (req, res) => {
  const { senha } = req.body || {};
  if (!senha || String(senha).length < 6) return res.status(400).json({ error: 'A senha mestra precisa ter ao menos 6 caracteres.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(senha), salt, 100000, 64, 'sha512').toString('hex');
  const upsert = db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`);
  upsert.run('pac_senha_mestra_hash', hash);
  upsert.run('pac_senha_mestra_salt', salt);
  registrarLog(req, 'CONFIG', 'ALTEROU', 'Definiu/alterou a senha mestra do PAC (reabrir DFD)');
  res.json({ ok: true });
});


// ── Tipos de contratação ─────────────────────────────────────────────────────

router.get('/api/tipos-contratacao', (req, res) => {
  res.json(db.prepare(`SELECT * FROM tipos_contratacao ORDER BY ordem`).all());
});

router.post('/api/tipos-contratacao', requireAdminSistema, (req, res) => {
  const { nome, ordem } = req.body;
  if (!nome) return res.status(400).json({ error: 'Nome é obrigatório' });
  try {
    const info = db.prepare(`INSERT INTO tipos_contratacao (nome, ordem) VALUES (?, ?)`).run(nome, n(ordem) ?? 0);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'Tipo já existe' });
  }
});

router.put('/api/tipos-contratacao/:id', requireAdminSistema, (req, res) => {
  const { nome, ordem } = req.body;
  if (!nome) return res.status(400).json({ error: 'Nome é obrigatório' });
  db.prepare(`UPDATE tipos_contratacao SET nome=?, ordem=? WHERE id=?`).run(nome, n(ordem) ?? 0, req.params.id);
  res.json({ ok: true });
});

router.delete('/api/tipos-contratacao/:id', requireAdminSistema, (req, res) => {
  db.prepare(`DELETE FROM tipos_contratacao WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});

// ── Tipos de itens extras (unidade + descrição sempre amarrados) ──────────────

router.get('/api/tipos-extra', (req, res) => {
  res.json(db.prepare(`SELECT * FROM tipos_extra ORDER BY ordem`).all());
});

router.post('/api/tipos-extra', requireAdminSistema, (req, res) => {
  const { unidade, descricao, ordem, sinal, tipo_valor, conta_no_total } = req.body;
  if (!unidade || !descricao) return res.status(400).json({ error: 'Unidade e descrição são obrigatórias' });
  const sinalVal = sinal === 'negativo' ? 'negativo' : 'positivo';
  const tipoValorVal = tipo_valor === 'percentual' ? 'percentual' : 'fixo';
  const contaNoTotalVal = conta_no_total === false || conta_no_total === 0 || conta_no_total === '0' ? 0 : 1;
  try {
    const info = db.prepare(`INSERT INTO tipos_extra (unidade, descricao, ordem, sinal, tipo_valor, conta_no_total) VALUES (?, ?, ?, ?, ?, ?)`).run(unidade, descricao, n(ordem) ?? 0, sinalVal, tipoValorVal, contaNoTotalVal);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'Unidade já existe' });
  }
});

router.put('/api/tipos-extra/:id', requireAdminSistema, (req, res) => {
  const { unidade, descricao, ordem, sinal, tipo_valor, conta_no_total } = req.body;
  if (!unidade || !descricao) return res.status(400).json({ error: 'Unidade e descrição são obrigatórias' });
  const sinalVal = sinal === 'negativo' ? 'negativo' : 'positivo';
  const tipoValorVal = tipo_valor === 'percentual' ? 'percentual' : 'fixo';
  const contaNoTotalVal = conta_no_total === false || conta_no_total === 0 || conta_no_total === '0' ? 0 : 1;
  db.prepare(`UPDATE tipos_extra SET unidade=?, descricao=?, ordem=?, sinal=?, tipo_valor=?, conta_no_total=? WHERE id=?`).run(unidade, descricao, n(ordem) ?? 0, sinalVal, tipoValorVal, contaNoTotalVal, req.params.id);
  res.json({ ok: true });
});

router.delete('/api/tipos-extra/:id', requireAdminSistema, (req, res) => {
  db.prepare(`DELETE FROM tipos_extra WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});

// ── DETIN: opções de Modalidade (Admin > Parâmetros) ─────────────────────────
// Pedido do Alex, 2026-12-28: catálogo cadastrável pra não precisar mexer em
// código toda vez que surgir uma modalidade nova. A tela de contrato lê só os
// ativos via /api/detin/modalidades (routes/detin.js) — aqui é a gestão
// completa (inclui inativos), igual ao padrão de tipos-extra acima.
router.get('/api/admin/detin-modalidades', requireAdminSistema, (req, res) => {
  res.json(db.prepare(`SELECT * FROM detin_modalidades ORDER BY ordem`).all());
});

router.post('/api/admin/detin-modalidades', requireAdminSistema, (req, res) => {
  const { valor, label, ordem } = req.body || {};
  if (!valor || !label) return res.status(400).json({ error: 'Valor e nome de exibição são obrigatórios.' });
  const slug = String(valor).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug) return res.status(400).json({ error: 'Valor inválido.' });
  try {
    const info = db.prepare(`INSERT INTO detin_modalidades (valor, label, ordem) VALUES (?, ?, ?)`).run(slug, String(label).trim(), n(ordem) ?? 0);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'Já existe uma modalidade com esse valor.' });
  }
});

router.put('/api/admin/detin-modalidades/:id', requireAdminSistema, (req, res) => {
  const { label, ordem, ativo } = req.body || {};
  if (!label) return res.status(400).json({ error: 'Nome de exibição é obrigatório.' });
  db.prepare(`UPDATE detin_modalidades SET label=?, ordem=?, ativo=? WHERE id=?`)
    .run(String(label).trim(), n(ordem) ?? 0, ativo ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

router.delete('/api/admin/detin-modalidades/:id', requireAdminSistema, (req, res) => {
  db.prepare(`DELETE FROM detin_modalidades WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});


// ── Admin: usuários ───────────────────────────────────────────────────────────

router.get('/api/admin/users', requireAdminAny, (req, res) => {
  const souOperacional = req.user.role === 'admin_operacional' && req.user.username !== 'master';
  const base = `
    SELECT u.id, u.username, u.email, u.nome_completo, u.telefone, u.telefone_ddd, u.role, u.ativo,
           u.acesso_avancado, u.senha_provisoria, u.criado_em, u.departamento_id,
           dep.nome AS departamento_nome
    FROM users u LEFT JOIN departamentos dep ON dep.id = u.departamento_id
    WHERE u.username != 'master'`;
  const rows = souOperacional
    ? db.prepare(`${base} AND u.departamento_id = ? ORDER BY u.id`).all(req.user.departamento_id)
    : db.prepare(`${base} ORDER BY u.id`).all();
  res.json(rows);
});

router.post('/api/admin/users', requireAdminAny, (req, res) => {
  const { username, senha, email, role, acesso_avancado, nome_completo, telefone, telefone_ddd } = req.body;
  if (!username || !senha) return res.status(400).json({ error: 'Usuário e senha são obrigatórios' });

  let roleFinal = role || 'usuario';
  let deptFinal = req.body.departamento_id != null ? Number(req.body.departamento_id) : null;
  const souOperacional = req.user.role === 'admin_operacional' && req.user.username !== 'master';
  if (souOperacional) {
    // Escopo restrito: nunca cria administrador de nenhum tipo, e o usuário
    // criado sempre nasce no MESMO departamento de quem está criando.
    if (['admin_sistema', 'admin_operacional'].includes(roleFinal)) {
      return res.status(403).json({ error: 'Você não pode criar administradores.' });
    }
    deptFinal = req.user.departamento_id;
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(senha, salt, 100000, 64, 'sha512').toString('hex');
  const acessoVal = acesso_avancado ? 1 : 0;
  try {
    // senha_provisoria = 1: o admin define uma senha inicial e o usuário é
    // obrigado a trocá-la no 1º login.
    const info = db.prepare(
      "INSERT INTO users (username, senha_hash, salt, role, ativo, acesso_avancado, email, senha_provisoria, nome_completo, telefone, telefone_ddd, departamento_id) VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?, ?)"
    ).run(username, hash, salt, roleFinal, acessoVal, email ? String(email).trim() : null,
          nome_completo ? String(nome_completo).trim() : null, telefone ? String(telefone).trim() : null,
          telefone && telefone_ddd ? String(telefone_ddd).trim() : null, deptFinal);
    registrarLog(req, 'USUARIO', 'CRIOU', `Criou usuário "${username}"`);
    // Acesso padrão ao SECOP (com o perfil "Acesso Total") pro novo usuário não
    // nascer bloqueado nem sem permissão de escrita — o admin ajusta depois.
    try {
      const secop = db.prepare(`SELECT id FROM modulos WHERE slug = 'secop'`).get();
      if (secop) {
        const perfilPadrao = db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = 'Acesso Total'`).get(secop.id);
        db.prepare(`INSERT OR IGNORE INTO user_modulos (user_id, modulo_id, perfil_id) VALUES (?, ?, ?)`)
          .run(info.lastInsertRowid, secop.id, perfilPadrao ? perfilPadrao.id : null);
      }
    } catch {}
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'Usuário já existe' });
  }
});

router.patch('/api/admin/users/:id', requireAdminAny, (req, res) => {
  const { ativo, senha, email, role, acesso_avancado, nome_completo, telefone, telefone_ddd, departamento_id, username } = req.body;
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Não encontrado' });

  const souOperacional = req.user.role === 'admin_operacional' && req.user.username !== 'master';
  if (souOperacional && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Este usuário não pertence ao seu departamento.' });
  }

  if (username !== undefined) {
    if (user.username === 'master') return res.status(400).json({ error: 'Não é possível alterar o login do master' });
    const novo = String(username).trim();
    if (!novo) return res.status(400).json({ error: 'Login não pode ficar em branco' });
    try {
      db.prepare("UPDATE users SET username = ? WHERE id = ?").run(novo, req.params.id);
    } catch (e) {
      return res.status(400).json({ error: 'Já existe um usuário com esse login' });
    }
    registrarLog(req, 'USUARIO', 'LOGIN', `Alterou o login de "${user.username}" para "${novo}"`);
    user.username = novo; // mantém os logs seguintes (ex.: email mais abaixo) coerentes
  }
  if (email !== undefined) {
    db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email ? String(email).trim() : null, req.params.id);
    registrarLog(req, 'USUARIO', 'EMAIL', `Alterou o email do usuário "${user.username}"`);
  }
  if (nome_completo !== undefined) {
    db.prepare("UPDATE users SET nome_completo = ? WHERE id = ?").run(nome_completo ? String(nome_completo).trim() : null, req.params.id);
    registrarLog(req, 'USUARIO', 'PERFIL_USUARIO', `Alterou o nome completo de "${user.username}"`);
  }
  if (telefone !== undefined) {
    db.prepare("UPDATE users SET telefone = ?, telefone_ddd = ? WHERE id = ?")
      .run(telefone ? String(telefone).trim() : null, telefone && telefone_ddd ? String(telefone_ddd).trim() : null, req.params.id);
    registrarLog(req, 'USUARIO', 'PERFIL_USUARIO', `Alterou o telefone de "${user.username}"`);
  }
  if (departamento_id !== undefined) {
    if (souOperacional) return res.status(403).json({ error: 'Você não pode alterar o departamento de um usuário.' });
    db.prepare("UPDATE users SET departamento_id = ? WHERE id = ?").run(departamento_id || null, req.params.id);
    registrarLog(req, 'USUARIO', 'DEPARTAMENTO', `Alterou o departamento do usuário "${user.username}"`);
  }
  if (ativo !== undefined) {
    if (user.username === 'master') return res.status(400).json({ error: 'Não é possível desativar o master' });
    db.prepare("UPDATE users SET ativo = ? WHERE id = ?").run(ativo ? 1 : 0, req.params.id);
    registrarLog(req, 'USUARIO', ativo ? 'ATIVOU' : 'DESATIVOU', `${ativo ? 'Ativou' : 'Desativou'} usuário "${user.username}"`);
  }
  if (senha) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(senha, salt, 100000, 64, 'sha512').toString('hex');
    // Redefinir a senha pelo admin também vira provisória: força o usuário a
    // trocá-la no próximo login.
    db.prepare("UPDATE users SET senha_hash = ?, salt = ?, senha_provisoria = 1 WHERE id = ?").run(hash, salt, req.params.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(req.params.id);
    registrarLog(req, 'USUARIO', 'SENHA', `Alterou senha do usuário "${user.username}" (provisória)`);
  }
  if (role !== undefined) {
    if (user.username === 'master') return res.status(400).json({ error: 'Não é possível alterar o perfil do master' });
    if (souOperacional) return res.status(403).json({ error: 'Você não pode alterar o nível de acesso de um usuário.' });
    db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, req.params.id);
    registrarLog(req, 'USUARIO', 'PERFIL', `Alterou perfil do usuário "${user.username}" para "${role}"`);
  }
  if (acesso_avancado !== undefined) {
    if (user.username === 'master') return res.status(400).json({ error: 'O master já tem acesso completo' });
    db.prepare("UPDATE users SET acesso_avancado = ? WHERE id = ?").run(acesso_avancado ? 1 : 0, req.params.id);
    registrarLog(req, 'USUARIO', 'ACESSO_AVANCADO', `${acesso_avancado ? 'Concedeu' : 'Revogou'} acesso avançado (Configurações/Lixeira) a "${user.username}"`);
  }
  res.json({ ok: true });
});

// Excluir um usuário não pode esbarrar em "FOREIGN KEY constraint failed" só
// porque ele criou um DFD/contrato/orçamento/etc. em algum módulo — o dado
// permanece no sistema, só fica sem dono (mesmo espírito de
// "UPDATE processos SET criado_por_id = NULL" que já existia). Em vez de
// listar cada tabela na mão (e esquecer a próxima que um módulo novo criar),
// varre sqlite_master + PRAGMA foreign_key_list e zera toda coluna que
// referencia users(id) sem ON DELETE CASCADE/SET NULL — mesmo padrão de
// interpolação segura de identificador já usado no Console SQL do PAC
// (nome de tabela/coluna vem sempre do próprio sqlite_master, nunca de
// entrada do usuário).
function limparReferenciasUsuario(userId) {
  const tabelas = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
  tabelas.forEach(({ name }) => {
    const identTabela = '"' + name.replace(/"/g, '""') + '"';
    let fks;
    try { fks = db.prepare(`PRAGMA foreign_key_list(${identTabela})`).all(); } catch { return; }
    fks.forEach(fk => {
      if (fk.table !== 'users') return;
      if (fk.on_delete === 'CASCADE' || fk.on_delete === 'SET NULL') return;
      const identColuna = '"' + fk.from.replace(/"/g, '""') + '"';
      try { db.prepare(`UPDATE ${identTabela} SET ${identColuna} = NULL WHERE ${identColuna} = ?`).run(userId); } catch {}
    });
  });
}

router.delete('/api/admin/users/:id', requireAdminAny, (req, res) => {
  const user = db.prepare("SELECT username, departamento_id FROM users WHERE id = ?").get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Não encontrado' });
  if (user.username === 'master') return res.status(400).json({ error: 'Não é possível excluir o master' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Este usuário não pertence ao seu departamento.' });
  }
  limparReferenciasUsuario(req.params.id);
  db.prepare("DELETE FROM users WHERE id = ?").run(req.params.id);
  registrarLog(req, 'USUARIO', 'EXCLUIU', `Excluiu usuário "${user.username}"`);
  res.json({ ok: true });
});

// ── Admin: foto de perfil do usuário (BLOB em anexos.db — mesmo mecanismo do
// comprovante de entrega do SECAD; não existe upload-pra-disco neste projeto) ──
const FOTO_MIMES = ['image/jpeg', 'image/png'];
const FOTO_MAX = 3 * 1024 * 1024;
router.post('/api/admin/users/:id/foto', requireAdminAny, express.raw({ type: '*/*', limit: '4mb' }), (req, res) => {
  const user = db.prepare(`SELECT username, departamento_id FROM users WHERE id = ?`).get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Este usuário não pertence ao seu departamento.' });
  }
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Arquivo vazio.' });
  if (!FOTO_MIMES.includes(mime)) return res.status(415).json({ error: 'Envie uma imagem JPG ou PNG.' });
  if (req.body.length > FOTO_MAX) return res.status(413).json({ error: 'Imagem muito grande (máx. 3 MB).' });
  anexosDb.prepare(`
    INSERT INTO user_foto (user_id, mime, tamanho, conteudo, atualizado_em) VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, tamanho = excluded.tamanho, conteudo = excluded.conteudo, atualizado_em = excluded.atualizado_em
  `).run(req.params.id, mime, req.body.length, req.body);
  registrarLog(req, 'USUARIO', 'FOTO', `Atualizou a foto de "${user.username}"`);
  res.json({ ok: true });
});

router.delete('/api/admin/users/:id/foto', requireAdminAny, (req, res) => {
  const user = db.prepare(`SELECT username, departamento_id FROM users WHERE id = ?`).get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' && user.departamento_id !== req.user.departamento_id) {
    return res.status(403).json({ error: 'Este usuário não pertence ao seu departamento.' });
  }
  anexosDb.prepare(`DELETE FROM user_foto WHERE user_id = ?`).run(req.params.id);
  registrarLog(req, 'USUARIO', 'FOTO', `Removeu a foto de "${user.username}"`);
  res.json({ ok: true });
});

// ── Admin: departamentos (só admin_sistema) ───────────────────────────────────

router.get('/api/admin/departamentos', requireAdminSistema, (req, res) => {
  res.json(db.prepare(`SELECT id, slug, nome, ordem, ativo FROM departamentos ORDER BY ordem`).all());
});

// Cria um departamento "solto" (sem módulo nenhum ainda) — até agora só existia
// via seed em database.js; o pedido foi poder preparar o departamento ANTES de
// ter um módulo pra ligar nele. Slug é derivado do nome (minúsculo, sem acento),
// igual ao padrão dos que já existem hoje (depad/depop/depla).
router.post('/api/admin/departamentos', requireAdminSistema, (req, res) => {
  const nome = String(req.body?.nome || '').trim();
  if (!nome) return res.status(400).json({ error: 'Nome é obrigatório' });
  const slug = nome.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) return res.status(400).json({ error: 'Nome inválido' });
  if (db.prepare(`SELECT id FROM departamentos WHERE slug = ?`).get(slug)) {
    return res.status(400).json({ error: 'Já existe um departamento com esse nome' });
  }
  const ordem = (db.prepare(`SELECT COALESCE(MAX(ordem), 0) AS m FROM departamentos`).get().m) + 1;
  const info = db.prepare(`INSERT INTO departamentos (slug, nome, ordem, ativo) VALUES (?, ?, ?, 1)`).run(slug, nome, ordem);
  registrarLog(req, 'DEPARTAMENTO', 'CRIOU', `Criou o departamento "${nome}"`);
  res.status(201).json({ id: info.lastInsertRowid, slug });
});

router.patch('/api/admin/departamentos/:id', requireAdminSistema, (req, res) => {
  const { nome, ativo } = req.body;
  const dep = db.prepare(`SELECT nome FROM departamentos WHERE id = ?`).get(req.params.id);
  if (!dep) return res.status(404).json({ error: 'Departamento não encontrado' });
  if (nome !== undefined) db.prepare(`UPDATE departamentos SET nome = ? WHERE id = ?`).run(String(nome).trim(), req.params.id);
  if (ativo !== undefined) db.prepare(`UPDATE departamentos SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
  registrarLog(req, 'DEPARTAMENTO', 'EDITOU', `Editou o departamento "${dep.nome}"`);
  res.json({ ok: true });
});

// ── Admin: rotinas (catálogo semeado — só ativo/flags_aplicaveis são editáveis,
// não dá pra criar/excluir rotina pelo admin) ─────────────────────────────────

router.get('/api/admin/rotinas', requireAdminSistema, (req, res) => {
  res.json(db.prepare(`
    SELECT r.id, r.modulo_id, m.nome AS modulo_nome, r.slug, r.nome, r.ordem, r.ativo, r.flags_aplicaveis
    FROM rotinas r JOIN modulos m ON m.id = r.modulo_id
    ORDER BY m.ordem, r.ordem`).all());
});

router.patch('/api/admin/rotinas/:id', requireAdminSistema, (req, res) => {
  const { ativo, flags_aplicaveis } = req.body;
  const rot = db.prepare(`SELECT nome FROM rotinas WHERE id = ?`).get(req.params.id);
  if (!rot) return res.status(404).json({ error: 'Rotina não encontrada' });
  if (ativo !== undefined) db.prepare(`UPDATE rotinas SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
  if (flags_aplicaveis !== undefined) db.prepare(`UPDATE rotinas SET flags_aplicaveis = ? WHERE id = ?`).run(String(flags_aplicaveis), req.params.id);
  registrarLog(req, 'PERFIL', 'ROTINA_EDITOU', `Editou a rotina "${rot.nome}"`);
  res.json({ ok: true });
});

// ── Admin: perfis (CRUD só admin_sistema; leitura liberada pro admin_operacional
// também — ele precisa VER quais perfis existem pra atribuir um já pronto) ────

router.get('/api/admin/perfis', requireAdminAny, (req, res) => {
  const { modulo_id } = req.query;
  const rows = modulo_id
    ? db.prepare(`SELECT id, modulo_id, nome, descricao FROM perfis WHERE modulo_id = ? ORDER BY nome`).all(modulo_id)
    : db.prepare(`SELECT id, modulo_id, nome, descricao FROM perfis ORDER BY modulo_id, nome`).all();
  res.json(rows);
});

router.post('/api/admin/perfis', requireAdminSistema, (req, res) => {
  const { modulo_id, nome, descricao } = req.body;
  if (!modulo_id || !nome) return res.status(400).json({ error: 'Módulo e nome são obrigatórios' });
  try {
    const info = db.prepare(`INSERT INTO perfis (modulo_id, nome, descricao) VALUES (?, ?, ?)`)
      .run(modulo_id, String(nome).trim(), descricao ? String(descricao).trim() : null);
    registrarLog(req, 'PERFIL', 'CRIOU', `Criou o perfil "${nome}"`);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Já existe um perfil com esse nome neste módulo' });
  }
});

router.patch('/api/admin/perfis/:id', requireAdminSistema, (req, res) => {
  const { nome, descricao } = req.body;
  const perfil = db.prepare(`SELECT nome FROM perfis WHERE id = ?`).get(req.params.id);
  if (!perfil) return res.status(404).json({ error: 'Perfil não encontrado' });
  if (nome !== undefined) db.prepare(`UPDATE perfis SET nome = ? WHERE id = ?`).run(String(nome).trim(), req.params.id);
  if (descricao !== undefined) db.prepare(`UPDATE perfis SET descricao = ? WHERE id = ?`).run(descricao ? String(descricao).trim() : null, req.params.id);
  registrarLog(req, 'PERFIL', 'EDITOU', `Editou o perfil "${perfil.nome}"`);
  res.json({ ok: true });
});

router.delete('/api/admin/perfis/:id', requireAdminSistema, (req, res) => {
  const perfil = db.prepare(`SELECT nome FROM perfis WHERE id = ?`).get(req.params.id);
  if (!perfil) return res.status(404).json({ error: 'Perfil não encontrado' });
  try {
    db.prepare(`DELETE FROM perfis WHERE id = ?`).run(req.params.id);
    registrarLog(req, 'PERFIL', 'EXCLUIU', `Excluiu o perfil "${perfil.nome}"`);
    res.json({ ok: true });
  } catch {
    res.status(400).json({ error: 'Este perfil está em uso por um ou mais usuários — remova as atribuições antes de excluir.' });
  }
});

// Grid ver/incluir/alterar/excluir de um perfil — leitura liberada pro
// admin_operacional (ele precisa ver o que cada perfil concede antes de
// atribuir), escrita só admin_sistema.
router.get('/api/admin/perfis/:id/rotinas', requireAdminAny, (req, res) => {
  const perfil = db.prepare(`SELECT id, modulo_id FROM perfis WHERE id = ?`).get(req.params.id);
  if (!perfil) return res.status(404).json({ error: 'Perfil não encontrado' });
  const rows = db.prepare(`
    SELECT r.id, r.slug, r.nome, r.flags_aplicaveis,
           COALESCE(pr.ver, 0) AS ver, COALESCE(pr.incluir, 0) AS incluir,
           COALESCE(pr.alterar, 0) AS alterar, COALESCE(pr.excluir, 0) AS excluir
    FROM rotinas r LEFT JOIN perfil_rotinas pr ON pr.rotina_id = r.id AND pr.perfil_id = ?
    WHERE r.modulo_id = ? AND r.ativo = 1 ORDER BY r.ordem
  `).all(req.params.id, perfil.modulo_id);
  res.json(rows);
});

router.put('/api/admin/perfis/:id/rotinas', requireAdminSistema, (req, res) => {
  const { rotina_id, flag, valor } = req.body || {};
  if (!ROTINA_FLAGS_VALIDAS.has(flag)) return res.status(400).json({ error: 'Flag inválida' });
  const perfil = db.prepare(`SELECT id FROM perfis WHERE id = ?`).get(req.params.id);
  const rotina = db.prepare(`SELECT id, nome FROM rotinas WHERE id = ?`).get(rotina_id);
  if (!perfil || !rotina) return res.status(404).json({ error: 'Perfil ou rotina não encontrados' });
  db.prepare(`
    INSERT INTO perfil_rotinas (perfil_id, rotina_id, ${flag}) VALUES (?, ?, ?)
    ON CONFLICT(perfil_id, rotina_id) DO UPDATE SET ${flag} = excluded.${flag}
  `).run(req.params.id, rotina_id, valor ? 1 : 0);
  registrarLog(req, 'PERFIL', 'ROTINA_FLAG', `Ajustou "${flag}" da rotina "${rotina.nome}" no perfil #${req.params.id}`);
  res.json({ ok: true });
});

// ── Admin: módulos (catálogo, só admin_sistema + matriz de acesso por usuário,
// leitura/escrita liberada pro admin_operacional dentro do próprio departamento) ─

router.get('/api/admin/modulos', requireAdminSistema, (req, res) => {
  res.json(db.prepare(`SELECT id, slug, nome, cor, home, ordem, ativo, departamento_id FROM modulos ORDER BY ordem`).all());
});

// Matriz para a aba Módulos: todos os módulos + cada usuário (exceto master, que
// já enxerga tudo) com o perfil que possui em cada um. admin_operacional só
// enxerga/mexe no que é do próprio departamento.
router.get('/api/admin/modulos/acessos', requireAdminAny, (req, res) => {
  const souOperacional = req.user.role === 'admin_operacional' && req.user.username !== 'master';
  const modulos = souOperacional
    ? db.prepare(`SELECT id, slug, nome, cor, ativo, departamento_id FROM modulos WHERE departamento_id = ? ORDER BY ordem`).all(req.user.departamento_id)
    : db.prepare(`SELECT id, slug, nome, cor, ativo, departamento_id FROM modulos ORDER BY ordem`).all();
  const usuarios = souOperacional
    ? db.prepare(`SELECT id, username, role FROM users WHERE username != 'master' AND departamento_id = ? ORDER BY id`).all(req.user.departamento_id)
    : db.prepare(`SELECT id, username, role FROM users WHERE username != 'master' ORDER BY id`).all();
  const pares   = db.prepare(`SELECT user_id, modulo_id, perfil_id FROM user_modulos`).all();
  const porUser = {};
  pares.forEach(p => { (porUser[p.user_id] = porUser[p.user_id] || {})[p.modulo_id] = p.perfil_id; });
  usuarios.forEach(u => {
    u.modulo_perfis = porUser[u.id] || {};
    u.modulo_ids = Object.keys(u.modulo_perfis).map(Number);
  });
  const perfis = db.prepare(`SELECT id, modulo_id, nome FROM perfis ORDER BY modulo_id, nome`).all();
  res.json({ modulos, usuarios, perfis });
});

router.put('/api/admin/modulos/acessos', requireAdminAny, (req, res) => {
  const { user_id, modulo_id, concedido } = req.body || {};
  if (user_id == null || modulo_id == null) return res.status(400).json({ error: 'Dados incompletos' });
  const user   = db.prepare(`SELECT username, departamento_id FROM users WHERE id = ?`).get(user_id);
  const modulo = db.prepare(`SELECT nome, departamento_id FROM modulos WHERE id = ?`).get(modulo_id);
  if (!user || !modulo) return res.status(404).json({ error: 'Usuário ou módulo não encontrado' });
  if (user.username === 'master') return res.status(400).json({ error: 'O master já acessa todos os módulos' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' &&
      (user.departamento_id !== req.user.departamento_id || modulo.departamento_id !== req.user.departamento_id)) {
    return res.status(403).json({ error: 'Fora do seu departamento.' });
  }
  if (concedido) {
    db.prepare(`INSERT OR IGNORE INTO user_modulos (user_id, modulo_id) VALUES (?, ?)`).run(user_id, modulo_id);
    registrarLog(req, 'MODULO', 'CONCEDEU', `Concedeu o módulo "${modulo.nome}" a "${user.username}"`);
  } else {
    db.prepare(`DELETE FROM user_modulos WHERE user_id = ? AND modulo_id = ?`).run(user_id, modulo_id);
    registrarLog(req, 'MODULO', 'REVOGOU', `Revogou o módulo "${modulo.nome}" de "${user.username}"`);
  }
  res.json({ ok: true });
});

// Atribui/troca o perfil de um usuário num módulo que ele já tem (não concede o
// módulo em si, isso é o PUT acima). admin_operacional só escolhe entre perfis
// JÁ EXISTENTES daquele módulo — nunca cria perfil na hora.
router.patch('/api/admin/modulos/acessos', requireAdminAny, (req, res) => {
  const { user_id, modulo_id, perfil_id } = req.body || {};
  if (user_id == null || modulo_id == null) return res.status(400).json({ error: 'Dados incompletos' });
  const user   = db.prepare(`SELECT username, departamento_id FROM users WHERE id = ?`).get(user_id);
  const modulo = db.prepare(`SELECT nome, departamento_id FROM modulos WHERE id = ?`).get(modulo_id);
  if (!user || !modulo) return res.status(404).json({ error: 'Usuário ou módulo não encontrado' });
  if (user.username === 'master') return res.status(400).json({ error: 'O master já acessa tudo' });
  if (req.user.role === 'admin_operacional' && req.user.username !== 'master' &&
      (user.departamento_id !== req.user.departamento_id || modulo.departamento_id !== req.user.departamento_id)) {
    return res.status(403).json({ error: 'Fora do seu departamento.' });
  }
  if (perfil_id != null) {
    const perfil = db.prepare(`SELECT id FROM perfis WHERE id = ? AND modulo_id = ?`).get(perfil_id, modulo_id);
    if (!perfil) return res.status(400).json({ error: 'Perfil não pertence a este módulo.' });
  }
  const info = db.prepare(`UPDATE user_modulos SET perfil_id = ? WHERE user_id = ? AND modulo_id = ?`).run(perfil_id || null, user_id, modulo_id);
  if (info.changes === 0) return res.status(404).json({ error: 'Este usuário ainda não tem esse módulo — conceda o módulo primeiro.' });
  registrarLog(req, 'MODULO', 'PERFIL', `Definiu o perfil de "${user.username}" em "${modulo.nome}"`);
  res.json({ ok: true });
});

// Precisa vir DEPOIS das rotas /api/admin/modulos/acessos acima — Express casa
// rotas na ordem de registro, e ":id" bateria com o literal "acessos" primeiro
// (era exatamente esse bug: PATCH /modulos/acessos caía aqui, buscava um módulo
// de id="acessos", não achava, e devolvia "Módulo não encontrado").
router.patch('/api/admin/modulos/:id', requireAdminSistema, (req, res) => {
  const { ativo, departamento_id } = req.body;
  const modulo = db.prepare(`SELECT nome FROM modulos WHERE id = ?`).get(req.params.id);
  if (!modulo) return res.status(404).json({ error: 'Módulo não encontrado' });
  if (ativo !== undefined) {
    db.prepare(`UPDATE modulos SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
    registrarLog(req, 'MODULO', ativo ? 'ATIVOU' : 'DESATIVOU', `${ativo ? 'Ativou' : 'Desativou'} o módulo "${modulo.nome}"`);
  }
  if (departamento_id !== undefined) {
    db.prepare(`UPDATE modulos SET departamento_id = ? WHERE id = ?`).run(departamento_id || null, req.params.id);
    registrarLog(req, 'MODULO', 'DEPARTAMENTO', `Alterou o departamento do módulo "${modulo.nome}"`);
  }
  res.json({ ok: true });
});

// Qualquer usuário autenticado pode ver a foto de outro (é só avatar de
// sidebar, não é dado sensível) — mesmo padrão de exposição do comprovante.
router.get('/api/usuarios/:id/foto', (req, res) => {
  const row = anexosDb.prepare(`SELECT mime, conteudo FROM user_foto WHERE user_id = ?`).get(req.params.id);
  if (!row) return res.status(404).end();
  res.set('Content-Type', row.mime);
  res.set('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(row.conteudo));
});

// ── Admin: export / import banco ─────────────────────────────────────────────

router.get('/api/admin/export-db', requireAdminAny, (req, res) => {
  registrarLog(req, 'BANCO', 'EXPORTOU', 'Exportou banco de dados');
  try { db.exec('PRAGMA wal_checkpoint(FULL)'); } catch {}
  res.download(path.join(__dirname, '..', 'data', 'secop.db'), 'secop.db');
});

router.post('/api/admin/import-db',
  requireAdminAny,
  express.raw({ type: 'application/octet-stream', limit: '100mb' }),
  (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0)
      return res.status(400).json({ error: 'Arquivo inválido' });

    registrarLog(req, 'BANCO', 'IMPORTOU', 'Importou banco de dados');

    const dbPath = path.join(__dirname, '..', 'data', 'secop.db');
    backupBanco('secop', dbPath);
    try { db.close(); } catch {}
    fs.writeFileSync(dbPath, req.body);
    try { fs.unlinkSync(dbPath + '-shm'); } catch {}
    try { fs.unlinkSync(dbPath + '-wal'); } catch {}
    setupDb();

    res.json({ ok: true });
  }
);

// ── Admin: export / import da base do Depop (arquivo separado depop.db) ───────
// Mesma mecânica do secop.db, mas no arquivo depop.db — é por aqui que a base de
// renovações vai do dev pra produção sem tocar no secop.db.

router.get('/api/admin/export-depop-db', requireAdminAny, (req, res) => {
  if (!fs.existsSync(depopFilePath)) {
    return res.status(404).json({ error: 'Base do Depop ainda não existe. Gere-a com o conversor primeiro.' });
  }
  registrarLog(req, 'DEPOP', 'EXPORTOU', 'Exportou a base de dados do Depop');
  try { depopDb.exec('PRAGMA wal_checkpoint(FULL)'); } catch {}
  res.download(depopFilePath, 'depop.db');
});

router.post('/api/admin/import-depop-db',
  requireAdminAny,
  express.raw({ type: 'application/octet-stream', limit: '100mb' }),
  (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0)
      return res.status(400).json({ error: 'Arquivo inválido' });

    registrarLog(req, 'DEPOP', 'IMPORTOU', 'Importou a base de dados do Depop');

    backupBanco('depop', depopFilePath);
    try { depopDb.close(); } catch {}
    fs.writeFileSync(depopFilePath, req.body);
    try { fs.unlinkSync(depopFilePath + '-shm'); } catch {}
    try { fs.unlinkSync(depopFilePath + '-wal'); } catch {}
    setupDepop();

    res.json({ ok: true });
  }
);

// ── Admin: export / import dos anexos (arquivo separado anexos.db) ────────────
// Comprovantes de entrega dos comunicados (BLOBs). Mesma mecânica do depop.db.
// O import roda setupAnexos() de novo → garante a tabela em cima do arquivo novo.

router.get('/api/admin/export-anexos-db', requireAdminAny, (req, res) => {
  if (!fs.existsSync(anexosFilePath)) return res.status(404).json({ error: 'Ainda não há anexos.' });
  registrarLog(req, 'DEPOP', 'EXPORTOU', 'Exportou os anexos (comprovantes)');
  try { anexosDb.exec('PRAGMA wal_checkpoint(FULL)'); } catch {}
  res.download(anexosFilePath, 'anexos.db');
});

router.post('/api/admin/import-anexos-db',
  requireAdminAny,
  express.raw({ type: 'application/octet-stream', limit: '200mb' }),
  (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0)
      return res.status(400).json({ error: 'Arquivo inválido' });

    registrarLog(req, 'DEPOP', 'IMPORTOU', 'Importou os anexos (comprovantes)');

    backupBanco('anexos', anexosFilePath);
    try { anexosDb.close(); } catch {}
    fs.writeFileSync(anexosFilePath, req.body);
    try { fs.unlinkSync(anexosFilePath + '-shm'); } catch {}
    try { fs.unlinkSync(anexosFilePath + '-wal'); } catch {}
    setupAnexos();

    res.json({ ok: true });
  }
);

// ── Admin: backups automáticos (ver backupBanco() acima) ──────────────────────

router.get('/api/admin/backups', requireAdminAny, (req, res) => {
  const arquivos = fs.readdirSync(BACKUPS_DIR).filter(f => NOME_BACKUP_RE.test(f));
  const lista = arquivos.map(f => {
    const st = fs.statSync(path.join(BACKUPS_DIR, f));
    return { arquivo: f, tipo: f.split('_')[0], tamanho: st.size, criado_em: st.mtime };
  }).sort((a, b) => b.criado_em - a.criado_em);
  res.json(lista);
});

router.get('/api/admin/backups/:arquivo/download', requireAdminAny, (req, res) => {
  if (!NOME_BACKUP_RE.test(req.params.arquivo)) return res.status(400).end();
  const p = path.join(BACKUPS_DIR, req.params.arquivo);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.download(p, req.params.arquivo);
});

router.post('/api/admin/backups/:arquivo/restaurar', requireAdminAny, (req, res) => {
  if (!NOME_BACKUP_RE.test(req.params.arquivo)) return res.status(400).json({ error: 'Arquivo inválido' });
  const origem = path.join(BACKUPS_DIR, req.params.arquivo);
  if (!fs.existsSync(origem)) return res.status(404).json({ error: 'Backup não encontrado' });

  const tipo = req.params.arquivo.split('_')[0];
  const alvos = {
    secop:  { caminho: path.join(__dirname, '..', 'data', 'secop.db'), fechar: () => { try { db.close(); } catch {} },       setup: setupDb },
    depop:  { caminho: depopFilePath,                                  fechar: () => { try { depopDb.close(); } catch {} }, setup: setupDepop },
    anexos: { caminho: anexosFilePath,                                 fechar: () => { try { anexosDb.close(); } catch {} },setup: setupAnexos },
  };
  const alvo = alvos[tipo];

  // Restaurar TAMBÉM conta como "importar" pra fins de segurança — guarda o
  // estado atual antes de sobrescrever, senão o "voltar" não teria volta.
  backupBanco(tipo, alvo.caminho);
  registrarLog(req, 'BANCO', 'RESTAUROU', `Restaurou backup ${req.params.arquivo}`);
  alvo.fechar();
  fs.copyFileSync(origem, alvo.caminho);
  try { fs.unlinkSync(alvo.caminho + '-shm'); } catch {}
  try { fs.unlinkSync(alvo.caminho + '-wal'); } catch {}
  alvo.setup();

  res.json({ ok: true });
});

// ── Admin: logs ───────────────────────────────────────────────────────────────

router.get('/api/admin/logs', requireAdminAny, (req, res) => {
  const { data_de, data_ate, username, tipo } = req.query;
  let sql = `SELECT * FROM logs WHERE 1=1`;
  const params = [];
  if (data_de)  { sql += ` AND date(criado_em) >= ?`; params.push(data_de); }
  if (data_ate) { sql += ` AND date(criado_em) <= ?`; params.push(data_ate); }
  if (username) { sql += ` AND username = ?`; params.push(username); }
  if (tipo)     { sql += ` AND tipo = ?`; params.push(tipo); }
  sql += ` ORDER BY id DESC LIMIT 500`;
  res.json(db.prepare(sql).all(...params));
});

router.get('/api/admin/logs/usuarios', requireAdminAny, (req, res) => {
  const rows = db.prepare(`SELECT DISTINCT username FROM logs WHERE username IS NOT NULL ORDER BY username`).all();
  res.json(rows.map(r => r.username));
});

router.delete('/api/admin/logs', requireAdminAny, (req, res) => {
  db.prepare('DELETE FROM logs').run();
  registrarLog(req, 'SISTEMA', 'LIMPOU', 'Histórico de logs limpo');
  res.json({ ok: true });
});

// ── Relatório de Acessos (Admin > Acessos) ─────────────────────────────────
// Pedido do Alex, 2026-10-20: acessos por usuário por módulo + quem nunca
// logou por módulo. Não existe coluna de "último login" em nenhuma tabela —
// é inferida a partir de `logs` (tipo='MODULO', acao='ENTROU'), que já é
// gravado em todo login (ver app.post('/api/auth/login') e
// /api/auth/selecionar-modulo em server.js) desde que o log existe. O único
// jeito de casar um log com o módulo é pela descrição ('Entrou no módulo
// "Nome"') — não tem coluna estruturada pra isso, e não dava pra mudar o
// formato sem perder a leitura do histórico já gravado.
// Observação: "Limpar logs" (botão da aba Logs) apaga esse histórico também —
// o relatório reflete só o que ainda está em `logs`.
function montarRelatorioAcessos(moduloSlug) {
  const modulos = moduloSlug
    ? db.prepare(`SELECT id, slug, nome, ordem FROM modulos WHERE ativo = 1 AND slug = ? ORDER BY ordem`).all(moduloSlug)
    : db.prepare(`SELECT id, slug, nome, ordem FROM modulos WHERE ativo = 1 ORDER BY ordem`).all();

  const acessosRows = db.prepare(`
    SELECT m.id AS modulo_id, u.id AS user_id, u.username, u.nome_completo, u.ativo,
           COUNT(*) AS total_acessos,
           MIN(l.criado_em) AS primeiro_acesso, MAX(l.criado_em) AS ultimo_acesso
    FROM logs l
    JOIN modulos m ON l.descricao = 'Entrou no módulo "' || m.nome || '"'
    JOIN users u ON u.id = l.user_id
    WHERE l.tipo = 'MODULO' AND l.acao = 'ENTROU' AND u.username != 'master'
    GROUP BY m.id, u.id
    ORDER BY total_acessos DESC
  `).all();

  const nuncaRows = db.prepare(`
    SELECT m.id AS modulo_id, u.id AS user_id, u.username, u.nome_completo, u.ativo
    FROM user_modulos um
    JOIN users u ON u.id = um.user_id AND u.username != 'master'
    JOIN modulos m ON m.id = um.modulo_id AND m.ativo = 1
    WHERE NOT EXISTS (
      SELECT 1 FROM logs l WHERE l.tipo = 'MODULO' AND l.acao = 'ENTROU' AND l.user_id = u.id
        AND l.descricao = 'Entrou no módulo "' || m.nome || '"'
    )
    ORDER BY u.ativo DESC, u.username
  `).all();

  // Usuário sem NENHUM módulo liberado (user_modulos vazio pra ele) nunca
  // aparece em nenhum card acima — não é "nunca acessou o módulo X", é "não
  // tem módulo nenhum ainda" (achado do Alex, 2026-10-20: 3 usuários recém-
  // criados, com senha provisória, ficavam invisíveis no relatório inteiro
  // porque department (tela Usuários) e módulo liberado (tela Módulos) são 2
  // vínculos separados — ter departamento não dá módulo de graça). Só faz
  // sentido mostrar essa lista na visão "Todos os módulos" (sem filtro) — com
  // 1 módulo escolhido, filtrar por "sem módulo nenhum" não tem contexto.
  const semModulo = moduloSlug ? [] : db.prepare(`
    SELECT u.id AS user_id, u.username, u.nome_completo, u.ativo, u.senha_provisoria
    FROM users u
    WHERE u.username != 'master' AND NOT EXISTS (SELECT 1 FROM user_modulos um WHERE um.user_id = u.id)
    ORDER BY u.ativo DESC, u.username
  `).all();

  return {
    modulos: modulos.map(m => ({
      id: m.id, slug: m.slug, nome: m.nome,
      acessos: acessosRows.filter(r => r.modulo_id === m.id).map(({ modulo_id, user_id, ...rest }) => rest),
      nunca_logaram: nuncaRows.filter(r => r.modulo_id === m.id).map(({ modulo_id, user_id, ...rest }) => rest),
    })),
    sem_modulo: semModulo.map(({ user_id, ...rest }) => rest),
  };
}

router.get('/api/admin/relatorio-acessos', requireAdminAny, (req, res) => {
  res.json(montarRelatorioAcessos(req.query.modulo));
});

router.get('/api/admin/relatorio-acessos/pdf', requireAdminAny, async (req, res) => {
  try {
    const dados = montarRelatorioAcessos(req.query.modulo);
    const bytes = await gerarPdfRelatorioAcessos(dados, req.user.username);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'inline; filename="relatorio-acessos.pdf"');
    res.send(bytes);
  } catch (e) {
    res.status(500).json({ error: 'Erro ao gerar o PDF: ' + e.message });
  }
});

// Status da chave (pro admin saber se está configurada, sem expor o valor).
router.get('/api/admin/cpfhub', requireAdminAny, (req, res) => {
  const row = db.prepare(`SELECT valor FROM config WHERE chave = 'cpfhub_api_key'`).get();
  const v = row && row.valor ? String(row.valor).trim() : '';
  res.json({ configurada: !!v, mascara: v ? (v.slice(0, 4) + '••••••' + v.slice(-2)) : '' });
});

// ── CeasaConecta-Gateway (sincronização de concessionários, ver
// secad-gateway-sync.js) — URL não é segredo, só a chave é. ────────────────
router.get('/api/admin/secad-gateway', requireAdminAny, (req, res) => {
  const url = db.prepare(`SELECT valor FROM config WHERE chave = 'secad_gateway_url'`).get()?.valor || '';
  const keyRow = db.prepare(`SELECT valor FROM config WHERE chave = 'secad_gateway_api_key'`).get();
  const key = keyRow && keyRow.valor ? String(keyRow.valor).trim() : '';
  const ultimaSync = db.prepare(`SELECT valor FROM config WHERE chave = 'secad_gateway_ultima_sync'`).get()?.valor || null;
  res.json({
    url,
    configurada: !!key,
    mascara: key ? (key.slice(0, 4) + '••••••' + key.slice(-2)) : '',
    ultima_sincronizacao: ultimaSync,
  });
});

router.post('/api/admin/secad-gateway/sincronizar', requireAdminAny, async (req, res) => {
  const { sincronizarConcessionarios } = require('../secad-gateway-sync');
  const resultado = await sincronizarConcessionarios();
  if (!resultado.ok) return res.status(400).json(resultado);
  registrarLog(req, 'SECAD', 'GATEWAY_SYNC', `Sincronizou concessionários via Gateway (${resultado.gravados}/${resultado.total})`);
  res.json(resultado);
});

// ── Homolog: migrações a rodar manualmente na produção (DBeaver) ──────────────
// Ferramenta interna do master, SÓ em homolog. Lê a lista local de comandos SQL
// (migracoes-homolog.json, gitignored — mora só aqui). Em produção o marcador
// .homolog não existe → 404, a aba nunca aparece.
// Uma migração só é candidata a apagar automaticamente (ver purgarMigracoesAntigas
// abaixo) se já estiver marcada como executada em TODOS os destinos pra que ela
// tem comandos — nunca apaga algo que o Alex ainda não rodou em produção. Banco
// sem equivalente SQL Server (ex. secop.db, ver [[project_secop_homolog_migracoes]])
// não tem `comandos_sqlserver`, então só o lado sqlite importa pra ele.
function migPodeAutoDeletar(m) {
  const temSqlite = Array.isArray(m.comandos) && m.comandos.length > 0;
  const temSqlserver = Array.isArray(m.comandos_sqlserver) && m.comandos_sqlserver.length > 0;
  const okSqlite = !temSqlite || !!(m.executado && m.executado.sqlite);
  const okSqlserver = !temSqlserver || !!(m.executado && m.executado.sqlserver);
  return okSqlite && okSqlserver;
}

function dataMenosMeses(meses) {
  const d = new Date();
  d.setMonth(d.getMonth() - meses);
  return d.toISOString().slice(0, 10);
}

// Apaga só migrações ANTIGAS (mais velhas que `config.autoDeleteMeses`) E já
// totalmente executadas (ver migPodeAutoDeletar). `autoDeleteMeses` vazio/0
// desliga o recurso (padrão: desligado, até o master configurar um valor).
function purgarMigracoesAntigas(dados) {
  const meses = Number(dados.config && dados.config.autoDeleteMeses) || 0;
  if (meses <= 0) return 0;
  const corte = dataMenosMeses(meses);
  const antes = dados.migracoes.length;
  dados.migracoes = dados.migracoes.filter(m => {
    const antiga = (m.data || '9999-99-99') < corte;
    return !(antiga && migPodeAutoDeletar(m));
  });
  return antes - dados.migracoes.length;
}

router.get('/api/admin/migracoes-homolog', requireAdminAny, (req, res) => {
  if (!IS_HOMOLOG) return res.status(404).json({ error: 'Indisponível fora do homolog.' });
  if (req.user.username !== 'master') return res.status(403).json({ error: 'Restrito ao master.' });
  res.set('Cache-Control', 'no-store');
  let dados = { migracoes: [], config: {} };
  try { if (fs.existsSync(MIGRACOES_FILE)) dados = JSON.parse(fs.readFileSync(MIGRACOES_FILE, 'utf8')); } catch (e) {
    return res.status(500).json({ error: 'Falha ao ler a lista de migrações: ' + e.message });
  }
  dados.config = dados.config || {};
  let removidas = 0;
  try { removidas = purgarMigracoesAntigas(dados); } catch { removidas = 0; }
  if (removidas > 0) {
    salvarMigracoesHomolog(dados);
    registrarLog(req, 'ADMIN', 'MIGRACOES_HOMOLOG_AUTODELETE', `Apagou ${removidas} migração(ões) já executada(s) com mais de ${dados.config.autoDeleteMeses} mês(es).`);
  }
  res.json({ migracoes: dados.migracoes || [], config: dados.config });
});

// Configura (ou desliga, com null/0) o autodelete de migrações antigas já
// executadas. Pedido do Alex (2026-12-02): a lista estava crescendo demais.
router.patch('/api/admin/migracoes-homolog/config', requireAdminAny, (req, res) => {
  if (!IS_HOMOLOG) return res.status(404).json({ error: 'Indisponível fora do homolog.' });
  if (req.user.username !== 'master') return res.status(403).json({ error: 'Restrito ao master.' });
  const meses = Number(req.body?.autoDeleteMeses) || 0;
  if (meses < 0) return res.status(400).json({ error: 'Valor inválido.' });
  let dados;
  try { dados = lerMigracoesHomolog(); } catch (e) { return res.status(500).json({ error: 'Falha ao ler: ' + e.message }); }
  dados.config = dados.config || {};
  dados.config.autoDeleteMeses = meses > 0 ? meses : null;
  salvarMigracoesHomolog(dados);
  registrarLog(req, 'ADMIN', 'MIGRACOES_HOMOLOG_CONFIG', meses > 0 ? `Ativou autodelete de migrações executadas com mais de ${meses} mês(es).` : 'Desligou o autodelete de migrações.');
  res.json({ ok: true, autoDeleteMeses: dados.config.autoDeleteMeses });
});

// "Executado" virou estado do SERVIDOR (campo `executado: {sqlite, sqlserver}`
// em cada migração, dentro do próprio migracoes-homolog.json) — pedido do
// Alex, 2026-10-03: "sempre quando reinicio o serviço eles voltam como não
// executado". Era 100% localStorage do navegador (ver histórico de bugs de
// cache/reset em [[project_secop_pwa]], nunca totalmente explicado) — só o
// navegador que marcou enxergava o check, e qualquer reset de storage
// (origem diferente, dado de navegador limpo, etc.) perdia tudo. Gravar no
// arquivo elimina essa classe de bug inteira: fica igual pra qualquer
// navegador/máquina, sobrevive a restart do serviço e a troca de origem.
function lerMigracoesHomolog() {
  if (!fs.existsSync(MIGRACOES_FILE)) return { migracoes: [], config: {} };
  const dados = JSON.parse(fs.readFileSync(MIGRACOES_FILE, 'utf8'));
  return { migracoes: dados.migracoes || [], config: dados.config || {} };
}
function salvarMigracoesHomolog(dados) {
  fs.writeFileSync(MIGRACOES_FILE, JSON.stringify(dados, null, 2), 'utf8');
}

router.patch('/api/admin/migracoes-homolog/:id/executado', requireAdminAny, (req, res) => {
  if (!IS_HOMOLOG) return res.status(404).json({ error: 'Indisponível fora do homolog.' });
  if (req.user.username !== 'master') return res.status(403).json({ error: 'Restrito ao master.' });
  const { destino, executado } = req.body || {};
  if (!['sqlite', 'sqlserver'].includes(destino)) return res.status(400).json({ error: 'destino deve ser sqlite ou sqlserver' });
  let dados;
  try { dados = lerMigracoesHomolog(); } catch (e) { return res.status(500).json({ error: 'Falha ao ler: ' + e.message }); }
  const m = dados.migracoes.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'Migração não encontrada.' });
  m.executado = m.executado || {};
  m.executado[destino] = !!executado;
  salvarMigracoesHomolog(dados);
  res.json({ ok: true });
});

// Marca (ou desmarca) TODAS as migrações de um destino de uma vez, com uma
// lista de exceções — pedido do Alex: "colocar todos os sql do dbeaver como
// executado com exceção dos 2 criados hoje". Usado pra colocar o painel em
// dia depois de rodar um lote grande direto no DBeaver, sem clicar
// checkbox por checkbox.
router.post('/api/admin/migracoes-homolog/marcar-todas', requireAdminAny, (req, res) => {
  if (!IS_HOMOLOG) return res.status(404).json({ error: 'Indisponível fora do homolog.' });
  if (req.user.username !== 'master') return res.status(403).json({ error: 'Restrito ao master.' });
  const { destino, executado, exceto } = req.body || {};
  if (!['sqlite', 'sqlserver'].includes(destino)) return res.status(400).json({ error: 'destino deve ser sqlite ou sqlserver' });
  const excecoes = new Set(Array.isArray(exceto) ? exceto : []);
  let dados;
  try { dados = lerMigracoesHomolog(); } catch (e) { return res.status(500).json({ error: 'Falha ao ler: ' + e.message }); }
  let afetadas = 0;
  dados.migracoes.forEach(m => {
    if (excecoes.has(m.id)) return;
    m.executado = m.executado || {};
    m.executado[destino] = !!executado;
    afetadas++;
  });
  salvarMigracoesHomolog(dados);
  registrarLog(req, 'ADMIN', 'MIGRACOES_HOMOLOG_MARCAR_TODAS', `Marcou ${afetadas} migração(ões) de ${destino} como ${executado ? 'executada' : 'pendente'}, exceto [${[...excecoes].join(', ') || '-'}]`);
  res.json({ ok: true, afetadas });
});

module.exports = { router, IS_HOMOLOG };
