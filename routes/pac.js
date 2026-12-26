// ── PAC/DEPLA: DFD (Documento de Formalização de Demanda) ─────────────────────
// Setores lançam itens de demanda dentro de um DFD administrado pelo DEPLA
// (rotina 'pac-gestao'); o gestor de cada setor lança pelos seus itens (rotina
// 'pac-lancamento'). Setor do usuário não é resolvido no requireAuth (seria
// permissão cacheada demais pra algo que muda pouco) — consulta ao vivo aqui.
//
// Extraído de server.js na modularização por módulo — zero mudança de
// comportamento. Cada rota leva `requireModulo('pac')` explícito (em vez do
// antigo `app.use('/api/pac', requireModulo('pac'))` blanket) — ver
// C:\Users\alex.nascimento\.claude\plans\linear-puzzling-rain.md pro motivo
// (evitar reintroduzir a classe de bug de ordem de rota já documentada em
// routes/admin.js). PAC só usa a conexão principal (`db`) — nunca depopDb/anexosDb.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { db } = require('../database');
const { registrarLog, requireModulo, requireRotina, ROTINA_FLAGS_VALIDAS, gerarCodigoPac } = require('../middleware');
const crypto = require('crypto');
// Motor de e-mail (ver mailer.js) — chamadas sempre "fire and forget": nunca
// aguardadas, nunca podem derrubar a rota que as disparou (enfileirar() já
// captura qualquer erro internamente).
const mailer = require('../mailer');
const { gerarPdfOrcamentoDfd, gerarPdfLancamentosDfd, gerarPdfPlanoAnual } = require('../pac-pdf');

const router = express.Router();
const pac = requireModulo('pac');

function setoresDoUsuario(userId) {
  return db.prepare(`SELECT setor_id FROM setor_usuarios WHERE user_id = ?`).all(userId).map(r => r.setor_id);
}

// Restrição gestor→unidade (define quem é "sub-gestor") — mesmo espírito de
// setoresDoUsuario acima: lista vazia = sem restrição, vê/lança em todas as
// unidades do(s) seu(s) setor(es); 1+ linha = restrito só a essas unidades.
function unidadesDoUsuario(userId) {
  return db.prepare(`SELECT unidade_id FROM unidade_usuarios WHERE user_id = ?`).all(userId).map(r => r.unidade_id);
}

// Decide o status inicial de aprovação (+ a trilha de origem) de um item
// novo lançado por sub-gestor (pedido do Alex, 2026-10-21: hierarquia de 2
// aprovações quando ele lança fora do próprio setor de origem — "o gestor
// acima dele" aprova primeiro, só depois o gestor do setor de destino).
// Sem setor_origem_id configurado pro criador (users.setor_origem_id), ou
// lançando pro PRÓPRIO setor de origem, continua 1 aprovação só — zero
// mudança de comportamento pra quem não tem origem definida. Devolve
// { status, setorOrigemId } ou { erro } no caso defensivo de faltar gestor
// designado num dos lados (não deve ocorrer hoje — todo setor já tem
// gestor, ver plano em linear-puzzling-rain.md).
function calcularAprovacaoSubgestor(userId, setorDestinoId) {
  const criador = db.prepare(`SELECT setor_origem_id FROM users WHERE id = ?`).get(userId);
  const setorOrigemId = criador?.setor_origem_id || null;
  if (!setorOrigemId || Number(setorOrigemId) === Number(setorDestinoId)) {
    return { status: 'pendente', setorOrigemId };
  }
  const origem = db.prepare(`SELECT gestor_user_id FROM setores WHERE id = ?`).get(setorOrigemId);
  const destino = db.prepare(`SELECT gestor_user_id FROM setores WHERE id = ?`).get(setorDestinoId);
  if (!origem?.gestor_user_id || !destino?.gestor_user_id) {
    return { erro: 'Não é possível lançar: o setor de origem ou o setor de destino ainda não tem gestor designado. Procure o administrador.' };
  }
  // Mesma pessoa gestora dos 2 lados — 1 aprovação só, não faz ela clicar 2x.
  if (Number(origem.gestor_user_id) === Number(destino.gestor_user_id)) {
    return { status: 'pendente', setorOrigemId };
  }
  return { status: 'pendente_origem', setorOrigemId };
}

// Validação de obrigatoriedade — generaliza o que antes era só
// validarEspecificacaoObjeto() (pedido do Alex, 2026-09-15, revisado em
// 2026-10-20 depois de achar #97/#100 com "Objeto"/"Especificação do
// Objeto" salvos em branco: a versão antiga só validava TAMANHO MÍNIMO da
// descricao_objeto e, se o valor viesse vazio, deixava passar sem erro —
// "obrigatoria=1" nunca era checado de verdade pra nenhuma coluna). Só
// valida a chave que vier PRESENTE no payload (mesmo gate de sempre — não
// bloqueia um rascunho que ainda não chegou nesse campo; "em branco" no
// fechamento continua sendo pego por itensComPendencia, mais abaixo) — é
// isso que permite criar item em branco (valores:{}) e preencher campo a
// campo sem travar no meio do caminho.
// "Especificação do Objeto" com menos de pac_especificacao_min_caracteres
// (default 50) só passa se o item tiver a flag especificacao_sem_minimo
// ligada (pedido do Odiston via PDF, 2026-10-20: "alguns itens não
// necessitam de 50 caracteres" — Alex decidiu meio-termo: continua
// obrigatório por padrão, mas o próprio lançador ou o gestor pode marcar
// "este item não atinge 50 caracteres" pra liberar, sem abrir mão de exigir
// que o campo não fique vazio).
function validarCamposObrigatorios(dfdId, valores, especificacaoSemMinimo) {
  if (!valores) return null;
  const obrigatorias = db.prepare(`
    SELECT c.id, c.slug, c.label FROM dfd_colunas_ativas dca
    JOIN dfd_colunas_catalogo c ON c.id = dca.coluna_id
    WHERE dca.dfd_id = ? AND c.obrigatoria = 1
  `).all(dfdId);
  for (const col of obrigatorias) {
    if (!(col.id in valores)) continue;
    const valor = valores[col.id];
    if (valor == null || String(valor).trim() === '') {
      return { mensagem: `O campo "${col.label}" é obrigatório e não pode ficar em branco.` };
    }
    if (col.slug === 'descricao_objeto' && !especificacaoSemMinimo) {
      const minimo = Number(db.prepare(`SELECT valor FROM config WHERE chave = 'pac_especificacao_min_caracteres'`).get()?.valor) || 50;
      const atual = String(valor).trim().length;
      if (atual < minimo) {
        return { mensagem: `A Especificação do Objeto precisa ter ao menos ${minimo} caracteres (tem ${atual}).`, minimo, atual };
      }
    }
  }
  return null;
}

// Só 1 DFD "em tramitação" (aberto ou em análise) por vez — pedido do Alex,
// 2026-09-15. Em homologação/teste, config.pac_permitir_multiplos_dfds = '1'
// (toggle em Configurações → Parâmetros) libera a válvula de escape.
// excetoId ignora o próprio DFD na contagem — usado ao reabrir (ele já está
// em 'fechado'/'cancelado' nesse ponto, então nunca se conta a si mesmo, mas
// o parâmetro fica aqui pronto pra qualquer outro chamador futuro).
function dfdEmTramitacaoBloqueado(excetoId) {
  const permiteMultiplos = db.prepare(`SELECT valor FROM config WHERE chave = 'pac_permitir_multiplos_dfds'`).get()?.valor === '1';
  if (permiteMultiplos) return false;
  const sql = `SELECT COUNT(*) AS n FROM dfds WHERE status IN ('aberto', 'analise')` + (excetoId ? ` AND id != ?` : '');
  const row = excetoId ? db.prepare(sql).get(excetoId) : db.prepare(sql).get();
  return row.n > 0;
}
const MSG_DFD_EM_TRAMITACAO = 'Já existe um DFD em tramitação (aberto ou em análise) — finalize-o antes de abrir outro. Em homologação, é possível liberar vários DFDs simultâneos em Configurações → Parâmetros.';

// DEPLA (perfil com 'ver' em pac-gestao) enxerga o DFD inteiro (todos os
// setores lado a lado); gestor de setor só o próprio recorte — usado pra
// decidir o filtro nas listagens de DFDs/itens/pedidos.
function temPacGestao(req) {
  if (req.user.username === 'master' || req.user.role === 'consulta') return true;
  if (!req.user.perfil_id) return false;
  const row = db.prepare(`
    SELECT pr.ver AS v FROM perfil_rotinas pr JOIN rotinas r ON r.id = pr.rotina_id
    WHERE pr.perfil_id = ? AND r.slug = 'pac-gestao'
  `).get(req.user.perfil_id);
  return !!(row && row.v);
}

// Como requireRotina, mas aceita a flag em QUALQUER UMA das duas rotinas do
// PAC — usado nas rotas de DFD que tanto o DEPLA quanto o gestor de setor
// precisam alcançar (listar/abrir um DFD, ver colunas do catálogo).
function requireRotinaPac(flag) {
  if (!ROTINA_FLAGS_VALIDAS.has(flag)) throw new Error(`requireRotinaPac: flag inválida "${flag}"`);
  return (req, res, next) => {
    if (req.user.username === 'master' || req.user.role === 'consulta') return next();
    if (!req.user.perfil_id) return res.status(403).json({ error: 'Você não tem um perfil de acesso definido neste módulo. Procure o administrador.' });
    const row = db.prepare(`
      SELECT MAX(pr.${flag}) AS permitido
      FROM perfil_rotinas pr JOIN rotinas r ON r.id = pr.rotina_id
      WHERE pr.perfil_id = ? AND r.slug IN ('pac-gestao', 'pac-lancamento')
    `).get(req.user.perfil_id);
    if (!row || !row.permitido) return res.status(403).json({ error: 'Você não tem essa permissão.' });
    next();
  };
}

// Escrita em itens só com o DFD "aberto" — E o setor do item ainda não tendo
// clicado "Finalizar meu DFD" (dfd_setores.finalizado_em), que trava do mesmo
// jeito que o DFD "em análise" mesmo com o DFD continuando aberto pros OUTROS
// setores (Alex: "o status do DFD global não muda — apenas o registro do
// setor marca que aquele setor concluiu"). "Fechado" nunca aceita escrita. Em
// qualquer um dos dois bloqueios (análise OU setor finalizado), só passa se
// houver um pedido de edição APROVADO e ainda não CONSUMIDO pra aquele
// item+tipo (opts) — usado só no PUT/DELETE de item, não na criação (não
// existe "pedido de inclusão", por isso resolveSetorId sozinho já barra a
// criação sem checar pedido nenhum). Ao passar por um pedido, marca
// req.pedidoConsumir pro handler consumir (uso único) na mesma operação.
function requireDfdEditavel(resolveDfdId, opts = {}) {
  return (req, res, next) => {
    const dfd = db.prepare(`SELECT id, status FROM dfds WHERE id = ?`).get(resolveDfdId(req));
    if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
    // master nunca fica bloqueado por status — pode intervir em qualquer situação.
    if (req.user.username === 'master') { req.dfd = dfd; return next(); }
    if (dfd.status === 'fechado') return res.status(409).json({ error: 'Este DFD está fechado — somente leitura.' });

    const setorId = opts.resolveSetorId ? opts.resolveSetorId(req) : null;
    const setorFinalizado = setorId != null && !!db.prepare(
      `SELECT 1 FROM dfd_setores WHERE dfd_id = ? AND setor_id = ? AND finalizado_em IS NOT NULL`
    ).get(dfd.id, setorId);

    if (dfd.status === 'aberto' && !setorFinalizado) { req.dfd = dfd; return next(); }

    if (opts.resolveItemId) {
      const pedido = db.prepare(`
        SELECT id FROM dfd_pedidos_edicao
        WHERE item_id = ? AND tipo = ? AND status = 'aprovado' AND consumido_em IS NULL
        ORDER BY id DESC LIMIT 1
      `).get(opts.resolveItemId(req), opts.tipo);
      if (pedido) { req.dfd = dfd; req.pedidoConsumir = pedido.id; return next(); }
    }
    return res.status(409).json({
      error: setorFinalizado
        ? 'Você já finalizou o lançamento deste setor — solicite um pedido de edição ao DEPLA.'
        : 'DFD em análise — solicite um pedido de edição.',
      pedeEdicao: true,
    });
  };
}

// Setor(es) do usuário logado — o frontend de Lançamento usa isso pra saber em
// nome de qual setor lançar um item novo. Master não pertence a setor nenhum
// de verdade, mas precisa poder agir em qualquer um (mesmo bypass de sempre).
router.get('/api/pac/meus-setores', pac, requireRotinaPac('ver'), (req, res) => {
  if (req.user.username === 'master') {
    return res.json(db.prepare(`SELECT id, nome FROM setores WHERE ativo = 1 ORDER BY ordem`).all());
  }
  const ids = setoresDoUsuario(req.user.user_id);
  if (!ids.length) return res.json([]);
  const ph = ids.map(() => '?').join(',');
  res.json(db.prepare(`SELECT id, nome FROM setores WHERE id IN (${ph}) AND ativo = 1 ORDER BY ordem`).all(...ids));
});

// Autoatendimento de "setor padrão" removido (v4.22.2, pedido do Alex,
// 2026-09-15: "campo que se ficar como está não será usado") — a ordem de
// GET /api/pac/meus-setores já vem de `setores.ordem` (admin), sem precisar
// de escolha do usuário. Coluna users.setor_default_id fica sem uso.

// ── PAC: setores (cadastro do DEPLA) ──────────────────────────────────────────

router.get('/api/pac/setores', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT s.id, s.nome, s.sigla, s.ativo, s.ordem, s.gestor_user_id,
           u.nome_completo AS gestor_nome, u.username AS gestor_username
    FROM setores s LEFT JOIN users u ON u.id = s.gestor_user_id
    ORDER BY s.ordem
  `).all());
});

// Gestor único do setor (pedido do Alex, 2026-10-20: "o sub gestor sempre
// para onde ele lançar precisa de autorização do gestor da área") — NULL
// mantém o comportamento de sempre (qualquer membro do setor aprova
// pendência de sub-gestor); definido, só essa pessoa aprova/rejeita (ver
// PATCH /api/pac/itens/:id/aprovacao). Exige que a pessoa já esteja
// vinculada ao setor (setor_usuarios) — evita apontar gestor de fora.
router.patch('/api/pac/setores/:id/gestor', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const setor = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(req.params.id);
  if (!setor) return res.status(404).json({ error: 'Setor não encontrado' });
  const { user_id } = req.body || {};
  if (user_id) {
    const vinculado = db.prepare(`SELECT 1 FROM setor_usuarios WHERE setor_id = ? AND user_id = ?`).get(req.params.id, user_id);
    if (!vinculado) return res.status(400).json({ error: 'O gestor designado precisa estar vinculado a este setor.' });
  }
  db.prepare(`UPDATE setores SET gestor_user_id = ? WHERE id = ?`).run(user_id || null, req.params.id);
  registrarLog(req, 'PAC', 'SETOR_GESTOR', `${user_id ? 'Designou' : 'Removeu'} gestor do setor "${setor.nome}"`);
  res.json({ ok: true });
});

router.post('/api/pac/setores', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const { nome, sigla, ordem } = req.body || {};
  if (!nome) return res.status(400).json({ error: 'Nome é obrigatório' });
  try {
    const info = db.prepare(`INSERT INTO setores (nome, sigla, ordem) VALUES (?, ?, ?)`)
      .run(String(nome).trim(), sigla ? String(sigla).trim() : null, ordem || 0);
    registrarLog(req, 'PAC', 'CRIOU_SETOR', `Criou o setor "${nome}"`);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Já existe um setor com esse nome' });
  }
});

router.put('/api/pac/setores/:id', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const setor = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(req.params.id);
  if (!setor) return res.status(404).json({ error: 'Setor não encontrado' });
  const { nome, sigla, ordem } = req.body || {};
  if (nome !== undefined) db.prepare(`UPDATE setores SET nome = ? WHERE id = ?`).run(String(nome).trim(), req.params.id);
  if (sigla !== undefined) db.prepare(`UPDATE setores SET sigla = ? WHERE id = ?`).run(sigla ? String(sigla).trim() : null, req.params.id);
  if (ordem !== undefined) db.prepare(`UPDATE setores SET ordem = ? WHERE id = ?`).run(ordem, req.params.id);
  registrarLog(req, 'PAC', 'EDITOU_SETOR', `Editou o setor "${setor.nome}"`);
  res.json({ ok: true });
});

router.patch('/api/pac/setores/:id/ativo', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const setor = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(req.params.id);
  if (!setor) return res.status(404).json({ error: 'Setor não encontrado' });
  db.prepare(`UPDATE setores SET ativo = ? WHERE id = ?`).run(req.body?.ativo ? 1 : 0, req.params.id);
  registrarLog(req, 'PAC', 'SETOR_ATIVO', `${req.body?.ativo ? 'Ativou' : 'Desativou'} o setor "${setor.nome}"`);
  res.json({ ok: true });
});

router.get('/api/pac/setores/:id/usuarios', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.username, u.nome_completo,
           EXISTS(SELECT 1 FROM setor_usuarios su WHERE su.setor_id = ? AND su.user_id = u.id) AS vinculado
    FROM users u WHERE u.username != 'master' AND u.ativo = 1 ORDER BY u.username
  `).all(req.params.id));
});

router.put('/api/pac/setores/:id/usuarios', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { user_id, vinculado } = req.body || {};
  if (vinculado) {
    try { db.prepare(`INSERT INTO setor_usuarios (setor_id, user_id) VALUES (?, ?)`).run(req.params.id, user_id); } catch {}
  } else {
    db.prepare(`DELETE FROM setor_usuarios WHERE setor_id = ? AND user_id = ?`).run(req.params.id, user_id);
    // Limpeza defensiva — se a pessoa desvinculada era o gestor designado
    // do setor, não pode sobrar um gestor "órfão" (apontado, mas sem acesso).
    db.prepare(`UPDATE setores SET gestor_user_id = NULL WHERE id = ? AND gestor_user_id = ?`).run(req.params.id, user_id);
  }
  registrarLog(req, 'PAC', 'SETOR_USUARIO', `${vinculado ? 'Vinculou' : 'Desvinculou'} usuário #${user_id} ao setor #${req.params.id}`);
  res.json({ ok: true });
});

// ── PAC: parâmetros (listas de dropdown das colunas do DFD) ───────────────────

// Leitura liberada pra quem acessa QUALQUER rotina do PAC — o gestor de setor
// (só pac-lancamento) precisa das listas pra preencher os <select> dos itens;
// escrita continua exclusiva do DEPLA (pac-gestao), logo abaixo.
router.get('/api/pac/parametros', pac, requireRotinaPac('ver'), (req, res) => {
  const { lista } = req.query;
  const rows = lista
    ? db.prepare(`SELECT id, lista, valor, ordem, ativo FROM dfd_parametros_lista WHERE lista = ? ORDER BY ordem`).all(lista)
    : db.prepare(`SELECT id, lista, valor, ordem, ativo FROM dfd_parametros_lista ORDER BY lista, ordem`).all();
  res.json(rows);
});

// Catálogo das LISTAS em si (não os valores de dentro delas, ver acima) —
// pedido do Alex, 2026-10-02: "o que quero ativar ou inativar é SubItem
// [...] e não os valores dela". Puramente organizacional — nenhuma tela de
// Lançamento lê isto, só a aba Parâmetros do admin (ver dfd_parametros_categorias
// em database.js). Todas as categorias voltam sempre (ativas e inativas),
// igual Departamentos/Módulos/Rotinas já fazem — a tela decide se marca
// "(inativa)" em vez de escondê-la.
router.get('/api/pac/parametros/categorias', pac, requireRotinaPac('ver'), (req, res) => {
  res.json(db.prepare(`SELECT slug, label, ordem, ativo FROM dfd_parametros_categorias ORDER BY ordem`).all());
});

router.put('/api/pac/parametros/categorias/:slug', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const c = db.prepare(`SELECT label FROM dfd_parametros_categorias WHERE slug = ?`).get(req.params.slug);
  if (!c) return res.status(404).json({ error: 'Não encontrado' });
  const { ativo } = req.body || {};
  if (ativo !== undefined) db.prepare(`UPDATE dfd_parametros_categorias SET ativo = ? WHERE slug = ?`).run(ativo ? 1 : 0, req.params.slug);
  registrarLog(req, 'PAC', 'EDITOU_CATEGORIA_PARAMETRO', `${ativo ? 'Ativou' : 'Desativou'} a lista "${c.label}"`);
  res.json({ ok: true });
});

router.post('/api/pac/parametros', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const { lista, valor, ordem } = req.body || {};
  if (!lista || !valor) return res.status(400).json({ error: 'Lista e valor são obrigatórios' });
  try {
    const info = db.prepare(`INSERT INTO dfd_parametros_lista (lista, valor, ordem) VALUES (?, ?, ?)`)
      .run(String(lista).trim(), String(valor).trim(), ordem || 0);
    registrarLog(req, 'PAC', 'CRIOU_PARAMETRO', `Criou "${valor}" na lista "${lista}"`);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Este valor já existe nessa lista' });
  }
});

router.put('/api/pac/parametros/:id', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const p = db.prepare(`SELECT valor FROM dfd_parametros_lista WHERE id = ?`).get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Não encontrado' });
  const { valor, ordem, ativo } = req.body || {};
  if (valor !== undefined) db.prepare(`UPDATE dfd_parametros_lista SET valor = ? WHERE id = ?`).run(String(valor).trim(), req.params.id);
  if (ordem !== undefined) db.prepare(`UPDATE dfd_parametros_lista SET ordem = ? WHERE id = ?`).run(ordem, req.params.id);
  if (ativo !== undefined) db.prepare(`UPDATE dfd_parametros_lista SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
  registrarLog(req, 'PAC', 'EDITOU_PARAMETRO', `Editou "${p.valor}"`);
  res.json({ ok: true });
});

router.delete('/api/pac/parametros/:id', pac, requireRotina('pac-gestao', 'excluir'), (req, res) => {
  const p = db.prepare(`SELECT valor FROM dfd_parametros_lista WHERE id = ?`).get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Não encontrado' });
  try {
    db.prepare(`DELETE FROM dfd_parametros_lista WHERE id = ?`).run(req.params.id);
    registrarLog(req, 'PAC', 'EXCLUIU_PARAMETRO', `Excluiu "${p.valor}"`);
    res.json({ ok: true });
  } catch {
    res.status(400).json({ error: 'Este valor está em uso.' });
  }
});

// ── PAC: Unidades (filiais físicas da CeasaMinas) ─────────────────────────────
// Mesmo espírito de /api/pac/parametros acima, mas com dado estruturado
// (nome + código IBGE + CEP + estado) — pedido do Alex, 2026-09-22. Exposto
// dentro da aba Parâmetros no front (não é uma aba nova).
router.get('/api/pac/unidades', pac, requireRotinaPac('ver'), (req, res) => {
  res.json(db.prepare(`SELECT id, nome, codigo_ibge, cep, estado, ordem, ativo FROM unidades ORDER BY ordem`).all());
});

router.post('/api/pac/unidades', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const { nome, codigo_ibge, cep, estado, ordem } = req.body || {};
  if (!nome || !String(nome).trim()) return res.status(400).json({ error: 'Nome é obrigatório' });
  try {
    const info = db.prepare(`INSERT INTO unidades (nome, codigo_ibge, cep, estado, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run(String(nome).trim(), codigo_ibge ? String(codigo_ibge).trim() : null, cep ? String(cep).trim() : null, estado ? String(estado).trim() : null, ordem || 0);
    registrarLog(req, 'PAC', 'CRIOU_UNIDADE', `Criou a unidade "${nome}"`);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Já existe uma unidade com este nome' });
  }
});

