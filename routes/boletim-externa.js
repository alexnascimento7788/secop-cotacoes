// API externa, somente leitura, do Boletim de Preços — pra um parceiro
// consumir fora do CEASA CONECTA. Isolada sob o prefixo /api-externa/v1,
// com autenticação PRÓPRIA por chave (cabeçalho X-API-Key), nunca sessão/
// cookie — server.js isenta este prefixo dos middlewares globais de
// requireAuth/perfil-consulta (ver comentário lá). O contrário também vale:
// a chave de um parceiro não abre nenhuma rota fora deste arquivo.
//
// Dados servidos vêm só do boletim.db local (ver database.js/boletim-sync.js)
// — esta API NUNCA consulta o SQL Server, nem o Gateway, diretamente.
const express = require('express');
const crypto = require('crypto');
const { boletimDb } = require('../database');

const router = express.Router();

const JANELA_RATE_LIMIT_MS = 60 * 1000;
// Em memória — reseta num restart do processo, aceitável pro mesmo motivo
// de qualquer outro contador simples deste projeto (sem dependência nova).
const _janelas = new Map(); // parceiro_id -> timestamps (ms) das últimas chamadas

// Limite genérico por IP, antes mesmo da chave ser validada — sem isso,
// uma chave ausente/errada não passa por nenhum throttling (o limite acima
// só conta depois que `autenticarParceiro` já achou um parceiro de verdade),
// então uma enxurrada de tentativas inválidas bateria no banco sem freio
// nenhum. Usa o IP real da conexão TCP (`req.socket.remoteAddress`), não o
// cabeçalho X-Forwarded-For — esse é forjável pelo próprio cliente e é o
// que o `ip_permitido` do parceiro já usa (decisão separada, mantida como
// está). Limite bem mais folgado que o de qualquer parceiro individual,
// propositalmente: isto é rede de proteção contra inundação, não controle
// de uso por parceiro.
const JANELA_RATE_LIMIT_IP_MS = 60 * 1000;
const LIMITE_REQ_MIN_POR_IP = 300;
const _janelasPorIp = new Map(); // ip -> timestamps (ms) das últimas chamadas

// Limpeza periódica pra não deixar a Map crescer sem limite com IPs que já
// pararam de aparecer (ela só é podada, por IP, quando aquele IP volta).
setInterval(() => {
  const agora = Date.now();
  for (const [ip, janela] of _janelasPorIp) {
    const restante = janela.filter(t => agora - t < JANELA_RATE_LIMIT_IP_MS);
    if (restante.length) _janelasPorIp.set(ip, restante);
    else _janelasPorIp.delete(ip);
  }
}, 10 * 60 * 1000);

function limitarPorIp(req, res, next) {
  const ip = req.socket?.remoteAddress || 'desconhecido';
  const agora = Date.now();
  const janela = (_janelasPorIp.get(ip) || []).filter(t => agora - t < JANELA_RATE_LIMIT_IP_MS);
  if (janela.length >= LIMITE_REQ_MIN_POR_IP) {
    return res.status(429).json({ erro: 'Limite de requisições excedido. Tente novamente em instantes.' });
  }
  janela.push(agora);
  _janelasPorIp.set(ip, janela);
  next();
}

function hashChave(chave) {
  return crypto.createHash('sha256').update(String(chave)).digest('hex');
}

function registrarConsumo({ parceiro_id, endpoint, mercado_codigo, status_http, erro }) {
  try {
    boletimDb.prepare(`
      INSERT INTO boletim_consumo_log (parceiro_id, endpoint, mercado_codigo, status_http, erro)
      VALUES (?, ?, ?, ?, ?)
    `).run(parceiro_id ?? null, endpoint, mercado_codigo ?? null, status_http, erro ?? null);
  } catch {}
}

