// Administração da API externa do Boletim de Preços — módulo 'boletim-api'
// (departamento DETIN), dentro do CEASA CONECTA normal (sessão de usuário).
// NÃO confundir com routes/boletim-externa.js (a API que o parceiro
// consome, autenticação por chave, sem sessão nenhuma).
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { db, boletimDb } = require('../database');
const { requireAuth, requireModulo, requireRotina, registrarLog } = require('../middleware');
const {
  dispararCargaInicial, cargaEmAndamento, progressoCarga, mercadosAtivos,
  sincronizarMercadoData, hojeIso, somarDiasIso, execucoesAutomaticasHoje,
} = require('../boletim-sync');

const MOD = () => requireModulo('boletim-api');

// ── Painel ─────────────────────────────────────────────────────────────────
router.get('/api/boletim/painel', requireAuth, MOD(), requireRotina('boletim-painel', 'ver'), (req, res) => {
  const mercados = mercadosAtivos();
  const ultimasOk = boletimDb.prepare(`
    SELECT mercado_codigo, MAX(criado_em) AS ultima_sincronizacao
    FROM boletim_sync_log WHERE status IN ('ok', 'sem_movimento') GROUP BY mercado_codigo
  `).all();
  const porMercado = Object.fromEntries(ultimasOk.map(u => [u.mercado_codigo, u.ultima_sincronizacao]));

  // Agrupado por mercado (não por linha): uma mesma falha de Gateway gera 1
  // registro de erro por dia da carga inicial, então listar cru vira uma
  // parede de linhas repetidas. Aqui cada mercado com falha vira 1 indicador
  // (qtd. de falhas, período, erro mais recente, se já foi resolvido).
  const falhasPorMercado = boletimDb.prepare(`
    SELECT l.mercado_codigo, m.cidade,
      COUNT(*) AS qtd_falhas,
      MIN(l.criado_em) AS primeira_falha,
      MAX(l.criado_em) AS ultima_falha
    FROM boletim_sync_log l
    JOIN boletim_mercados m ON m.codigo = l.mercado_codigo
    WHERE l.status = 'erro'
    GROUP BY l.mercado_codigo
    ORDER BY ultima_falha DESC
  `).all().map(f => {
    const ultimoErro = boletimDb.prepare(`
      SELECT erro FROM boletim_sync_log WHERE mercado_codigo = ? AND status = 'erro' ORDER BY id DESC LIMIT 1
    `).get(f.mercado_codigo)?.erro;
    const ultimaOk = porMercado[f.mercado_codigo];
    return { ...f, ultimo_erro: ultimoErro, resolvido: !!(ultimaOk && ultimaOk > f.ultima_falha) };
  });

  const hoje = hojeIso();
  const requisicoesHoje = boletimDb.prepare(`SELECT COUNT(*) AS n FROM boletim_consumo_log WHERE date(criado_em) = ?`).get(hoje).n;
  const parceirosAtivos = boletimDb.prepare(`SELECT COUNT(*) AS n FROM boletim_parceiros WHERE ativo = 1`).get().n;

  res.json({
    mercados: mercados.map(m => ({ codigo: m.codigo, cidade: m.cidade, ultima_sincronizacao: porMercado[m.codigo] || null })),
    falhas_recentes: falhasPorMercado,
    requisicoes_hoje: requisicoesHoje,
    parceiros_ativos: parceirosAtivos,
    carga_inicial_em_andamento: cargaEmAndamento(),
    execucoes_hoje: execucoesAutomaticasHoje(),
  });
});