router.put('/api/pac/unidades/:id', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const u = db.prepare(`SELECT nome FROM unidades WHERE id = ?`).get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Não encontrada' });
  const { nome, codigo_ibge, cep, estado, ordem, ativo } = req.body || {};
  if (nome !== undefined) db.prepare(`UPDATE unidades SET nome = ? WHERE id = ?`).run(String(nome).trim(), req.params.id);
  if (codigo_ibge !== undefined) db.prepare(`UPDATE unidades SET codigo_ibge = ? WHERE id = ?`).run(codigo_ibge ? String(codigo_ibge).trim() : null, req.params.id);
  if (cep !== undefined) db.prepare(`UPDATE unidades SET cep = ? WHERE id = ?`).run(cep ? String(cep).trim() : null, req.params.id);
  if (estado !== undefined) db.prepare(`UPDATE unidades SET estado = ? WHERE id = ?`).run(estado ? String(estado).trim() : null, req.params.id);
  if (ordem !== undefined) db.prepare(`UPDATE unidades SET ordem = ? WHERE id = ?`).run(ordem, req.params.id);
  if (ativo !== undefined) db.prepare(`UPDATE unidades SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
  registrarLog(req, 'PAC', 'EDITOU_UNIDADE', `Editou a unidade "${u.nome}"`);
  res.json({ ok: true });
});

router.delete('/api/pac/unidades/:id', pac, requireRotina('pac-gestao', 'excluir'), (req, res) => {
  const u = db.prepare(`SELECT nome FROM unidades WHERE id = ?`).get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Não encontrada' });
  try {
    db.prepare(`DELETE FROM unidades WHERE id = ?`).run(req.params.id);
    registrarLog(req, 'PAC', 'EXCLUIU_UNIDADE', `Excluiu a unidade "${u.nome}"`);
    res.json({ ok: true });
  } catch {
    res.status(400).json({ error: 'Esta unidade está em uso — desative-a em vez de excluir.' });
  }
});

// Vínculo usuário↔unidade — restrição gestor→unidade (define quem é
// sub-gestor). Mesmo padrão de setor_usuarios/DETIN "Acesso por Setor"
// (routes/detin.js), 1 nível abaixo. Sem vínculo = vê/lança em todas as
// unidades (comportamento de hoje, sem mudança pra quem não usar isto).
// Lista só quem já tem o perfil "Sub-gestor DEPLA" atribuído no módulo PAC
// (Admin > Usuários) — essa tela decide SÓ a unidade, não quem é sub-gestor
// (isso é o perfil). Sem o perfil, marcar aqui não dá acesso nenhum de
// verdade (a rotina pac-lancamento é quem abre a porta).
router.get('/api/pac/unidades/:id/usuarios', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const usuarios = db.prepare(`
    SELECT u.id, u.username, u.nome_completo, u.setor_origem_id,
           EXISTS(SELECT 1 FROM unidade_usuarios uu WHERE uu.unidade_id = ? AND uu.user_id = u.id) AS vinculado
    FROM users u
    JOIN user_modulos um ON um.user_id = u.id
    JOIN modulos m ON m.id = um.modulo_id AND m.slug = 'pac'
    JOIN perfis p ON p.id = um.perfil_id AND p.nome = 'Sub-gestor DEPLA'
    WHERE u.ativo = 1 ORDER BY COALESCE(u.nome_completo, u.username)
  `).all(req.params.id);
  // Setores que cada um já tem acesso (setor_usuarios) — é dentre esses que
  // dá pra escolher o "setor de origem" (ver PATCH .../usuarios/:id/setor-origem).
  const ids = usuarios.map(u => u.id);
  const setoresPorUsuario = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`
      SELECT su.user_id, s.id, s.nome FROM setor_usuarios su JOIN setores s ON s.id = su.setor_id
      WHERE su.user_id IN (${ph}) ORDER BY s.nome
    `).all(...ids).forEach(r => { (setoresPorUsuario[r.user_id] ??= []).push({ id: r.id, nome: r.nome }); });
  }
  res.json(usuarios.map(u => ({ ...u, setores_disponiveis: setoresPorUsuario[u.id] || [] })));
});

// Setor de origem (gestor direto) do sub-gestor (pedido do Alex, 2026-10-21)
// — exige que o setor escolhido já esteja entre os que ele tem acesso
// (setor_usuarios), mesma regra de "já vinculado" usada em .../setores/:id/gestor.
router.patch('/api/pac/usuarios/:id/setor-origem', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { setor_id } = req.body || {};
  if (setor_id) {
    const vinculado = db.prepare(`SELECT 1 FROM setor_usuarios WHERE setor_id = ? AND user_id = ?`).get(setor_id, req.params.id);
    if (!vinculado) return res.status(400).json({ error: 'O setor de origem precisa ser um setor que esse usuário já tem acesso.' });
  }
  db.prepare(`UPDATE users SET setor_origem_id = ? WHERE id = ?`).run(setor_id || null, req.params.id);
  registrarLog(req, 'PAC', 'SETOR_ORIGEM', `${setor_id ? 'Definiu' : 'Removeu'} setor de origem do usuário #${req.params.id}`);
  res.json({ ok: true });
});
router.put('/api/pac/unidades/:id/usuarios', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { user_id, vinculado } = req.body || {};
  if (vinculado) {
    try { db.prepare(`INSERT INTO unidade_usuarios (unidade_id, user_id) VALUES (?, ?)`).run(req.params.id, user_id); } catch {}
  } else {
    db.prepare(`DELETE FROM unidade_usuarios WHERE unidade_id = ? AND user_id = ?`).run(req.params.id, user_id);
  }
  registrarLog(req, 'PAC', 'UNIDADE_USUARIO', `${vinculado ? 'Vinculou' : 'Desvinculou'} usuário #${user_id} à unidade #${req.params.id}`);
  res.json({ ok: true });
});

// ── PAC: Orçamento (pedido do Alex, 2026-09-24) ───────────────────────────────
// Gestão > Administração > Orçamentos. Um orçamento é 1 linha por Natureza
// (mesma string usada em dfd_itens.natureza_consolidacao); um DFD referencia
// UM orçamento (dfds.orcamento_id, obrigatório pra Iniciar Consolidação, ver
// POST /gerar-consolidacao). A comparação "usado x orçado" soma só os itens
// DAQUELE DFD (confirmado pelo Alex — não é cumulativo entre DFDs).

router.get('/api/pac/orcamentos', pac, requireRotinaPac('ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT o.id, o.nome, o.ativo,
      (SELECT COUNT(*) FROM orcamento_naturezas n WHERE n.orcamento_id = o.id) AS naturezas_count,
      (SELECT COALESCE(SUM(valor), 0) FROM orcamento_naturezas n WHERE n.orcamento_id = o.id) AS total
    FROM orcamentos o ORDER BY o.ativo DESC, o.nome
  `).all());
});

router.post('/api/pac/orcamentos', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const { nome } = req.body || {};
  if (!nome || !String(nome).trim()) return res.status(400).json({ error: 'Nome é obrigatório' });
  try {
    const info = db.prepare(`INSERT INTO orcamentos (nome, criado_por) VALUES (?, ?)`).run(String(nome).trim(), req.user.user_id);
    registrarLog(req, 'PAC', 'CRIOU_ORCAMENTO', `Criou o orçamento "${nome}"`);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Já existe um orçamento com este nome' });
  }
});

router.put('/api/pac/orcamentos/:id', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const o = db.prepare(`SELECT nome FROM orcamentos WHERE id = ?`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Não encontrado' });
  const { nome, ativo } = req.body || {};
  if (nome !== undefined) db.prepare(`UPDATE orcamentos SET nome = ? WHERE id = ?`).run(String(nome).trim(), req.params.id);
  if (ativo !== undefined) db.prepare(`UPDATE orcamentos SET ativo = ? WHERE id = ?`).run(ativo ? 1 : 0, req.params.id);
  registrarLog(req, 'PAC', 'EDITOU_ORCAMENTO', `Editou o orçamento "${o.nome}"`);
  res.json({ ok: true });
});

router.delete('/api/pac/orcamentos/:id', pac, requireRotina('pac-gestao', 'excluir'), (req, res) => {
  const o = db.prepare(`SELECT nome FROM orcamentos WHERE id = ?`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Não encontrado' });
  try {
    db.prepare(`DELETE FROM orcamentos WHERE id = ?`).run(req.params.id);
    registrarLog(req, 'PAC', 'EXCLUIU_ORCAMENTO', `Excluiu o orçamento "${o.nome}"`);
    res.json({ ok: true });
  } catch {
    res.status(400).json({ error: 'Este orçamento está em uso por algum DFD — desative-o em vez de excluir.' });
  }
});

// Linhas de natureza do orçamento — sempre a lista COMPLETA de naturezas
// ativas (LEFT JOIN), com valor 0 pras que ainda não foram definidas nesse
// orçamento específico. Facilita editar tudo numa tela só, sem precisar
// "adicionar linha" natureza por natureza.
router.get('/api/pac/orcamentos/:id/naturezas', pac, requireRotinaPac('ver'), (req, res) => {
  const o = db.prepare(`SELECT id FROM orcamentos WHERE id = ?`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Não encontrado' });
  res.json(db.prepare(`
    SELECT l.valor AS natureza, COALESCE(n.valor, 0) AS valor
    FROM dfd_parametros_lista l
    LEFT JOIN orcamento_naturezas n ON n.orcamento_id = ? AND n.natureza = l.valor
    WHERE l.lista = 'natureza' AND l.ativo = 1
    ORDER BY l.ordem
  `).all(req.params.id));
});

router.put('/api/pac/orcamentos/:id/naturezas', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const o = db.prepare(`SELECT nome FROM orcamentos WHERE id = ?`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Não encontrado' });
  const { naturezas } = req.body || {};
  if (!naturezas || typeof naturezas !== 'object') return res.status(400).json({ error: 'Naturezas inválidas' });
  const upsert = db.prepare(`
    INSERT INTO orcamento_naturezas (orcamento_id, natureza, valor) VALUES (?, ?, ?)
    ON CONFLICT(orcamento_id, natureza) DO UPDATE SET valor = excluded.valor
  `);
  Object.entries(naturezas).forEach(([natureza, valor]) => {
    upsert.run(req.params.id, natureza, Number(valor) || 0);
  });
  registrarLog(req, 'PAC', 'EDITOU_ORCAMENTO_NATUREZAS', `Atualizou valores do orçamento "${o.nome}"`);
  res.json({ ok: true });
});

// Comparação "usado x orçado" pro DFD — soma dfd_itens.valor_estimado (única
// coluna monetária do item) agrupado por natureza_consolidacao, só entre os
// itens DESTE DFD (não cumulativo, ver comentário no topo da seção). Item
// cancelado/excluído não entra na soma (não representa mais gasto real).
//
// Pedido do Alex, 2026-09-30: só a parcela TU+MLP do item entra no "Usado"
// comparado contra o Orçado — RDC é rateio de outra natureza de despesa e
// fica de fora do cálculo, aparecendo só como total informativo
// (valor_rdc). Reaproveita splitPorFonte() (mesma função que já faz essa
// separação pra tela de Acompanhamento, ver linha ~1762) em vez de inventar
// lógica de rateio nova.
router.get('/api/pac/dfds/:id/orcamento', pac, requireRotinaPac('ver'), (req, res) => {
  const dfd = db.prepare(`SELECT id, orcamento_id FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (!dfd.orcamento_id) return res.status(400).json({ error: 'Este DFD não tem orçamento definido.' });
  const valorCol = colunaId('valor_estimado');
  const fonteCol = colunaId('fonte_pagadora');
  const linhas = db.prepare(`SELECT natureza, valor FROM orcamento_naturezas WHERE orcamento_id = ?`).all(dfd.orcamento_id);
  const usadoPorNatureza = {};
  const rdcPorNatureza = {};
  if (valorCol) {
    db.prepare(`
      SELECT di.natureza_consolidacao AS natureza, COALESCE(v.valor, 0) AS valor, f.valor AS fonte
      FROM dfd_itens di
      LEFT JOIN dfd_itens_valores v ON v.item_id = di.id AND v.coluna_id = ?
      LEFT JOIN dfd_itens_valores f ON f.item_id = di.id AND f.coluna_id = ?
      WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado' AND di.natureza_consolidacao IS NOT NULL
    `).all(valorCol, fonteCol, req.params.id).forEach(r => {
      const { tuMlp, rdc } = splitPorFonte(r.fonte, Number(r.valor) || 0);
      usadoPorNatureza[r.natureza] = (usadoPorNatureza[r.natureza] || 0) + tuMlp;
      rdcPorNatureza[r.natureza] = (rdcPorNatureza[r.natureza] || 0) + rdc;
    });
  }
  res.json(linhas.map(l => ({
    natureza: l.natureza,
    valor_orcado: l.valor,
    valor_usado: usadoPorNatureza[l.natureza] || 0,
    valor_rdc: rdcPorNatureza[l.natureza] || 0,
  })));
});

// "Quem está somando" — itens deste DFD com esta natureza, maior valor primeiro.
// natureza opcional (pedido do Alex, 2026-09-24): sem ela, devolve TODOS os
// itens com natureza preenchida do DFD, ordenados por natureza — usado pela
// "Tela 2" (resumo por Setor e PAC) da aba DFDs, que mostra tudo de uma vez
// em vez de precisar clicar "Quem soma" natureza por natureza.
router.get('/api/pac/dfds/:id/orcamento/itens', pac, requireRotinaPac('ver'), (req, res) => {
  const natureza = req.query.natureza;
  const valorCol = colunaId('valor_estimado');
  const descCol = colunaId('descricao_objeto');
  const fonteCol = colunaId('fonte_pagadora');
  const itens = db.prepare(`
    SELECT di.id, di.numero_pac, di.codigo_pac, di.natureza_consolidacao AS natureza, s.nome AS setor_nome,
      COALESCE(vv.valor, 0) AS valor, vd.valor AS descricao, vf.valor AS fonte_pagadora
    FROM dfd_itens di
    JOIN setores s ON s.id = di.setor_id
    LEFT JOIN dfd_itens_valores vv ON vv.item_id = di.id AND vv.coluna_id = ?
    LEFT JOIN dfd_itens_valores vd ON vd.item_id = di.id AND vd.coluna_id = ?
    LEFT JOIN dfd_itens_valores vf ON vf.item_id = di.id AND vf.coluna_id = ?
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado' AND di.natureza_consolidacao IS NOT NULL
      ${natureza ? 'AND di.natureza_consolidacao = ?' : ''}
    ORDER BY di.natureza_consolidacao, CAST(COALESCE(vv.valor, 0) AS REAL) DESC
  `).all(...(natureza ? [valorCol, descCol, fonteCol, req.params.id, natureza] : [valorCol, descCol, fonteCol, req.params.id]));
  // Fonte Pagadora (TU/RDC/MLP, ou rateio {"TU":50,"MLP":30,"RDC":20}) decide
  // quanto do valor do item conta pra orçamento (TU+MLP) x quanto é RDC —
  // mesma regra de negócio do Alex, 2026-09-30, aplicada com splitPorFonte()
  // (já usada em Acompanhamento) pra não duplicar a lógica de rateio.
  res.json(itens.map(i => {
    const { tuMlp, rdc } = splitPorFonte(i.fonte_pagadora, Number(i.valor) || 0);
    return { ...i, valor_tu_mlp: tuMlp, valor_rdc: rdc };
  }));
});

// Relatório de Orçamento do DFD (pedido do Alex, 2026-09-24: "O detalhado
// nao e a aba quem consome, e um relatorio proprio para analise com todo
// detalhamento" + "relatorios de orcamento completo mesmo quando nao tem
// gasto sobre o orcado") — combina resumo (Orçado/Consumido/Saldo por
// natureza, TODAS as linhas do orçamento, mesmo as com consumido zero) com
// o detalhamento item a item de cada natureza, tudo numa resposta só. Usado
// pela tela de relatório da aba DFDs e pelo PDF (mesma função monta os
// dados pros dois).
function montarRelatorioOrcamentoDfd(dfdId) {
  const dfd = db.prepare(`SELECT id, titulo, ano_base, orcamento_id FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return null;
  if (!dfd.orcamento_id) return { erro: 'Este DFD não tem orçamento definido.' };
  const orcamento = db.prepare(`SELECT nome FROM orcamentos WHERE id = ?`).get(dfd.orcamento_id);
  const valorCol = colunaId('valor_estimado');
  const descCol = colunaId('descricao_objeto');
  const fonteCol = colunaId('fonte_pagadora');
  const linhasOrcamento = db.prepare(`SELECT natureza, valor FROM orcamento_naturezas WHERE orcamento_id = ? ORDER BY natureza`).all(dfd.orcamento_id);
  const todosItens = valorCol ? db.prepare(`
    SELECT di.natureza_consolidacao AS natureza, di.numero_pac, di.codigo_pac, s.nome AS setor_nome,
      COALESCE(vv.valor, 0) AS valor, vd.valor AS descricao, vf.valor AS fonte_pagadora
    FROM dfd_itens di
    JOIN setores s ON s.id = di.setor_id
    LEFT JOIN dfd_itens_valores vv ON vv.item_id = di.id AND vv.coluna_id = ?
    LEFT JOIN dfd_itens_valores vd ON vd.item_id = di.id AND vd.coluna_id = ?
    LEFT JOIN dfd_itens_valores vf ON vf.item_id = di.id AND vf.coluna_id = ?
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado' AND di.natureza_consolidacao IS NOT NULL
    ORDER BY CAST(COALESCE(vv.valor, 0) AS REAL) DESC
  `).all(valorCol, descCol, fonteCol, dfdId) : [];
  // Fonte Pagadora do item separa TU+MLP (conta pro Usado/Saldo do
  // orçamento) de RDC (fica de fora do cálculo, só informativo) — pedido do
  // Alex, 2026-09-30, mesma regra de splitPorFonte() já usada em
  // Acompanhamento.
  todosItens.forEach(i => {
    const { tuMlp, rdc } = splitPorFonte(i.fonte_pagadora, Number(i.valor) || 0);
    i.valor_tu_mlp = tuMlp;
    i.valor_rdc = rdc;
  });
  const itensPorNatureza = {};
  todosItens.forEach(i => { (itensPorNatureza[i.natureza] ??= []).push(i); });
  const naturezas = linhasOrcamento.map(l => {
    const itens = itensPorNatureza[l.natureza] || [];
    const valor_usado = itens.reduce((s, i) => s + i.valor_tu_mlp, 0);
    const valor_rdc = itens.reduce((s, i) => s + i.valor_rdc, 0);
    return { natureza: l.natureza, valor_orcado: l.valor, valor_usado, valor_rdc, saldo: l.valor - valor_usado, itens };
  });
  return {
    dfd: { id: dfd.id, titulo: dfd.titulo, ano_base: dfd.ano_base },
    orcamento_nome: orcamento?.nome || null,
    naturezas,
  };
}

router.get('/api/pac/dfds/:id/orcamento/relatorio', pac, requireRotinaPac('ver'), (req, res) => {
  const dados = montarRelatorioOrcamentoDfd(req.params.id);
  if (!dados) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dados.erro) return res.status(400).json({ error: dados.erro });
  res.json(dados);
});

router.get('/api/pac/dfds/:id/orcamento/relatorio/pdf', pac, requireRotinaPac('ver'), async (req, res) => {
  const dados = montarRelatorioOrcamentoDfd(req.params.id);
  if (!dados) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dados.erro) return res.status(400).json({ error: dados.erro });
  try {
    const nomeGerador = req.user.nome_completo || req.user.username;
    const tipo = ['tu_mlp', 'rdc', 'combinado'].includes(req.query.tipo) ? req.query.tipo : 'combinado';
    const pdfBuffer = await gerarPdfOrcamentoDfd(dados, nomeGerador, tipo);
    registrarLog(req, 'PAC', 'GEROU_RELATORIO_ORCAMENTO', `Gerou o relatório de orçamento do DFD "${dados.dfd.titulo}" #${dados.dfd.id}`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="orcamento-dfd-${dados.dfd.id}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) {
    console.error('[pac] erro gerando relatório de orçamento:', e);
    res.status(500).json({ error: 'Erro ao gerar o relatório.' });
  }
});

// ── PAC: catálogo de colunas (fixo, só leitura) ───────────────────────────────

router.get('/api/pac/colunas', pac, requireRotinaPac('ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT id, slug, label, grupo, tipo_input, lista, obrigatoria, ordem_padrao
    FROM dfd_colunas_catalogo WHERE ativa = 1 ORDER BY ordem_padrao
  `).all());
});

// ── PAC: autocomplete a partir do histórico (pedido do Odiston via PDF,
// 2026-10-20: "padronização dos itens que serão adicionados") — mesmo
// componente de front já usado no SECOP (public/js/autocomplete.js,
// /api/autocomplete/:campo), adaptado aqui porque os valores do PAC vivem
// num modelo EAV (dfd_itens_valores.valor por coluna_id), não 1 coluna fixa
// por tabela como lá. Olha TODOS os DFDs (não só o atual) — é exatamente
// isso que padroniza entre DFDs diferentes, pedido explícito do Odiston.
router.get('/api/pac/autocomplete/:slug', pac, requireRotinaPac('ver'), (req, res) => {
  const col = db.prepare(`SELECT id FROM dfd_colunas_catalogo WHERE slug = ?`).get(req.params.slug);
  if (!col) return res.status(404).json({ error: 'Campo desconhecido' });
  const rows = db.prepare(`
    SELECT valor AS v, COUNT(*) AS n FROM dfd_itens_valores
    WHERE coluna_id = ? AND valor IS NOT NULL AND TRIM(valor) != ''
    GROUP BY valor ORDER BY n DESC, valor ASC LIMIT 200
  `).all(col.id);
  res.json(rows.map(r => r.v));
});

// ── PAC: DFDs ──────────────────────────────────────────────────────────────

router.get('/api/pac/dfds', pac, requireRotinaPac('ver'), (req, res) => {
  let rows;
  if (temPacGestao(req)) {
    // DEPLA/master: contagem de TODOS os itens do DFD (todos os setores).
    rows = db.prepare(`
      SELECT d.*, u.username AS cancelado_por_username,
        (SELECT COUNT(*) FROM dfd_itens WHERE dfd_id = d.id AND excluido_em IS NULL) AS itens_count
      FROM dfds d LEFT JOIN users u ON u.id = d.cancelado_por
      ORDER BY d.ano_base DESC, d.id DESC
    `).all();
  } else if (unidadesDoUsuario(req.user.user_id).length) {
    // Sub-gestor DEPLA (papel próprio, independente de setor_usuarios — ver
    // unidade_usuarios): enxerga os DFDs onde a UNIDADE dele participa,
    // nunca por setor (ele não pertence a nenhum). Contagem = só o que ELE
    // MESMO lançou (nunca vê o lançamento do gestor oficial do setor).
    const minhas = unidadesDoUsuario(req.user.user_id);
    const ph = minhas.map(() => '?').join(',');
    rows = db.prepare(`
      SELECT DISTINCT d.*,
        (SELECT COUNT(*) FROM dfd_itens WHERE dfd_id = d.id AND excluido_em IS NULL AND criado_por = ?) AS itens_count
      FROM dfds d JOIN dfd_unidades du ON du.dfd_id = d.id
      WHERE du.unidade_id IN (${ph}) ORDER BY d.ano_base DESC, d.id DESC
    `).all(req.user.user_id, ...minhas);
  } else {
    const meus = setoresDoUsuario(req.user.user_id);
    if (!meus.length) return res.json([]);
    const ph = meus.map(() => '?').join(',');
    // Gestor de setor: contagem só dos itens do(s) próprio(s) setor(es) —
    // mesmo filtro que GET /api/pac/dfds/:id/itens já usa.
    rows = db.prepare(`
      SELECT DISTINCT d.*,
        (SELECT COUNT(*) FROM dfd_itens WHERE dfd_id = d.id AND excluido_em IS NULL AND setor_id IN (${ph})) AS itens_count
      FROM dfds d JOIN dfd_setores ds ON ds.dfd_id = d.id
      WHERE ds.setor_id IN (${ph}) ORDER BY d.ano_base DESC, d.id DESC
    `).all(...meus, ...meus);
  }
  res.json(rows);
});

router.post('/api/pac/dfds', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const { ano_base, titulo, descricao, data_entrega, data_encerramento } = req.body || {};
  if (!ano_base || !titulo) return res.status(400).json({ error: 'Ano base e título são obrigatórios' });
  // Obrigatório pra DFD NOVO (pedido do Alex, 2026-09-07) — DFDs criados
  // antes desta versão continuam com data_entrega NULL, sem retroatividade.
  if (!data_entrega) return res.status(400).json({ error: 'Data de vencimento (entrega) é obrigatória' });
  // Data de encerramento (pedido do Alex, 2026-09-22) — data MÁXIMA pro DEPLA
  // fechar o DFD, diferente da vencimento (que é do SETOR pra lançar). Mesmo
  // espírito "sem retroatividade" — só obrigatória pra DFD NOVO.
  if (!data_encerramento) return res.status(400).json({ error: 'Data de encerramento é obrigatória' });
  if (dfdEmTramitacaoBloqueado()) return res.status(409).json({ error: MSG_DFD_EM_TRAMITACAO });
  const info = db.prepare(`INSERT INTO dfds (ano_base, titulo, descricao, data_entrega, data_encerramento, criado_por) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(ano_base, String(titulo).trim(), descricao ? String(descricao).trim() : null, String(data_entrega), String(data_encerramento), req.user.user_id);
  const dfdId = info.lastInsertRowid;
  // Colunas ativas começam todas pré-selecionadas (o DEPLA desativa quem não quer).
  const colunas = db.prepare(`SELECT id, ordem_padrao FROM dfd_colunas_catalogo WHERE ativa = 1 ORDER BY ordem_padrao`).all();
  const insColuna = db.prepare(`INSERT INTO dfd_colunas_ativas (dfd_id, coluna_id, ordem) VALUES (?, ?, ?)`);
  colunas.forEach(c => insColuna.run(dfdId, c.id, c.ordem_padrao));
  registrarLog(req, 'PAC', 'CRIOU_DFD', `Criou o DFD "${titulo}" (${ano_base})`);
  res.status(201).json({ id: dfdId });
});