// Autentica a chave, aplica IP permitido (se configurado) e limite de
// requisições/min, e já deixa `req.parceiro` pronto pras rotas abaixo.
// Mensagens de erro nunca revelam detalhe interno (qual parte falhou além
// do necessário pro parceiro corrigir o próprio pedido).
function autenticarParceiro(req, res, next) {
  const chave = req.header('X-API-Key');
  if (!chave) {
    registrarConsumo({ endpoint: req.path, status_http: 401, erro: 'sem chave' });
    return res.status(401).json({ erro: 'Chave de API não informada.' });
  }
  const chaveHash = hashChave(chave);
  const parceiro = boletimDb.prepare(`SELECT * FROM boletim_parceiros WHERE chave_hash = ? AND ativo = 1`).get(chaveHash);
  if (!parceiro) {
    registrarConsumo({ endpoint: req.path, status_http: 401, erro: 'chave inválida' });
    return res.status(401).json({ erro: 'Chave de API inválida.' });
  }

  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  if (parceiro.valido_de && hoje < parceiro.valido_de) {
    registrarConsumo({ parceiro_id: parceiro.id, endpoint: req.path, status_http: 401, erro: 'chave ainda não válida' });
    return res.status(401).json({ erro: 'Chave de API ainda não está válida.' });
  }
  if (parceiro.valido_ate && hoje > parceiro.valido_ate) {
    registrarConsumo({ parceiro_id: parceiro.id, endpoint: req.path, status_http: 401, erro: 'chave expirada' });
    return res.status(401).json({ erro: 'Chave de API expirada.' });
  }

  if (parceiro.ip_permitido && parceiro.ip_permitido.trim()) {
    const ipPermitidos = parceiro.ip_permitido.split(',').map(s => s.trim()).filter(Boolean);
    const ipReq = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    if (!ipPermitidos.includes(ipReq)) {
      registrarConsumo({ parceiro_id: parceiro.id, endpoint: req.path, status_http: 403, erro: 'IP não autorizado' });
      return res.status(403).json({ erro: 'Acesso não autorizado a partir deste endereço.' });
    }
  }

  const agora = Date.now();
  const janela = (_janelas.get(parceiro.id) || []).filter(t => agora - t < JANELA_RATE_LIMIT_MS);
  if (janela.length >= parceiro.limite_requisicoes_min) {
    registrarConsumo({ parceiro_id: parceiro.id, endpoint: req.path, status_http: 429, erro: 'limite de requisições excedido' });
    return res.status(429).json({ erro: 'Limite de requisições excedido. Tente novamente em instantes.' });
  }
  janela.push(agora);
  _janelas.set(parceiro.id, janela);

  boletimDb.prepare(`UPDATE boletim_parceiros SET ultimo_uso = datetime('now') WHERE id = ?`).run(parceiro.id);
  req.parceiro = parceiro;
  next();
}

router.use('/api-externa/v1', limitarPorIp, autenticarParceiro);

router.get('/api-externa/v1/mercados', (req, res) => {
  const mercados = boletimDb.prepare(`SELECT codigo, cidade FROM boletim_mercados WHERE ativo = 1 ORDER BY ordem`).all();
  registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/mercados', status_http: 200 });
  res.json({ mercados });
});

router.get('/api-externa/v1/boletim', (req, res) => {
  const cidade = String(req.query.cidade || '').trim();
  if (!cidade) {
    registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/boletim', status_http: 400, erro: 'cidade não informada' });
    return res.status(400).json({ erro: 'Informe a cidade.' });
  }
  const mercado = boletimDb.prepare(`SELECT codigo, cidade FROM boletim_mercados WHERE ativo = 1 AND LOWER(cidade) = LOWER(?)`).get(cidade);
  if (!mercado) {
    registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/boletim', status_http: 400, erro: 'cidade inválida' });
    return res.status(400).json({ erro: 'Cidade inválida. Consulte GET /mercados para a lista de cidades disponíveis.' });
  }

  let data = String(req.query.data || '').trim();
  if (data && !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/boletim', mercado_codigo: mercado.codigo, status_http: 400, erro: 'data inválida' });
    return res.status(400).json({ erro: 'Data inválida. Use o formato AAAA-MM-DD.' });
  }
  if (!data) {
    const ultima = boletimDb.prepare(`SELECT MAX(data_boletim) AS data FROM boletim_preco WHERE mercado_codigo = ?`).get(mercado.codigo);
    data = ultima?.data;
  }
  if (!data) {
    registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/boletim', mercado_codigo: mercado.codigo, status_http: 200 });
    return res.json({ cidade: mercado.cidade, data: null, itens: [] });
  }

  const linhas = boletimDb.prepare(`
    SELECT produto, embalagem, preco_min, preco_comum, preco_max
    FROM boletim_preco WHERE mercado_codigo = ? AND data_boletim = ? ORDER BY produto
  `).all(mercado.codigo, data);

  registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/boletim', mercado_codigo: mercado.codigo, status_http: 200 });
  res.json({
    cidade: mercado.cidade,
    data,
    itens: linhas.map(l => ({
      produto: l.produto,
      embalagem: l.embalagem,
      cidade: mercado.cidade,
      data,
      preco_min: l.preco_min,
      preco_comum: l.preco_comum,
      preco_max: l.preco_max,
    })),
  });
});

router.get('/api-externa/v1/saude', (req, res) => {
  const mercados = boletimDb.prepare(`SELECT codigo, cidade FROM boletim_mercados WHERE ativo = 1 ORDER BY ordem`).all();
  const ultimasOk = boletimDb.prepare(`
    SELECT mercado_codigo, MAX(criado_em) AS ultima_sincronizacao
    FROM boletim_sync_log WHERE status IN ('ok', 'sem_movimento') GROUP BY mercado_codigo
  `).all();
  const porMercado = Object.fromEntries(ultimasOk.map(u => [u.mercado_codigo, u.ultima_sincronizacao]));
  registrarConsumo({ parceiro_id: req.parceiro.id, endpoint: '/saude', status_http: 200 });
  res.json({
    mercados: mercados.map(m => ({ codigo: m.codigo, cidade: m.cidade, ultima_sincronizacao: porMercado[m.codigo] || null })),
  });
});

module.exports = router;