// ── Sincronização ────────────────────────────────────────────────────────────
router.get('/api/boletim/sincronizacao', requireAuth, MOD(), requireRotina('boletim-sincronizacao', 'ver'), (req, res) => {
  const log = boletimDb.prepare(`
    SELECT l.*, m.cidade FROM boletim_sync_log l
    JOIN boletim_mercados m ON m.codigo = l.mercado_codigo
    ORDER BY l.id DESC LIMIT 200
  `).all();
  res.json({
    mercados: mercadosAtivos(),
    progresso_carga_inicial: progressoCarga(),
    log,
    horarios: db.prepare(`SELECT valor FROM config WHERE chave = 'boletim_sync_horarios'`).get()?.valor || '07:00,10:00,13:00,16:00',
    consumo_log_dias: db.prepare(`SELECT valor FROM config WHERE chave = 'boletim_consumo_log_dias'`).get()?.valor || '90',
    carga_inicial_em_andamento: cargaEmAndamento(),
    execucoes_hoje: execucoesAutomaticasHoje(),
  });
});

router.put('/api/boletim/sincronizacao/parametros', requireAuth, MOD(), requireRotina('boletim-sincronizacao', 'incluir'), (req, res) => {
  const { horarios, consumo_log_dias } = req.body || {};
  const upsert = db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`);
  if (horarios) {
    if (!/^\d{2}:\d{2}(,\d{2}:\d{2})*$/.test(String(horarios).trim())) {
      return res.status(400).json({ error: 'Horários inválidos. Use o formato HH:MM separado por vírgula (ex.: 07:00,10:00,13:00,16:00).' });
    }
    upsert.run('boletim_sync_horarios', String(horarios).trim());
  }
  if (consumo_log_dias) upsert.run('boletim_consumo_log_dias', String(parseInt(consumo_log_dias, 10) || 90));
  registrarLog(req, 'BOLETIM', 'CONFIG', 'Atualizou os parâmetros de sincronização do Boletim de Preços');
  res.json({ ok: true });
});

router.post('/api/boletim/sincronizacao/carga-inicial', requireAuth, MOD(), requireRotina('boletim-sincronizacao', 'incluir'), async (req, res) => {
  const resultado = await dispararCargaInicial();
  if (!resultado.ok) return res.status(409).json({ error: resultado.erro });
  registrarLog(req, 'BOLETIM', 'CARGA_INICIAL', 'Disparou a carga inicial (1 ano) do Boletim de Preços');
  res.json({ ok: true });
});

// Reprocessamento manual por mercado e período — roda em segundo plano
// (mesmo espírito da carga inicial), não bloqueia a requisição.
router.post('/api/boletim/sincronizacao/reprocessar', requireAuth, MOD(), requireRotina('boletim-sincronizacao', 'incluir'), (req, res) => {
  const { mercado_codigo, data_inicio, data_fim } = req.body || {};
  const mercado = boletimDb.prepare(`SELECT codigo FROM boletim_mercados WHERE codigo = ? AND ativo = 1`).get(mercado_codigo);
  if (!mercado) return res.status(400).json({ error: 'Mercado inválido.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data_inicio || '') || !/^\d{4}-\d{2}-\d{2}$/.test(data_fim || '') || data_inicio > data_fim) {
    return res.status(400).json({ error: 'Período inválido.' });
  }

  (async () => {
    let dia = data_inicio;
    while (dia <= data_fim) {
      await sincronizarMercadoData(mercado.codigo, dia, 'manual');
      dia = somarDiasIso(dia, 1);
    }
  })().catch(e => console.error('[boletim-api] reprocessamento manual falhou:', e.message));

  registrarLog(req, 'BOLETIM', 'REPROCESSAR', `Disparou reprocessamento manual do mercado #${mercado.codigo} (${data_inicio} a ${data_fim})`);
  res.json({ ok: true });
});

// ── Parceiros e chaves ─────────────────────────────────────────────────────
router.get('/api/boletim/parceiros', requireAuth, MOD(), requireRotina('boletim-parceiros', 'ver'), (req, res) => {
  res.json(boletimDb.prepare(`
    SELECT id, nome, chave_prefixo, ip_permitido, limite_requisicoes_min, ativo, valido_de, valido_ate, ultimo_uso, criado_em
    FROM boletim_parceiros ORDER BY criado_em DESC
  `).all());
});