router.get('/api/pac/dfds/:id', pac, requireRotinaPac('ver'), (req, res) => {
  const dfd = db.prepare(`SELECT * FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  const setoresParticipantes = db.prepare(`
    SELECT s.id, s.nome, s.gestor_user_id FROM dfd_setores ds JOIN setores s ON s.id = ds.setor_id
    WHERE ds.dfd_id = ? ORDER BY s.ordem
  `).all(req.params.id);
  const unidadesParticipantes = db.prepare(`
    SELECT u.id, u.nome FROM dfd_unidades du JOIN unidades u ON u.id = du.unidade_id
    WHERE du.dfd_id = ? ORDER BY u.ordem
  `).all(req.params.id);
  const colunas = db.prepare(`
    SELECT c.id, c.slug, c.label, c.grupo, c.tipo_input, c.lista, c.obrigatoria, dca.ordem
    FROM dfd_colunas_ativas dca JOIN dfd_colunas_catalogo c ON c.id = dca.coluna_id
    WHERE dca.dfd_id = ? ORDER BY dca.ordem
  `).all(req.params.id);
  // Unidade(s) do sub-gestor (papel próprio, ver unidade_usuarios) — vazio
  // pra qualquer gestor de setor comum/DEPLA/master (eles não têm restrição
  // de unidade nenhuma). Usado por 2 páginas diferentes: Lançamento comum
  // (decide se mostra os botões de aprovar/rejeitar num item pendente) e a
  // tela própria do sub-gestor (define automaticamente a unidade do item
  // que ele lançar, sem ele escolher).
  const minhasUnidadesRestritas = req.user.username === 'master' ? [] : unidadesDoUsuario(req.user.user_id);
  // Nomes das unidades do sub-gestor (não só os ids) — usado pelo seletor
  // "lançar como unidade" em pac-subgestor.js quando a pessoa tem mais de 1
  // (pedido do Alex, 2026-10-20 — caso do Odiston, Barbacena + Contagem).
  const minhasUnidadesNomes = minhasUnidadesRestritas.length
    ? db.prepare(`SELECT id, nome FROM unidades WHERE id IN (${minhasUnidadesRestritas.map(() => '?').join(',')})`).all(...minhasUnidadesRestritas)
    : [];
  const orcamento = dfd.orcamento_id ? db.prepare(`SELECT nome FROM orcamentos WHERE id = ?`).get(dfd.orcamento_id) : null;
  res.json({ ...dfd, orcamento_nome: orcamento?.nome || null, setores: setoresParticipantes, unidades: unidadesParticipantes, colunas, minhas_unidades_restritas: minhasUnidadesRestritas, minhas_unidades_nomes: minhasUnidadesNomes });
});

router.put('/api/pac/dfds/:id', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfd = db.prepare(`SELECT titulo FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  const { ano_base, titulo, descricao, data_entrega, data_encerramento, orcamento_id } = req.body || {};
  if (ano_base !== undefined) db.prepare(`UPDATE dfds SET ano_base = ? WHERE id = ?`).run(ano_base, req.params.id);
  if (titulo !== undefined) db.prepare(`UPDATE dfds SET titulo = ? WHERE id = ?`).run(String(titulo).trim(), req.params.id);
  if (descricao !== undefined) db.prepare(`UPDATE dfds SET descricao = ? WHERE id = ?`).run(descricao ? String(descricao).trim() : null, req.params.id);
  if (data_entrega !== undefined) db.prepare(`UPDATE dfds SET data_entrega = ? WHERE id = ?`).run(data_entrega ? String(data_entrega) : null, req.params.id);
  if (data_encerramento !== undefined) db.prepare(`UPDATE dfds SET data_encerramento = ? WHERE id = ?`).run(data_encerramento ? String(data_encerramento) : null, req.params.id);
  if (orcamento_id !== undefined) db.prepare(`UPDATE dfds SET orcamento_id = ? WHERE id = ?`).run(orcamento_id || null, req.params.id);
  db.prepare(`UPDATE dfds SET atualizado_em = datetime('now') WHERE id = ?`).run(req.params.id);
  registrarLog(req, 'PAC', 'EDITOU_DFD', `Editou o DFD "${dfd.titulo}"`);
  res.json({ ok: true });
});

const DFD_STATUS_VALIDOS = new Set(['aberto', 'analise', 'em_consolidacao', 'consolidado', 'fechado', 'cancelado']);
// Regras de transição reforçadas — pedido do Alex, 2026-09-15: hoje dava pra
// mandar um DFD pra análise mesmo sem todos os setores terem finalizado o
// lançamento (itensComPendencia/dfd_setores.finalizado_em já impedem um
// setor de finalizar com linha incompleta, mas nada impedia PULAR essa
// checagem inteira mandando o DFD direto pra análise). "Fechar" também não
// checava nada, e "Reabrir" (voltar de análise/fechado pra aberto) não tinha
// nenhum freio a mais, apesar de ser a ação mais arriscada (destrava escrita
// num DFD que já passou por consolidação).
router.patch('/api/pac/dfds/:id/status', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { status, senha_mestra, justificativa } = req.body || {};
  if (!DFD_STATUS_VALIDOS.has(status)) return res.status(400).json({ error: 'Status inválido' });
  const dfd = db.prepare(`SELECT id, titulo, ano_base, status FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });

  if (status === 'cancelado') {
    // Só cancela um DFD ainda "aberto" — uma vez em análise/fechado, já tem
    // trabalho de setor/consolidação em cima, então usar o cancelamento de
    // ITEM (já existente) é o caminho certo, não cancelar o documento inteiro.
    if (dfd.status !== 'aberto') return res.status(409).json({ error: 'Só é possível cancelar um DFD ainda aberto (sem consolidação em andamento).' });
    if (!String(justificativa || '').trim()) return res.status(400).json({ error: 'Justificativa é obrigatória para cancelar.' });
    db.prepare(`
      UPDATE dfds SET status = 'cancelado', justificativa_cancelamento = ?, cancelado_por = ?, cancelado_em = datetime('now'), atualizado_em = datetime('now')
      WHERE id = ?
    `).run(String(justificativa).trim(), req.user.user_id, dfd.id);
    registrarLog(req, 'PAC', 'CANCELOU_DFD', `Cancelou o DFD "${dfd.titulo}": ${String(justificativa).trim()}`);
    return res.json({ ok: true });
  }

  if (status === 'analise') {
    // Trava mudou (pedido do Alex, 2026-09-15): não depende mais de
    // "Finalizar meu DFD" por setor (dfd_setores.finalizado_em) — esse botão
    // continua existindo só como sinalização/trava de escrita do próprio
    // setor, mas NUNCA mais bloqueia sozinho o envio pra análise. O único
    // motivo real de bloquear é ter item com campo (grupo A) ainda em
    // branco — nesse caso, aponta exatamente qual(is) setor(es) tem o
    // problema, pra Gestão saber onde cobrar.
    const setoresPart = db.prepare(`
      SELECT ds.setor_id, s.nome FROM dfd_setores ds JOIN setores s ON s.id = ds.setor_id WHERE ds.dfd_id = ?
    `).all(dfd.id);
    if (!setoresPart.length) {
      return res.status(409).json({ error: 'Este DFD ainda não tem setor participante — não é possível enviar para análise.' });
    }
    const setoresComPendencia = setoresPart
      .map(s => ({ nome: s.nome, pendencias: itensComPendencia(dfd.id, s.setor_id) }))
      .filter(s => s.pendencias.length > 0);
    if (setoresComPendencia.length) {
      const nomes = setoresComPendencia.map(s => `${s.nome} (${s.pendencias.length} item(ns))`).join(', ');
      return res.status(409).json({
        error: `Ainda há campo(s) em branco em: ${nomes}. Preencha antes de enviar para análise.`,
        setoresComPendencia: setoresComPendencia.map(s => s.nome),
      });
    }
  }
  // Fluxo corrigido (pedido do Alex, 2026-09-15, 2ª volta): a consolidação
  // tem 2 momentos, não 1 — "em_consolidacao" é a fase de trabalho (colunas
  // originais liberadas pro DEPLA editar, ver PUT /consolidacao/itens/:id/
  // valores), "consolidado" é o checkpoint de "terminei" antes de poder
  // fechar. "Iniciar Consolidação" (POST /gerar-consolidacao) leva analise→
  // em_consolidacao; este botão aqui ("Finalizar Consolidação") leva
  // em_consolidacao→consolidado.
  if (status === 'consolidado') {
    if (dfd.status !== 'em_consolidacao') {
      return res.status(409).json({ error: 'Inicie a consolidação antes de finalizá-la.' });
    }
    const pendentesPorSetor = db.prepare(`
      SELECT s.nome, COUNT(*) AS n FROM dfd_itens di JOIN setores s ON s.id = di.setor_id
      WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao NOT IN ('finalizado', 'cancelado')
      GROUP BY s.id
    `).all(dfd.id);
    if (pendentesPorSetor.length) {
      const nomes = pendentesPorSetor.map(s => `${s.nome} (${s.n} item(ns))`).join(', ');
      return res.status(409).json({ error: `Ainda há item(ns) sem "Consolidação finalizada"/"Cancelado" em: ${nomes}.` });
    }
  }
  if (status === 'fechado' && dfd.status !== 'consolidado') {
    return res.status(409).json({ error: 'Finalize a consolidação antes de fechá-lo.' });
  }
  if (status === 'aberto' && dfd.status !== 'aberto' && dfdEmTramitacaoBloqueado(dfd.id)) {
    return res.status(409).json({ error: MSG_DFD_EM_TRAMITACAO });
  }
  if (status === 'aberto') {
    // Reabrir é a ação mais sensível (destrava escrita num DFD que já pode
    // ter sido consolidado) — exige a senha mestra do PAC, configurada em
    // Configurações → Parâmetros. Sem ela configurada ainda, bloqueia com
    // uma mensagem clara em vez de deixar reabrir de graça.
    const cfgHash = db.prepare(`SELECT valor FROM config WHERE chave = 'pac_senha_mestra_hash'`).get()?.valor;
    const cfgSalt = db.prepare(`SELECT valor FROM config WHERE chave = 'pac_senha_mestra_salt'`).get()?.valor;
    if (!cfgHash || !cfgSalt) {
      return res.status(409).json({ error: 'Configure a senha mestra do PAC em Configurações → Parâmetros antes de reabrir um DFD.' });
    }
    if (!senha_mestra) {
      return res.status(401).json({ error: 'Informe a senha mestra para reabrir este DFD.', precisaSenhaMestra: true });
    }
    const hashInformado = crypto.pbkdf2Sync(String(senha_mestra), cfgSalt, 100000, 64, 'sha512').toString('hex');
    if (hashInformado !== cfgHash) {
      return res.status(401).json({ error: 'Senha mestra incorreta.', precisaSenhaMestra: true });
    }
  }

  db.prepare(`UPDATE dfds SET status = ?, atualizado_em = datetime('now') WHERE id = ?`).run(status, req.params.id);
  registrarLog(req, 'PAC', 'MUDOU_STATUS_DFD', `DFD "${dfd.titulo}" → ${status}`);
  if (status === 'fechado') {
    const setoresParticipantes = db.prepare(`SELECT setor_id FROM dfd_setores WHERE dfd_id = ?`).all(dfd.id);
    setoresParticipantes.forEach(({ setor_id }) => {
      mailer.enfileirar('pac.dfd.fechado.gestao', {
        dfd_titulo: dfd.titulo, dfd_ano: dfd.ano_base,
        nome_gestor: req.user.nome_completo || req.user.username,
      }, mailer.resolverDestinatarios('setor', { setor_id }));
    });
  }
  res.json({ ok: true });
});

router.get('/api/pac/dfds/:id/setores', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT s.id, s.nome,
           EXISTS(SELECT 1 FROM dfd_setores ds WHERE ds.dfd_id = ? AND ds.setor_id = s.id) AS ativo
    FROM setores s WHERE s.ativo = 1 ORDER BY s.ordem
  `).all(req.params.id));
});

router.put('/api/pac/dfds/:id/setores', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { setor_id, ativo } = req.body || {};
  if (ativo) {
    const info = { changes: 0 };
    try { info.changes = db.prepare(`INSERT INTO dfd_setores (dfd_id, setor_id) VALUES (?, ?)`).run(req.params.id, setor_id).changes; } catch {}
    // Gatilho de e-mail "DFD aberto pra lançamento": o desenho original pedia
    // isto na CRIAÇÃO do DFD, mas setores só são vinculados DEPOIS, aqui
    // (a criação em si não tem setor nenhum ainda pra notificar) — então o
    // disparo real é quando um setor é de fato incluído no DFD, não antes.
    if (info.changes) {
      const dfd = db.prepare(`SELECT titulo, ano_base, data_entrega FROM dfds WHERE id = ?`).get(req.params.id);
      const setor = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(setor_id);
      if (dfd && setor) {
        mailer.enfileirar('pac.dfd.aberto', {
          dfd_titulo: dfd.titulo, dfd_ano: dfd.ano_base, dfd_prazo: mailer.fmtDataBr(dfd.data_entrega),
          nome_setor: setor.nome, nome_gestor: setor.nome,
        }, mailer.resolverDestinatarios('setor', { setor_id }));
      }
    }
  } else {
    db.prepare(`DELETE FROM dfd_setores WHERE dfd_id = ? AND setor_id = ?`).run(req.params.id, setor_id);
  }
  registrarLog(req, 'PAC', 'DFD_SETOR', `${ativo ? 'Incluiu' : 'Removeu'} setor #${setor_id} no DFD #${req.params.id}`);
  res.json({ ok: true });
});

// Participação de unidade no DFD — espelha .../setores acima. Sem e-mail
// próprio (o aviso de "DFD aberto" já dispara por setor, na rota acima).
router.get('/api/pac/dfds/:id/unidades', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.nome,
           EXISTS(SELECT 1 FROM dfd_unidades du WHERE du.dfd_id = ? AND du.unidade_id = u.id) AS ativo
    FROM unidades u WHERE u.ativo = 1 ORDER BY u.ordem
  `).all(req.params.id));
});

router.put('/api/pac/dfds/:id/unidades', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { unidade_id, ativo } = req.body || {};
  if (ativo) {
    try { db.prepare(`INSERT INTO dfd_unidades (dfd_id, unidade_id) VALUES (?, ?)`).run(req.params.id, unidade_id); } catch {}
  } else {
    db.prepare(`DELETE FROM dfd_unidades WHERE dfd_id = ? AND unidade_id = ?`).run(req.params.id, unidade_id);
  }
  registrarLog(req, 'PAC', 'DFD_UNIDADE', `${ativo ? 'Incluiu' : 'Removeu'} unidade #${unidade_id} no DFD #${req.params.id}`);
  res.json({ ok: true });
});

router.get('/api/pac/dfds/:id/colunas', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT c.id, c.slug, c.label, c.grupo,
           (dca.id IS NOT NULL) AS ativa, COALESCE(dca.ordem, c.ordem_padrao) AS ordem
    FROM dfd_colunas_catalogo c LEFT JOIN dfd_colunas_ativas dca ON dca.dfd_id = ? AND dca.coluna_id = c.id
    WHERE c.ativa = 1 ORDER BY c.ordem_padrao
  `).all(req.params.id));
});

router.put('/api/pac/dfds/:id/colunas', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { coluna_id, ativa } = req.body || {};
  if (ativa) {
    const cat = db.prepare(`SELECT ordem_padrao FROM dfd_colunas_catalogo WHERE id = ?`).get(coluna_id);
    try { db.prepare(`INSERT INTO dfd_colunas_ativas (dfd_id, coluna_id, ordem) VALUES (?, ?, ?)`).run(req.params.id, coluna_id, cat ? cat.ordem_padrao : 0); } catch {}
  } else {
    db.prepare(`DELETE FROM dfd_colunas_ativas WHERE dfd_id = ? AND coluna_id = ?`).run(req.params.id, coluna_id);
  }
  registrarLog(req, 'PAC', 'DFD_COLUNA', `${ativa ? 'Ativou' : 'Desativou'} coluna #${coluna_id} no DFD #${req.params.id}`);
  res.json({ ok: true });
});

// ── PAC: itens do DFD ──────────────────────────────────────────────────────

// Extraído de GET /itens (mesma regra de sempre) pra ser reaproveitado
// também pelo relatório em PDF (pedido do Odiston via PDF, 2026-10-20:
// "relatório em PDF após os lançamentos, para posterior acompanhamento") —
// cada um vê no PDF exatamente o que já vê na tela, sem modelo de permissão
// novo.
function itensVisiveis(req, dfdId) {
  const minhasUnidades = req.user.username === 'master' ? [] : unidadesDoUsuario(req.user.user_id);
  if (temPacGestao(req)) {
    return db.prepare(`SELECT * FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL ORDER BY setor_id, numero_item`).all(dfdId);
  }
  if (minhasUnidades.length) {
    // Sub-gestor DEPLA (papel próprio, independente de setor — ver
    // unidade_usuarios): NUNCA vê a lista do gestor oficial do setor, só os
    // próprios lançamentos (qualquer setor, sempre dentro da sua unidade —
    // pedido explícito do Alex, 2026-09-23: "não vê o dfd do gestor...
    // somente o gestor oficial que vai ver"). Excluído só continua aparecendo
    // quando foi REJEITADO pelo gestor oficial (pedido do Alex, 2026-09-23:
    // "não tem uma visão do que ele lançou se foi ou não aprovado" — o
    // rejeitado vira soft-delete e não pode simplesmente sumir sem aviso).
    // Um item que ELE MESMO excluiu (v4.29.4, botão Excluir em "Meus
    // lançamentos") continua 'pendente' e deve sumir de vez, como qualquer
    // exclusão normal — daí a condição não valer pra esse caso.
    return db.prepare(`SELECT * FROM dfd_itens WHERE dfd_id = ? AND criado_por = ? AND (excluido_em IS NULL OR aprovacao_subgestor = 'rejeitado') ORDER BY criado_em DESC`).all(dfdId, req.user.user_id);
  }
  const meus = setoresDoUsuario(req.user.user_id);
  // Itens de OUTRO setor, aguardando MINHA 1ª aprovação como gestor de
  // ORIGEM de quem lançou (hierarquia de 2 aprovações, pedido do Alex,
  // 2026-10-22: precisam aparecer na MESMA listagem, com as mesmas colunas
  // — não só num resumo à parte). Mesmo filtro de GET
  // /api/pac/aprovacoes-origem-pendentes, só que escopado a este DFD e
  // devolvido junto (o front distingue pelo setor_id não estar em _meusSetores).
  const meusSetoresOrigem = db.prepare(`SELECT id FROM setores WHERE gestor_user_id = ?`).all(req.user.user_id).map(s => s.id);
  let itensOrigem = [];
  if (meusSetoresOrigem.length) {
    const ph2 = meusSetoresOrigem.map(() => '?').join(',');
    itensOrigem = db.prepare(`SELECT * FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL AND aprovacao_subgestor = 'pendente_origem' AND setor_origem_id IN (${ph2})`).all(dfdId, ...meusSetoresOrigem);
  }
  if (!meus.length) return itensOrigem;
  const ph = meus.map(() => '?').join(',');
  // Gestor de setor comum: vê TODOS os itens do(s) próprio(s) setor(es),
  // de qualquer unidade — inclusive os pendentes lançados por sub-gestor,
  // que é quem aprova/rejeita (ver PATCH .../aprovacao).
  const itensDoSetor = db.prepare(`SELECT * FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL AND setor_id IN (${ph}) ORDER BY numero_item`).all(dfdId, ...meus);
  return [...itensOrigem, ...itensDoSetor];
}

router.get('/api/pac/dfds/:id/itens', pac, requireRotinaPac('ver'), (req, res) => {
  const dfdId = req.params.id;
  const itens = itensVisiveis(req, dfdId);
  const ids = itens.map(i => i.id);
  const valoresPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph})`).all(...ids)
      .forEach(v => { (valoresPorItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });
  }
  // realizado_tu_mlp/realizado_rdc por item — mesma soma de pac_solicitacoes
  // já usada em GET /dfds/:id/acompanhamento (routes/pac.js, montarAcompanhamento
  // acima). Devolvido aqui também pra Lançamento poder montar "Valor
  // realizado" (realizado/estimado) igual Gestão já mostra — pedido do Alex,
  // 2026-09-08: o velocímetro de valor precisa de uma % real, não só a soma.
  const realizadoPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, valor_tu_mlp, valor_rdc FROM pac_solicitacoes WHERE item_id IN (${ph}) AND excluido = 0`).all(...ids)
      .forEach(s => {
        const r = (realizadoPorItem[s.item_id] ??= { realizado_tu_mlp: 0, realizado_rdc: 0 });
        r.realizado_tu_mlp += Number(s.valor_tu_mlp) || 0;
        r.realizado_rdc += Number(s.valor_rdc) || 0;
      });
  }
  // Nome de quem lançou — usado só pelo gestor de setor, pra mostrar um
  // mouseover "Lançado por: fulano" nas linhas que não são dele mesmo
  // (pedido do Alex, 2026-10-20). Reaproveitado também pra rastreabilidade
  // da hierarquia de 2 aprovações (pedido do Alex, 2026-10-21): quem aprovou
  // a 1ª etapa (aprovacao_origem_por) e a etapa final (aprovado_por).
  const nomesPorUsuario = {};
  const idsUsuarios = [...new Set(itens.flatMap(i => [i.criado_por, i.aprovacao_origem_por, i.aprovado_por]).filter(Boolean))];
  if (idsUsuarios.length) {
    const ph = idsUsuarios.map(() => '?').join(',');
    db.prepare(`SELECT id, nome_completo, username FROM users WHERE id IN (${ph})`).all(...idsUsuarios)
      .forEach(u => { nomesPorUsuario[u.id] = u.nome_completo || u.username; });
  }
  const nomesPorSetor = {};
  const idsSetoresOrigem = [...new Set(itens.map(i => i.setor_origem_id).filter(Boolean))];
  if (idsSetoresOrigem.length) {
    const ph = idsSetoresOrigem.map(() => '?').join(',');
    db.prepare(`SELECT id, nome FROM setores WHERE id IN (${ph})`).all(...idsSetoresOrigem)
      .forEach(s => { nomesPorSetor[s.id] = s.nome; });
  }
  res.json(itens.map(i => ({
    ...i,
    valores: valoresPorItem[i.id] || {},
    ...(realizadoPorItem[i.id] || { realizado_tu_mlp: 0, realizado_rdc: 0 }),
    criado_por_nome: nomesPorUsuario[i.criado_por] || null,
    setor_origem_nome: nomesPorSetor[i.setor_origem_id] || null,
    aprovacao_origem_por_nome: nomesPorUsuario[i.aprovacao_origem_por] || null,
    aprovado_por_nome: nomesPorUsuario[i.aprovado_por] || null,
  })));
});

const LABEL_STATUS_SUBGESTOR = {
  pendente_origem: 'Aguardando 1ª aprovação (gestor de origem)',
  pendente: 'Pendente de aprovação', aprovado: 'Aprovado', rejeitado: 'Rejeitado',
};

// Relatório de lançamentos (pedido do Odiston via PDF, 2026-10-20: "inclusão
// de um relatório em PDF após os lançamentos, para posterior acompanhamento")
// — reaproveita itensVisiveis() (mesma regra de permissão de sempre: cada um
// vê no PDF exatamente o que já vê na tela de Lançamento/Meus lançamentos).
function montarRelatorioLancamentosDfd(req, dfdId) {
  const dfd = db.prepare(`SELECT id, titulo, ano_base FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return null;
  const objCol = colunaId('subitem');
  const qtdCol = colunaId('quantidade');
  const undCol = colunaId('unidade_medida');
  const valCol = colunaId('valor_estimado');
  const itens = itensVisiveis(req, dfdId);
  const ids = itens.map(i => i.id);
  const valoresPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph}) AND coluna_id IN (?, ?, ?, ?)`)
      .all(...ids, objCol, qtdCol, undCol, valCol)
      .forEach(v => { (valoresPorItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });
  }
  const nomesSetor = {};
  db.prepare(`SELECT id, nome FROM setores`).all().forEach(s => { nomesSetor[s.id] = s.nome; });
  const nomesPorUsuario = {};
  const criadoresIds = [...new Set(itens.map(i => i.criado_por).filter(Boolean))];
  if (criadoresIds.length) {
    const ph = criadoresIds.map(() => '?').join(',');
    db.prepare(`SELECT id, nome_completo, username FROM users WHERE id IN (${ph})`).all(...criadoresIds)
      .forEach(u => { nomesPorUsuario[u.id] = u.nome_completo || u.username; });
  }
  const porSetor = {};
  itens.forEach(i => {
    const v = valoresPorItem[i.id] || {};
    (porSetor[i.setor_id] ??= { nome: nomesSetor[i.setor_id] || '—', itens: [] }).itens.push({
      codigo_pac: i.codigo_pac, numero_pac: i.numero_pac,
      objeto: objCol ? (v[objCol] || '—') : '—',
      quantidade: qtdCol ? (v[qtdCol] || '—') : '—',
      unidade_medida: undCol ? (v[undCol] || '—') : '—',
      valor_estimado: valCol ? Number(v[valCol]) || 0 : 0,
      status: LABEL_STATUS_SUBGESTOR[i.aprovacao_subgestor] || null,
      criado_por_nome: nomesPorUsuario[i.criado_por] || '—',
    });
  });
  const setoresList = Object.values(porSetor).sort((a, b) => a.nome.localeCompare(b.nome));
  return { dfd: { id: dfd.id, titulo: dfd.titulo, ano_base: dfd.ano_base }, setores: setoresList, total_itens: itens.length };
}