function validarJanelaValidade(valido_de, valido_ate) {
  const dataOk = v => !v || /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!dataOk(valido_de) || !dataOk(valido_ate)) return 'Datas de validade inválidas. Use o formato AAAA-MM-DD.';
  if (valido_de && valido_ate && valido_de > valido_ate) return '"Válido de" não pode ser depois de "Válido até".';
  return null;
}

router.post('/api/boletim/parceiros', requireAuth, MOD(), requireRotina('boletim-parceiros', 'incluir'), (req, res) => {
  const { nome, ip_permitido, limite_requisicoes_min, valido_de, valido_ate } = req.body || {};
  if (!nome || !String(nome).trim()) return res.status(400).json({ error: 'Nome é obrigatório.' });
  const erroValidade = validarJanelaValidade(valido_de, valido_ate);
  if (erroValidade) return res.status(400).json({ error: erroValidade });

  // Chave mostrada por completo só nesta resposta — nunca mais, em lugar
  // nenhum (nem no próprio admin). Gravamos só o hash, mesmo espírito de
  // nunca guardar senha em claro.
  const chave = crypto.randomBytes(32).toString('hex');
  const chaveHash = crypto.createHash('sha256').update(chave).digest('hex');
  const info = boletimDb.prepare(`
    INSERT INTO boletim_parceiros (nome, chave_hash, chave_prefixo, ip_permitido, limite_requisicoes_min, valido_de, valido_ate, criado_por)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(String(nome).trim(), chaveHash, chave.slice(0, 8), ip_permitido || null, parseInt(limite_requisicoes_min, 10) || 60, valido_de || null, valido_ate || null, req.user.user_id);

  registrarLog(req, 'BOLETIM', 'PARCEIRO_CRIADO', `Criou o parceiro "${nome}" (#${info.lastInsertRowid})`);
  res.json({ ok: true, id: info.lastInsertRowid, chave });
});

router.put('/api/boletim/parceiros/:id', requireAuth, MOD(), requireRotina('boletim-parceiros', 'alterar'), (req, res) => {
  const parceiro = boletimDb.prepare(`SELECT * FROM boletim_parceiros WHERE id = ?`).get(req.params.id);
  if (!parceiro) return res.status(404).json({ error: 'Parceiro não encontrado.' });
  const { nome, ip_permitido, limite_requisicoes_min, ativo, valido_de, valido_ate } = req.body || {};
  const erroValidade = validarJanelaValidade(valido_de, valido_ate);
  if (erroValidade) return res.status(400).json({ error: erroValidade });
  boletimDb.prepare(`
    UPDATE boletim_parceiros SET nome = ?, ip_permitido = ?, limite_requisicoes_min = ?, ativo = ?, valido_de = ?, valido_ate = ? WHERE id = ?
  `).run(
    nome ? String(nome).trim() : parceiro.nome,
    ip_permitido !== undefined ? (ip_permitido || null) : parceiro.ip_permitido,
    limite_requisicoes_min !== undefined ? (parseInt(limite_requisicoes_min, 10) || parceiro.limite_requisicoes_min) : parceiro.limite_requisicoes_min,
    ativo !== undefined ? (ativo ? 1 : 0) : parceiro.ativo,
    valido_de !== undefined ? (valido_de || null) : parceiro.valido_de,
    valido_ate !== undefined ? (valido_ate || null) : parceiro.valido_ate,
    req.params.id
  );
  registrarLog(req, 'BOLETIM', 'PARCEIRO_ALTERADO', `Alterou o parceiro "${parceiro.nome}" (#${parceiro.id})`);
  res.json({ ok: true });
});

router.delete('/api/boletim/parceiros/:id', requireAuth, MOD(), requireRotina('boletim-parceiros', 'excluir'), (req, res) => {
  const parceiro = boletimDb.prepare(`SELECT * FROM boletim_parceiros WHERE id = ?`).get(req.params.id);
  if (!parceiro) return res.status(404).json({ error: 'Parceiro não encontrado.' });
  boletimDb.prepare(`DELETE FROM boletim_parceiros WHERE id = ?`).run(req.params.id);
  registrarLog(req, 'BOLETIM', 'PARCEIRO_EXCLUIDO', `Excluiu o parceiro "${parceiro.nome}" (#${parceiro.id})`);
  res.json({ ok: true });
});

// ── Consumo ──────────────────────────────────────────────────────────────────
router.get('/api/boletim/consumo', requireAuth, MOD(), requireRotina('boletim-consumo', 'ver'), (req, res) => {
  const { de, ate, parceiro_id } = req.query;
  const condicoes = [];
  const params = [];
  if (de)  { condicoes.push(`date(c.criado_em) >= ?`); params.push(de); }
  if (ate) { condicoes.push(`date(c.criado_em) <= ?`); params.push(ate); }
  if (parceiro_id) { condicoes.push(`c.parceiro_id = ?`); params.push(parceiro_id); }
  const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';

  const porParceiro = boletimDb.prepare(`
    SELECT c.parceiro_id, p.nome, COUNT(*) AS total,
           SUM(CASE WHEN c.status_http >= 400 THEN 1 ELSE 0 END) AS erros
    FROM boletim_consumo_log c LEFT JOIN boletim_parceiros p ON p.id = c.parceiro_id
    ${where} GROUP BY c.parceiro_id ORDER BY total DESC
  `).all(...params);

  const porEndpoint = boletimDb.prepare(`
    SELECT endpoint, COUNT(*) AS total FROM boletim_consumo_log c ${where} GROUP BY endpoint ORDER BY total DESC
  `).all(...params);

  const whereCidade = [...condicoes, 'c.mercado_codigo IS NOT NULL'].join(' AND ');
  const porCidade = boletimDb.prepare(`
    SELECT c.mercado_codigo, m.cidade, COUNT(*) AS total
    FROM boletim_consumo_log c LEFT JOIN boletim_mercados m ON m.codigo = c.mercado_codigo
    WHERE ${whereCidade} GROUP BY c.mercado_codigo ORDER BY total DESC
  `).all(...params);

  const erros = boletimDb.prepare(`
    SELECT c.*, p.nome FROM boletim_consumo_log c LEFT JOIN boletim_parceiros p ON p.id = c.parceiro_id
    ${where ? `${where} AND c.status_http >= 400` : 'WHERE c.status_http >= 400'} ORDER BY c.id DESC LIMIT 100
  `).all(...params);

  res.json({ por_parceiro: porParceiro, por_endpoint: porEndpoint, por_cidade: porCidade, erros });
});

// ── Dados (o que o parceiro enxerga) ─────────────────────────────────────────
router.get('/api/boletim/mercados', requireAuth, MOD(), requireRotina('boletim-dados', 'ver'), (req, res) => {
  res.json(mercadosAtivos());
});

router.get('/api/boletim/dados', requireAuth, MOD(), requireRotina('boletim-dados', 'ver'), (req, res) => {
  const { mercado_codigo, data, produto } = req.query;
  const condicoes = [];
  const params = [];
  if (mercado_codigo) { condicoes.push(`mercado_codigo = ?`); params.push(mercado_codigo); }
  if (data)           { condicoes.push(`data_boletim = ?`); params.push(data); }
  if (produto)         { condicoes.push(`produto LIKE ?`); params.push(`%${produto}%`); }
  const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';

  const linhas = boletimDb.prepare(`
    SELECT * FROM boletim_preco ${where} ORDER BY data_boletim DESC, produto LIMIT 500
  `).all(...params);
  res.json(linhas);
});

module.exports = router;