router.get('/api/pac/dfds/:id/lancamentos/relatorio/pdf', pac, requireRotinaPac('ver'), async (req, res) => {
  const dados = montarRelatorioLancamentosDfd(req, req.params.id);
  if (!dados) return res.status(404).json({ error: 'DFD não encontrado' });
  try {
    const nomeGerador = req.user.nome_completo || req.user.username;
    const pdfBuffer = await gerarPdfLancamentosDfd(dados, nomeGerador);
    registrarLog(req, 'PAC', 'GEROU_RELATORIO_LANCAMENTOS', `Gerou o relatório de lançamentos do DFD "${dados.dfd.titulo}" #${dados.dfd.id}`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="lancamentos-dfd-${dados.dfd.id}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) {
    console.error('[pac] erro gerando relatório de lançamentos:', e);
    res.status(500).json({ error: 'Erro ao gerar o relatório.' });
  }
});

router.post('/api/pac/dfds/:id/itens', pac, requireRotina('pac-lancamento', 'incluir'),
  requireDfdEditavel(req => req.params.id, { resolveSetorId: req => req.body?.setor_id }),
  (req, res) => {
  const dfdId = Number(req.params.id);
  const { setor_id, valores } = req.body || {};
  let { unidade_id } = req.body || {};
  if (!setor_id) return res.status(400).json({ error: 'Setor é obrigatório' });

  // Sub-gestor DEPLA (papel próprio, ver unidade_usuarios) — NÃO precisa
  // pertencer ao setor (pedido explícito do Alex, 2026-09-23: "o sub gestor
  // não precisa ser gestor de setor... ele escolhe o setor, que logicamente
  // estará atrelado ao DFD"). A unidade dele é restrita ao que estiver em
  // unidade_usuarios — se for só 1, automática (nunca escolhida pelo body);
  // se for mais de 1 (ex.: Odiston em Barbacena + Contagem, 2026-10-20),
  // o body PRECISA escolher uma dessas, senão 400 — é isso que dá acesso a
  // lançar em qualquer setor do DFD.
  const minhasUnidades = req.user.username === 'master' ? [] : unidadesDoUsuario(req.user.user_id);
  const souSubgestor = minhasUnidades.length > 0;
  if (souSubgestor) {
    if (minhasUnidades.length === 1) {
      unidade_id = minhasUnidades[0];
    } else if (unidade_id && minhasUnidades.includes(Number(unidade_id))) {
      unidade_id = Number(unidade_id);
    } else {
      return res.status(400).json({ error: 'Escolha em qual das suas unidades este item será lançado.' });
    }
  } else if (req.user.username !== 'master' && !setoresDoUsuario(req.user.user_id).includes(Number(setor_id))) {
    return res.status(403).json({ error: 'Você não pertence a este setor.' });
  }
  const setor = db.prepare(`SELECT id, nome, sigla FROM setores WHERE id = ?`).get(setor_id);
  const participa = db.prepare(`SELECT 1 FROM dfd_setores WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setor_id);
  if (!participa) return res.status(400).json({ error: 'Este setor não participa deste DFD.' });

  // Unidade (filial) do item — default "Contagem" quando não vier no body
  // (gestor comum, que não escolhe explicitamente). Só valida participação
  // (dfd_unidades) se o DFD JÁ TIVER alguma unidade configurada — DFD criado
  // antes desta versão não tem nenhuma linha em dfd_unidades e não pode
  // ficar bloqueado retroativamente (mesmo espírito de data_entrega).
  if (!unidade_id) {
    unidade_id = db.prepare(`SELECT id FROM unidades WHERE nome = 'CeasaMinas - Unidade Contagem'`).get()?.id || null;
  }
  const totalUnidadesDfd = db.prepare(`SELECT COUNT(*) AS n FROM dfd_unidades WHERE dfd_id = ?`).get(dfdId).n;
  if (totalUnidadesDfd > 0 && unidade_id) {
    const participaUnidade = db.prepare(`SELECT 1 FROM dfd_unidades WHERE dfd_id = ? AND unidade_id = ?`).get(dfdId, unidade_id);
    if (!participaUnidade) return res.status(400).json({ error: 'Esta unidade não participa deste DFD.' });
  }
  // Item de sub-gestor nasce "pendente" (ou "pendente_origem", se ele lançar
  // fora do próprio setor de origem — ver calcularAprovacaoSubgestor) até o
  // gestor oficial aprovar — gestor comum/DEPLA/master nunca passa por esse gate.
  let aprovacaoSubgestor = null;
  let setorOrigemId = null;
  if (souSubgestor) {
    const calc = calcularAprovacaoSubgestor(req.user.user_id, Number(setor_id));
    if (calc.erro) return res.status(400).json({ error: calc.erro });
    aprovacaoSubgestor = calc.status;
    setorOrigemId = calc.setorOrigemId;
  }

  const erroEspecificacao = validarCamposObrigatorios(dfdId, valores, req.body?.especificacao_sem_minimo);
  if (erroEspecificacao) return res.status(400).json({ error: erroEspecificacao.mensagem, especificacaoMinima: erroEspecificacao });

  const max = db.prepare(`SELECT COALESCE(MAX(numero_item), 0) AS m FROM dfd_itens WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setor_id).m;
  const numeroItem = max + 1;
  // Momento 1 do numero_pac: nasce igual ao numero_item (sequencial local por
  // setor) — só vira global quando o DEPLA gerar a consolidação (ver
  // POST /gerar-consolidacao). codigo_pac (SIGLA-NNNN) é o rótulo ESTÁVEL do
  // gestor: nunca muda, mesmo depois que numero_pac for reordenado.
  const idPac = crypto.randomUUID();
  const codigoPac = gerarCodigoPac(setor, numeroItem);
  const info = db.prepare(`
    INSERT INTO dfd_itens (dfd_id, setor_id, numero_item, criado_por, numero_pac, id_pac, codigo_pac, unidade_id, aprovacao_subgestor, especificacao_sem_minimo, setor_origem_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dfdId, setor_id, numeroItem, req.user.user_id, String(numeroItem), idPac, codigoPac, unidade_id, aprovacaoSubgestor, req.body?.especificacao_sem_minimo ? 1 : 0, setorOrigemId);
  const itemId = info.lastInsertRowid;

  const colunasAtivas = new Set(db.prepare(`SELECT coluna_id FROM dfd_colunas_ativas WHERE dfd_id = ?`).all(dfdId).map(r => r.coluna_id));
  const upsert = db.prepare(`INSERT INTO dfd_itens_valores (item_id, coluna_id, valor) VALUES (?, ?, ?)`);
  Object.entries(valores || {}).forEach(([colunaId, valor]) => {
    if (!colunasAtivas.has(Number(colunaId))) return;
    upsert.run(itemId, Number(colunaId), valor == null ? null : String(valor));
  });

  registrarLog(req, 'PAC', 'CRIOU_ITEM', `Criou o item #${numeroItem} no DFD #${dfdId} (setor ${setor_id}) — ${codigoPac}`);
  res.status(201).json({ id: itemId, numero_item: numeroItem, numero_pac: String(numeroItem), codigo_pac: codigoPac });
});

router.put('/api/pac/itens/:id',
  pac,
  requireRotina('pac-lancamento', 'alterar'),
  (req, res, next) => {
    const item = db.prepare(`SELECT id, dfd_id, setor_id, criado_por, aprovacao_subgestor, especificacao_sem_minimo FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    req.item = item;
    next();
  },
  (req, res, next) => requireDfdEditavel(() => req.item.dfd_id, { resolveItemId: () => req.item.id, tipo: 'editar', resolveSetorId: () => req.item.setor_id })(req, res, next),
  (req, res) => {
    const item = req.item;
    // Sub-gestor edita o próprio lançamento enquanto está pendente de
    // aprovação — ainda não é oficial do setor, é rascunho dele.
    const souCriadorPendente = item.criado_por === req.user.user_id && ['pendente', 'pendente_origem'].includes(item.aprovacao_subgestor);
    if (req.user.username !== 'master' && !souCriadorPendente && !setoresDoUsuario(req.user.user_id).includes(item.setor_id)) {
      return res.status(403).json({ error: 'Você não pertence ao setor deste item.' });
    }
    // "especificacao_sem_minimo" pode vir junto nesta mesma chamada (checkbox
    // ao lado do campo) — usa o valor que está chegando agora pra já validar
    // com a regra certa; se não vier, usa o que já estava salvo.
    const especificacaoSemMinimo = req.body?.especificacao_sem_minimo !== undefined
      ? (req.body.especificacao_sem_minimo ? 1 : 0) : item.especificacao_sem_minimo;
    const erroEspecificacao = validarCamposObrigatorios(item.dfd_id, req.body?.valores, especificacaoSemMinimo);
    if (erroEspecificacao) return res.status(400).json({ error: erroEspecificacao.mensagem, especificacaoMinima: erroEspecificacao });
    if (req.body?.especificacao_sem_minimo !== undefined) {
      db.prepare(`UPDATE dfd_itens SET especificacao_sem_minimo = ? WHERE id = ?`).run(especificacaoSemMinimo, item.id);
    }
    const colunasAtivas = new Set(db.prepare(`SELECT coluna_id FROM dfd_colunas_ativas WHERE dfd_id = ?`).all(item.dfd_id).map(r => r.coluna_id));
    const upsert = db.prepare(`
      INSERT INTO dfd_itens_valores (item_id, coluna_id, valor) VALUES (?, ?, ?)
      ON CONFLICT(item_id, coluna_id) DO UPDATE SET valor = excluded.valor
    `);
    Object.entries(req.body?.valores || {}).forEach(([colunaId, valor]) => {
      if (!colunasAtivas.has(Number(colunaId))) return;
      upsert.run(item.id, Number(colunaId), valor == null ? null : String(valor));
    });
    db.prepare(`UPDATE dfd_itens SET atualizado_em = datetime('now') WHERE id = ?`).run(item.id);
    if (req.pedidoConsumir) db.prepare(`UPDATE dfd_pedidos_edicao SET consumido_em = datetime('now') WHERE id = ?`).run(req.pedidoConsumir);
    registrarLog(req, 'PAC', 'EDITOU_ITEM', `Editou o item #${item.id} do DFD #${item.dfd_id}`);
    res.json({ ok: true });
  }
);

// Unidade do item — pedido do Alex, 2026-11-16: "na unidade mesmo que
// fechado pode ser alterada para qualquer unidade do ceasa". Diferente do
// PUT acima, NÃO passa por requireDfdEditavel — a trava normal (DFD em
// análise/fechado, setor já finalizado) não se aplica aqui de propósito,
// é só uma correção de local físico, não um dado de lançamento em si. E
// "qualquer unidade do ceasa" é literal: não fica restrito às unidades do
// DFD (dfd_unidades) nem às do sub-gestor (unidadesDoUsuario) — essas 2
// restrições continuam valendo só pra ESCOLHER a unidade na hora de criar
// um item novo (POST /itens), não pra corrigir depois.
router.patch('/api/pac/itens/:id/unidade', pac, requireRotina('pac-lancamento', 'alterar'), (req, res) => {
  const item = db.prepare(`SELECT id, dfd_id, setor_id, criado_por, aprovacao_subgestor FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  const souCriadorPendente = item.criado_por === req.user.user_id && ['pendente', 'pendente_origem'].includes(item.aprovacao_subgestor);
  if (req.user.username !== 'master' && !souCriadorPendente && !setoresDoUsuario(req.user.user_id).includes(item.setor_id)) {
    return res.status(403).json({ error: 'Você não pertence ao setor deste item.' });
  }
  const unidade = req.body?.unidade_id ? db.prepare(`SELECT id, nome FROM unidades WHERE id = ?`).get(req.body.unidade_id) : null;
  if (!unidade) return res.status(400).json({ error: 'Unidade inválida.' });
  db.prepare(`UPDATE dfd_itens SET unidade_id = ?, atualizado_em = datetime('now') WHERE id = ?`).run(unidade.id, item.id);
  registrarLog(req, 'PAC', 'ALTEROU_UNIDADE_ITEM', `Alterou a unidade do item #${item.id} (DFD #${item.dfd_id}) para "${unidade.nome}"`);
  res.json({ ok: true, unidade_id: unidade.id, unidade_nome: unidade.nome });
});

router.delete('/api/pac/itens/:id',
  pac,
  requireRotina('pac-lancamento', 'excluir'),
  (req, res, next) => {
    const item = db.prepare(`SELECT id, dfd_id, setor_id, criado_por, aprovacao_subgestor FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    req.item = item;
    next();
  },
  (req, res, next) => requireDfdEditavel(() => req.item.dfd_id, { resolveItemId: () => req.item.id, tipo: 'excluir', resolveSetorId: () => req.item.setor_id })(req, res, next),
  (req, res) => {
    const item = req.item;
    const souCriadorPendente = item.criado_por === req.user.user_id && ['pendente', 'pendente_origem'].includes(item.aprovacao_subgestor);
    if (req.user.username !== 'master' && !souCriadorPendente && !setoresDoUsuario(req.user.user_id).includes(item.setor_id)) {
      return res.status(403).json({ error: 'Você não pertence ao setor deste item.' });
    }
    db.prepare(`UPDATE dfd_itens SET excluido_em = datetime('now') WHERE id = ?`).run(item.id);
    if (req.pedidoConsumir) db.prepare(`UPDATE dfd_pedidos_edicao SET consumido_em = datetime('now') WHERE id = ?`).run(req.pedidoConsumir);
    registrarLog(req, 'PAC', 'EXCLUIU_ITEM', `Excluiu o item #${item.id} do DFD #${item.dfd_id}`);
    res.json({ ok: true });
  }
);

// Aprovação/rejeição de item lançado por sub-gestor (aprovacao_subgestor =
// 'pendente') — só quem NÃO é restrito naquela unidade (gestor principal do
// setor), DEPLA ou master. Rejeitar reaproveita o soft-delete que já existe
// (excluido_em), mesmo efeito de sumir das contagens que um DELETE normal já
// produz — não precisa de campo novo pra "cancelado por rejeição".
router.patch('/api/pac/itens/:id/aprovacao',
  pac,
  requireRotina('pac-lancamento', 'alterar'),
  (req, res, next) => {
    const item = db.prepare(`SELECT id, dfd_id, setor_id, unidade_id, aprovacao_subgestor, setor_origem_id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    if (!['pendente', 'pendente_origem'].includes(item.aprovacao_subgestor)) {
      return res.status(409).json({ error: 'Este item não está pendente de aprovação.' });
    }
    req.item = item;
    next();
  },
  (req, res) => {
    const item = req.item;
    // Sub-gestor DEPLA nunca aprova (é justamente quem gera a pendência) —
    // checado antes do vínculo de setor pra dar a mensagem certa (ele não
    // tem setor mesmo, mas o motivo real é outro).
    if (req.user.username !== 'master' && unidadesDoUsuario(req.user.user_id).length) {
      return res.status(403).json({ error: 'Sub-gestor não aprova lançamentos — isso é feito pelo gestor oficial do setor.' });
    }
    const { aprovado } = req.body || {};
    // 'pendente_origem': 1ª etapa — só o gestor do setor de ORIGEM do
    // sub-gestor age (pedido do Alex, 2026-10-21: "primeiro este item vai
    // pro Gestor acima dele"). Aprovando, vira 'pendente' (2ª etapa, igual
    // sempre); rejeitando, mata o item igual rejeição de sempre.
    if (item.aprovacao_subgestor === 'pendente_origem') {
      if (req.user.username !== 'master') {
        const origem = db.prepare(`SELECT gestor_user_id FROM setores WHERE id = ?`).get(item.setor_origem_id);
        if (Number(origem?.gestor_user_id) !== Number(req.user.user_id)) {
          return res.status(403).json({ error: 'Somente o gestor do setor de origem deste sub-gestor pode dar a 1ª aprovação.' });
        }
      }
      if (aprovado) {
        db.prepare(`UPDATE dfd_itens SET aprovacao_subgestor = 'pendente', aprovacao_origem_por = ?, aprovacao_origem_em = datetime('now'), atualizado_em = datetime('now') WHERE id = ?`)
          .run(req.user.user_id, item.id);
        registrarLog(req, 'PAC', 'APROVOU_ORIGEM_SUBGESTOR', `Aprovou (1ª etapa, setor de origem) o item #${item.id} do DFD #${item.dfd_id}`);
      } else {
        db.prepare(`UPDATE dfd_itens SET aprovacao_subgestor = 'rejeitado', excluido_em = datetime('now'), rejeitado_por = ? WHERE id = ?`)
          .run(req.user.user_id, item.id);
        registrarLog(req, 'PAC', 'REJEITOU_ORIGEM_SUBGESTOR', `Rejeitou (1ª etapa, setor de origem) o item #${item.id} do DFD #${item.dfd_id}`);
      }
      return res.json({ ok: true });
    }
    // 'pendente': etapa final — gestor do setor de DESTINO (igual sempre).
    if (req.user.username !== 'master') {
      const setor = db.prepare(`SELECT gestor_user_id FROM setores WHERE id = ?`).get(item.setor_id);
      if (setor?.gestor_user_id) {
        // Setor com gestor único designado (pedido do Alex, 2026-10-20: "o
        // sub gestor sempre... precisa de autorização do gestor da área") —
        // só essa pessoa aprova, mesmo que outros membros do setor também
        // tenham acesso de lançamento ali.
        if (Number(setor.gestor_user_id) !== Number(req.user.user_id)) {
          return res.status(403).json({ error: 'Somente o gestor designado deste setor pode aprovar/rejeitar este lançamento.' });
        }
      } else if (!temPacGestao(req) && !setoresDoUsuario(req.user.user_id).includes(item.setor_id)) {
        return res.status(403).json({ error: 'Você não pertence ao setor deste item.' });
      }
    }
    if (aprovado) {
      db.prepare(`UPDATE dfd_itens SET aprovacao_subgestor = 'aprovado', aprovado_por = ?, aprovado_em = datetime('now'), atualizado_em = datetime('now') WHERE id = ?`)
        .run(req.user.user_id, item.id);
      registrarLog(req, 'PAC', 'APROVOU_ITEM_SUBGESTOR', `Aprovou o item #${item.id} do DFD #${item.dfd_id}`);
    } else {
      db.prepare(`UPDATE dfd_itens SET aprovacao_subgestor = 'rejeitado', excluido_em = datetime('now'), rejeitado_por = ? WHERE id = ?`)
        .run(req.user.user_id, item.id);
      registrarLog(req, 'PAC', 'REJEITOU_ITEM_SUBGESTOR', `Rejeitou o item #${item.id} do DFD #${item.dfd_id}`);
    }
    res.json({ ok: true });
  }
);

// Painel do gestor de ORIGEM: itens de sub-gestores "dele" pendentes da 1ª
// aprovação, mas filados em OUTRO setor (destino) — por isso não aparecem na
// tela normal de setor (ele pode nem ter acesso àquele setor). Pedido do
// Alex, 2026-10-21. Master vê tudo (não tem "seu" setor de origem).
router.get('/api/pac/aprovacoes-origem-pendentes', pac, requireRotinaPac('ver'), (req, res) => {
  const base = `
    SELECT i.id, i.dfd_id, i.codigo_pac, i.numero_pac, i.criado_em,
           so.nome AS setor_origem_nome, sd.nome AS setor_destino_nome,
           u.nome_completo AS criado_por_nome, u.username AS criado_por_username,
           d.titulo AS dfd_titulo
    FROM dfd_itens i
    JOIN setores so ON so.id = i.setor_origem_id
    JOIN setores sd ON sd.id = i.setor_id
    JOIN users u ON u.id = i.criado_por
    JOIN dfds d ON d.id = i.dfd_id
    WHERE i.excluido_em IS NULL AND i.aprovacao_subgestor = 'pendente_origem'`;
  const rows = req.user.username === 'master'
    ? db.prepare(`${base} ORDER BY i.criado_em`).all()
    : db.prepare(`${base} AND so.gestor_user_id = ? ORDER BY i.criado_em`).all(req.user.user_id);
  const objCol = colunaId('subitem');
  const ids = rows.map(r => r.id);
  const objetoPorItem = {};
  if (objCol && ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, valor FROM dfd_itens_valores WHERE coluna_id = ? AND item_id IN (${ph})`)
      .all(objCol, ...ids).forEach(v => { objetoPorItem[v.item_id] = v.valor; });
  }
  res.json(rows.map(r => ({ ...r, objeto: objetoPorItem[r.id] || null })));
});

// ── PAC: pedidos de edição (DFD em análise) ───────────────────────────────────

router.post('/api/pac/pedidos', pac, requireRotina('pac-lancamento', 'incluir'), (req, res) => {
  const { item_id, tipo, justificativa } = req.body || {};
  if (!['editar', 'excluir'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });
  const item = db.prepare(`SELECT dfd_id, setor_id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(item_id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  if (req.user.username !== 'master' && !setoresDoUsuario(req.user.user_id).includes(item.setor_id)) {
    return res.status(403).json({ error: 'Você não pertence ao setor deste item.' });
  }
  const dfd = db.prepare(`SELECT status FROM dfds WHERE id = ?`).get(item.dfd_id);
  if (!dfd || dfd.status !== 'analise') return res.status(409).json({ error: 'Só é possível abrir pedido com o DFD em análise.' });
  // visualizado_pelo_solicitante_em já nasce preenchido — quem cria o
  // pedido não precisa de indicador de "novo" pra si mesmo, o número no
  // menu flutuante é pra quem ainda PRECISA agir (o DEPLA, via
  // pac-cnt-pedidos que já conta status='pendente').
  const info = db.prepare(`
    INSERT INTO dfd_pedidos_edicao (dfd_id, item_id, setor_id, solicitante_id, tipo, justificativa, visualizado_pelo_solicitante_em)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(item.dfd_id, item_id, item.setor_id, req.user.user_id, tipo, justificativa ? String(justificativa).trim() : null);
  registrarLog(req, 'PAC', 'SOLICITOU_EDICAO', `Solicitou ${tipo} no item #${item_id} do DFD #${item.dfd_id}`);
  {
    const dfdInfo = db.prepare(`SELECT titulo FROM dfds WHERE id = ?`).get(item.dfd_id);
    const setorInfo = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(item.setor_id);
    mailer.enfileirar('pac.pedido.aberto', {
      dfd_titulo: dfdInfo?.titulo, nome_setor: setorInfo?.nome,
      nome_gestor: req.user.nome_completo || req.user.username,
      tipo_pedido: tipo, descricao_pedido: justificativa ? String(justificativa).trim() : '(sem justificativa)',
    }, mailer.resolverDestinatarios('pac_depla'));
  }
  res.status(201).json({ id: info.lastInsertRowid });
});

router.get('/api/pac/pedidos', pac, requireRotinaPac('ver'), (req, res) => {
  const { dfd_id } = req.query;
  let rows;
  if (temPacGestao(req)) {
    rows = dfd_id
      ? db.prepare(`SELECT * FROM dfd_pedidos_edicao WHERE dfd_id = ? ORDER BY id DESC`).all(dfd_id)
      : db.prepare(`SELECT * FROM dfd_pedidos_edicao ORDER BY id DESC`).all();
  } else {
    rows = db.prepare(`SELECT * FROM dfd_pedidos_edicao WHERE solicitante_id = ? ORDER BY id DESC`).all(req.user.user_id);
  }
  res.json(rows);
});

router.patch('/api/pac/pedidos/:id/resposta', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { status, resposta } = req.body || {};
  if (!['aprovado', 'rejeitado'].includes(status)) return res.status(400).json({ error: 'Status inválido' });
  // Rejeitar sem explicar não vale — pedido do Alex, 2026-09-08: "se recusar
  // por parte do depla tem que explicar prq".
  if (status === 'rejeitado' && !String(resposta || '').trim()) {
    return res.status(400).json({ error: 'Explique o motivo da rejeição.' });
  }
  const pedido = db.prepare(`SELECT dfd_id, solicitante_id, tipo, status, tentativa FROM dfd_pedidos_edicao WHERE id = ?`).get(req.params.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado' });
  if (pedido.status !== 'pendente') return res.status(409).json({ error: 'Este pedido já foi respondido.' });
  // Rejeitar na 2ª tentativa (já contestada 1x) trava de vez — "o DEPLA numa
  // segunda chamada pode recusar e travar pra não vir mais".
  const bloqueado = status === 'rejeitado' && pedido.tentativa >= 2 ? 1 : 0;
  // visualizado_pelo_solicitante_em volta a NULL — é uma resposta NOVA pro
  // solicitante, o indicador de número precisa acender de novo pra ele.
  db.prepare(`
    UPDATE dfd_pedidos_edicao
    SET status = ?, resposta = ?, respondido_por = ?, respondido_em = datetime('now'),
        visualizado_pelo_solicitante_em = NULL, bloqueado = ?
    WHERE id = ?
  `).run(status, resposta ? String(resposta).trim() : null, req.user.user_id, bloqueado, req.params.id);
  registrarLog(req, 'PAC', 'RESPONDEU_PEDIDO', `${status === 'aprovado' ? 'Aprovou' : 'Rejeitou'} o pedido #${req.params.id}` + (bloqueado ? ' (bloqueado — sem nova contestação)' : ''));
  {
    const dfdInfo = db.prepare(`SELECT titulo FROM dfds WHERE id = ?`).get(pedido.dfd_id);
    const solicitante = db.prepare(`SELECT nome_completo, username FROM users WHERE id = ?`).get(pedido.solicitante_id);
    mailer.enfileirar('pac.pedido.resposta', {
      dfd_titulo: dfdInfo?.titulo, tipo_pedido: pedido.tipo, status_pedido: status,
      resposta_depla: resposta ? String(resposta).trim() : '(sem observação)',
      nome_gestor: solicitante ? (solicitante.nome_completo || solicitante.username) : '',
    }, mailer.resolverDestinatarios('usuario', { user_id: pedido.solicitante_id }));
  }
  res.json({ ok: true });
});

// Contestar uma rejeição — só quem pediu, só se ainda não foi bloqueado, só
// 1 vez (tentativa 1→2; na 2ª rejeição o DEPLA já bloqueia acima). Reabre
// como pendente com a nova justificativa — pedido do Alex, 2026-09-08: "o
// gestor do setor aceita ou não, ele pode recusar e enviar o porquê".
router.patch('/api/pac/pedidos/:id/contestar', pac, requireRotina('pac-lancamento', 'incluir'), (req, res) => {
  const { justificativa } = req.body || {};
  if (!String(justificativa || '').trim()) return res.status(400).json({ error: 'Explique por que está contestando.' });
  const pedido = db.prepare(`SELECT * FROM dfd_pedidos_edicao WHERE id = ?`).get(req.params.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado' });
  if (req.user.username !== 'master' && pedido.solicitante_id !== req.user.user_id) {
    return res.status(403).json({ error: 'Este pedido não é seu.' });
  }
  if (pedido.status !== 'rejeitado' || pedido.bloqueado) {
    return res.status(409).json({ error: 'Este pedido não pode mais ser contestado.' });
  }
  db.prepare(`
    UPDATE dfd_pedidos_edicao
    SET status = 'pendente', tentativa = tentativa + 1, justificativa = ?,
        resposta = NULL, respondido_por = NULL, respondido_em = NULL,
        visualizado_pelo_solicitante_em = datetime('now')
    WHERE id = ?
  `).run(String(justificativa).trim(), req.params.id);
  registrarLog(req, 'PAC', 'CONTESTOU_PEDIDO', `Contestou a rejeição do pedido #${req.params.id}`);
  res.json({ ok: true });
});

// Marca como "lidas" (some o indicador de número no flyout do solicitante)
// todas as respostas (aprovado/rejeitado) que ele ainda não tinha visto —
// chamado quando ele ABRE o flyout de "Meus pedidos". "Ele lê e aí aquele
// número some" — pedido do Alex, 2026-09-08.
router.post('/api/pac/pedidos/marcar-lidos', pac, requireRotinaPac('ver'), (req, res) => {
  db.prepare(`
    UPDATE dfd_pedidos_edicao SET visualizado_pelo_solicitante_em = datetime('now')
    WHERE solicitante_id = ? AND status IN ('aprovado', 'rejeitado') AND visualizado_pelo_solicitante_em IS NULL
  `).run(req.user.user_id);
  res.json({ ok: true });
});

// Itens do setor com algum campo do grupo A (o "corpo" do lançamento —
// Item/Subitem/Unidade/Prioridade/Data Desejada/Dependência etc.) ainda em
// branco — pedido do Alex, 2026-09-06: dado importado de planilha pode ter
// vindo com colunas opcionais nulas (célula vazia na origem, ou cabeçalho não
// reconhecido no mapeamento) e isso precisa ser IDENTIFICADO e TRATADO antes
// do setor fechar o lançamento, não descoberto só depois na Consolidação.
// Contrato (grupo C) fica DE FORA de propósito — já tem seu próprio estado
// (Sim/Não/Pendente/Não informado), gerido por regra própria, não por esta.
function itensComPendencia(dfdId, setorId) {
  const colunas = db.prepare(`
    SELECT c.id, c.label FROM dfd_colunas_ativas ca JOIN dfd_colunas_catalogo c ON c.id = ca.coluna_id
    WHERE ca.dfd_id = ? AND c.grupo = 'A' AND c.slug != 'numero_item'
  `).all(dfdId);
  if (!colunas.length) return [];

  const itens = db.prepare(`SELECT id, numero_item, codigo_pac FROM dfd_itens WHERE dfd_id = ? AND setor_id = ? AND excluido_em IS NULL`).all(dfdId, setorId);
  if (!itens.length) return [];
  const ids = itens.map(i => i.id);
  const ph = ids.map(() => '?').join(',');
  const valores = db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph})`).all(...ids);
  const porItem = {};
  valores.forEach(v => { (porItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });

  return itens.map(item => {
    const v = porItem[item.id] || {};
    const faltando = colunas.filter(c => v[c.id] === undefined || v[c.id] === null || String(v[c.id]).trim() === '');
    return faltando.length ? { item_id: item.id, numero_item: item.numero_item, codigo_pac: item.codigo_pac, campos: faltando.map(c => c.label) } : null;
  }).filter(Boolean);
}

router.get('/api/pac/dfds/:dfd_id/setores/:setor_id/pendencias', pac, requireRotinaPac('ver'), (req, res) => {
  res.json({ itens: itensComPendencia(Number(req.params.dfd_id), Number(req.params.setor_id)) });
});

// ── PAC: finalização por setor (gestor) ───────────────────────────────────────
// O gestor sinaliza que terminou de lançar os itens do seu setor num DFD —
// dfd_setores.finalizado_em, independente do status global do DFD (que
// continua manual, controlado só pelo DEPLA). A partir daí, o setor trava
// pra escrita igual ao DFD "em análise" (ver requireDfdEditavel acima) — pra
// mudar algo, precisa de pedido de edição.
router.post('/api/pac/dfds/:dfd_id/setores/:setor_id/finalizar', pac, requireRotina('pac-lancamento', 'incluir'), (req, res) => {
  const dfdId = Number(req.params.dfd_id);
  const setorId = Number(req.params.setor_id);
  const dfd = db.prepare(`SELECT id, status FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dfd.status !== 'aberto') return res.status(409).json({ error: 'Só é possível finalizar com o DFD aberto.' });
  if (req.user.username !== 'master' && !setoresDoUsuario(req.user.user_id).includes(setorId)) {
    return res.status(403).json({ error: 'Você não pertence a este setor.' });
  }
  const participa = db.prepare(`SELECT finalizado_em FROM dfd_setores WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setorId);
  if (!participa) return res.status(400).json({ error: 'Este setor não participa deste DFD.' });
  if (participa.finalizado_em) return res.status(409).json({ error: 'Este setor já foi finalizado.' });
  const totalItens = db.prepare(`SELECT COUNT(*) AS n FROM dfd_itens WHERE dfd_id = ? AND setor_id = ? AND excluido_em IS NULL`).get(dfdId, setorId).n;
  if (!totalItens) return res.status(400).json({ error: 'Lance ao menos 1 item antes de finalizar.' });
  const pendencias = itensComPendencia(dfdId, setorId);
  // Válvula de escape só pro master (mesmo nível de confiança que já ignora a
  // trava de "pertence ao setor" logo acima) — regra nova (2026-09-06), sem
  // ainda ter passado por uso real; sem isso um caso de negócio legítimo que a
  // regra não previu travaria o teste do Alex sem ninguém disponível pra
  // ajustar a regra no meio do caminho.
  const forcar = req.user.username === 'master' && !!req.body?.forcar;
  if (pendencias.length && !forcar) {
    return res.status(409).json({
      error: `${pendencias.length} item(ns) ainda tem campo(s) em branco (ex.: item #${pendencias[0].numero_item} — ${pendencias[0].campos.join(', ')}). Preencha antes de finalizar.`,
      pendencias,
    });
  }
  db.prepare(`UPDATE dfd_setores SET finalizado_em = datetime('now') WHERE dfd_id = ? AND setor_id = ?`).run(dfdId, setorId);
  registrarLog(req, 'PAC', 'FINALIZOU_SETOR_DFD',
    `Finalizou o lançamento do setor #${setorId} no DFD #${dfdId} (${totalItens} item(ns))` +
    (forcar && pendencias.length ? ` — FORÇADO com ${pendencias.length} pendência(s) ignorada(s)` : ''));
  const pendentes = db.prepare(`SELECT COUNT(*) AS n FROM dfd_setores WHERE dfd_id = ? AND finalizado_em IS NULL`).get(dfdId).n;
  const todosFinalizados = pendentes === 0;
  {
    const dfdInfo = db.prepare(`SELECT titulo, ano_base FROM dfds WHERE id = ?`).get(dfdId);
    const setorInfo = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(setorId);
    const setoresPendentesNomes = db.prepare(`
      SELECT s.nome FROM dfd_setores ds JOIN setores s ON s.id = ds.setor_id
      WHERE ds.dfd_id = ? AND ds.finalizado_em IS NULL
    `).all(dfdId).map(s => s.nome);
    mailer.enfileirar('pac.dfd.setor.finalizado', {
      dfd_titulo: dfdInfo?.titulo, dfd_ano: dfdInfo?.ano_base, nome_setor: setorInfo?.nome,
      nome_gestor: req.user.nome_completo || req.user.username,
      setores_pendentes: setoresPendentesNomes.length ? setoresPendentesNomes.join(', ') : 'nenhum',
    }, mailer.resolverDestinatarios('pac_depla'));
    if (todosFinalizados) {
      const totalItensDfd = db.prepare(`SELECT COUNT(*) AS n FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL`).get(dfdId).n;
      const totalSetores = db.prepare(`SELECT COUNT(*) AS n FROM dfd_setores WHERE dfd_id = ?`).get(dfdId).n;
      mailer.enfileirar('pac.dfd.pronto.consolidar', {
        dfd_titulo: dfdInfo?.titulo, dfd_ano: dfdInfo?.ano_base, total_setores: totalSetores, total_itens: totalItensDfd,
      }, mailer.resolverDestinatarios('pac_depla'));
    }
  }
  res.json({ ok: true, todos_finalizados: todosFinalizados });
});

// Contrapartida de "Finalizar meu DFD" acima — pedido do Alex, 2026-11-26:
// precisa de um jeito do DEPLA destravar um setor que já finalizou sem editar
// o banco direto. Só o DEPLA decide (requireRotina 'pac-gestao'/'alterar'),
// nunca o próprio setor — senão a finalização não significaria nada. Só zera
// dfd_setores.finalizado_em; não toca no status global do DFD, que já precisa
// estar 'aberto' (se o DFD foi pra 'análise' ou além, requireDfdEditavel trava
// a escrita por causa do status mesmo com finalizado_em nulo — reabrir não
// serviria pra nada nesse caso, por isso o 409 abaixo).
router.post('/api/pac/dfds/:dfd_id/setores/:setor_id/reabrir', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.dfd_id);
  const setorId = Number(req.params.setor_id);
  const dfd = db.prepare(`SELECT id, titulo, ano_base, status FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dfd.status !== 'aberto') return res.status(409).json({ error: 'Só é possível reabrir um setor com o DFD aberto.' });
  const participa = db.prepare(`SELECT finalizado_em FROM dfd_setores WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setorId);
  if (!participa) return res.status(404).json({ error: 'Este setor não participa deste DFD.' });
  if (!participa.finalizado_em) return res.status(409).json({ error: 'Este setor ainda não foi finalizado.' });
  const justificativa = (req.body?.justificativa || '').trim();
  db.prepare(`UPDATE dfd_setores SET finalizado_em = NULL WHERE dfd_id = ? AND setor_id = ?`).run(dfdId, setorId);
  const setor = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(setorId);
  registrarLog(req, 'PAC', 'REABRIU_SETOR_DFD',
    `Reabriu o lançamento do setor "${setor?.nome}" no DFD "${dfd.titulo}"` + (justificativa ? ` — motivo: ${justificativa}` : ''));
  mailer.enfileirar('pac.dfd.setor.reaberto', {
    dfd_titulo: dfd.titulo, dfd_ano: dfd.ano_base, nome_setor: setor?.nome,
    nome_gestor: req.user.nome_completo || req.user.username,
    motivo: justificativa || 'não informado',
  }, mailer.resolverDestinatarios('setor', { setor_id: setorId }));
  res.json({ ok: true });
});

// Usado tanto pelo Acompanhamento do DEPLA (badges por setor + condição pra
// mostrar "Gerar Consolidação") quanto pelo próprio Lançamento do gestor
// (esconder/desabilitar o botão "Finalizar meu DFD" depois de já finalizado).
router.get('/api/pac/dfds/:id/status-finalizacao', pac, requireRotinaPac('ver'), (req, res) => {
  // Achado pelo Alex, 2026-09-16: um gestor com acesso a 'pac-gestao' (não só
  // 'pac-lancamento') via até então TODOS os setores participantes do DFD
  // aqui, mesmo os que ele não gerencia — porque a query nunca cruzava com
  // setor_usuarios, só com dfd_setores. Real DEPLA (sem linha nenhuma em
  // setor_usuarios) continua vendo todos; master/consulta idem.
  const restrito = req.user.username !== 'master' && req.user.role !== 'consulta' ? setoresDoUsuario(req.user.user_id) : [];
  const filtro = restrito.length ? ` AND ds.setor_id IN (${restrito.map(() => '?').join(',')})` : '';
  const params = restrito.length ? [req.params.id, ...restrito] : [req.params.id];
  const rows = db.prepare(`
    SELECT s.id AS setor_id, s.nome AS setor_nome, ds.finalizado_em
    FROM dfd_setores ds JOIN setores s ON s.id = ds.setor_id
    WHERE ds.dfd_id = ?${filtro} ORDER BY s.ordem
  `).all(...params);
  res.json({ setores: rows, todos_finalizados: rows.length > 0 && rows.every(r => !!r.finalizado_em) });
});

// ── PAC: consolidação (numeração global + ciclo de aprovação/cancelamento) ───
// Fluxo: cada setor finaliza (acima) → DEPLA gera a consolidação (numeração
// global, Momento 2 do numero_pac) → DEPLA trabalha os itens na tela de
// Consolidação (em análise / finalizado / cancelado, com observação) → ao
// finalizar a consolidação de um setor, a numeração é reordenada de novo
// (Momento 3), excluindo cancelados da sequência ativa mas SEM tirar o
// numero_pac que eles já tinham (ver índice parcial em database.js).

function colunaId(slug) {
  const row = db.prepare(`SELECT id FROM dfd_colunas_catalogo WHERE slug = ?`).get(slug);
  return row ? row.id : null;
}

// Trava de CONCORRÊNCIA por LINHA na Consolidação (pedido do Alex, 2026-11-26).
// Mesmo padrão ping/TTL de travaAtivaProcesso (routes/secop.js) e
// validacao_lock (routes/secad.js), mas por item em vez do recurso inteiro —
// 2+ analistas do DEPLA podem trabalhar em linhas diferentes do MESMO DFD ao
// mesmo tempo, só não disputam a mesma linha.
const LOCK_TTL_CONSOL_SEG = 120;
function travaAtivaItemConsol(itemId) {
  const l = db.prepare(`
    SELECT item_id, user_id, nome,
           CAST((julianday('now') - julianday(ultimo_ping)) * 86400 AS INTEGER) AS idade
    FROM consol_item_lock WHERE item_id = ?`).get(itemId);
  if (!l || l.idade > LOCK_TTL_CONSOL_SEG) return null;
  return l;
}
// Aplicada nos 4 endpoints de escrita da Consolidação (status/observação/
// natureza/valores) — todos usam :id como nome do param do item.
function requireTravaItemConsol(req, res, next) {
  const trava = travaAtivaItemConsol(Number(req.params.id));
  if (trava && trava.user_id !== req.user.user_id) {
    return res.status(409).json({ error: `Linha em edição por ${trava.nome || 'outro usuário'} — aguarde.`, em_uso_por: trava.nome });
  }
  next();
}

router.post('/api/pac/consolidacao/itens/:id/trava', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const itemId = Number(req.params.id);
  const item = db.prepare(`SELECT id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(itemId);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  const trava = travaAtivaItemConsol(itemId);
  if (trava && trava.user_id !== req.user.user_id) {
    return res.status(409).json({ error: `Linha em edição por ${trava.nome || 'outro usuário'}.`, em_uso_por: trava.nome });
  }
  db.prepare(`
    INSERT INTO consol_item_lock (item_id, user_id, nome, aberto_em, ultimo_ping)
    VALUES (?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(item_id) DO UPDATE SET
      user_id = excluded.user_id, nome = excluded.nome, ultimo_ping = datetime('now')`)
    .run(itemId, req.user.user_id, req.user.nome_completo || req.user.username);
  res.json({ ok: true });
});

router.post('/api/pac/consolidacao/itens/:id/ping', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const info = db.prepare(`UPDATE consol_item_lock SET ultimo_ping = datetime('now') WHERE item_id = ? AND user_id = ?`)
    .run(req.params.id, req.user.user_id);
  res.json({ ok: info.changes > 0 });
});

router.post('/api/pac/consolidacao/itens/:id/liberar', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  db.prepare(`DELETE FROM consol_item_lock WHERE item_id = ? AND user_id = ?`).run(req.params.id, req.user.user_id);
  res.json({ ok: true });
});

function itensConsolidados(dfdId) {
  const itens = db.prepare(`
    SELECT di.*, s.nome AS setor_nome, s.sigla AS setor_sigla, u.username AS cancelado_por_username
    FROM dfd_itens di
    JOIN setores s ON s.id = di.setor_id
    LEFT JOIN users u ON u.id = di.cancelado_por
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL
    ORDER BY s.ordem ASC, CAST(di.numero_pac AS INTEGER) ASC
  `).all(dfdId);
  const ids = itens.map(i => i.id);
  const valoresPorItem = {};
  const travasPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph})`).all(...ids)
      .forEach(v => { (valoresPorItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });
    // Só manda pro front travas ainda dentro do TTL (as expiradas nem
    // aparecem como "em uso" — mesmo critério de travaAtivaItemConsol).
    db.prepare(`
      SELECT item_id, user_id, nome FROM consol_item_lock
      WHERE item_id IN (${ph}) AND CAST((julianday('now') - julianday(ultimo_ping)) * 86400 AS INTEGER) <= ${LOCK_TTL_CONSOL_SEG}
    `).all(...ids).forEach(l => { travasPorItem[l.item_id] = l; });
  }
  return itens.map(i => ({ ...i, valores: valoresPorItem[i.id] || {}, trava: travasPorItem[i.id] || null }));
}

router.post('/api/pac/dfds/:id/gerar-consolidacao', pac, requireRotina('pac-gestao', 'incluir'), (req, res) => {
  const dfd = db.prepare(`SELECT id, titulo, status, orcamento_id FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  // Achado testando de verdade, 2026-09-08: nada aqui checava dfd.status, então
  // dava pra gerar a consolidação com o DFD ainda "Aberto" — a tela de DFDs
  // mostrava "Aberto"/"Em análise" enquanto Consolidação já tinha número pra
  // tudo, parecendo 2 fontes de verdade diferentes (não são — só faltava essa
  // trava). Enviar pra análise (routes/pac.js, PATCH /dfds/:id/status) passa a
  // ser pré-requisito de verdade pra gerar consolidação.
  if (dfd.status !== 'analise') {
    return res.status(409).json({ error: 'Envie o DFD para análise antes de iniciar a consolidação.' });
  }
  // Orçamento obrigatório a partir daqui (pedido do Alex, 2026-09-24) — sem
  // retroatividade, só passa a valer pra quem ainda não passou por este
  // passo (DFD já consolidado antes desta versão não é afetado).
  if (!dfd.orcamento_id) {
    return res.status(400).json({ error: 'Defina o orçamento deste DFD em "⚙️ Configurações" antes de iniciar a consolidação.' });
  }
  // Bug achado pelo Alex, 2026-09-24: reabrir um DFD já consolidado e mandar
  // de volta pra análise deixava "Iniciar Consolidação" travado pra sempre —
  // a linha em pac_consolidacoes do ciclo ANTERIOR nunca era removida (nem
  // pelo reabrir, de propósito, nem por aqui), e o UNIQUE(dfd_id) da tabela
  // fazia esse INSERT falhar silenciosamente atrás de um 409 genérico. Como
  // o status já garante (linha acima) que só se chega aqui com o DFD
  // legitimamente em 'análise' — nunca durante um ciclo em andamento — apagar
  // a linha antiga aqui é seguro: é a ação explícita do DEPLA de refazer a
  // consolidação, não uma trava indevida.
  db.prepare(`DELETE FROM pac_consolidacoes WHERE dfd_id = ?`).run(dfd.id);
  // A exigência de "todos os setores finalizaram" saiu daqui (pedido do
  // Alex, 2026-09-15, mesma mudança de filosofia da v4.22.5): já ter
  // chegado a "análise" é o suficiente — "Finalizar meu DFD" continua
  // existindo, mas nunca mais bloqueia sozinho um passo do fluxo.
  // Momento 2: renumera GLOBALMENTE (setores.ordem ASC → numero_pac local
  // ASC), 1..N sobre todos os itens ainda não cancelados.
  // Zera numero_pac ANTES de reatribuir (mesma técnica de renumerarPacFinal,
  // Momento 3, abaixo) — sem isso, o UPDATE sequencial colide com o índice
  // único (dfd_id, setor_id, numero_pac): o 2º setor em diante troca seus
  // números locais (1..M) pelos globais (N+1..N+M), e se N+1..N+M cruzar com
  // algum valor local ainda não atualizado do MESMO setor, dá
  // "UNIQUE constraint failed" (erro 500) — achado pelo Alex testando de
  // verdade, 2026-09-08.
  const itens = db.prepare(`
    SELECT di.id FROM dfd_itens di JOIN setores s ON s.id = di.setor_id
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado'
    ORDER BY s.ordem ASC, CAST(di.numero_pac AS INTEGER) ASC
  `).all(dfd.id);
  db.prepare(`
    UPDATE dfd_itens SET numero_pac = NULL
    WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao != 'cancelado'
  `).run(dfd.id);
  const upd = db.prepare(`UPDATE dfd_itens SET numero_pac = ? WHERE id = ?`);
  itens.forEach((item, i) => upd.run(String(i + 1), item.id));
  // Itens entram direto em "em_analise" (não fica parado em "Não iniciado" à
  // toa) — elimina a necessidade de um botão manual "Em análise" na tela de
  // Consolidação (pedido do Alex: só Observação/Finalizar/Cancelar por item).
  db.prepare(`UPDATE dfd_itens SET status_consolidacao = 'em_analise' WHERE id IN (${itens.map(() => '?').join(',') || 'NULL'})`)
    .run(...itens.map(i => i.id));
  db.prepare(`INSERT INTO pac_consolidacoes (dfd_id, consolidado_por, total_itens) VALUES (?, ?, ?)`)
    .run(dfd.id, req.user.user_id, itens.length);
  // Sincroniza o status logo aqui — pedido do Alex, 2026-09-15: "na gestão de
  // dfd ele fica em análise [depois de consolidar], precisamos sincronizar os
  // status". "em_consolidacao" é a fase de TRABALHO: todas as colunas do
  // lançamento ficam liberadas pra alteração pelo DEPLA (ver PUT
  // /consolidacao/itens/:id/valores) até o botão "Finalizar Consolidação"
  // (PATCH status='consolidado') travar de novo e liberar "Fechar DFD".
  db.prepare(`UPDATE dfds SET status = 'em_consolidacao', atualizado_em = datetime('now') WHERE id = ?`).run(dfd.id);
  registrarLog(req, 'PAC', 'GEROU_CONSOLIDACAO', `Iniciou a consolidação do DFD "${dfd.titulo}" #${dfd.id} (${itens.length} itens numerados)`);
  {
    const dfdCompleto = db.prepare(`SELECT ano_base FROM dfds WHERE id = ?`).get(dfd.id);
    const setoresParticipantes = db.prepare(`SELECT setor_id FROM dfd_setores WHERE dfd_id = ?`).all(dfd.id);
    setoresParticipantes.forEach(({ setor_id }) => {
      mailer.enfileirar('pac.consolidacao.iniciada', { dfd_titulo: dfd.titulo, dfd_ano: dfdCompleto?.ano_base },
        mailer.resolverDestinatarios('setor', { setor_id }));
    });
  }
  res.json({ ok: true, total_itens: itens.length });
});

// DEPLA lança uma linha faltante DURANTE a consolidação (pedido do Alex,
// 2026-12-09): um setor esqueceu de incluir algo e o DFD já saiu de "aberto",
// então não dá mais pra voltar no Lançamento normal. Nasce em branco (mesmo
// espírito do criarItem() de pac-lancamento.js — o DEPLA preenche depois,
// célula a célula, igual qualquer linha de Consolidação já editável desde a
// v4.71.0), mas precisa ENTRAR na numeração existente, não só ser
// acrescentada no fim: insere logo após o último item ATIVO daquele setor
// (mesmo critério de ordenação usado em renumerarPacFinal — s.ordem ASC,
// numero_pac ASC dentro do setor) e desloca +1 tudo que vem depois — ex.: se
// o DETIN terminava em 97 e o próximo setor (DEPLA) começava em 98, o item
// novo do DETIN assume o 98 e o que era 98 passa a ser 99.
router.post('/api/pac/dfds/:id/consolidacao/itens', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const { setor_id } = req.body || {};
  let { unidade_id } = req.body || {};
  const objeto = String(req.body?.objeto || '').trim();
  if (!setor_id) return res.status(400).json({ error: 'Setor é obrigatório.' });
  // Achado do Alex, 2026-12-10: clicar "Lançar" sem preencher nada criava uma
  // linha em branco de verdade (nasce já numerada, ocupando lugar na
  // sequência) — exige o Objeto JÁ aqui, igual o "+ Novo item" do Lançamento
  // comum exige o Contrato antes de criar (ver abrirModalContratoNovoItem em
  // pac-lancamento.js): sem isso digitado, nem chega a existir linha nenhuma.
  if (!objeto) return res.status(400).json({ error: 'Objeto é obrigatório.' });
  const dfd = db.prepare(`SELECT id, titulo, status FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dfd.status !== 'em_consolidacao') {
    return res.status(409).json({ error: 'Só é possível lançar itens assim durante a consolidação.' });
  }
  const setor = db.prepare(`SELECT id, nome, sigla FROM setores WHERE id = ?`).get(setor_id);
  if (!setor) return res.status(404).json({ error: 'Setor não encontrado' });
  const participa = db.prepare(`SELECT 1 FROM dfd_setores WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setor_id);
  if (!participa) return res.status(400).json({ error: 'Este setor não participa deste DFD.' });

  if (!unidade_id) {
    unidade_id = db.prepare(`SELECT id FROM unidades WHERE nome = 'CeasaMinas - Unidade Contagem'`).get()?.id || null;
  }

  const itensAtivos = db.prepare(`
    SELECT di.id, di.setor_id FROM dfd_itens di JOIN setores s ON s.id = di.setor_id
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado'
    ORDER BY s.ordem ASC, CAST(di.numero_pac AS INTEGER) ASC
  `).all(dfdId);
  // Acha a posição de inserção: logo depois do ÚLTIMO item que esse setor já
  // tem na lista ativa. Se o setor ainda não tem nenhum item aqui, usa
  // setores.ordem pra achar antes de qual bloco ele deveria entrar.
  let posicao = -1;
  itensAtivos.forEach((it, i) => { if (it.setor_id === Number(setor_id)) posicao = i + 1; });
  if (posicao === -1) {
    const ordemSetor = db.prepare(`SELECT ordem FROM setores WHERE id = ?`).get(setor_id)?.ordem ?? 0;
    const ordemPorSetor = new Map(db.prepare(`SELECT id, ordem FROM setores`).all().map(s => [s.id, s.ordem]));
    const idx = itensAtivos.findIndex(it => (ordemPorSetor.get(it.setor_id) ?? 0) > ordemSetor);
    posicao = idx === -1 ? itensAtivos.length : idx;
  }

  // Zera numero_pac ANTES de reatribuir (mesma técnica de renumerarPacFinal/
  // gerar-consolidacao) — sem isso o UPDATE sequencial colide com o índice
  // único (dfd_id, setor_id, numero_pac).
  db.prepare(`
    UPDATE dfd_itens SET numero_pac = NULL
    WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao != 'cancelado'
  `).run(dfdId);

  const max = db.prepare(`SELECT COALESCE(MAX(numero_item), 0) AS m FROM dfd_itens WHERE dfd_id = ? AND setor_id = ?`).get(dfdId, setor_id).m;
  const numeroItem = max + 1;
  const idPac = crypto.randomUUID();
  const codigoPac = gerarCodigoPac(setor, numeroItem);
  const info = db.prepare(`
    INSERT INTO dfd_itens (dfd_id, setor_id, numero_item, criado_por, id_pac, codigo_pac, unidade_id, status_consolidacao, lancado_depla)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'em_analise', 1)
  `).run(dfdId, setor_id, numeroItem, req.user.user_id, idPac, codigoPac, unidade_id);
  const itemId = info.lastInsertRowid;

  const subitemColId = colunaId('subitem');
  if (subitemColId) {
    db.prepare(`INSERT INTO dfd_itens_valores (item_id, coluna_id, valor) VALUES (?, ?, ?)`).run(itemId, subitemColId, objeto);
  }

  const upd = db.prepare(`UPDATE dfd_itens SET numero_pac = ? WHERE id = ?`);
  let n = 1;
  itensAtivos.slice(0, posicao).forEach(it => upd.run(String(n++), it.id));
  upd.run(String(n++), itemId);
  itensAtivos.slice(posicao).forEach(it => upd.run(String(n++), it.id));

  registrarLog(req, 'PAC', 'LANCOU_ITEM_DEPLA_CONSOLIDACAO',
    `Lançou o item ${codigoPac} pro setor "${setor.nome}" direto na Consolidação do DFD "${dfd.titulo}" #${dfd.id}`);
  res.status(201).json({ id: itemId, numero_item: numeroItem, codigo_pac: codigoPac });
});

router.get('/api/pac/dfds/:id/consolidado', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  const dfd = db.prepare(`SELECT id FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  const consolidacao = db.prepare(`SELECT * FROM pac_consolidacoes WHERE dfd_id = ?`).get(dfd.id);
  res.json({ consolidado: !!consolidacao, consolidacao: consolidacao || null, itens: itensConsolidados(dfd.id) });
});

const STATUS_CONSOLIDACAO_VALIDOS = new Set(['nao_iniciado', 'em_analise', 'finalizado', 'cancelado']);
router.patch('/api/pac/itens/:id/consolidacao', pac, requireRotina('pac-gestao', 'alterar'), requireTravaItemConsol, (req, res) => {
  const { status, justificativa } = req.body || {};
  if (!STATUS_CONSOLIDACAO_VALIDOS.has(status)) return res.status(400).json({ error: 'Status inválido' });
  if (status === 'cancelado' && !String(justificativa || '').trim()) {
    return res.status(400).json({ error: 'Justificativa é obrigatória para cancelar.' });
  }
  const item = db.prepare(`SELECT id, dfd_id, setor_id, codigo_pac, natureza_consolidacao FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  // Pedido do Alex, 2026-09-24: não deixa finalizar a consolidação de uma
  // linha sem Natureza preenchida (campo obrigatório pra fazer sentido no
  // relatório final, mas só é exigido nesse momento — editar Natureza antes
  // disso continua livre, sem travar o resto da tela).
  if (status === 'finalizado' && !String(item.natureza_consolidacao || '').trim()) {
    return res.status(400).json({ error: 'Preencha a Natureza deste item antes de finalizar.' });
  }
  if (status === 'cancelado') {
    db.prepare(`
      UPDATE dfd_itens SET status_consolidacao = 'cancelado', justificativa_cancelamento = ?, cancelado_por = ?, cancelado_em = datetime('now')
      WHERE id = ?
    `).run(String(justificativa).trim(), req.user.user_id, item.id);
    {
      const dfdInfo = db.prepare(`SELECT titulo FROM dfds WHERE id = ?`).get(item.dfd_id);
      const setorInfo = db.prepare(`SELECT nome FROM setores WHERE id = ?`).get(item.setor_id);
      const descColuna = colunaId('descricao_objeto');
      const descValor = descColuna ? db.prepare(`SELECT valor FROM dfd_itens_valores WHERE item_id = ? AND coluna_id = ?`).get(item.id, descColuna) : null;
      mailer.enfileirar('pac.item.cancelado', {
        dfd_titulo: dfdInfo?.titulo, nome_setor: setorInfo?.nome, codigo_pac: item.codigo_pac || `#${item.id}`,
        descricao_item: descValor?.valor || '(sem descrição)', justificativa_cancelamento: String(justificativa).trim(),
      }, mailer.resolverDestinatarios('setor', { setor_id: item.setor_id }));
    }
  } else {
    db.prepare(`
      UPDATE dfd_itens SET status_consolidacao = ?, justificativa_cancelamento = NULL, cancelado_por = NULL, cancelado_em = NULL WHERE id = ?
    `).run(status, item.id);
  }
  // Se a consolidação já existe pra esse DFD, renumera de novo sempre —
  // idempotente (se o conjunto de cancelados não mudou, reescreve os mesmos
  // números). Sem isso, cancelar um item DEPOIS que o setor já tinha
  // finalizado a consolidação deixava um buraco na sequência do numero_pac
  // até alguém clicar "Finalizar consolidação" de novo manualmente — achado
  // testando de verdade, 2026-09-08.
  if (db.prepare(`SELECT 1 FROM pac_consolidacoes WHERE dfd_id = ?`).get(item.dfd_id)) {
    renumerarPacFinal(item.dfd_id);
  }
  registrarLog(req, 'PAC', 'ALTEROU_STATUS_CONSOLIDACAO',
    `Item #${item.id} (DFD #${item.dfd_id}) → ${status}${status === 'cancelado' ? `: ${String(justificativa).trim()}` : ''}`);
  res.json({ ok: true });
});

router.patch('/api/pac/itens/:id/observacao-consolidacao', pac, requireRotina('pac-gestao', 'alterar'), requireTravaItemConsol, (req, res) => {
  const item = db.prepare(`SELECT id, dfd_id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  const observacao = req.body?.observacao;
  db.prepare(`UPDATE dfd_itens SET observacao_consolidacao = ? WHERE id = ?`).run(observacao ? String(observacao).trim() : null, item.id);
  res.json({ ok: true });
});

// Classificação Tipo→Subitem→Natureza (pedido do Alex, 2026-09-08) — DEPLA
// preenche em Consolidação, mesma mecânica de observacao-consolidacao acima
// (nunca aparece pro setor em Lançamento, ver database.js). Valor livre (não
// valida contra dfd_parametros_lista) — mesma confiança que o resto do
// sistema já dá pro <select> do cliente, sem validação server-side extra.
router.patch('/api/pac/itens/:id/natureza-consolidacao', pac, requireRotina('pac-gestao', 'alterar'), requireTravaItemConsol, (req, res) => {
  const item = db.prepare(`SELECT id, dfd_id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  const natureza = req.body?.natureza;
  db.prepare(`UPDATE dfd_itens SET natureza_consolidacao = ? WHERE id = ?`).run(natureza ? String(natureza).trim() : null, item.id);
  res.json({ ok: true });
});

// Edição das colunas ORIGINAIS do lançamento (grupo A), mas pela GESTÃO —
// pedido do Alex, 2026-09-15: "quando consolidação for acionada, todas as
// colunas devem estar liberadas a alteração". Só funciona com o DFD já
// "consolidado" (não em análise, não fechado). Diferente de
// PUT /api/pac/itens/:id (edição do setor, com requireDfdEditavel e vínculo
// de setor): aqui quem edita é o DEPLA, sem nenhum dos dois.
router.put('/api/pac/consolidacao/itens/:id/valores', pac, requireRotina('pac-gestao', 'alterar'), requireTravaItemConsol, (req, res) => {
  const item = db.prepare(`SELECT id, dfd_id, especificacao_sem_minimo, lancado_depla FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  const dfd = db.prepare(`SELECT status FROM dfds WHERE id = ?`).get(item.dfd_id);
  if (!dfd || dfd.status !== 'em_consolidacao') {
    return res.status(409).json({ error: 'Só é possível editar os campos originais enquanto a consolidação está em andamento ("Em consolidação").' });
  }
  const erroEspecificacao = validarCamposObrigatorios(item.dfd_id, req.body?.valores, item.especificacao_sem_minimo);
  if (erroEspecificacao) return res.status(400).json({ error: erroEspecificacao.mensagem, especificacaoMinima: erroEspecificacao });
  // Grupo B/C (Possui Contrato? + dados do contrato) normalmente só o setor
  // responde, lá no Lançamento (enquanto o DFD está "aberto") — regra de
  // propósito, não falta de recurso (ver badgeContratoInner em pac-gestao.js).
  // Mas um item lançado pelo DEPLA direto aqui NUNCA passa por aquele
  // Lançamento (o DFD já saiu de "aberto" antes dele existir), então não há
  // mais ninguém que vá responder isso — achado pelo Alex, 2026-12-09: "como
  // pode ter essa mensagem [[quem informa isso é o setor]] se o lançamento
  // será feito naquele momento". Pra ESSES itens (e só pra eles), libera B/C
  // aqui também.
  const grupos = item.lancado_depla ? ['A', 'B', 'C'] : ['A'];
  const phGrupos = grupos.map(() => '?').join(',');
  const colunasAtivas = new Set(db.prepare(`
    SELECT dca.coluna_id FROM dfd_colunas_ativas dca JOIN dfd_colunas_catalogo c ON c.id = dca.coluna_id
    WHERE dca.dfd_id = ? AND c.grupo IN (${phGrupos})
  `).all(item.dfd_id, ...grupos).map(r => r.coluna_id));
  const upsert = db.prepare(`
    INSERT INTO dfd_itens_valores (item_id, coluna_id, valor) VALUES (?, ?, ?)
    ON CONFLICT(item_id, coluna_id) DO UPDATE SET valor = excluded.valor
  `);
  Object.entries(req.body?.valores || {}).forEach(([colunaId, valor]) => {
    if (!colunasAtivas.has(Number(colunaId))) return;
    upsert.run(item.id, Number(colunaId), valor == null ? null : String(valor));
  });
  db.prepare(`UPDATE dfd_itens SET atualizado_em = datetime('now') WHERE id = ?`).run(item.id);
  registrarLog(req, 'PAC', 'EDITOU_ITEM_CONSOLIDACAO', `Editou campos originais do item #${item.id} (DFD #${item.dfd_id}) durante a consolidação`);
  res.json({ ok: true });
});

// Momento 3: reordena de novo, agora excluindo cancelados da sequência ATIVA
// — mas sem mexer no numero_pac que um item cancelado já tinha (índice único
// parcial em database.js permite a sobreposição de propósito). Zera pra NULL
// antes de reatribuir só entre os ativos, mesmo cuidado de sempre passar por
// um estado neutro antes de reescrever uma coluna com índice único (ver nota
// em project_secop_homolog_migracoes: nunca fazer "swap" direto).
function renumerarPacFinal(dfdId) {
  const itensAtivos = db.prepare(`
    SELECT di.id FROM dfd_itens di JOIN setores s ON s.id = di.setor_id
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado'
    ORDER BY s.ordem ASC, CAST(di.numero_pac AS INTEGER) ASC
  `).all(dfdId);
  db.prepare(`
    UPDATE dfd_itens SET numero_pac = NULL
    WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao != 'cancelado'
  `).run(dfdId);
  const upd = db.prepare(`UPDATE dfd_itens SET numero_pac = ? WHERE id = ?`);
  itensAtivos.forEach((item, i) => upd.run(String(i + 1), item.id));
  return itensAtivos.length;
}

router.post('/api/pac/dfds/:dfd_id/setores/:setor_id/finalizar-consolidacao', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.dfd_id);
  const setorId = Number(req.params.setor_id);
  const dfd = db.prepare(`SELECT id FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (!db.prepare(`SELECT 1 FROM pac_consolidacoes WHERE dfd_id = ?`).get(dfdId)) {
    return res.status(400).json({ error: 'Este DFD ainda não foi consolidado.' });
  }
  const pendentes = db.prepare(`
    SELECT COUNT(*) AS n FROM dfd_itens
    WHERE dfd_id = ? AND setor_id = ? AND excluido_em IS NULL AND status_consolidacao NOT IN ('finalizado', 'cancelado')
  `).get(dfdId, setorId).n;
  if (pendentes > 0) return res.status(409).json({ error: 'Ainda há itens deste setor sem status "Consolidação finalizada" ou "Cancelado".' });
  // Renumera o DFD inteiro, não só o setor que disparou — o exemplo do Alex é
  // exatamente esse: cancelar item no DETIN também desloca a numeração do
  // DEFIN, que vem depois na ordem. Rodar de novo (outro setor finalizando
  // depois) é seguro — recalcula 1..N determinístico sobre quem ainda está ativo.
  const total = renumerarPacFinal(dfdId);
  // Se depois disso NENHUM item do DFD inteiro (todos os setores, não só o
  // que acabou de finalizar) ainda estiver pendente, o DFD NÃO fecha mais
  // sozinho (mudança de fluxo, 2ª volta, 2026-09-15: agora existe o
  // checkpoint explícito "Finalizar Consolidação", em_consolidacao→
  // consolidado, no painel de ações do DFD — fechar direto daqui pularia
  // esse checkpoint). Só dispara o aviso por e-mail avisando que já dá pra
  // finalizar a consolidação.
  const aindaPendenteNoDfd = db.prepare(`
    SELECT COUNT(*) AS n FROM dfd_itens
    WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao NOT IN ('finalizado', 'cancelado')
  `).get(dfdId).n;
  registrarLog(req, 'PAC', 'FINALIZOU_CONSOLIDACAO_SETOR', `Finalizou a consolidação do setor #${setorId} no DFD #${dfdId} — renumeração final (${total} item(ns) ativo(s))` +
    (aindaPendenteNoDfd === 0 ? ' — pronto para "Finalizar Consolidação"' : ''));
  if (aindaPendenteNoDfd === 0) {
    const dfdInfo = db.prepare(`SELECT titulo, ano_base FROM dfds WHERE id = ?`).get(dfdId);
    const aprovados  = db.prepare(`SELECT COUNT(*) AS n FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao = 'finalizado'`).get(dfdId).n;
    const cancelados = db.prepare(`SELECT COUNT(*) AS n FROM dfd_itens WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao = 'cancelado'`).get(dfdId).n;
    const setoresParticipantes = db.prepare(`SELECT setor_id FROM dfd_setores WHERE dfd_id = ?`).all(dfdId);
    setoresParticipantes.forEach(({ setor_id }) => {
      mailer.enfileirar('pac.consolidacao.finalizada', {
        dfd_titulo: dfdInfo?.titulo, dfd_ano: dfdInfo?.ano_base,
        total_itens_aprovados: aprovados, total_itens_cancelados: cancelados,
      }, mailer.resolverDestinatarios('setor', { setor_id }));
    });
  }
  res.json({ ok: true, total_itens_ativos: total, pronto_para_finalizar: aindaPendenteNoDfd === 0 });
});

// Ordem de prioridade da reordenação final por classificação — pedido do
// Alex, 2026-09-08: quando o DFD inteiro finaliza, o numero_pac deve seguir
// a árvore Tipo → Subitem → Natureza que ele mandou, GLOBALMENTE (ignora
// setor.ordem, ao contrário de renumerarPacFinal acima). Cada valor de
// Natureza aqui já identifica o Tipo sozinho (nenhum se repete entre
// Imobilizado/Material/Serviço), então basta 1 lookup — a posição no array é
// literalmente a ordem que ele listou (1. Imobilizado, 2. Material,
// 3. Serviço, e dentro de cada um a ordem das regras dele). Mesma lista de
// database.js (seedLista('natureza')) — mudar uma, mudar a outra.
const NATUREZA_ORDEM = [
  'Investimento - Informática', 'Investimento - Móveis, Máq. e Equip.', 'Investimento - Infraestrutura',
  'Bens do Ativo Permanente',
  'Expediente', 'Combustíveis e Lubrificantes', 'Limpeza / Material', 'Suprimentos de Tecnologia e Informática', 'Segurança EPI', 'Uniformes', 'Utensílios de Copa e Cozinha',
  'Tecnologia, Informática e Sistemas', 'Serviços de Limpeza', 'Guarda e Vigilância', 'Serviços Técnicos Profissionais', 'Instrução e Treinamento', 'Telefone', 'Locação de Veículos',
].reduce((acc, valor, i) => { acc[valor] = i; return acc; }, {});

// Botão específico (não roda sozinho) — só faz sentido depois que o DFD
// inteiro já fechou (todos os setores concluíram a consolidação, ver
// finalizar-consolidacao acima). Reordena TODOS os itens ativos do DFD,
// cruzando setor, pela Natureza de cada um; item sem Natureza preenchida
// (legado, ou coluna não ativada nesse DFD) cai no fim, não trava nada.
router.post('/api/pac/dfds/:id/reordenar-por-classificacao', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfd = db.prepare(`SELECT id, status, titulo, reordenado_em FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dfd.status !== 'fechado') {
    return res.status(409).json({ error: 'Só é possível reordenar por classificação depois que o DFD inteiro for finalizado.' });
  }
  // Pedido do Alex, 2026-09-15: "DFD uma vez reordenado, não pode ter mais
  // esta opção" — ação de mão única, não é possível desfazer nem repetir.
  if (dfd.reordenado_em) {
    return res.status(409).json({ error: 'Este DFD já foi reordenado por classificação — a ação só pode ser feita uma vez.' });
  }
  const itens = db.prepare(`
    SELECT di.id, di.natureza_consolidacao AS natureza
    FROM dfd_itens di
    JOIN setores s ON s.id = di.setor_id
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado'
    ORDER BY s.ordem ASC, CAST(di.numero_pac AS INTEGER) ASC
  `).all(dfd.id);
  itens.sort((a, b) => {
    const oa = NATUREZA_ORDEM[a.natureza] ?? 999, ob = NATUREZA_ORDEM[b.natureza] ?? 999;
    return oa - ob; // sort estável (V8) — empate mantém a ordem original (setor.ordem/numero_pac)
  });
  db.prepare(`
    UPDATE dfd_itens SET numero_pac = NULL
    WHERE dfd_id = ? AND excluido_em IS NULL AND status_consolidacao != 'cancelado'
  `).run(dfd.id);
  const upd = db.prepare(`UPDATE dfd_itens SET numero_pac = ? WHERE id = ?`);
  itens.forEach((item, i) => upd.run(String(i + 1), item.id));
  db.prepare(`UPDATE dfds SET reordenado_em = datetime('now') WHERE id = ?`).run(dfd.id);
  registrarLog(req, 'PAC', 'REORDENOU_POR_CLASSIFICACAO', `Reordenou o numero_pac do DFD "${dfd.titulo}" #${dfd.id} por classificação (${itens.length} itens)`);
  res.json({ ok: true, total_itens: itens.length });
});

// ── PAC: Plano Anual de Contratações (documento final) ──────────────────────
// Pedido do Alex, 2026-12-24: nova aba abaixo de Consolidação. Enquanto o DFD
// não chega a 'fechado', o Plano é um ESBOÇO — texto narrativo editável pelo
// DEPLA, números sempre calculados AO VIVO a partir de dfd_itens (nunca
// guardados como "indicador" separado — só mudam editando o PAC mesmo, regra
// explícita do Alex). Quando o DFD finalmente fecha, libera "Fechar Plano"
// (ação de uso único): congela texto+números+lista de itens num snapshot, pra
// o documento final não se mexer mais nem se o DFD for reaberto depois.
//
// Mesmo filtro de item já usado em montarRelatorioOrcamentoDfd acima
// (status_consolidacao != 'cancelado' AND natureza_consolidacao IS NOT NULL)
// — por isso funciona tanto no esboço (DFD ainda em_consolidacao, nem todo
// item finalizado) quanto depois de fechado (ali já são todos finalizados,
// é pré-requisito pra chegar em 'fechado').

function textoApresentacaoPadrao(ano) {
  return `O Plano Anual de Contratações (PAC) é um dos principais instrumentos da governança em contratações da CeasaMinas, compreendendo as demandas a serem realizadas no exercício de ${ano}, relacionadas a bens, serviços ou investimentos.

O Plano oferece uma visão ampla e estratégica das necessidades da Estatal, contribuindo para a transparência, eficiência e eficácia das compras e contratações, e auxiliando na mitigação de riscos de desperdício.

O detalhamento das demandas do PAC oferece uma visão abrangente de todas as contratações pretendidas, descrevendo os itens, características específicas e demais informações pertinentes, garantindo uma gestão eficaz, transparente e alinhada à estratégia de longo prazo e ao plano de negócios da CeasaMinas.`;
}
function textoObjetivoPadrao(ano) {
  return `O Plano Anual de Contratações consolida as contratações a serem realizadas ou prorrogadas no exercício de ${ano}, auxiliando a Diretoria Executiva na tomada de decisões.

Com o levantamento prévio das demandas, a CeasaMinas passa a dispor de dados gerenciais que permitem ampliar compras compartilhadas entre os Departamentos, além de sinalizar ao mercado fornecedor suas pretensões, com antecedência, para participação nos certames licitatórios.

É a partir do calendário de licitações construído com base neste Plano que se obtém maior previsibilidade na gestão, com cumprimento de prazos e melhor alocação da força de trabalho.`;
}
function textoMetodologiaPadrao(ano) {
  return `A metodologia de elaboração do PAC da CeasaMinas segue um processo estruturado, iniciado com a elaboração do Documento de Formalização da Demanda (DFD) por cada Departamento.

O levantamento identifica os compromissos já assumidos (contratos vigentes em ${ano}), as contratações de natureza contínua passíveis de renovação, e as necessidades de novas contratações de bens, serviços e investimentos demandadas pelos Departamentos, setores e Unidades da CeasaMinas.

Após o levantamento, o Departamento de Planejamento utiliza como baliza o orçamento proposto para elaborar o Plano, sempre alinhado à estratégia de longo prazo e ao plano de negócios da empresa.`;
}
const TEXTO_DISPOSICOES_FINAIS_PADRAO = `A adesão da CeasaMinas ao Plano Anual de Contratações desempenha papel fundamental na governança e gestão estratégica dos recursos financeiros da empresa, antecipando necessidades e permitindo melhor planejamento de compras.

O PAC emerge, assim, como instrumento essencial para guiar a CeasaMinas rumo à eficiência, conformidade e sucesso contínuo em suas contratações.`;

function obterOuCriarPlanoAnual(dfdId, anoBase) {
  let plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (!plano) {
    const info = db.prepare(`
      INSERT INTO pac_planos_anuais (dfd_id, texto_apresentacao, texto_objetivo, texto_metodologia, texto_disposicoes_finais)
      VALUES (?, ?, ?, ?, ?)
    `).run(dfdId, textoApresentacaoPadrao(anoBase), textoObjetivoPadrao(anoBase), textoMetodologiaPadrao(anoBase), TEXTO_DISPOSICOES_FINAIS_PADRAO);
    plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE id = ?`).get(info.lastInsertRowid);
  }
  return plano;
}

const MESES_ABREV_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
function mesAnoBr(dataStr) {
  if (!dataStr) return '—';
  const d = new Date(`${dataStr}T00:00:00`);
  if (isNaN(d.getTime())) return '—';
  return `${MESES_ABREV_PT[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

// "Investimento" é como o documento de referência chama o tipo Imobilizado;
// Material/Serviço no plural, igual ao resto do texto do documento.
const LABEL_TIPO_PLANO = { Imobilizado: 'Investimento', Material: 'Materiais', 'Serviço': 'Serviços' };

function calcularItensPlanoAnual(dfdId) {
  const colTipo = colunaId('tipo'), colObjeto = colunaId('subitem'), colQtd = colunaId('quantidade'),
        colUnid = colunaId('unidade_medida'), colValor = colunaId('valor_estimado'),
        colPrio = colunaId('prioridade'), colData = colunaId('data_desejada'), colTipoContr = colunaId('dependencia');
  const rows = db.prepare(`
    SELECT di.id, di.natureza_consolidacao AS natureza, s.nome AS setor_nome, un.nome AS unidade_nome
    FROM dfd_itens di
    JOIN setores s ON s.id = di.setor_id
    LEFT JOIN unidades un ON un.id = di.unidade_id
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL AND di.status_consolidacao != 'cancelado' AND di.natureza_consolidacao IS NOT NULL
  `).all(dfdId);
  const ids = rows.map(r => r.id);
  const valoresPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph})`).all(...ids)
      .forEach(v => { (valoresPorItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });
  }
  return rows.map(r => {
    const v = valoresPorItem[r.id] || {};
    return {
      id: r.id,
      setor: r.setor_nome, unidade: cidadeUnidade(r.unidade_nome), natureza: r.natureza,
      tipo: colTipo ? (v[colTipo] || '—') : '—',
      objeto: colObjeto ? (v[colObjeto] || '—') : '—',
      quantidade: colQtd ? (v[colQtd] ?? '—') : '—',
      unidade_medida: colUnid ? (v[colUnid] || '—') : '—',
      valor: colValor ? (Number(v[colValor]) || 0) : 0,
      prioridade: colPrio ? (v[colPrio] || '—') : '—',
      data_desejada_fmt: colData ? mesAnoBr(v[colData]) : '—',
      tipo_contratacao: colTipoContr ? (v[colTipoContr] || '—') : '—',
    };
  });
}

// No Detalhamento do Plano Anual a coluna "Unidade" só precisa da cidade
// (pedido do Alex, 2026-12-26: "pode se resumir em somente o nome da
// cidade") — o nome completo ("CeasaMinas - Unidade Contagem") é o que
// causava a quebra de linha desproporcional na tabela. Só usado aqui dentro
// (o resto do sistema continua mostrando o nome completo da unidade).
function cidadeUnidade(nome) {
  if (!nome || nome === '—') return nome || '—';
  return nome.replace(/^CeasaMinas\s*-\s*/i, '').replace(/^Unidade\s+/i, '').trim() || nome;
}

function agruparPorTipoPlanoAnual(itens) {
  const totalGeral = itens.reduce((s, i) => s + i.valor, 0);
  const porTipo = {};
  itens.forEach(i => { (porTipo[i.tipo] ??= []).push(i); });
  return Object.entries(porTipo).map(([tipo, lista]) => {
    const valor = lista.reduce((s, i) => s + i.valor, 0);
    return { tipo, label: LABEL_TIPO_PLANO[tipo] || tipo, total_itens: lista.length, valor, pct: totalGeral > 0 ? (valor / totalGeral) * 100 : 0 };
  }).sort((a, b) => b.valor - a.valor);
}

function montarResumoPlanoAnual(itens) {
  const totalItens = itens.length;
  const totalValor = itens.reduce((s, i) => s + i.valor, 0);
  const novasItens = itens.filter(i => i.tipo_contratacao === 'Nova Contratação');
  const manutItens = itens.filter(i => i.tipo_contratacao === 'Aditivo');
  const imobItens = itens.filter(i => i.tipo === 'Imobilizado');
  const totalImob = imobItens.reduce((s, i) => s + i.valor, 0);
  const porNatureza = {};
  imobItens.forEach(i => { (porNatureza[i.natureza] ??= []).push(i); });
  const representatividadeInvestimento = Object.entries(porNatureza).map(([natureza, lista]) => {
    const valor = lista.reduce((s, i) => s + i.valor, 0);
    return { natureza, total_itens: lista.length, valor, pct: totalImob > 0 ? (valor / totalImob) * 100 : 0 };
  }).sort((a, b) => (NATUREZA_ORDEM[a.natureza] ?? 999) - (NATUREZA_ORDEM[b.natureza] ?? 999));

  return {
    total_itens: totalItens, total_valor: totalValor,
    por_tipo: agruparPorTipoPlanoAnual(itens),
    novas: {
      total_itens: novasItens.length, total_valor: novasItens.reduce((s, i) => s + i.valor, 0),
      pct_do_geral: totalItens > 0 ? (novasItens.length / totalItens) * 100 : 0, por_tipo: agruparPorTipoPlanoAnual(novasItens),
    },
    manutencao: {
      total_itens: manutItens.length, total_valor: manutItens.reduce((s, i) => s + i.valor, 0),
      pct_do_geral: totalItens > 0 ? (manutItens.length / totalItens) * 100 : 0, por_tipo: agruparPorTipoPlanoAnual(manutItens),
    },
    representatividade_investimento: representatividadeInvestimento,
  };
}

// Numeração contínua 001, 002... na ordem de exibição (Imobilizado por
// natureza → Material → Serviço) — é a numeração do PRÓPRIO documento
// "Detalhamento", diferente de numero_pac (que é por setor, Momento 1).
function montarDetalhamentoPlanoAnual(itens) {
  const ordenarPorSetorObjeto = (a, b) => `${a.setor}|${a.objeto}`.localeCompare(`${b.setor}|${b.objeto}`);
  const imobPorNatureza = {};
  itens.filter(i => i.tipo === 'Imobilizado').forEach(i => { (imobPorNatureza[i.natureza] ??= []).push(i); });
  const imobilizado = Object.entries(imobPorNatureza)
    .sort(([a], [b]) => (NATUREZA_ORDEM[a] ?? 999) - (NATUREZA_ORDEM[b] ?? 999))
    .map(([natureza, lista]) => ({ natureza, itens: lista.slice().sort(ordenarPorSetorObjeto) }));
  const material = itens.filter(i => i.tipo === 'Material').slice().sort(ordenarPorSetorObjeto);
  const servico = itens.filter(i => i.tipo === 'Serviço').slice().sort(ordenarPorSetorObjeto);

  let seq = 0;
  imobilizado.forEach(grupo => grupo.itens.forEach(i => { i.numero = String(++seq).padStart(3, '0'); }));
  material.forEach(i => { i.numero = String(++seq).padStart(3, '0'); });
  servico.forEach(i => { i.numero = String(++seq).padStart(3, '0'); });
  return { imobilizado, material, servico };
}

function buscarAlinhamentosPlanoAnual(dfdId) {
  const colObjeto = colunaId('subitem'), colValor = colunaId('valor_estimado'), colTipoContr = colunaId('dependencia');
  const rows = db.prepare(`SELECT * FROM pac_plano_alinhamentos WHERE dfd_id = ? ORDER BY ordem ASC, id ASC`).all(dfdId);
  return rows.map(r => {
    const valoresItem = {};
    db.prepare(`SELECT coluna_id, valor FROM dfd_itens_valores WHERE item_id = ?`).all(r.item_id)
      .forEach(x => { valoresItem[x.coluna_id] = x.valor; });
    return {
      id: r.id, item_id: r.item_id,
      objeto: colObjeto ? (valoresItem[colObjeto] || '—') : '—',
      tipo_contratacao: colTipoContr ? (valoresItem[colTipoContr] || '—') : '—',
      valor_estimado: colValor ? (Number(valoresItem[colValor]) || 0) : 0,
      perspectiva: r.perspectiva || '', alinhamento: r.alinhamento || '',
    };
  });
}

function formatarPlanoAnualParaResposta(plano) {
  const fechadoPor = plano.fechado_por ? db.prepare(`SELECT nome_completo, username FROM users WHERE id = ?`).get(plano.fechado_por) : null;
  return {
    id: plano.id, status: plano.status,
    texto_apresentacao: plano.texto_apresentacao, texto_objetivo: plano.texto_objetivo,
    texto_metodologia: plano.texto_metodologia, texto_disposicoes_finais: plano.texto_disposicoes_finais,
    fechado_em: plano.fechado_em, fechado_por_nome: fechadoPor ? (fechadoPor.nome_completo || fechadoPor.username) : null,
    tem_capa_custom: !!plano.capa_imagem_path, tem_logo_custom: !!plano.logo_imagem_path,
  };
}

// ── Capa/Logo personalizados do Plano Anual (pedido do Alex, 2026-12-26) ───
// Upload por JSON (data URL base64 — mesmo limite de 50mb do express.json()
// em server.js, não precisou de multer). Arquivo fica em uploads/plano-anual/
// (fora de public/, pra exigir sessão igual qualquer outra rota do PAC — ver
// rota GET .../capa-imagem e .../logo-imagem abaixo, que servem o arquivo).
// null no banco = usa a foto/logo padrão embutida em pac-pdf.js (extraída do
// documento de referência).
const DIR_UPLOADS_PLANO_ANUAL = path.join(__dirname, '..', 'uploads', 'plano-anual');
// Só PNG/JPG — pdf-lib (quem embute a imagem no PDF gerado) não tem
// embedWebp, só embedPng/embedJpg.
function extensaoDeDataUrl(dataUrl) {
  const m = /^data:image\/(png|jpe?g);base64,/i.exec(dataUrl || '');
  if (!m) return null;
  return m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
}
function salvarImagemPlanoAnual(planoId, campo, dataUrl) {
  const ext = extensaoDeDataUrl(dataUrl);
  if (!ext) return { erro: 'Formato de imagem inválido — envie PNG, JPG ou WEBP.' };
  fs.mkdirSync(DIR_UPLOADS_PLANO_ANUAL, { recursive: true });
  const nomeArquivo = `${campo}-${planoId}.${ext}`;
  const caminhoAbsoluto = path.join(DIR_UPLOADS_PLANO_ANUAL, nomeArquivo);
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  fs.writeFileSync(caminhoAbsoluto, Buffer.from(base64, 'base64'));
  // Remove um arquivo antigo de extensão diferente (ex.: trocou de .png pra .jpg).
  ['png', 'jpeg'].forEach(e => {
    if (e === ext) return;
    try { fs.unlinkSync(path.join(DIR_UPLOADS_PLANO_ANUAL, `${campo}-${planoId}.${e}`)); } catch {}
  });
  return { caminho: path.join('uploads', 'plano-anual', nomeArquivo) };
}
function removerImagemPlanoAnual(caminhoRelativo) {
  if (!caminhoRelativo) return;
  try { fs.unlinkSync(path.join(__dirname, '..', caminhoRelativo)); } catch {}
}

function rotaUploadImagemPlanoAnual(campo) {
  return (req, res) => {
    const dfdId = Number(req.params.id);
    const plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
    if (!plano) return res.status(404).json({ error: 'Plano ainda não foi iniciado para este DFD.' });
    if (plano.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });
    const { imagem_base64 } = req.body || {};
    if (!imagem_base64) return res.status(400).json({ error: 'Nenhuma imagem enviada.' });
    const resultado = salvarImagemPlanoAnual(plano.id, campo, imagem_base64);
    if (resultado.erro) return res.status(400).json({ error: resultado.erro });
    const colunaPath = campo === 'capa' ? 'capa_imagem_path' : 'logo_imagem_path';
    const anterior = plano[colunaPath];
    db.prepare(`UPDATE pac_planos_anuais SET ${colunaPath} = ?, atualizado_em = datetime('now') WHERE id = ?`).run(resultado.caminho, plano.id);
    if (anterior && anterior !== resultado.caminho) removerImagemPlanoAnual(anterior);
    registrarLog(req, 'PAC', 'EDITOU_IMAGEM_PLANO_ANUAL', `Trocou a imagem de ${campo} do Plano Anual do DFD #${dfdId}`);
    res.json({ ok: true });
  };
}
function rotaRemoverImagemPlanoAnual(campo) {
  return (req, res) => {
    const dfdId = Number(req.params.id);
    const plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
    if (!plano) return res.status(404).json({ error: 'Plano ainda não foi iniciado para este DFD.' });
    if (plano.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });
    const colunaPath = campo === 'capa' ? 'capa_imagem_path' : 'logo_imagem_path';
    const anterior = plano[colunaPath];
    if (!anterior) return res.json({ ok: true });
    db.prepare(`UPDATE pac_planos_anuais SET ${colunaPath} = NULL, atualizado_em = datetime('now') WHERE id = ?`).run(plano.id);
    removerImagemPlanoAnual(anterior);
    registrarLog(req, 'PAC', 'RESTAUROU_IMAGEM_PADRAO_PLANO_ANUAL', `Restaurou a imagem padrão de ${campo} do Plano Anual do DFD #${dfdId}`);
    res.json({ ok: true });
  };
}
function rotaServirImagemPlanoAnual(campo) {
  return (req, res) => {
    const dfdId = Number(req.params.id);
    const plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
    const colunaPath = campo === 'capa' ? 'capa_imagem_path' : 'logo_imagem_path';
    if (!plano || !plano[colunaPath]) return res.status(404).end();
    const caminhoAbsoluto = path.join(__dirname, '..', plano[colunaPath]);
    if (!fs.existsSync(caminhoAbsoluto)) return res.status(404).end();
    res.sendFile(caminhoAbsoluto);
  };
}

// Fonte única dos dados pra tela E pro PDF (mesmo padrão de
// montarRelatorioOrcamentoDfd/montarRelatorioLancamentosDfd acima). Depois de
// fechado, os números/itens vêm do snapshot (congelado em "Fechar Plano"); o
// texto narrativo continua lido de pac_planos_anuais mesmo fechado — não
// muda mais porque a rota PUT de texto já bloqueia escrita nesse estado.
function montarDadosPlanoAnual(dfdId) {
  const dfd = db.prepare(`SELECT id, titulo, ano_base, status FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return null;
  const plano = obterOuCriarPlanoAnual(dfdId, dfd.ano_base);
  const planoResp = formatarPlanoAnualParaResposta(plano);
  // Caminhos absolutos pro gerador de PDF (pac-pdf.js) — null = usa o
  // padrão embutido. Não entra em planoResp (API pública só expõe booleano).
  const imagensCustom = {
    capa: plano.capa_imagem_path ? path.join(__dirname, '..', plano.capa_imagem_path) : null,
    logo: plano.logo_imagem_path ? path.join(__dirname, '..', plano.logo_imagem_path) : null,
  };

  if (plano.status === 'fechado' && plano.snapshot_json) {
    const snap = JSON.parse(plano.snapshot_json);
    return { dfd, plano: planoResp, imagensCustom, alinhamentos: snap.alinhamentos, resumo: snap.resumo, detalhamento: snap.detalhamento };
  }
  const itens = calcularItensPlanoAnual(dfdId);
  return {
    dfd, plano: planoResp, imagensCustom,
    alinhamentos: buscarAlinhamentosPlanoAnual(dfdId),
    resumo: montarResumoPlanoAnual(itens),
    detalhamento: montarDetalhamentoPlanoAnual(itens),
  };
}

router.get('/api/pac/dfds/:id/plano-anual', pac, requireRotinaPac('ver'), (req, res) => {
  const dados = montarDadosPlanoAnual(req.params.id);
  if (!dados) return res.status(404).json({ error: 'DFD não encontrado' });
  res.json(dados);
});

router.put('/api/pac/dfds/:id/plano-anual', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const plano = db.prepare(`SELECT id, status FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (!plano) return res.status(404).json({ error: 'Plano ainda não foi iniciado para este DFD.' });
  if (plano.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado — o texto não pode mais ser alterado.' });
  const { texto_apresentacao, texto_objetivo, texto_metodologia, texto_disposicoes_finais } = req.body || {};
  db.prepare(`
    UPDATE pac_planos_anuais SET texto_apresentacao = ?, texto_objetivo = ?, texto_metodologia = ?, texto_disposicoes_finais = ?, atualizado_em = datetime('now')
    WHERE id = ?
  `).run(
    texto_apresentacao != null ? String(texto_apresentacao) : null,
    texto_objetivo != null ? String(texto_objetivo) : null,
    texto_metodologia != null ? String(texto_metodologia) : null,
    texto_disposicoes_finais != null ? String(texto_disposicoes_finais) : null,
    plano.id,
  );
  registrarLog(req, 'PAC', 'EDITOU_TEXTO_PLANO_ANUAL', `Editou o texto do Plano Anual do DFD #${dfdId}`);
  res.json({ ok: true });
});

router.get('/api/pac/dfds/:id/plano-anual/capa-imagem', pac, requireRotinaPac('ver'), rotaServirImagemPlanoAnual('capa'));
router.get('/api/pac/dfds/:id/plano-anual/logo-imagem', pac, requireRotinaPac('ver'), rotaServirImagemPlanoAnual('logo'));
router.post('/api/pac/dfds/:id/plano-anual/capa-imagem', pac, requireRotina('pac-gestao', 'alterar'), rotaUploadImagemPlanoAnual('capa'));
router.post('/api/pac/dfds/:id/plano-anual/logo-imagem', pac, requireRotina('pac-gestao', 'alterar'), rotaUploadImagemPlanoAnual('logo'));
router.delete('/api/pac/dfds/:id/plano-anual/capa-imagem', pac, requireRotina('pac-gestao', 'alterar'), rotaRemoverImagemPlanoAnual('capa'));
router.delete('/api/pac/dfds/:id/plano-anual/logo-imagem', pac, requireRotina('pac-gestao', 'alterar'), rotaRemoverImagemPlanoAnual('logo'));

router.post('/api/pac/dfds/:id/plano-anual/alinhamentos', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const plano = db.prepare(`SELECT status FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (plano?.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });
  const { item_id, perspectiva, alinhamento } = req.body || {};
  const item = db.prepare(`SELECT id FROM dfd_itens WHERE id = ? AND dfd_id = ? AND excluido_em IS NULL`).get(item_id, dfdId);
  if (!item) return res.status(400).json({ error: 'Item inválido para este DFD.' });
  const maxOrdem = db.prepare(`SELECT COALESCE(MAX(ordem), 0) AS m FROM pac_plano_alinhamentos WHERE dfd_id = ?`).get(dfdId).m;
  const info = db.prepare(`INSERT INTO pac_plano_alinhamentos (dfd_id, item_id, perspectiva, alinhamento, ordem) VALUES (?, ?, ?, ?, ?)`)
    .run(dfdId, item_id, perspectiva ? String(perspectiva).trim() : null, alinhamento ? String(alinhamento).trim() : null, maxOrdem + 1);
  registrarLog(req, 'PAC', 'INCLUIU_ALINHAMENTO_PLANO_ANUAL', `Incluiu linha de alinhamento estratégico no Plano Anual do DFD #${dfdId}`);
  res.status(201).json({ id: info.lastInsertRowid });
});

router.put('/api/pac/dfds/:id/plano-anual/alinhamentos/:alinhamentoId', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const plano = db.prepare(`SELECT status FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (plano?.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });
  const row = db.prepare(`SELECT id FROM pac_plano_alinhamentos WHERE id = ? AND dfd_id = ?`).get(req.params.alinhamentoId, dfdId);
  if (!row) return res.status(404).json({ error: 'Linha não encontrada.' });
  const { perspectiva, alinhamento } = req.body || {};
  db.prepare(`UPDATE pac_plano_alinhamentos SET perspectiva = ?, alinhamento = ? WHERE id = ?`)
    .run(perspectiva ? String(perspectiva).trim() : null, alinhamento ? String(alinhamento).trim() : null, row.id);
  res.json({ ok: true });
});

router.delete('/api/pac/dfds/:id/plano-anual/alinhamentos/:alinhamentoId', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const plano = db.prepare(`SELECT status FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (plano?.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });
  db.prepare(`DELETE FROM pac_plano_alinhamentos WHERE id = ? AND dfd_id = ?`).run(req.params.alinhamentoId, dfdId);
  res.json({ ok: true });
});

// Ação de uso único — exige dfds.status='fechado' (PAC finalizado). Congela
// texto+números+lista de itens num snapshot_json; dali em diante a rota GET
// acima serve sempre esse snapshot, nunca mais recalcula ao vivo.
router.post('/api/pac/dfds/:id/plano-anual/fechar', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const dfdId = Number(req.params.id);
  const dfd = db.prepare(`SELECT id, status, titulo, ano_base FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  if (dfd.status !== 'fechado') return res.status(409).json({ error: 'Só é possível fechar o Plano depois que o DFD for finalizado (fechado).' });
  const plano = db.prepare(`SELECT * FROM pac_planos_anuais WHERE dfd_id = ?`).get(dfdId);
  if (!plano) return res.status(404).json({ error: 'Plano ainda não foi iniciado para este DFD.' });
  if (plano.status === 'fechado') return res.status(409).json({ error: 'Este Plano já foi fechado.' });

  const itens = calcularItensPlanoAnual(dfdId);
  const snapshot = {
    resumo: montarResumoPlanoAnual(itens),
    detalhamento: montarDetalhamentoPlanoAnual(itens),
    alinhamentos: buscarAlinhamentosPlanoAnual(dfdId),
  };
  db.prepare(`
    UPDATE pac_planos_anuais SET status = 'fechado', snapshot_json = ?, fechado_por = ?, fechado_em = datetime('now'), atualizado_em = datetime('now')
    WHERE id = ?
  `).run(JSON.stringify(snapshot), req.user.user_id, plano.id);
  registrarLog(req, 'PAC', 'FECHOU_PLANO_ANUAL', `Fechou o Plano Anual de Contratações do DFD "${dfd.titulo}" #${dfd.id} (${dfd.ano_base})`);
  res.json({ ok: true });
});

router.get('/api/pac/dfds/:id/plano-anual/pdf', pac, requireRotinaPac('ver'), async (req, res) => {
  const dados = montarDadosPlanoAnual(req.params.id);
  if (!dados) return res.status(404).json({ error: 'DFD não encontrado' });
  try {
    const nomeGerador = req.user.nome_completo || req.user.username;
    const pdfBuffer = await gerarPdfPlanoAnual(dados, nomeGerador);
    registrarLog(req, 'PAC', 'GEROU_PDF_PLANO_ANUAL', `Gerou o PDF do Plano Anual de Contratações do DFD #${dados.dfd.id} (${dados.plano.status})`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="plano-anual-contratacoes-${dados.dfd.ano_base}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) {
    console.error('[pac] erro gerando PDF do Plano Anual:', e);
    res.status(500).json({ error: 'Erro ao gerar o PDF.' });
  }
});

const STATUS_EXECUCAO_VALIDOS = new Set([
  'Não Iniciado', 'Processado DEPLA', 'Fracionamento Aberto', 'Processo Finalizado', 'Cancelado',
]);
router.patch('/api/pac/itens/:id/status', pac, requireRotina('pac-gestao', 'alterar'), (req, res) => {
  const { status_execucao } = req.body || {};
  if (!STATUS_EXECUCAO_VALIDOS.has(status_execucao)) return res.status(400).json({ error: 'Status inválido' });
  const item = db.prepare(`SELECT id, dfd_id FROM dfd_itens WHERE id = ? AND excluido_em IS NULL`).get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado' });
  db.prepare(`UPDATE dfd_itens SET status_execucao = ?, atualizado_em = datetime('now') WHERE id = ?`).run(status_execucao, item.id);
  registrarLog(req, 'PAC', 'ALTEROU_STATUS_EXECUCAO', `Item #${item.id} (DFD #${item.dfd_id}) → ${status_execucao}`);
  res.json({ ok: true });
});

// ── PAC: solicitações de contratação (execução ao longo do exercício) ────────
// Rotina própria ('pac-solicitacoes'), independente de 'pac-gestao' — permite
// dar esse acesso a um perfil sem dar Gestão inteira, ou vice-versa.

router.get('/api/pac/dfds/:id/solicitacoes', pac, requireRotina('pac-solicitacoes', 'ver'), (req, res) => {
  const rows = db.prepare(`
    SELECT sol.*, di.numero_pac
    FROM pac_solicitacoes sol LEFT JOIN dfd_itens di ON di.id = sol.item_id
    WHERE sol.dfd_id = ? AND sol.excluido = 0
    ORDER BY sol.data_requisicao DESC, sol.id DESC
  `).all(req.params.id);
  res.json(rows.map(r => ({ ...r, sem_pac: r.item_id === null })));
});

router.get('/api/pac/dfds/:id/solicitacoes/sem-pac', pac, requireRotina('pac-solicitacoes', 'ver'), (req, res) => {
  res.json(db.prepare(`
    SELECT * FROM pac_solicitacoes WHERE dfd_id = ? AND item_id IS NULL AND excluido = 0
    ORDER BY data_requisicao DESC, id DESC
  `).all(req.params.id));
});

function validarItemDaSolicitacao(item_id, dfdId) {
  if (!item_id) return true;
  return !!db.prepare(`SELECT 1 FROM dfd_itens WHERE id = ? AND dfd_id = ? AND excluido_em IS NULL`).get(item_id, dfdId);
}

router.post('/api/pac/dfds/:id/solicitacoes', pac, requireRotina('pac-solicitacoes', 'incluir'), (req, res) => {
  const dfdId = Number(req.params.id);
  const dfd = db.prepare(`SELECT id FROM dfds WHERE id = ?`).get(dfdId);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  const {
    item_id, numero_movimento, numero_sei, data_requisicao, setor_requisitante_id,
    natureza_orcamentaria, descricao_objeto, valor_tu_mlp, valor_rdc, observacao,
  } = req.body || {};
  if (!validarItemDaSolicitacao(item_id, dfdId)) return res.status(400).json({ error: 'Item do PAC inválido para este DFD.' });
  const info = db.prepare(`
    INSERT INTO pac_solicitacoes (
      dfd_id, item_id, numero_movimento, numero_sei, data_requisicao, setor_requisitante_id,
      natureza_orcamentaria, descricao_objeto, valor_tu_mlp, valor_rdc, observacao, criado_por
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    dfdId, item_id || null, numero_movimento ? String(numero_movimento).trim() : null,
    numero_sei ? String(numero_sei).trim() : null, data_requisicao || null,
    setor_requisitante_id || null, natureza_orcamentaria ? String(natureza_orcamentaria).trim() : null,
    descricao_objeto ? String(descricao_objeto).trim() : null, Number(valor_tu_mlp) || 0, Number(valor_rdc) || 0,
    observacao ? String(observacao).trim() : null, req.user.user_id
  );
  registrarLog(req, 'PAC', 'CRIOU_SOLICITACAO',
    `Criou a solicitação #${info.lastInsertRowid} no DFD #${dfdId}${item_id ? ` (item #${item_id})` : ' (sem vínculo ao PAC)'}`);
  res.status(201).json({ id: info.lastInsertRowid });
});

router.put('/api/pac/solicitacoes/:id', pac, requireRotina('pac-solicitacoes', 'alterar'), (req, res) => {
  const sol = db.prepare(`SELECT * FROM pac_solicitacoes WHERE id = ? AND excluido = 0`).get(req.params.id);
  if (!sol) return res.status(404).json({ error: 'Solicitação não encontrada' });
  const {
    item_id, numero_movimento, numero_sei, data_requisicao, setor_requisitante_id,
    natureza_orcamentaria, descricao_objeto, valor_tu_mlp, valor_rdc, observacao,
  } = req.body || {};
  if (!validarItemDaSolicitacao(item_id, sol.dfd_id)) return res.status(400).json({ error: 'Item do PAC inválido para este DFD.' });
  db.prepare(`
    UPDATE pac_solicitacoes SET
      item_id = ?, numero_movimento = ?, numero_sei = ?, data_requisicao = ?, setor_requisitante_id = ?,
      natureza_orcamentaria = ?, descricao_objeto = ?, valor_tu_mlp = ?, valor_rdc = ?, observacao = ?,
      atualizado_em = datetime('now')
    WHERE id = ?
  `).run(
    item_id || null, numero_movimento ? String(numero_movimento).trim() : null,
    numero_sei ? String(numero_sei).trim() : null, data_requisicao || null,
    setor_requisitante_id || null, natureza_orcamentaria ? String(natureza_orcamentaria).trim() : null,
    descricao_objeto ? String(descricao_objeto).trim() : null, Number(valor_tu_mlp) || 0, Number(valor_rdc) || 0,
    observacao ? String(observacao).trim() : null, sol.id
  );
  registrarLog(req, 'PAC', 'EDITOU_SOLICITACAO', `Editou a solicitação #${sol.id}`);
  res.json({ ok: true });
});

router.delete('/api/pac/solicitacoes/:id', pac, requireRotina('pac-solicitacoes', 'excluir'), (req, res) => {
  const sol = db.prepare(`SELECT id FROM pac_solicitacoes WHERE id = ? AND excluido = 0`).get(req.params.id);
  if (!sol) return res.status(404).json({ error: 'Solicitação não encontrada' });
  db.prepare(`UPDATE pac_solicitacoes SET excluido = 1, atualizado_em = datetime('now') WHERE id = ?`).run(sol.id);
  registrarLog(req, 'PAC', 'EXCLUIU_SOLICITACAO', `Excluiu a solicitação #${sol.id}`);
  res.json({ ok: true });
});

// ── PAC: acompanhamento (planejado × realizado) ───────────────────────────────
// "Fonte Pagadora" do item (coluna A, lista TU/RDC/MLP — já existente) decide
// em qual dos 2 baldes de valor estimado ele entra: TU e MLP dividem o mesmo
// balde (valor_tu_mlp), RDC é separado — mesmo agrupamento que a planilha de
// solicitações já usa pros valores realizados (valor_tu_mlp/valor_rdc).
//
// Pedido do Alex, 2026-09-16: um item pode ter MAIS DE UMA fonte pagadora
// rateada por percentual (ex.: 60% TU + 40% RDC), escolhido num botão à
// parte em Lançamento (ver abrirModalRateioFonte em pac-lancamento.js) — sem
// tabela nova: o valor da coluna "fonte_pagadora" vira um JSON
// {"TU":60,"RDC":40} em vez do texto simples quando há 2+ fontes (1 fonte
// só continua salvando o texto puro de sempre, sem JSON, sem mudança de
// comportamento pra quem nunca usar rateio).
function splitPorFonte(fonteValor, valorEstimado) {
  const s = fonteValor == null ? '' : String(fonteValor).trim();
  if (s.startsWith('{')) {
    try {
      const rateio = JSON.parse(s);
      let tuMlp = 0, rdc = 0;
      Object.entries(rateio).forEach(([fonte, pct]) => {
        const parcela = valorEstimado * (Number(pct) || 0) / 100;
        if (fonte === 'RDC') rdc += parcela; else tuMlp += parcela;
      });
      return { tuMlp, rdc };
    } catch { /* JSON malformado — trata como valor simples abaixo */ }
  }
  return s === 'RDC' ? { tuMlp: 0, rdc: valorEstimado } : { tuMlp: valorEstimado, rdc: 0 };
}
function montarAcompanhamento(dfdId, setorIds) {
  const filtroSetor = setorIds ? ` AND di.setor_id IN (${setorIds.map(() => '?').join(',')})` : '';
  const params = setorIds ? [dfdId, ...setorIds] : [dfdId];
  // status_consolidacao/justificativa/cancelado_* vêm junto pra separar
  // ativos de cancelados abaixo — achado do Alex, 2026-09-30: um item
  // cancelado mantém o numero_pac congelado (índice único só vale pra
  // ativos, ver database.js), então ele pode colidir com o numero_pac novo
  // de um item ativo depois que a consolidação reordena. Na tela de
  // Consolidação isso não aparece porque ativos/cancelados já ficam em
  // abas separadas — aqui em Acompanhamento tinha que ser igual.
  const itens = db.prepare(`
    SELECT di.id, di.numero_pac, di.codigo_pac, di.numero_item, di.setor_id, di.status_execucao,
           di.status_consolidacao, di.justificativa_cancelamento, di.cancelado_em,
           s.nome AS setor_nome, u.username AS cancelado_por_username,
           uc.nome_completo AS criado_por_nome, uc.username AS criado_por_username
    FROM dfd_itens di
      JOIN setores s ON s.id = di.setor_id
      LEFT JOIN users u ON u.id = di.cancelado_por
      LEFT JOIN users uc ON uc.id = di.criado_por
    WHERE di.dfd_id = ? AND di.excluido_em IS NULL${filtroSetor}
    ORDER BY di.numero_pac IS NULL, CAST(di.numero_pac AS INTEGER)
  `).all(...params);

  const ids = itens.map(i => i.id);
  const valoresPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT item_id, coluna_id, valor FROM dfd_itens_valores WHERE item_id IN (${ph})`).all(...ids)
      .forEach(v => { (valoresPorItem[v.item_id] ??= {})[v.coluna_id] = v.valor; });
  }
  const idDescricao = colunaId('descricao_objeto');
  const idTipo = colunaId('tipo');
  const idValorEstimado = colunaId('valor_estimado');
  const idFontePagadora = colunaId('fonte_pagadora');

  const solicitacoesPorItem = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    db.prepare(`SELECT * FROM pac_solicitacoes WHERE item_id IN (${ph}) AND excluido = 0 ORDER BY data_requisicao DESC, id DESC`)
      .all(...ids).forEach(s => { (solicitacoesPorItem[s.item_id] ??= []).push(s); });
  }

  const itensMontados = itens.map(item => {
    const v = valoresPorItem[item.id] || {};
    const valorEstimado = Number(v[idValorEstimado]) || 0;
    const fonte = v[idFontePagadora] || null;
    const sols = solicitacoesPorItem[item.id] || [];
    const realizadoTuMlp = sols.reduce((s, x) => s + (Number(x.valor_tu_mlp) || 0), 0);
    const realizadoRdc = sols.reduce((s, x) => s + (Number(x.valor_rdc) || 0), 0);
    const { tuMlp: estimadoTuMlp, rdc: estimadoRdc } = splitPorFonte(fonte, valorEstimado);
    return {
      item_id: item.id, numero_pac: item.numero_pac, codigo_pac: item.codigo_pac, numero_item: item.numero_item,
      setor_id: item.setor_id, setor_nome: item.setor_nome, status_execucao: item.status_execucao,
      status_consolidacao: item.status_consolidacao,
      justificativa_cancelamento: item.justificativa_cancelamento,
      cancelado_em: item.cancelado_em, cancelado_por_username: item.cancelado_por_username,
      criado_por_nome: item.criado_por_nome || item.criado_por_username || null,
      descricao_objeto: v[idDescricao] ?? null, tipo: v[idTipo] ?? null, fonte_pagadora: fonte,
      valor_estimado: valorEstimado,
      estimado_tu_mlp: estimadoTuMlp, estimado_rdc: estimadoRdc,
      realizado_tu_mlp: realizadoTuMlp, realizado_rdc: realizadoRdc,
      saldo_tu_mlp: estimadoTuMlp - realizadoTuMlp, saldo_rdc: estimadoRdc - realizadoRdc,
      solicitacoes: sols,
      // Mapa genérico coluna_id → valor (TODAS as colunas do DFD, não só as
      // curadas acima) — pedido do Alex: a tela de Gestão > Acompanhamento
      // precisa ser fiel ao processo do gestor, com as MESMAS colunas de
      // Lançamento (Subitem, Unidade, Prioridade, Contrato...), não só o
      // recorte financeiro que já existia aqui.
      valores: v,
    };
  });

  // Item cancelado na Consolidação mantém o numero_pac CONGELADO mesmo
  // depois dos ativos serem renumerados por cima dele (índice único só vale
  // pra ativos — ver database.js) — pode colidir com o numero_pac novo de um
  // item ativo. Mesma separação ativos/cancelados que a tela de Consolidação
  // já faz, achado do Alex, 2026-09-30: sem isso os dois apareciam juntos
  // aqui com o mesmo "Número PAC", parecendo um bug de duplicidade.
  const ativos = itensMontados.filter(i => i.status_consolidacao !== 'cancelado');
  const cancelados = itensMontados.filter(i => i.status_consolidacao === 'cancelado');

  const totais = ativos.reduce((acc, i) => ({
    estimado_tu_mlp: acc.estimado_tu_mlp + i.estimado_tu_mlp,
    estimado_rdc: acc.estimado_rdc + i.estimado_rdc,
    realizado_tu_mlp: acc.realizado_tu_mlp + i.realizado_tu_mlp,
    realizado_rdc: acc.realizado_rdc + i.realizado_rdc,
  }), { estimado_tu_mlp: 0, estimado_rdc: 0, realizado_tu_mlp: 0, realizado_rdc: 0 });
  totais.saldo_tu_mlp = totais.estimado_tu_mlp - totais.realizado_tu_mlp;
  totais.saldo_rdc = totais.estimado_rdc - totais.realizado_rdc;

  return { itens: ativos, cancelados, totais };
}

router.get('/api/pac/dfds/:id/acompanhamento', pac, requireRotina('pac-gestao', 'ver'), (req, res) => {
  const dfd = db.prepare(`SELECT id FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  // Mesmo raciocínio de status-finalizacao acima: gestor de setor com acesso
  // a pac-gestao só enxerga os próprios setores aqui; DEPLA/master/consulta
  // (sem vínculo em setor_usuarios) continuam vendo o DFD inteiro.
  const restrito = req.user.username !== 'master' && req.user.role !== 'consulta' ? setoresDoUsuario(req.user.user_id) : [];
  const base = montarAcompanhamento(dfd.id, restrito.length ? restrito : null);
  const semPac = db.prepare(`
    SELECT * FROM pac_solicitacoes WHERE dfd_id = ? AND item_id IS NULL AND excluido = 0
    ORDER BY data_requisicao DESC, id DESC
  `).all(dfd.id);
  registrarLog(req, 'PAC', 'VIU_ACOMPANHAMENTO', `Visualizou o acompanhamento do DFD #${dfd.id} (visão DEPLA)`);
  res.json({ ...base, sem_pac: semPac });
});

router.get('/api/pac/dfds/:id/acompanhamento/meu-setor', pac, requireRotina('pac-acompanhamento', 'ver'), (req, res) => {
  const dfd = db.prepare(`SELECT id FROM dfds WHERE id = ?`).get(req.params.id);
  if (!dfd) return res.status(404).json({ error: 'DFD não encontrado' });
  const setorIds = req.user.username === 'master'
    ? db.prepare(`SELECT id FROM setores WHERE ativo = 1`).all().map(r => r.id)
    : setoresDoUsuario(req.user.user_id);
  if (!setorIds.length) {
    return res.json({ itens: [], totais: { estimado_tu_mlp: 0, estimado_rdc: 0, realizado_tu_mlp: 0, realizado_rdc: 0, saldo_tu_mlp: 0, saldo_rdc: 0 } });
  }
  registrarLog(req, 'PAC', 'VIU_ACOMPANHAMENTO', `Visualizou o acompanhamento do DFD #${dfd.id} (setor)`);
  res.json(montarAcompanhamento(dfd.id, setorIds));
});

module.exports = router;
