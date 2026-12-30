const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const dbFilePath = path.join(dataDir, 'secop.db');
let _db;

function setupDb() {
  _db = new DatabaseSync(dbFilePath);
  _db.exec('PRAGMA journal_mode = WAL');
  _db.exec('PRAGMA foreign_keys = ON');

  _db.exec(`
    CREATE TABLE IF NOT EXISTS processos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      numero_processo TEXT UNIQUE,
      objeto TEXT NOT NULL,
      setor_solicitante TEXT,
      tipo_contratacao TEXT,
      responsavel TEXT,
      descricao TEXT,
      previsao_inicio DATE,
      previsao_termino DATE,
      status TEXT DEFAULT 'Em cotação',
      proposta_vencedora_id INTEGER,
      observacoes TEXT,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fornecedores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL,
      ordem INTEGER,
      nome TEXT,
      contato TEXT,
      telefone TEXT,
      celular TEXT,
      email TEXT,
      data_proposta TEXT,
      prazo_pagamento TEXT,
      prazo_entrega TEXT,
      prazo_garantia TEXT,
      proposta_inicial REAL,
      proposta_final REAL,
      observacoes TEXT,
      FOREIGN KEY (processo_id) REFERENCES processos(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL,
      item_num INTEGER,
      quantidade REAL,
      unidade TEXT,
      descricao TEXT,
      FOREIGN KEY (processo_id) REFERENCES processos(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS precos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      fornecedor_id INTEGER NOT NULL,
      preco_unitario REAL,
      preco_total REAL,
      FOREIGN KEY (item_id) REFERENCES itens(id) ON DELETE CASCADE,
      FOREIGN KEY (fornecedor_id) REFERENCES fornecedores(id) ON DELETE CASCADE,
      UNIQUE(item_id, fornecedor_id)
    );

    CREATE TABLE IF NOT EXISTS status (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT    NOT NULL UNIQUE,
      ordem INTEGER NOT NULL DEFAULT 0
    );
  `);

  // Semeia os status padrão (ignora se já existirem)
  [
    { nome: 'Em cotação',    ordem: 1 },
    { nome: 'Ag. aprovação', ordem: 2 },
    { nome: 'Cancelado',     ordem: 5 },
    { nome: 'Concluído',     ordem: 3 },
    { nome: 'Parado',        ordem: 4 },
  ].forEach(s => {
    try {
      _db.prepare(`INSERT INTO status (nome, ordem) VALUES (?, ?)`).run(s.nome, s.ordem);
    } catch {}
  });

  _db.exec(`
    CREATE TABLE IF NOT EXISTS status_historico (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id  INTEGER NOT NULL,
      status_de    TEXT,
      status_para  TEXT NOT NULL,
      alterado_em  DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (processo_id) REFERENCES processos(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS config (
      chave TEXT PRIMARY KEY,
      valor TEXT NOT NULL
    );
  `);

  // Parâmetros padrão (ignora se já existirem)
  [
    { chave: 'alerta_dias_laranja',  valor: '5'  },
    { chave: 'alerta_dias_vermelho', valor: '10' },
    { chave: 'inatividade_minutos',  valor: '30' },
    { chave: 'lixeira_dias',         valor: '60' },
    // Mínimo de caracteres da "Especificação do Objeto" no PAC (pedido do
    // Alex, 2026-09-15) — parametrizável em vez de fixo no código.
    { chave: 'pac_especificacao_min_caracteres', valor: '50' },
    // Regra "só 1 DFD em tramitação por vez" (pedido do Alex, 2026-09-15) —
    // '1' libera vários simultâneos, uso pensado pra homologação/teste.
    { chave: 'pac_permitir_multiplos_dfds', valor: '0' },
    // Admin > Comunicação hoje só é visível pra master/admin_sistema (pedido
    // original, 2026-09-09) — pedido do Alex, 2026-09-16: '1' libera também
    // pro admin_operacional (escopo de departamento), sem precisar promovê-lo
    // a admin_sistema (que ganharia Departamentos/Módulos/Rotinas/Perfis
    // junto, mais do que o pedido pede).
    { chave: 'comunicacao_libera_admin_operacional', valor: '0' },
  ].forEach(c => {
    try {
      _db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?)`).run(c.chave, c.valor);
    } catch {}
  });

  // Migrações — falham silenciosamente se coluna/renomeação já existir
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN data_abertura DATE`);    } catch {}
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN observacoes2 TEXT`);     } catch {}
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN mostrar_menor_preco INTEGER DEFAULT 1`); } catch {}
  // Cálculo anual (v4.23.0): 3ª coluna opcional "Total/Anual" = Total × 12,
  // ligada por processo (editável a qualquer momento, não só na criação).
  // Nomenclaturas de coluna (unit/total/anual) migraram do localStorage (só o
  // navegador de quem editou via) pra cá, pra aparecer igual pra todo mundo.
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN calculo_anual INTEGER DEFAULT 0`); } catch {}
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN label_col_unit  TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN label_col_total TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE processos    ADD COLUMN label_col_anual TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN frete TEXT`);            } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN pesquisa_internet INTEGER DEFAULT 0`); } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN declinio INTEGER DEFAULT 0`); } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN pesquisa_compra_publica INTEGER DEFAULT 0`); } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN frete_termo TEXT`);         } catch {}
  // DDD separado do número (bandeira BR + bandeira do estado + DDD no cadastro
  // de fornecedor, ver public/js/telefone-br.js) — telefone/celular já
  // cadastrados NÃO são migrados automaticamente (formato livre demais nos
  // dados reais: "31997163412", "(31) 3053-0404", "31 99793-7199 - WPP", "-",
  // etc. — um regex arriscaria corromper histórico). Ficam com ddd NULL até
  // alguém reabrir e salvar de novo pela tela nova.
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN telefone_ddd TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE fornecedores ADD COLUMN celular_ddd TEXT`);  } catch {}
  try { _db.exec(`ALTER TABLE precos RENAME COLUMN preco_unitario TO preco_unitario_mes`); } catch {}
  try { _db.exec(`ALTER TABLE precos RENAME COLUMN preco_total    TO preco_total_ano`);    } catch {}
  try { _db.exec(`ALTER TABLE itens ADD COLUMN extra INTEGER DEFAULT 0`); } catch {}
  // Soft-delete: excluir um processo só marca esta data — ele fica na Lixeira até
  // ser restaurado ou purgado automaticamente após config.lixeira_dias
  try { _db.exec(`ALTER TABLE processos ADD COLUMN excluido_em DATETIME`); } catch {}
  // Segunda camada de permissão sobre "admin": Configurações e Lixeira só ficam
  // disponíveis pra quem tem este flag ligado (ou é o usuário "master")
  try { _db.exec(`ALTER TABLE users ADD COLUMN acesso_avancado INTEGER NOT NULL DEFAULT 0`); } catch {}

  // ── Tipos de itens extras (unidade + descrição sempre amarrados) ──────────────

  _db.exec(`
    CREATE TABLE IF NOT EXISTS tipos_extra (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      unidade   TEXT    NOT NULL UNIQUE,
      descricao TEXT    NOT NULL,
      ordem     INTEGER NOT NULL DEFAULT 0
    );
  `);
  try { _db.exec(`ALTER TABLE tipos_extra ADD COLUMN sinal TEXT NOT NULL DEFAULT 'positivo'`); } catch {}
  try { _db.exec(`ALTER TABLE tipos_extra ADD COLUMN tipo_valor TEXT NOT NULL DEFAULT 'fixo'`); } catch {}
  // Decisão explícita e gerenciável em Configurações (não mais inferida automaticamente
  // pelo código a partir de "itens estão em R$ 0 ou não") sobre se o valor deste tipo
  // soma no VALOR TOTAL do fornecedor ou é apenas informativo (aparece na linha, não
  // entra no cálculo). Default 1 preserva o comportamento de quem já usava tipos fixos.
  try { _db.exec(`ALTER TABLE tipos_extra ADD COLUMN conta_no_total INTEGER NOT NULL DEFAULT 1`); } catch {}

  // ── Tipos de contratação ──────────────────────────────────────────────────────

  _db.exec(`
    CREATE TABLE IF NOT EXISTS tipos_contratacao (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      nome  TEXT    NOT NULL UNIQUE,
      ordem INTEGER NOT NULL DEFAULT 0
    );
  `);

  [
    { nome: 'Direta',     ordem: 1 },
    { nome: 'Licitação',  ordem: 2 },
    { nome: 'Dispensa',   ordem: 3 },
  ].forEach(t => {
    try {
      _db.prepare(`INSERT INTO tipos_contratacao (nome, ordem) VALUES (?, ?)`).run(t.nome, t.ordem);
    } catch {}
  });

  // ── Auth ────────────────────────────────────────────────────────────────────

  _db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT NOT NULL UNIQUE,
      senha_hash TEXT NOT NULL,
      salt       TEXT NOT NULL,
      role       TEXT NOT NULL DEFAULT 'admin',
      ativo      INTEGER NOT NULL DEFAULT 1,
      criado_em  DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token    TEXT PRIMARY KEY,
      user_id  INTEGER NOT NULL,
      expires  DATETIME NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Semeia usuário master se não existir
  try {
    const exists = _db.prepare("SELECT id FROM users WHERE username='master'").get();
    if (!exists) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.pbkdf2Sync('hear_pgPN@2638#++', salt, 100000, 64, 'sha512').toString('hex');
      _db.prepare("INSERT INTO users (username, senha_hash, salt, role, ativo) VALUES (?,?,?,'admin',1)")
        .run('master', hash, salt);
    }
  } catch {}

  try { _db.exec(`ALTER TABLE processos ADD COLUMN criado_por_id INTEGER REFERENCES users(id)`); } catch {}

  // Email do usuário (definido pelo admin na criação) e flag de senha provisória:
  // ao ser criado/ter a senha redefinida pelo admin, o usuário precisa trocar a
  // senha no próximo login antes de usar o sistema (ver /api/auth/trocar-senha).
  try { _db.exec(`ALTER TABLE users ADD COLUMN email TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE users ADD COLUMN senha_provisoria INTEGER NOT NULL DEFAULT 0`); } catch {}

  // ── Módulos da plataforma CEASA CONECTA ───────────────────────────────────────
  // O sistema virou multi-módulo: SECOP - Cotações é o módulo atual (todo o app de
  // hoje), Depop - Concessionários é um segundo módulo (placeholder). `cor` dá a
  // diferenciação visual (accent) por módulo; `ativo` liga/desliga o módulo inteiro.

  _db.exec(`
    CREATE TABLE IF NOT EXISTS modulos (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      slug  TEXT    NOT NULL UNIQUE,
      nome  TEXT    NOT NULL,
      cor   TEXT    NOT NULL DEFAULT '#1A6B35',
      home  TEXT    NOT NULL,
      ordem INTEGER NOT NULL DEFAULT 0,
      ativo INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS user_modulos (
      user_id   INTEGER NOT NULL,
      modulo_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, modulo_id),
      FOREIGN KEY (user_id)   REFERENCES users(id)   ON DELETE CASCADE,
      FOREIGN KEY (modulo_id) REFERENCES modulos(id) ON DELETE CASCADE
    );
  `);

  // Depop - Concessionários → SECAD Concessionários: renomeia ANTES do seed
  // abaixo rodar (senão, depois que 'depop' deixa de existir, o seed geral
  // recriaria uma linha 'depop' do zero a cada boot — colidindo com 'secad' na
  // vez seguinte). Só a camada de módulo muda de nome aqui: o arquivo
  // data/depop.db, a variável depopDb/depopFilePath e as tabelas
  // depop_acesso/depop_perfil continuam com esse nome (são sobre a fonte de
  // dados externa do SQL Server, não sobre a marca do módulo).
  _db.prepare(`UPDATE modulos SET slug = 'secad', nome = 'SECAD - Concessionários', home = '/secad.html' WHERE slug = 'depop'`).run();
  // Sessão com módulo ativo em voo no momento do deploy se autocorrige, sem
  // precisar forçar re-seleção de módulo. try/catch: numa instalação nova a
  // coluna modulo_ativo ainda nem existe nesse ponto (o ALTER dela é mais
  // abaixo) — não tem sessão nenhuma pra corrigir mesmo, então é seguro ignorar.
  try { _db.prepare(`UPDATE sessions SET modulo_ativo = 'secad' WHERE modulo_ativo = 'depop'`).run(); } catch {}

  // Semeia os módulos padrão (ignora se já existirem — idempotente). O 2º módulo
  // já nasce como 'secad' (nome atual) — instalação pré-existente com 'depop'
  // já foi migrada pelo UPDATE de rename logo acima.
  [
    { slug: 'secop', nome: 'SECOP - Cotações',           cor: '#1A6B35', home: '/index.html', ordem: 1 },
    { slug: 'secad', nome: 'SECAD - Concessionários',    cor: '#1565C0', home: '/secad.html',  ordem: 2 },
  ].forEach(m => {
    try {
      _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
        .run(m.slug, m.nome, m.cor, m.home, m.ordem);
    } catch {}
  });

  // Todo usuário existente recebe acesso ao módulo SECOP automaticamente — porém
  // UMA ÚNICA VEZ. Sem o flag, este backfill rodaria a cada boot e reconcederia
  // SECOP a quem o admin tivesse revogado depois. O flag em `config` (padrão de
  // idempotência do projeto) garante que só acontece na primeira migração.
  try {
    const jaFeito = _db.prepare(`SELECT valor FROM config WHERE chave = 'migracao_modulos_secop'`).get();
    if (!jaFeito) {
      const secop = _db.prepare(`SELECT id FROM modulos WHERE slug = 'secop'`).get();
      if (secop) {
        _db.prepare(`INSERT OR IGNORE INTO user_modulos (user_id, modulo_id)
                     SELECT id, ? FROM users`).run(secop.id);
      }
      _db.prepare(`INSERT INTO config (chave, valor) VALUES ('migracao_modulos_secop', '1')`).run();
    }
  } catch {}

  // Qual módulo o usuário escolheu para esta sessão (slug). NULL = ainda não escolheu.
  try { _db.exec(`ALTER TABLE sessions ADD COLUMN modulo_ativo TEXT`); } catch {}

  // ── Depop: perfil de assinatura do usuário ────────────────────────────────────
  // No 1º acesso ao módulo Depop o usuário cadastra CPF (validado) + uma senha de
  // assinatura, da qual derivamos um par de chaves. A chave privada é guardada
  // cifrada por essa senha (PEM PKCS8 com passphrase) — o servidor nunca guarda a
  // senha nem a chave privada em claro. A pública fica pra verificar assinaturas.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS depop_perfil (
      user_id            INTEGER PRIMARY KEY,
      cpf                TEXT NOT NULL UNIQUE,
      chave_publica      TEXT NOT NULL,
      chave_privada_pem  TEXT NOT NULL,
      criado_em          DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  // Nome completo do titular do CPF, retornado pela API de consulta (cpfhub.io)
  // no cadastro — usado como nome do validador no Anexo I / assinatura.
  try { _db.exec(`ALTER TABLE depop_perfil ADD COLUMN nome TEXT`); } catch {}

  // ── Depop: ferramenta de validação de contratos ──────────────────────────────
  // A conferência dos contratos (dados vindos das planilhas, carregados no
  // depop.db) é registrada AQUI, no secop.db — de propósito: o depop.db é só
  // leitura e pode ser re-sincronizado do SQL Server a qualquer momento sem
  // apagar o trabalho de validação. A ligação com o contrato é só o número
  // `id_avaliacao` (= AvaliacaoAreaRenovacao.id no depop.db); não há FK entre os
  // dois arquivos. Uma linha por contrato (id_avaliacao UNIQUE); sem linha = pendente.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS validacao_contrato (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      id_avaliacao         INTEGER NOT NULL UNIQUE,
      status               TEXT    NOT NULL DEFAULT 'pendente',
      observacao           TEXT,
      id_usuario_validador INTEGER,
      dt_validacao         DATETIME,
      hash_assinatura      TEXT,
      assinatura_b64       TEXT,
      FOREIGN KEY (id_usuario_validador) REFERENCES users(id)
    );
  `);
  // Ao marcar erro, além do problema (observacao) o validador agora também
  // descreve a solução — visível pra todo mundo que abrir o contrato (não só
  // pra quem vai reabrir).
  try { _db.exec(`ALTER TABLE validacao_contrato ADD COLUMN solucao TEXT`); } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS validacao_lock (
      id_avaliacao INTEGER PRIMARY KEY,
      user_id      INTEGER NOT NULL,
      nome         TEXT,
      aberto_em    DATETIME DEFAULT CURRENT_TIMESTAMP,
      ultimo_ping  DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // ── Depop: capacidades por usuário dentro do módulo ──────────────────────────
  // Acesso ao MÓDULO Depop continua sendo por user_modulos. AQUI é o que o usuário
  // pode FAZER dentro dele: validar contratos e/ou gerar comunicados. Sem linha =
  // padrão (só valida) — mantém quem já usava a validação funcionando. O master
  // (username 'master') ignora esta tabela e pode tudo.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS depop_acesso (
      user_id     INTEGER PRIMARY KEY,
      valida      INTEGER NOT NULL DEFAULT 1,
      comunicados INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // ── Departamentos, Rotinas, Perfis (CEASA CONECTA: hierarquia Departamento →
  // Módulo → Rotina → Perfil) ──────────────────────────────────────────────────
  // Generaliza o modelo de permissão que hoje só existe pro Depop (depop_acesso,
  // 2 colunas fixas valida/comunicados) pra qualquer módulo: cada módulo declara
  // suas Rotinas (telas/funcionalidades, seed fixo, não editável pelo admin) e um
  // Perfil dá, por rotina, as flags ver/incluir/alterar/excluir. Um usuário recebe
  // um Perfil por módulo (user_modulos.perfil_id). Departamento é só uma camada
  // de agrupamento acima dos módulos (visual + escopo do admin_operacional).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS departamentos (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      slug  TEXT    NOT NULL UNIQUE,
      nome  TEXT    NOT NULL,
      ordem INTEGER NOT NULL DEFAULT 0,
      ativo INTEGER NOT NULL DEFAULT 1
    );
  `);
  [
    { slug: 'depad', nome: 'DEPAD', ordem: 1 },
    { slug: 'depop', nome: 'DEPOP', ordem: 2 },
    { slug: 'depla', nome: 'DEPLA', ordem: 3 },
    { slug: 'detin', nome: 'DETIN', ordem: 4 },
    // Departamento novo (pedido do Alex, 2026-11-18): CPL — Comissão
    // Permanente de Licitação, dono do módulo de comunicação de parcelamento
    // da outorga (ver cpl-comunicacao mais abaixo).
    { slug: 'cpl', nome: 'CPL', ordem: 5 },
  ].forEach(d => {
    try { _db.prepare(`INSERT INTO departamentos (slug, nome, ordem) VALUES (?, ?, ?)`).run(d.slug, d.nome, d.ordem); } catch {}
  });

  try { _db.exec(`ALTER TABLE modulos ADD COLUMN departamento_id INTEGER REFERENCES departamentos(id)`); } catch {}

  // Novo módulo PAC (placeholder, departamento DEPLA)
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('pac', 'PAC', '#F9A800', '/pac-lancamento.html', 3);
  } catch {}

  // Módulo DETIN — Gestão de Contratos (pedido do Alex, 2026-09-17).
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('detin', 'Gestão de Contratos', '#1A3F6B', '/detin-painel.html', 4);
  } catch {}

  // Módulo Concessionários Cadastro (pedido do Alex, 2026-09-26) — mesmo
  // departamento (Depop) do secad, mas MÓDULO PRÓPRIO (não rotina dentro do
  // secad): aparece como 2º card na "Seção SECAD" da tela de seleção (ver
  // SECAO_POR_MODULO em selecionar-modulo.html). Dado vem 100% da sincronização
  // do CeasaConecta-Gateway (ver secad-gateway-sync.js) — cor igual à do secad
  // (mesma família visual), sem módulo/página própria de administração ainda.
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('concessionarios-cadastro', 'Concessionários Cadastro', '#1565C0', '/concessionarios-cadastro.html', 5);
  } catch {}

  // Módulo "Relatórios Gerais" (pedido do Alex, 2026-11-05) — MÓDULO próprio
  // do DEPLA, irmão do PAC (mesmo departamento), não rotina dentro do PAC.
  // Ele percebeu confusão em misturar o fluxo de DFD (Lançamento/Gestão) com
  // relatórios soltos do DEPLA na mesma árvore — "Dados Concessionários"
  // migra pra cá (ver UPDATE de rotinas logo abaixo). Mesma cor do PAC
  // (#F9A800), mesmo departamento — é a mesma "família visual".
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('relatorios-gerais', 'Relatórios Gerais', '#F9A800', '/pac-concessionarios.html', 6);
  } catch {}

  // Módulo "Comunicação Concessionários" (pedido do Alex, 2026-11-18) —
  // departamento CPL novo. Acompanha quem deu aceite à renovação mas ainda
  // não informou o parcelamento da outorga, e dispara/registra o e-mail de
  // solicitação (ver routes/cpl-comunicacao.js). Cor própria grafite/azulada
  // (não reaproveita a família visual de nenhum módulo existente) — a 1ª
  // escolha (roxo) foi trocada no mesmo dia: o Alex apontou que CPL é tratado
  // como "setor" e ele não queria que a cor fosse lida como referência LGBT.
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('cpl-comunicacao', 'Comunicação Concessionários', '#37474F', '/cpl-comunicacao.html', 7);
  } catch {}
  // Corrige quem já tinha nascido com o roxo (1ª versão, mesmo dia) — só troca
  // se ainda estiver exatamente no valor antigo, nunca sobrescreve uma
  // customização manual posterior.
  try { _db.prepare(`UPDATE modulos SET cor = '#37474F' WHERE slug = 'cpl-comunicacao' AND cor = '#6A1B9A'`).run(); } catch {}

  // Módulo "API Boletim de Preços" (pedido do Alex, 2026-12): administração
  // da API externa somente-leitura que expõe o Boletim de Preços pra um
  // parceiro (ver boletim-sync.js, routes/boletim-api.js, routes/boletim-
  // externa.js). Departamento DETIN (é TI/infra, mesmo critério usado pro
  // módulo "Gestão de Contratos") — mesma cor dele (#1A3F6B), já que é a
  // "família visual" do departamento, mesmo padrão de relatorios-gerais
  // reaproveitando a cor do PAC.
  try {
    _db.prepare(`INSERT INTO modulos (slug, nome, cor, home, ordem) VALUES (?, ?, ?, ?, ?)`)
      .run('boletim-api', 'API Boletim de Preços', '#1A3F6B', '/boletim-painel.html', 8);
  } catch {}

  // (rename depop→secad já rodou mais acima, antes do seed de módulos)

  // departamento_id por módulo (idempotente: só preenche quem ainda está NULL)
  try {
    const depIds = Object.fromEntries(_db.prepare(`SELECT slug, id FROM departamentos`).all().map(d => [d.slug, d.id]));
    [['secop', 'depad'], ['secad', 'depop'], ['pac', 'depla'], ['detin', 'detin'], ['concessionarios-cadastro', 'depop'], ['relatorios-gerais', 'depla'], ['cpl-comunicacao', 'cpl'], ['boletim-api', 'detin']].forEach(([modSlug, depSlug]) => {
      if (depIds[depSlug]) {
        _db.prepare(`UPDATE modulos SET departamento_id = ? WHERE slug = ? AND departamento_id IS NULL`).run(depIds[depSlug], modSlug);
      }
    });
  } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS rotinas (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      modulo_id        INTEGER NOT NULL,
      slug             TEXT    NOT NULL,
      nome             TEXT    NOT NULL,
      ordem            INTEGER NOT NULL DEFAULT 0,
      ativo            INTEGER NOT NULL DEFAULT 1,
      flags_aplicaveis TEXT    NOT NULL DEFAULT 'ver,incluir,alterar,excluir',
      FOREIGN KEY (modulo_id) REFERENCES modulos(id) ON DELETE CASCADE,
      UNIQUE (modulo_id, slug)
    );
  `);
  {
    const modIds = Object.fromEntries(_db.prepare(`SELECT slug, id FROM modulos`).all().map(m => [m.slug, m.id]));
    // Migração (2026-11-05): "Dados Concessionários" nasceu como rotina do
    // módulo 'pac' (v4.51.0) e virou MÓDULO próprio 'relatorios-gerais'. Move
    // a linha JÁ existente (não deixa o INSERT do seedRotinas criar uma 2ª,
    // já que UNIQUE é por modulo_id+slug, não só slug) — precisa rodar ANTES
    // do forEach abaixo, pra o INSERT dele achar a rotina já lá e pular.
    if (modIds.pac && modIds['relatorios-gerais']) {
      _db.prepare(`UPDATE rotinas SET modulo_id = ? WHERE modulo_id = ? AND slug = 'pac-concessionarios'`)
        .run(modIds['relatorios-gerais'], modIds.pac);
    }
    const seedRotinas = [
      ['secop', 'dashboard',      'Dashboard',    1, 'ver'],
      ['secop', 'processos',      'Processos',    2, 'ver,incluir,alterar,excluir'],
      ['secop', 'cotacao',        'Cotação',      3, 'ver,incluir,alterar,excluir'],
      ['secop', 'fornecedores',   'Fornecedores', 4, 'ver,incluir,alterar,excluir'],
      ['secad', 'validacao',           'Concessionários Renovação', 1, 'ver,incluir,alterar'],
      ['secad', 'comunicados',         'Comunicados',                2, 'ver,incluir,alterar'],
      // Relatório de adesão à renovação — uso executivo, acesso restrito via
      // esta rotina mesma (sem reaproveitar secad_cidade_usuarios, que é
      // escopo específico da rotina 'comunicados' — confirmado com o Alex,
      // 2026-10-23). Importar a planilha é à parte, gateado por role
      // master/admin_sistema, ver routes/secad-relatorios.js.
      ['secad', 'relatorios-renovacao', 'Relatórios',                 3, 'ver'],
      // "Concessionários Cadastro" NÃO é rotina do secad — é um MÓDULO próprio
      // (ver seed logo abaixo, junto de pac/detin), mesmo departamento (Depop).
      ['concessionarios-cadastro', 'consulta', 'Consulta', 1, 'ver'],
      ['pac',   'pac-lancamento',     'Lançamento',     1, 'ver,incluir,alterar,excluir'],
      ['pac',   'pac-gestao',         'Gestão',         2, 'ver,incluir,alterar,excluir'],
      ['pac',   'pac-solicitacoes',   'Solicitações',   3, 'ver,incluir,alterar,excluir'],
      ['pac',   'pac-acompanhamento', 'Acompanhamento', 4, 'ver'],
      // "incluir" aqui não controla nada no backend — a importação é
      // role-gated (master/admin_sistema), mesmo padrão de
      // relatorios-renovacao/pac-importacao (ver routes/pac-concessionarios.js).
      // Mora no módulo 'relatorios-gerais', não 'pac' — ver migração logo
      // abaixo pra quem já tinha essa rotina seedada em 'pac' antes.
      ['relatorios-gerais', 'pac-concessionarios', 'Dados Concessionários', 1, 'ver'],
      ['detin', 'detin-painel',    'Painel',                1, 'ver'],
      ['detin', 'detin-contratos', 'Contratos',             2, 'ver,incluir,alterar,excluir'],
      ['detin', 'detin-analise',   'Análise de Contratos',  3, 'ver,incluir'],
      // "incluir" aqui cobre enviar e-mail + importar a planilha de
      // parcelamento já informado (a planilha de ACEITE em si continua
      // role-gated master/admin_sistema, ver routes/secad-relatorios.js).
      ['cpl-comunicacao', 'comunicacao-parcelamento', 'Comunicação de Parcelamento', 1, 'ver,incluir,alterar,excluir'],
      // Módulo "API Boletim de Preços" — administração da API externa (ver
      // routes/boletim-api.js). "incluir" em sincronizacao cobre disparar
      // carga/reprocessamento manual e ajustar horários; em parceiros cobre
      // criar chave nova.
      ['boletim-api', 'boletim-painel',        'Painel',               1, 'ver'],
      ['boletim-api', 'boletim-sincronizacao', 'Sincronização',        2, 'ver,incluir'],
      ['boletim-api', 'boletim-parceiros',     'Parceiros e Chaves',   3, 'ver,incluir,alterar,excluir'],
      ['boletim-api', 'boletim-consumo',       'Consumo',              4, 'ver'],
      ['boletim-api', 'boletim-dados',         'Dados',                5, 'ver'],
    ];
    seedRotinas.forEach(([modSlug, slug, nome, ordem, flags]) => {
      if (!modIds[modSlug]) return;
      try {
        _db.prepare(`INSERT INTO rotinas (modulo_id, slug, nome, ordem, flags_aplicaveis) VALUES (?, ?, ?, ?, ?)`)
          .run(modIds[modSlug], slug, nome, ordem, flags);
      } catch {}
    });
    // Rótulo mudou de "Validação" pra "Concessionários Renovação" (2026-09-26)
    // — banco que já rodou o seed antigo tem a linha com o nome velho (o INSERT
    // acima só roda na 1ª vez). Slug/permissões já concedidas continuam intactas.
    if (modIds.secad) {
      _db.prepare(`UPDATE rotinas SET nome = 'Concessionários Renovação' WHERE modulo_id = ? AND slug = 'validacao'`).run(modIds.secad);
      // Limpeza de uma versão de horas atrás (2026-09-26): "Concessionários
      // Cadastro" chegou a nascer por engano como ROTINA do secad antes do
      // Alex corrigir pra MÓDULO próprio — apaga essa linha órfã se existir
      // (ON DELETE CASCADE em perfil_rotinas cobre qualquer grant pendurado,
      // mas não deveria haver nenhum — ninguém teve tempo de configurar).
      _db.prepare(`DELETE FROM rotinas WHERE modulo_id = ? AND slug = 'concessionarios-cadastro'`).run(modIds.secad);
    }
  }

  _db.exec(`
    CREATE TABLE IF NOT EXISTS perfis (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      modulo_id INTEGER NOT NULL,
      nome      TEXT    NOT NULL,
      descricao TEXT,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (modulo_id) REFERENCES modulos(id) ON DELETE CASCADE,
      UNIQUE (modulo_id, nome)
    );

    CREATE TABLE IF NOT EXISTS perfil_rotinas (
      perfil_id INTEGER NOT NULL,
      rotina_id INTEGER NOT NULL,
      ver       INTEGER NOT NULL DEFAULT 0,
      incluir   INTEGER NOT NULL DEFAULT 0,
      alterar   INTEGER NOT NULL DEFAULT 0,
      excluir   INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (perfil_id, rotina_id),
      FOREIGN KEY (perfil_id) REFERENCES perfis(id) ON DELETE CASCADE,
      FOREIGN KEY (rotina_id) REFERENCES rotinas(id) ON DELETE CASCADE
    );
  `);

  // Semeia um perfil (idempotente por UNIQUE(modulo_id,nome)) + suas concessões
  // por rotina — as concessões só são inseridas na 1ª vez que o perfil nasce; se
  // o admin editar depois, a linha já existe e o catch{} preserva a edição dele.
  function seedPerfil(modSlug, nome, descricao, grants) {
    const mod = _db.prepare(`SELECT id FROM modulos WHERE slug = ?`).get(modSlug);
    if (!mod) return;
    let perfilId;
    try {
      perfilId = _db.prepare(`INSERT INTO perfis (modulo_id, nome, descricao) VALUES (?, ?, ?)`).run(mod.id, nome, descricao).lastInsertRowid;
    } catch {
      const existente = _db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = ?`).get(mod.id, nome);
      perfilId = existente && existente.id;
    }
    if (!perfilId) return;
    grants.forEach(([rotSlug, f]) => {
      const rot = _db.prepare(`SELECT id FROM rotinas WHERE modulo_id = ? AND slug = ?`).get(mod.id, rotSlug);
      if (!rot) return;
      try {
        _db.prepare(`INSERT INTO perfil_rotinas (perfil_id, rotina_id, ver, incluir, alterar, excluir) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(perfilId, rot.id, f.ver ? 1 : 0, f.incluir ? 1 : 0, f.alterar ? 1 : 0, f.excluir ? 1 : 0);
      } catch {}
    });
    return perfilId;
  }

  const TUDO  = { ver: 1, incluir: 1, alterar: 1, excluir: 1 };
  const SOVER = { ver: 1, incluir: 0, alterar: 0, excluir: 0 };
  const RW    = { ver: 1, incluir: 1, alterar: 1, excluir: 0 }; // SECAD/PAC-lançamento: sem exclusão

  seedPerfil('secop', 'Acesso Total', 'Acesso completo a todas as rotinas do SECOP.',
    [['dashboard', SOVER], ['processos', TUDO], ['cotacao', TUDO], ['fornecedores', TUDO]]);

  seedPerfil('secad', 'Validador', 'Valida contratos e gera comunicados.',
    [['validacao', RW], ['comunicados', RW]]);
  seedPerfil('secad', 'Supervisor', 'Acompanha validação e comunicados, somente leitura.',
    [['validacao', SOVER], ['comunicados', SOVER]]);

  // Módulo próprio (não rotina do secad) — perfil nasce sem ninguém concedido
  // por padrão, de propósito (dado novo, liberação fica 100% a critério do
  // Alex em Admin → Perfis/Usuários).
  seedPerfil('concessionarios-cadastro', 'Consulta', 'Consulta o cadastro de concessionários (dashboard, pesquisa e relatório).',
    [['consulta', SOVER]]);

  seedPerfil('pac', 'Gestor de Área', 'Lança dados do PAC da própria área.',
    [['pac-lancamento', RW], ['pac-acompanhamento', SOVER]]);
  seedPerfil('pac', 'Analista DEPLA', 'Gestão completa do PAC; acompanha lançamentos.',
    [['pac-gestao', TUDO], ['pac-lancamento', SOVER], ['pac-solicitacoes', TUDO]]);
  // Módulo próprio (2026-11-05) — perfil equivalente ao "Analista DEPLA" do
  // PAC, mas pro módulo 'relatorios-gerais'. Quem já tinha acesso a "Dados
  // Concessionários" como rotina do PAC é migrado automaticamente logo
  // abaixo (ver migrarUsuariosRelatoriosGerais).
  seedPerfil('relatorios-gerais', 'Analista DEPLA', 'Acesso aos relatórios gerais do DEPLA (Dados Concessionários).',
    [['pac-concessionarios', SOVER]]);
  // Papel novo (pedido do Alex, 2026-09-23): lança itens em nome de QUALQUER
  // setor do DFD, sem precisar pertencer a nenhum (setor_usuarios) — a
  // unidade dele (ver unidade_usuarios, atribuída em Gestão > Parâmetros >
  // Unidades > Acesso) é quem dá esse acesso amplo. Só "ver+incluir": ele
  // nunca edita/exclui item existente, e o "ver" aqui é consumido só pela
  // tela própria dele (pac-subgestor.html) — nunca a de Lançamento comum,
  // que continua vendo por setor_usuarios.
  seedPerfil('pac', 'Sub-gestor DEPLA', 'Lança itens em nome de qualquer setor do DFD, restrito a uma unidade (filial) — não vê os lançamentos do gestor oficial.',
    [['pac-lancamento', { ver: 1, incluir: 1, alterar: 1, excluir: 1 }]]);
  // Bump pra quem já tinha o perfil seedado antes do alterar/excluir entrarem
  // acima (v4.29.4) — sem isso o INSERT do seedPerfil é ignorado (já existe)
  // e a instalação real fica presa em alterar:0/excluir:0 pra sempre.
  try {
    _db.prepare(`
      UPDATE perfil_rotinas SET alterar = 1, excluir = 1
      WHERE alterar = 0 AND excluir = 0
        AND perfil_id IN (SELECT id FROM perfis WHERE nome = 'Sub-gestor DEPLA')
        AND rotina_id IN (SELECT id FROM rotinas WHERE slug = 'pac-lancamento')
    `).run();
  } catch {}

  seedPerfil('detin', 'Gestor DETIN', 'Gestão completa de contratos e análises do DETIN.',
    [['detin-painel', SOVER], ['detin-contratos', TUDO], ['detin-analise', { ver: 1, incluir: 1, alterar: 0, excluir: 0 }]]);
  seedPerfil('detin', 'Consultor', 'Consulta contratos e análises do DETIN, somente leitura.',
    [['detin-painel', SOVER], ['detin-contratos', SOVER], ['detin-analise', SOVER]]);

  seedPerfil('cpl-comunicacao', 'CPL - Operador', 'Acesso completo à Comunicação de Parcelamento (importar, enviar e-mail, registrar retorno).',
    [['comunicacao-parcelamento', TUDO]]);
  seedPerfil('cpl-comunicacao', 'CPL - Consulta', 'Acompanha a Comunicação de Parcelamento, somente leitura.',
    [['comunicacao-parcelamento', SOVER]]);

  // Migração única (2026-11-05): quem já tinha "Dados Concessionários"
  // liberado como rotina do PAC (perfil "Analista DEPLA" de lá) ganha o
  // módulo novo 'relatorios-gerais' automaticamente, com o perfil
  // equivalente de lá — sem isso, a mudança de rotina→módulo tiraria o
  // acesso de quem já usava, de surpresa.
  if (!_db.prepare(`SELECT valor FROM config WHERE chave = 'relatorios_gerais_migracao_aplicada'`).get()) {
    try {
      const modPac = _db.prepare(`SELECT id FROM modulos WHERE slug = 'pac'`).get();
      const modNovo = _db.prepare(`SELECT id FROM modulos WHERE slug = 'relatorios-gerais'`).get();
      const perfilNovo = _db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = 'Analista DEPLA'`).get(modNovo?.id);
      if (modPac && modNovo && perfilNovo) {
        const usuarios = _db.prepare(`
          SELECT um.user_id FROM user_modulos um
          JOIN perfis p ON p.id = um.perfil_id
          WHERE um.modulo_id = ? AND p.nome = 'Analista DEPLA'
        `).all(modPac.id);
        const inserir = _db.prepare(`INSERT INTO user_modulos (user_id, modulo_id, perfil_id) VALUES (?, ?, ?)`);
        usuarios.forEach(u => { try { inserir.run(u.user_id, modNovo.id, perfilNovo.id); } catch {} });
      }
      // Limpa o grant órfão que ficou no perfil "Analista DEPLA" do PAC
      // (perfil_rotinas apontando pra rotina que já não é mais do módulo
      // dele) — só confunde quem olhar a tela de Perfis do PAC.
      if (modPac) {
        _db.prepare(`
          DELETE FROM perfil_rotinas WHERE rotina_id = (SELECT id FROM rotinas WHERE slug = 'pac-concessionarios')
            AND perfil_id IN (SELECT id FROM perfis WHERE modulo_id = ? AND nome = 'Analista DEPLA')
        `).run(modPac.id);
      }
      _db.prepare(`INSERT INTO config (chave, valor) VALUES ('relatorios_gerais_migracao_aplicada', '1')`).run();
    } catch {}
  }

  try { _db.exec(`ALTER TABLE user_modulos ADD COLUMN perfil_id INTEGER REFERENCES perfis(id)`); } catch {}
  try { _db.exec(`ALTER TABLE users ADD COLUMN nome_completo TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE users ADD COLUMN telefone TEXT`); } catch {}
  // DDD separado do número, mesmo padrão de fornecedores.telefone_ddd/celular_ddd
  // (ver public/js/telefone-br.js) — usuários cadastrados/editados antes disso
  // continuam com o telefone inteiro (com ou sem DDD) só no campo `telefone`.
  try { _db.exec(`ALTER TABLE users ADD COLUMN telefone_ddd TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE users ADD COLUMN departamento_id INTEGER REFERENCES departamentos(id)`); } catch {}
  try { _db.exec(`ALTER TABLE sessions ADD COLUMN perfil_id INTEGER REFERENCES perfis(id)`); } catch {}

  // 3 níveis de admin (master / admin_sistema / admin_operacional) substituem o
  // par role='admin'+acesso_avancado. Migração roda UMA VEZ (config flag) — não
  // promove ninguém às cegas: só quem já tinha acesso_avancado=1 (ou é master)
  // vira admin_sistema; quem era 'admin' sem acesso_avancado nunca teve poder
  // real no painel (requireAdmin já bloqueava essa combinação) e vira
  // admin_operacional SEM departamento (fail-closed) — fica registrado em logs
  // pra revisão manual. O depop_acesso de cada usuário SECAD também é traduzido
  // pro perfil equivalente, nunca concedendo mais do que a pessoa já tinha.
  try {
    const jaFeito = _db.prepare(`SELECT valor FROM config WHERE chave = 'migracao_perfis_v1'`).get();
    if (!jaFeito) {
      const registrarLogMigracao = (acao, descricao) => {
        try { _db.prepare(`INSERT INTO logs (tipo, acao, descricao) VALUES ('SISTEMA', ?, ?)`).run(acao, descricao); } catch {}
      };

      // Backfill do departamento padrão PRIMEIRO (todo mundo pré-existente já usa
      // o SECOP, que é do DEPAD) — o rebaixamento de admin roda DEPOIS de propósito,
      // pra garantir que os 3 casos fail-closed abaixo fiquem com departamento_id
      // NULL por último, sem essa UPDATE genérica sobrescrever de volta pra DEPAD.
      const depad = _db.prepare(`SELECT id FROM departamentos WHERE slug = 'depad'`).get();
      if (depad) _db.prepare(`UPDATE users SET departamento_id = ? WHERE departamento_id IS NULL AND username != 'master'`).run(depad.id);

      _db.prepare(`UPDATE users SET role = 'admin_sistema' WHERE role = 'admin' AND (username = 'master' OR acesso_avancado = 1)`).run();
      const rebaixados = _db.prepare(`SELECT id, username FROM users WHERE role = 'admin' AND username != 'master'`).all();
      rebaixados.forEach(u => {
        _db.prepare(`UPDATE users SET role = 'admin_operacional', departamento_id = NULL WHERE id = ?`).run(u.id);
        registrarLogMigracao('MIGRACAO_REVISAR',
          `Migração de perfis: "${u.username}" era admin sem acesso avançado — virou admin_operacional sem departamento. Revisar manualmente.`);
      });

      const secopMod = _db.prepare(`SELECT id FROM modulos WHERE slug = 'secop'`).get();
      const secopPerfil = secopMod && _db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = 'Acesso Total'`).get(secopMod.id);
      if (secopMod && secopPerfil) {
        _db.prepare(`UPDATE user_modulos SET perfil_id = ? WHERE modulo_id = ? AND perfil_id IS NULL`).run(secopPerfil.id, secopMod.id);
      }

      const secadMod = _db.prepare(`SELECT id FROM modulos WHERE slug = 'secad'`).get();
      if (secadMod) {
        const validador     = _db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = 'Validador'`).get(secadMod.id);
        const rotValidacao  = _db.prepare(`SELECT id FROM rotinas WHERE modulo_id = ? AND slug = 'validacao'`).get(secadMod.id);

        // Perfil de migração: preserva quem hoje só tem "valida" (o default de
        // depop_acesso pra quem nunca teve linha lá) sem herdar "comunicados".
        let soValida;
        try {
          soValida = _db.prepare(`INSERT INTO perfis (modulo_id, nome, descricao) VALUES (?, ?, ?)`)
            .run(secadMod.id, 'Validador (só validação) [migração]', 'Gerado na migração: tinha só validação em depop_acesso.').lastInsertRowid;
        } catch {
          const ex = _db.prepare(`SELECT id FROM perfis WHERE modulo_id = ? AND nome = ?`).get(secadMod.id, 'Validador (só validação) [migração]');
          soValida = ex && ex.id;
        }
        if (soValida && rotValidacao) {
          try { _db.prepare(`INSERT INTO perfil_rotinas (perfil_id, rotina_id, ver, incluir, alterar) VALUES (?, ?, 1, 1, 1)`).run(soValida, rotValidacao.id); } catch {}
        }

        const acessos = _db.prepare(`SELECT user_id, valida, comunicados FROM depop_acesso`).all();
        const setPerfil = _db.prepare(`UPDATE user_modulos SET perfil_id = ? WHERE user_id = ? AND modulo_id = ? AND perfil_id IS NULL`);
        acessos.forEach(a => {
          let alvo = null;
          if (a.valida && a.comunicados) alvo = validador && validador.id;
          else if (a.valida && !a.comunicados) alvo = soValida;
          // !valida (com ou sem comunicados): fica sem perfil — preserva o "sem nada" de hoje
          if (alvo) setPerfil.run(alvo, a.user_id, secadMod.id);
        });
        // Quem tem acesso ao módulo SECAD mas nunca teve linha em depop_acesso
        // (default de hoje = valida=1,comunicados=0) recebe o mesmo tratamento.
        if (soValida) {
          _db.prepare(`
            UPDATE user_modulos SET perfil_id = ?
            WHERE modulo_id = ? AND perfil_id IS NULL
              AND user_id NOT IN (SELECT user_id FROM depop_acesso)
          `).run(soValida, secadMod.id);
        }
      }

      _db.prepare(`INSERT INTO config (chave, valor) VALUES ('migracao_perfis_v1', '1')`).run();
    }
  } catch {}

  // ── Depop/Comunicados: parâmetros configuráveis do sistema ───────────────────
  // Tabela chave/valor editável só pelo master (ex.: url_plataforma_acesso,
  // numero_comunicado). O comunicado lê estes valores em tempo de geração — a URL
  // NUNCA é escrita fixa no código/template. Semeia com placeholder óbvio.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS parametro_sistema (
      chave TEXT PRIMARY KEY,
      valor TEXT
    );
  `);
  const seedParam = _db.prepare(`INSERT OR IGNORE INTO parametro_sistema (chave, valor) VALUES (?, ?)`);
  seedParam.run('url_plataforma_acesso', 'A DEFINIR');
  seedParam.run('numero_comunicado', '01/2026');

  // ── Depop/Comunicados: rastreamento de geração e entrega ─────────────────────
  // Uma linha por contrato (id_avaliacao UNIQUE). `geracoes` é o CONTADOR de PDFs
  // gerados (incrementa a cada geração — pedido do Alex: saber que já foi gerado e
  // quantas vezes). `enviado`/`dt_envio` é o controle de entrega, marcado à mão e
  // independente da geração. Como validacao_contrato, vive no secop.db e liga ao
  // depop.db só pelo id_avaliacao.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS comunicado_gerado (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      id_avaliacao      INTEGER NOT NULL UNIQUE,
      geracoes          INTEGER NOT NULL DEFAULT 0,
      primeira_geracao  DATETIME,
      ultima_geracao    DATETIME,
      gerado_por        INTEGER,
      enviado           INTEGER NOT NULL DEFAULT 0,
      dt_envio          DATETIME,
      FOREIGN KEY (gerado_por) REFERENCES users(id)
    );
  `);

  // ── Depop: concessionários removidos da listagem (soft-remove) ───────────────
  // Alex não quer DELETE em ClienteConcessionario (o depop.db é recriado do zero
  // a cada sincronização, e outras tabelas referenciam `codigo` por convenção, não
  // por FK — apagar quebraria histórico). Em vez disso, marca aqui (no secop.db,
  // ligado só por `codigo`, mesmo padrão de validacao_contrato/comunicado_gerado)
  // e todo ponto que lista/conta/gera comunicado passa a ignorar esses códigos.
  // O registro em si nunca some do depop.db — só fica invisível na plataforma.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS concessionario_removido (
      codigo       INTEGER PRIMARY KEY,
      motivo       TEXT,
      removido_em  DATETIME DEFAULT CURRENT_TIMESTAMP,
      removido_por INTEGER,
      FOREIGN KEY (removido_por) REFERENCES users(id)
    );
  `);

  // Cidades liberadas por usuário em Comunicados (escopo dentro da rotina
  // 'comunicados', não um perfil isolado — ver routes/secad.js cidadesPermitidas()).
  // cidade_id é o id de depop.db/Cidade; mora aqui (secop.db) pelo mesmo motivo
  // de concessionario_removido acima — depop.db é recriado do zero em re-imports.
  // Sem NENHUMA linha pra um usuário = sem restrição (vê todas as cidades).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS secad_cidade_usuarios (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id   INTEGER NOT NULL,
      cidade_id INTEGER NOT NULL,
      UNIQUE (user_id, cidade_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // ── Depop/Relatórios: lotes de importação do Excel de adesão à renovação ────
  // Pedido do Alex, 2026-10-23: planilha (Codigo/CpfCnpj/NumContrato/DataAceite,
  // gerada por ele via query no CORPORE) casada por (codigo, numero_ccu) com
  // depop.db/AvaliacaoAreaRenovacao. Mora aqui (secop.db) pelo mesmo motivo de
  // sempre — depop.db é só leitura/re-sincronizável, liga só por convenção de
  // valor, nunca FK entre arquivos. Importação NUNCA é destrutiva: cada upload
  // vira um lote novo (nenhuma linha antiga é apagada); "importação atual" é
  // sempre MAX(id) de renovacao_aceites_importacao, mas um lote anterior pode
  // ser reaberto pra relatório/comparação a qualquer momento.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS renovacao_aceites_importacao (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      nome_arquivo  TEXT,
      total_linhas  INTEGER NOT NULL,
      nao_casados   INTEGER NOT NULL DEFAULT 0,
      importado_por INTEGER REFERENCES users(id),
      criado_em     DATETIME NOT NULL DEFAULT (datetime('now'))
    );
  `);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS renovacao_aceites (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      importacao_id  INTEGER NOT NULL REFERENCES renovacao_aceites_importacao(id),
      codigo         INTEGER NOT NULL,
      cnpj           TEXT,
      numero_ccu     TEXT NOT NULL,
      data_aceite    TEXT
    );
  `);

  // ── Relatórios: acesso público (PWA, sem login) por telefone+aparelho ───────
  // Pedido do Alex, 2026-10-26: página separada (relatorio-adesao-publico.html)
  // pra ver o MESMO relatório de adesão sem conta no CEASA CONECTA. Controle
  // não é login — é telefone + aparelho (device_token gerado no navegador,
  // guardado em localStorage) aprovado manualmente aqui no Admin.
  // `status` só tem 'pendente'/'aprovado'/'rejeitado' — "expirado" (aparelho
  // aprovado mas sem acesso há 24h) é CALCULADO na hora (ver
  // resolverAcessoPublico em routes/secad-relatorios.js), nunca gravado, pra
  // não precisar de job de limpeza nem arriscar estado divergente.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS relatorio_publico_acessos (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      device_token     TEXT NOT NULL UNIQUE,
      nome             TEXT,
      telefone         TEXT,
      telefone_ddd     TEXT,
      status           TEXT NOT NULL DEFAULT 'pendente',
      criado_em        DATETIME NOT NULL DEFAULT (datetime('now')),
      respondido_por   INTEGER REFERENCES users(id),
      respondido_em    DATETIME,
      ultimo_acesso_em DATETIME,
      user_agent       TEXT
    );
  `);
  try { _db.exec(`ALTER TABLE relatorio_publico_acessos ADD COLUMN nome TEXT`); } catch {}

  // ── PAC/DEPLA: DFD (Documento de Formalização de Demanda) ────────────────────
  // Cada setor lança itens de demanda dentro de um DFD criado pelo DEPLA. Colunas
  // do DFD são configuráveis por documento (dfd_colunas_ativas escolhe, de um
  // catálogo fixo, quais aparecem e em que ordem) — os valores ficam num modelo
  // chave/valor (dfd_itens_valores) pra suportar isso sem coluna nova por campo.
  // `lista` em dfd_colunas_catalogo casa por STRING com dfd_parametros_lista.lista
  // (mesmo padrão de tipos_extra.unidade — casar por chave, não por FK id).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS setores (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      nome      TEXT    NOT NULL UNIQUE,
      sigla     TEXT,
      ativo     INTEGER NOT NULL DEFAULT 1,
      ordem     INTEGER NOT NULL DEFAULT 0,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS setor_usuarios (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      setor_id INTEGER NOT NULL,
      user_id  INTEGER NOT NULL,
      UNIQUE (setor_id, user_id),
      FOREIGN KEY (setor_id) REFERENCES setores(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS dfd_parametros_lista (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      lista     TEXT    NOT NULL,
      valor     TEXT    NOT NULL,
      ordem     INTEGER NOT NULL DEFAULT 0,
      ativo     INTEGER NOT NULL DEFAULT 1,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (lista, valor)
    );

    -- Catálogo das LISTAS em si (ex.: "Subitem", "Prioridade") — distinto de
    -- dfd_parametros_lista, que guarda os VALORES de dentro de cada lista.
    -- Pedido do Alex, 2026-10-02: ativar/desativar aqui é a lista INTEIRA
    -- (ex.: "Subitem" inteira, por ser histórico — Objeto virou digitável),
    -- sem mexer no ativo de cada valor dela (Permanente/Consumo etc., que já
    -- tem o próprio toggle individual). Puramente organizacional — nenhuma
    -- tela de Lançamento lê esta tabela, só a aba Parâmetros do admin.
    CREATE TABLE IF NOT EXISTS dfd_parametros_categorias (
      slug  TEXT    PRIMARY KEY,
      label TEXT    NOT NULL,
      ordem INTEGER NOT NULL DEFAULT 0,
      ativo INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS dfd_colunas_catalogo (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      slug         TEXT    NOT NULL UNIQUE,
      label        TEXT    NOT NULL,
      grupo        TEXT    NOT NULL,
      tipo_input   TEXT    NOT NULL,
      lista        TEXT,
      obrigatoria  INTEGER NOT NULL DEFAULT 0,
      ordem_padrao INTEGER NOT NULL DEFAULT 0,
      ativa        INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS dfds (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ano_base      INTEGER NOT NULL,
      titulo        TEXT    NOT NULL,
      descricao     TEXT,
      status        TEXT    NOT NULL DEFAULT 'aberto',
      criado_por    INTEGER REFERENCES users(id),
      criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS dfd_setores (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id   INTEGER NOT NULL,
      setor_id INTEGER NOT NULL,
      UNIQUE (dfd_id, setor_id),
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (setor_id) REFERENCES setores(id) ON DELETE CASCADE
    );

    -- Unidades físicas da CeasaMinas (filiais) — pedido do Alex, 2026-09-22.
    -- Dado estruturado (nome + código IBGE + CEP + estado), por isso é
    -- tabela própria em vez de mais uma lista genérica em
    -- dfd_parametros_lista (que só guarda um valor texto).
    CREATE TABLE IF NOT EXISTS unidades (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      nome        TEXT    NOT NULL UNIQUE,
      codigo_ibge TEXT,
      cep         TEXT,
      estado      TEXT,
      ativo       INTEGER NOT NULL DEFAULT 1,
      ordem       INTEGER NOT NULL DEFAULT 0,
      criado_em   DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Participação de unidade num DFD — espelha dfd_setores.
    CREATE TABLE IF NOT EXISTS dfd_unidades (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id     INTEGER NOT NULL,
      unidade_id INTEGER NOT NULL,
      UNIQUE (dfd_id, unidade_id),
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (unidade_id) REFERENCES unidades(id) ON DELETE CASCADE
    );

    -- Restrição gestor→unidade — espelha setor_usuarios. Sem vínculo aqui =
    -- gestor "principal" (vê/lança em todas as unidades do seu setor); com
    -- 1+ vínculo = sub-gestor, restrito às unidades marcadas (ver
    -- unidadesDoUsuario() em routes/pac.js).
    CREATE TABLE IF NOT EXISTS unidade_usuarios (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      unidade_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      UNIQUE (unidade_id, user_id),
      FOREIGN KEY (unidade_id) REFERENCES unidades(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS dfd_colunas_ativas (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id    INTEGER NOT NULL,
      coluna_id INTEGER NOT NULL,
      ordem     INTEGER NOT NULL DEFAULT 0,
      UNIQUE (dfd_id, coluna_id),
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (coluna_id) REFERENCES dfd_colunas_catalogo(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS dfd_itens (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id        INTEGER NOT NULL,
      setor_id      INTEGER NOT NULL,
      numero_item   INTEGER NOT NULL,
      criado_por    INTEGER REFERENCES users(id),
      criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      excluido_em   DATETIME,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (setor_id) REFERENCES setores(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS dfd_itens_valores (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id   INTEGER NOT NULL,
      coluna_id INTEGER NOT NULL,
      valor     TEXT,
      UNIQUE (item_id, coluna_id),
      FOREIGN KEY (item_id) REFERENCES dfd_itens(id) ON DELETE CASCADE,
      FOREIGN KEY (coluna_id) REFERENCES dfd_colunas_catalogo(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS dfd_pedidos_edicao (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id         INTEGER NOT NULL,
      item_id        INTEGER,
      setor_id       INTEGER NOT NULL,
      solicitante_id INTEGER REFERENCES users(id),
      tipo           TEXT    NOT NULL,
      justificativa  TEXT,
      status         TEXT    NOT NULL DEFAULT 'pendente',
      respondido_por INTEGER REFERENCES users(id),
      resposta       TEXT,
      criado_em      DATETIME DEFAULT CURRENT_TIMESTAMP,
      respondido_em  DATETIME,
      consumido_em   DATETIME,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (item_id) REFERENCES dfd_itens(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dfd_itens_valores_item ON dfd_itens_valores(item_id);
    CREATE INDEX IF NOT EXISTS idx_dfd_pedidos_solicitante ON dfd_pedidos_edicao(solicitante_id);
    CREATE INDEX IF NOT EXISTS idx_dfd_itens_dfd_setor ON dfd_itens(dfd_id, setor_id);
  `);

  // ── PAC: consolidação e execução (após o DFD fechar) ──────────────────────────
  // numero_pac agora é um inteiro com 3 "momentos" de vida (ver middleware.js):
  // 1) nasce local por setor (mesmo valor de numero_item) já no lançamento;
  // 2) vira sequencial GLOBAL do DFD quando o DEPLA gera a consolidação;
  // 3) é reordenado de novo (excluindo cancelados) quando cada setor finaliza
  // sua consolidação. status_execucao acompanha o item ao longo do exercício,
  // independente do status (aberto/análise/fechado) do DFD em si — são dois
  // ciclos de vida sobrepostos (planejamento vs. execução).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN numero_pac TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN status_execucao TEXT NOT NULL DEFAULT 'Não Iniciado'`); } catch {}

  // id_pac: identidade estável adicional (UUID), nunca reaproveitada — na
  // prática `dfd_itens.id` (PK autoincrement) já cumpre esse papel em TODAS as
  // FKs do sistema (pac_solicitacoes.item_id, dfd_pedidos_edicao.item_id...),
  // então id_pac não substitui nenhuma FK — é só a identidade "de fora" que
  // nunca aparece como label na tela (ver ordem de execução do prompt, item 3).
  // codigo_pac: rótulo estável pro gestor (SIGLA-NNNN) — usa a MESMA sequência
  // de numero_item (sequencial por setor, nunca muda), só formatado; não
  // precisa de contador próprio. status_consolidacao/justificativa/cancelado_*
  // são o ciclo de vida da tela de Consolidação (independente de
  // status_execucao, que é o ciclo de vida da execução real do contrato).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN id_pac TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN codigo_pac TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN status_consolidacao TEXT NOT NULL DEFAULT 'nao_iniciado'`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN justificativa_cancelamento TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN cancelado_por INTEGER`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN cancelado_em DATETIME`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN observacao_consolidacao TEXT`); } catch {}
  // Classificação Tipo→Subitem→Natureza (pedido do Alex, 2026-09-08) que
  // decide a ordem final do numero_pac (ver reordenar-por-classificacao em
  // routes/pac.js) — DEPLA preenche em Consolidação, mesmo espírito de
  // observacao_consolidacao acima (nunca aparece pro setor em Lançamento).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN natureza_consolidacao TEXT`); } catch {}
  // Pedido do Alex, 2026-12-09: setor esquece de lançar algum item e o DFD já
  // saiu de "aberto" — o DEPLA lança a linha faltante direto na Consolidação
  // (ver POST /api/pac/dfds/:id/consolidacao/itens, routes/pac.js). Essa flag
  // só marca a origem da linha pra exibir o selo "DEPLA" em Consolidação e em
  // Lançamento — não afeta nenhuma regra de numeração/permissão por si só.
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN lancado_depla INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Mensageria "viva" dos pedidos de edição — pedido do Alex, 2026-09-08:
  // "acionou a gestão o menu flutuante já aparece [...] aprovando o gestor
  // do setor tem o indicador em número [...] ele lê e aí aquele número
  // some [...] se recusar [...] o gestor aceita ou não, pode recusar e
  // enviar o porquê [...] o DEPLA numa segunda chamada pode recusar e
  // travar". visualizado_pelo_solicitante_em: zera o indicador do lado do
  // setor quando ele abre o flyout e vê a resposta (aprovado/rejeitado) —
  // o indicador do lado do DEPLA já existe (pac-cnt-pedidos conta status=
  // 'pendente', v4.19.4). tentativa: 1 na criação, vira 2 se o setor
  // contestar uma rejeição — na 2ª rejeição (tentativa=2) bloqueado=1 e não
  // contesta mais.
  try { _db.exec(`ALTER TABLE dfd_pedidos_edicao ADD COLUMN visualizado_pelo_solicitante_em DATETIME`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_pedidos_edicao ADD COLUMN tentativa INTEGER NOT NULL DEFAULT 1`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_pedidos_edicao ADD COLUMN bloqueado INTEGER NOT NULL DEFAULT 0`); } catch {}
  // finalizado_em: gestor de setor sinaliza que terminou de lançar (botão
  // "Finalizar meu DFD" em pac-lancamento.js) — o status do DFD em si
  // continua global/manual (DEPLA), isto é só o registro por setor.
  try { _db.exec(`ALTER TABLE dfd_setores ADD COLUMN finalizado_em DATETIME`); } catch {}

  // Migração 1x dos itens que existiam antes desta versão (id_pac NULL é a
  // marca de "ainda não migrado" — idempotente, roda de novo sem efeito
  // depois da 1ª vez). numero_pac antigo (formato "AAAA-NNN" global) não faz
  // mais sentido no modelo novo (inteiro local-por-setor até a consolidação)
  // — reseta pro valor local (= numero_item), igual a um item recém-lançado
  // no Momento 1; uma nova consolidação recalcula o valor global de verdade.
  {
    const pendentes = _db.prepare(`
      SELECT di.id, di.numero_item, s.sigla, s.nome AS setor_nome
      FROM dfd_itens di JOIN setores s ON s.id = di.setor_id
      WHERE di.id_pac IS NULL
    `).all();
    if (pendentes.length) {
      const upd = _db.prepare(`UPDATE dfd_itens SET id_pac = ?, codigo_pac = ?, numero_pac = ? WHERE id = ?`);
      pendentes.forEach(item => {
        const sigla = String(item.sigla || item.setor_nome || 'SET')
          .normalize('NFD').replace(/[̀-ͯ]/g, '')
          .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'SET';
        const codigoPac = `${sigla}-${String(item.numero_item).padStart(4, '0')}`;
        upd.run(crypto.randomUUID(), codigoPac, String(item.numero_item), item.id);
      });
    }
  }

  // Índice único antigo não podia coexistir com o novo requisito de que um
  // item CANCELADO mantenha seu numero_pac antigo mesmo depois que os itens
  // ativos são renumerados por cima dele (ver renumerarPacFinal em pac.js) —
  // sem excluir cancelados do escopo do índice, essa colisão de propósito
  // violaria a unicidade. Recriado como parcial também por status_consolidacao.
  try { _db.exec(`DROP INDEX IF EXISTS idx_dfd_itens_numero_pac`); } catch {}
  // Defensivo: se o servidor já rodou uma vez com a definição intermediária
  // (só dfd_id+numero_pac, sem setor_id — quebrava o Momento 1, onde cada
  // setor recomeça sua sequência do zero), derruba pra recriar corrigido.
  try { _db.exec(`DROP INDEX IF EXISTS idx_dfd_itens_numero_pac_ativo`); } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS pac_consolidacoes (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id          INTEGER NOT NULL UNIQUE,
      consolidado_por INTEGER REFERENCES users(id),
      consolidado_em  DATETIME DEFAULT CURRENT_TIMESTAMP,
      total_itens     INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE
    );

    -- Orçamento anual do PAC (pedido do Alex, 2026-09-24) — cadastrado à
    -- parte em Gestão > Administração > Orçamentos, um DFD referencia UM
    -- orçamento (dfds.orcamento_id) e a comparação "usado x orçado" soma só
    -- os itens DAQUELE DFD (confirmado pelo Alex: "so dentro do DFD, seus
    -- setores e pacs" — não é cumulativo entre DFDs diferentes).
    CREATE TABLE IF NOT EXISTS orcamentos (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      nome       TEXT    NOT NULL UNIQUE,
      ativo      INTEGER NOT NULL DEFAULT 1,
      criado_por INTEGER REFERENCES users(id),
      criado_em  DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Uma linha por Natureza (mesma string usada em dfd_itens.natureza_consolidacao
    -- e na lista de parâmetro 'natureza' — comparação é sempre por nome, igual
    -- o resto do PAC já faz com natureza). Sem coluna 'ordem': segue a ordem
    -- da lista de parâmetro na hora de exibir.
    CREATE TABLE IF NOT EXISTS orcamento_naturezas (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      orcamento_id INTEGER NOT NULL,
      natureza     TEXT    NOT NULL,
      valor        REAL    NOT NULL DEFAULT 0,
      UNIQUE (orcamento_id, natureza),
      FOREIGN KEY (orcamento_id) REFERENCES orcamentos(id) ON DELETE CASCADE
    );

    -- Plano Anual de Contratações (documento final do PAC) — pedido do Alex,
    -- 2026-12-24: "aba abaixo de consolidação... enquanto o pac está em
    -- consolidação ele é visto somente como esboço, quando o pac é finalizado
    -- ele tem a opção de fechar plano". 1 linha por DFD (UNIQUE): guarda só o
    -- TEXTO narrativo digitado pelo DEPLA (Apresentação/Objetivo/Metodologia/
    -- Disposições Finais) — os números (tabelas de perspectiva orçamentária,
    -- detalhamento dos itens) NUNCA ficam aqui, são sempre calculados ao vivo
    -- a partir de dfd_itens (ver montarDadosPlanoAnual em routes/pac.js),
    -- porque só podem mudar editando o PAC mesmo ("somente podem ser alterado
    -- no pac o que muda matematica" — pedido literal do Alex). status
    -- 'esboco'→'fechado' é ação de uso único (POST .../plano-anual/fechar,
    -- só permitida com dfds.status='fechado'); ao fechar, congela tudo
    -- (textos + números + lista de itens) em snapshot_json, pra sobreviver
    -- mesmo se o DFD for reaberto depois (senha mestra) e os itens mudarem.
    CREATE TABLE IF NOT EXISTS pac_planos_anuais (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id                    INTEGER NOT NULL UNIQUE,
      texto_apresentacao        TEXT,
      texto_objetivo            TEXT,
      texto_metodologia         TEXT,
      texto_disposicoes_finais  TEXT,
      status                    TEXT NOT NULL DEFAULT 'esboco',
      snapshot_json             TEXT,
      fechado_por               INTEGER REFERENCES users(id),
      fechado_em                DATETIME,
      capa_imagem_path          TEXT,
      logo_imagem_path          TEXT,
      criado_em                 DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em             DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE
    );

    -- Tabela "Alinhamento aos Projetos Estratégicos" do Plano Anual — curadoria
    -- manual do DEPLA (destaque de algumas contratações), NÃO é um relatório
    -- automático. item_id amarra no item de verdade do PAC (Objeto/Tipo/Valor
    -- sempre lidos de lá ao vivo — de novo, números só mudam no PAC);
    -- perspectiva/alinhamento são só texto, exclusivos deste documento.
    CREATE TABLE IF NOT EXISTS pac_plano_alinhamentos (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id       INTEGER NOT NULL,
      item_id      INTEGER NOT NULL,
      perspectiva  TEXT,
      alinhamento  TEXT,
      ordem        INTEGER NOT NULL DEFAULT 0,
      criado_em    DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (item_id) REFERENCES dfd_itens(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pac_solicitacoes (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      dfd_id                INTEGER NOT NULL,
      item_id               INTEGER,
      numero_movimento      TEXT,
      data_requisicao       DATE,
      setor_requisitante_id INTEGER,
      natureza_orcamentaria TEXT,
      descricao_objeto      TEXT,
      valor_tu_mlp          REAL NOT NULL DEFAULT 0,
      valor_rdc             REAL NOT NULL DEFAULT 0,
      observacao            TEXT,
      criado_por            INTEGER REFERENCES users(id),
      criado_em             DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em         DATETIME DEFAULT CURRENT_TIMESTAMP,
      excluido              INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (dfd_id) REFERENCES dfds(id) ON DELETE CASCADE,
      FOREIGN KEY (item_id) REFERENCES dfd_itens(id) ON DELETE SET NULL,
      FOREIGN KEY (setor_requisitante_id) REFERENCES setores(id)
    );

    CREATE INDEX IF NOT EXISTS idx_pac_solicitacoes_dfd ON pac_solicitacoes(dfd_id);
    CREATE INDEX IF NOT EXISTS idx_pac_solicitacoes_item ON pac_solicitacoes(item_id);
    -- Único por SETOR (não por DFD inteiro) — no Momento 1, numero_pac é local
    -- por setor (DETIN item nº1 e DEFIN item nº1 coexistem de propósito no
    -- mesmo DFD, cada um começando sua própria sequência do zero). Só a partir
    -- do Momento 2 (gerar-consolidacao) ele passa a ser globalmente único no
    -- DFD inteiro — e nesse ponto a unicidade por (dfd_id, setor_id, numero_pac)
    -- continua válida automaticamente, porque unicidade global implica
    -- unicidade por setor. Parcial também nos outros dois sentidos: itens
    -- nunca numerados (NULL) não colidem entre si, e um item CANCELADO fica de
    -- fora de propósito, porque mantém congelado o numero_pac que tinha antes
    -- de cancelar (ver renumerarPacFinal em routes/pac.js) mesmo depois que os
    -- itens ativos são renumerados por cima — sem excluir cancelados do
    -- índice, essa sobreposição intencional violaria a unicidade.
    -- Bug #3 achado testando reimportação (2026-09-06): faltava excluir
    -- também EXCLUÍDO (soft-delete). A Fase 1 em modo "substituir" marca os
    -- itens antigos com excluido_em em vez de apagar de verdade, mas eles
    -- continuavam contando nesse índice — reimportar pro MESMO setor uma
    -- segunda vez sempre colidia com o próprio numero_pac que tinha acabado
    -- de "substituir", porque o item antigo (excluído) ainda segurava aquele
    -- número. Item excluído não deveria disputar unicidade com nada.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dfd_itens_numero_pac_ativo
      ON dfd_itens(dfd_id, setor_id, numero_pac)
      WHERE numero_pac IS NOT NULL AND status_consolidacao != 'cancelado' AND excluido_em IS NULL;
  `);

  // Nº SEI — só esse era realmente novo. numero_movimento já existia rotulado
  // "Nº Movimento (TOTVS)" na tela de Solicitações, então TOTVS é reaproveitado
  // (só o rótulo virou "Nº TOTVS"), sem coluna duplicada.
  try { _db.exec(`ALTER TABLE pac_solicitacoes ADD COLUMN numero_sei TEXT`); } catch {}

  // Prazo de entrega do DFD inteiro (não confundir com data_vencimento do
  // CONTRATO, que é por item — este é um campo próprio de `dfds`). Pedido do
  // Alex, 2026-09-07: obrigatório pra DFD NOVO (checado em POST /api/pac/dfds),
  // mas a coluna nasce sem default/NOT NULL de propósito — DFDs já existentes
  // (criados antes desta versão) ficam com NULL, sem migração retroativa
  // forçada (ninguém tem como adivinhar a data deles).
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN data_entrega TEXT`); } catch {}
  // Reordenar por classificação só pode acontecer 1 vez (pedido do Alex,
  // 2026-09-15: "DFD uma vez reordenado, não pode ter mais esta opção") —
  // ver POST /api/pac/dfds/:id/reordenar-por-classificacao.
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN reordenado_em DATETIME`); } catch {}
  // Setor "padrão" do usuário (quem atua em mais de 1 setor tem um principal)
  // — usado só pra saudação/indicador de prazo em Lançamento, nunca restringe
  // a quais setores ele tem acesso (isso continua sendo setor_usuarios).
  try { _db.exec(`ALTER TABLE users ADD COLUMN setor_default_id INTEGER REFERENCES setores(id)`); } catch {}
  // DFD cancelado (nível do documento inteiro, não item) — pedido do Alex,
  // 2026-09-15: Consolidação ganha uma guia "DFDs cancelados" separada de
  // "DFDs consolidados"; mesmas 3 colunas de auditoria que dfd_itens já usa
  // pra cancelamento de item (justificativa/quem/quando).
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN justificativa_cancelamento TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN cancelado_por INTEGER REFERENCES users(id)`); } catch {}
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN cancelado_em DATETIME`); } catch {}
  // Data de encerramento do DFD (pedido do Alex, 2026-09-22) — data MÁXIMA
  // pro DEPLA fechar o DFD, diferente de data_entrega (prazo do SETOR pra
  // lançar). Obrigatória pra DFD NOVO (POST /api/pac/dfds), sem
  // retroatividade pros já existentes (mesmo espírito de data_entrega).
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN data_encerramento TEXT`); } catch {}
  // Unidade física (filial) do item — campo estrutural fixo, igual setor_id,
  // não é coluna configurável do catálogo. Sem retroatividade: itens já
  // existentes ficam com NULL; itens novos default pra "Contagem" (ver
  // POST /api/pac/dfds/:id/itens).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN unidade_id INTEGER REFERENCES unidades(id)`); } catch {}
  // Aprovação de item lançado por sub-gestor (usuário restrito a 1+
  // unidades via unidade_usuarios) — NULL = item de gestor sem restrição,
  // fluxo de sempre, sem gate nenhum. 'pendente'|'aprovado'|'rejeitado'
  // pros itens de sub-gestor (ver POST/PATCH .../itens em routes/pac.js).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN aprovacao_subgestor TEXT`); } catch {}
  // Orçamento atribuído ao DFD (pedido do Alex, 2026-09-24) — obrigatório
  // pra INICIAR CONSOLIDAÇÃO (ver POST /gerar-consolidacao em routes/pac.js),
  // não pra criar o DFD; sem retroatividade, DFD já consolidado antes desta
  // versão fica com NULL e não é afetado.
  try { _db.exec(`ALTER TABLE dfds ADD COLUMN orcamento_id INTEGER REFERENCES orcamentos(id)`); } catch {}
  // Gestor único por setor (pedido do Alex, 2026-10-20 — caso do Deuni: o
  // mecanismo de sub-gestor já existia, mas "quem aprova" era "qualquer um
  // do setor"; isso aperta pra uma pessoa só). NULL = comportamento de
  // sempre; definido, só essa pessoa aprova/rejeita pendência de sub-gestor
  // daquele setor (ver PATCH /api/pac/itens/:id/aprovacao em routes/pac.js).
  try { _db.exec(`ALTER TABLE setores ADD COLUMN gestor_user_id INTEGER REFERENCES users(id)`); } catch {}
  // Exceção ao mínimo de caracteres da Especificação do Objeto (pedido do
  // Odiston via PDF, 2026-10-20: "alguns itens não necessitam de 50
  // caracteres") — default 0 (regra de sempre vale); marcado, só exige que o
  // campo não fique vazio (ver validarCamposObrigatorios em routes/pac.js).
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN especificacao_sem_minimo INTEGER NOT NULL DEFAULT 0`); } catch {}

  // Hierarquia de 2 aprovações (pedido do Alex, 2026-10-21): cada sub-gestor
  // pode ter um "setor de origem" (seu gestor direto) — NULL mantém o
  // comportamento de sempre (1 aprovação só, pelo gestor do setor de
  // destino). Com origem definida, lançar pro PRÓPRIO setor de origem
  // continua 1 aprovação só; lançar pra um setor DIFERENTE passa primeiro
  // pelo gestor da origem, só depois pelo gestor do destino (ver
  // POST/PATCH .../itens em routes/pac.js).
  try { _db.exec(`ALTER TABLE users ADD COLUMN setor_origem_id INTEGER REFERENCES setores(id)`); } catch {}
  // Snapshot do setor_origem_id do criador NO MOMENTO do lançamento (não lido
  // ao vivo depois — se o admin trocar a origem de alguém, itens já criados
  // mantêm a trilha original) + rastreabilidade de quem aprovou cada etapa.
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN setor_origem_id INTEGER REFERENCES setores(id)`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN aprovacao_origem_por INTEGER REFERENCES users(id)`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN aprovacao_origem_em DATETIME`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN aprovado_por INTEGER REFERENCES users(id)`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN aprovado_em DATETIME`); } catch {}
  try { _db.exec(`ALTER TABLE dfd_itens ADD COLUMN rejeitado_por INTEGER REFERENCES users(id)`); } catch {}
  // Capa/logo personalizados do Plano Anual (pedido do Alex, 2026-12-26) —
  // null = usa a foto/logo padrão extraída do documento de referência
  // (assets/plano-anual/). Caminho do arquivo em disco (uploads/plano-anual/),
  // nunca o conteúdo da imagem em si.
  try { _db.exec(`ALTER TABLE pac_planos_anuais ADD COLUMN capa_imagem_path TEXT`); } catch {}
  try { _db.exec(`ALTER TABLE pac_planos_anuais ADD COLUMN logo_imagem_path TEXT`); } catch {}

  // Seed dos setores participantes do PAC (nomes exatamente como fornecidos)
  [
    'Depop', 'Dereh', 'Detin', 'Depla', 'Depad', 'Audin', 'Defin', 'Deuni',
    'Detec', 'Dejur', 'Secom', 'Ouvidoria', 'Conger', 'Deinfra', 'Gabin',
    'Dirfin', 'Dirtec', 'Presi', 'Gerência Uberlândia', 'Gerência Caratinga',
    'Gerência Gov. Valadares', 'Gerência Barbacena', 'Gerência Juiz de Fora',
  ].forEach((nome, i) => {
    try { _db.prepare(`INSERT INTO setores (nome, ordem) VALUES (?, ?)`).run(nome, i + 1); } catch {}
  });

  // Seed das unidades físicas da CeasaMinas — pedido do Alex, 2026-09-22.
  // "Contagem" primeiro (é o default de unidade no lançamento de item).
  [
    ['CeasaMinas - Unidade Contagem', '3118601', '32145-900', 'MG'],
    ['CeasaMinas - Unidade Uberlândia', '3170206', '38408-369', 'MG'],
    ['CeasaMinas - Unidade Juiz de Fora', '3136702', '36088-000', 'MG'],
    ['CeasaMinas - Unidade Barbacena', '3105608', '36204-666', 'MG'],
    ['CeasaMinas - Unidade Caratinga', '3113404', '35300-359', 'MG'],
  ].forEach(([nome, ibge, cep, estado], i) => {
    try {
      _db.prepare(`INSERT INTO unidades (nome, codigo_ibge, cep, estado, ordem) VALUES (?, ?, ?, ?, ?)`)
        .run(nome, ibge, cep, estado, i + 1);
    } catch {}
  });

  // Seed das listas de parâmetro usadas como dropdown nas colunas do DFD
  {
    const seedLista = (lista, valores) => {
      valores.forEach((valor, i) => {
        try { _db.prepare(`INSERT INTO dfd_parametros_lista (lista, valor, ordem) VALUES (?, ?, ?)`).run(lista, valor, i + 1); } catch {}
      });
    };
    seedLista('tipo', ['Material', 'Serviço', 'Imobilizado']);
    seedLista('subitem', ['Permanente', 'Consumo', 'Continuado', 'Não Continuado', 'Obras']);
    seedLista('prioridade', ['Alta', 'Média', 'Baixa']);
    seedLista('fonte_pagadora', ['TU', 'RDC', 'MLP']);
    seedLista('unidade_medida', ['Unidade', 'Mês', 'Anual', 'M²', 'Litros', 'KG', 'Serviço']);
    // "Não informado" — pra dado histórico importado de planilha cuja célula
    // de contrato veio em branco (não é "ainda não respondido" ao vivo, que
    // já é o estado "Pendente" por ausência de valor — é "nunca foi
    // capturado nesta migração"). Ver routes/pac-importacao.js.
    seedLista('sim_nao', ['Sim', 'Não', 'Não informado']);
    // Pedido do Alex, 2026-09-15: "Dependência?" vira "Tipo de Contratação"
    // com opções fechadas (não reaproveita 'sim_nao' — são listas
    // independentes, mudar uma não pode mudar a outra).
    seedLista('tipo_contratacao', ['Aditivo', 'Nova Contratação']);
    // Natureza de despesa — pedido do Alex, 2026-09-08: árvore de
    // classificação (Tipo → Subitem → Natureza) que decide, no fim, a ORDEM
    // do numero_pac quando o DFD inteiro finaliza (ver reordenarPorClassificacao
    // em routes/pac.js). Ordem aqui É a ordem de prioridade da reordenação —
    // não é alfabética, é a ordem literal que o Alex listou (Imobilizado →
    // Material → Serviço, e dentro de cada um, a ordem das regras dele).
    seedLista('natureza', [
      'Investimento - Informática', 'Investimento - Móveis, Máq. e Equip.', 'Investimento - Infraestrutura',
      'Bens do Ativo Permanente',
      'Expediente', 'Combustíveis e Lubrificantes', 'Limpeza / Material', 'Suprimentos de Tecnologia e Informática', 'Segurança EPI', 'Uniformes', 'Utensílios de Copa e Cozinha',
      'Tecnologia, Informática e Sistemas', 'Serviços de Limpeza', 'Guarda e Vigilância', 'Serviços Técnicos Profissionais', 'Instrução e Treinamento', 'Telefone', 'Locação de Veículos',
      // Restante das contas do orçamento anual (pedido do Alex, 2026-09-24:
      // "verifique se temos todas as naturezas as que não tiver crie") — 53
      // contas do PDF do orçamento que ainda não tinham natureza equivalente
      // cadastrada. Nomes normalizados pra Title Case (o PDF vinha
      // inconsistente entre maiúscula/minúscula); onde o PDF tinha uma
      // variante "Material"/"Serviço" de uma conta que já existia com nome
      // mais curto (ex.: "Bens do Ativo Permanente" x "...Material"), mantive
      // as DUAS como naturezas distintas — são sub-contas diferentes no plano
      // de contas real, não duplicata.
      'Água e Esgoto', 'Aluguel de Equipamentos', 'Aluguel de Equipamentos de Informática',
      'Associações de Classe', 'Auditoria', 'Auxilio Estágio', 'Auxilio Funeral',
      'Bens do Ativo Permanente Material', 'Consumo Diversos Material', 'Convênios',
      'Cópias, Autenticações e Revelações', 'Despesa com Expediente', 'Despesa com Limpeza Material',
      'Despesa de Condução Urbanas', 'Despesa Legais e Judiciais', 'Despesa Serviços de Limpeza - Serviços',
      'Despesas com Lanche da Diretoria', 'Despesas com Serviços de Malotes e Correios',
      'Despesas com Uniformes', 'Encadernações de Livros', 'Energia Elétrica e Gás',
      'Estacionamento e Pedágio', 'Estudos e Projetos', 'Gás de Cozinha',
      'Hospedagem e Estadia', 'Impostos e Taxas Diversos', 'Lanches e Refeições a Empregados',
      'Lanches e Refeições de Terceiros', 'Livros, Revistas e Jornais Serviço',
      'Manut. Cons. Arruamentos Serviço', 'Manut. Cons. de Instalações - Material',
      'Manut. Cons. Dependências - Material', 'Manut. Cons. Dependências - Serviço',
      'Manut. Cons. Instalações - Serviço', 'Manut. Cons. Máquinas e Equip.– Material',
      'Manut. Cons. Máquinas e Equip.– Serviço', 'Manut. Cons. Veículos - Serviços',
      'Manut. Conserv. Ap.Telecomunicação – Serviço', 'Manut. Conserv. Móveis e Utensílios - Material',
      'Passagens Aéreas e Rodoviárias', 'Patrocínio - Material', 'Patrocínio - Serviço',
      'Postais, Telegráficos e Correios', 'Promoções e Eventos - Material',
      'Promoções e Eventos - Serviços', 'Publicidade Institucional', 'Publicidade Legal - Serviços',
      'Segurança - EPI', 'Seguro Adm / Viagens / Funcionários', 'Seguro de Imóveis',
      'Serviços Gerais', 'Transporte de Funcionários', 'Vale Alimentação + Vale Refeição',
    ]);
  }

  // Catálogo das listas em si (ver dfd_parametros_categorias acima) — mesmos
  // 8 slugs/labels que antes viviam hardcoded em LISTAS_PARAMETRO, em
  // pac-gestao.js (migrado pra cá pra poder ter o próprio `ativo`).
  [
    ['tipo', 'Tipo'],
    ['subitem', 'Subitem (histórico — Objeto virou digitável)'],
    ['prioridade', 'Prioridade'],
    ['fonte_pagadora', 'Fonte Pagadora'],
    ['unidade_medida', 'Unidade'],
    ['sim_nao', 'Sim/Não'],
    ['tipo_contratacao', 'Tipo de Contratação'],
    // Faltava aqui — a lista 'natureza' já existia com ~70 valores seedados
    // (ver seedLista('natureza', [...]) acima) e é usada ao vivo em todo
    // lugar (classificação Tipo→Subitem→Natureza, orçamento, e também o
    // campo "Natureza Orçamentária" de Solicitações, que lê esta MESMA
    // lista — ver fetch em popularSelectDfdsExecucao, pac-gestao.js), mas
    // sem categoria cadastrada ela nunca aparecia no seletor de Parâmetros.
    // Rótulo é "Natureza Orçamentária" (não só "Natureza") por pedido
    // explícito do Alex, 2026-12-04 — é como ele já chama essa lista, não
    // um nome novo meu.
    ['natureza', 'Natureza Orçamentária'],
  ].forEach(([slug, label], i) => {
    try { _db.prepare(`INSERT INTO dfd_parametros_categorias (slug, label, ordem) VALUES (?, ?, ?)`).run(slug, label, i + 1); } catch {}
  });
  // Corrige o rótulo de quem já tinha a linha 'natureza' inserida com o
  // nome antigo ("Natureza", sem "Orçamentária") — a linha acima só faz
  // INSERT (ignorado se o slug já existe), não atualiza label de quem já
  // rodou a versão anterior.
  try { _db.exec(`UPDATE dfd_parametros_categorias SET label = 'Natureza Orçamentária' WHERE slug = 'natureza'`); } catch {}
  // 'natureza_orcamentaria' era uma 2ª lista/categoria à parte, nunca
  // seedada (sempre vazia) — removida, pra não ter 2 entradas quase
  // idênticas (ver histórico em project_secop_pac_dfd.md, v4.70.1).
  try { _db.exec(`DELETE FROM dfd_parametros_categorias WHERE slug = 'natureza_orcamentaria'`); } catch {}

  // Orçamento de teste (pedido do Alex, 2026-09-24: "crie o orcamento 2026 -
  // teste para ja termos base a testar") — valores do PDF real do orçamento
  // anual, 1 linha por natureza. Onde a conta do PDF já correspondia a uma
  // natureza mais curta já existente (ex.: "Combustíveis e Lubrificantes"),
  // usa o nome CANÔNICO já cadastrado, não a grafia do PDF, pra bater
  // exatamente com o que os itens do PAC vão gravar em natureza_consolidacao.
  {
    const orc = (() => {
      try {
        return _db.prepare(`INSERT INTO orcamentos (nome) VALUES (?)`).run('Orçamento 2026 - teste').lastInsertRowid;
      } catch {
        return _db.prepare(`SELECT id FROM orcamentos WHERE nome = ?`).get('Orçamento 2026 - teste')?.id;
      }
    })();
    if (orc) {
      const linhas = [
        ['Água e Esgoto', 332067.00], ['Aluguel de Equipamentos', 185000.00],
        ['Aluguel de Equipamentos de Informática', 768703.00], ['Associações de Classe', 166034.00],
        ['Auditoria', 310800.00], ['Auxilio Estágio', 426209.00], ['Auxilio Funeral', 60000.00],
        ['Bens do Ativo Permanente Material', 144929.00], ['Combustíveis e Lubrificantes', 132827.00],
        ['Consumo Diversos Material', 37446.00], ['Convênios', 0],
        ['Cópias, Autenticações e Revelações', 5535.00], ['Despesa com Expediente', 386656.00],
        ['Despesa com Limpeza Material', 16604.00], ['Despesa de Condução Urbanas', 41440.00],
        ['Despesa Legais e Judiciais', 387411.00], ['Despesa Serviços de Limpeza - Serviços', 922200.00],
        ['Despesas com Lanche da Diretoria', 16604.00], ['Despesas com Serviços de Malotes e Correios', 22138.00],
        ['Despesas com Uniformes', 50000.00], ['Encadernações de Livros', 5535.00],
        ['Energia Elétrica e Gás', 1106888.00], ['Estacionamento e Pedágio', 10360.00],
        ['Estudos e Projetos', 1000000.00], ['Gás de Cozinha', 5535.00],
        ['Guarda e Vigilância', 3800000.00], ['Hospedagem e Estadia', 1500.00],
        ['Impostos e Taxas Diversos', 55344.00], ['Instrução e Treinamento', 240000.00],
        ['Investimento - Informática', 5000000.00], ['Investimento - Infraestrutura', 100000000.00],
        ['Investimento - Móveis, Máq. e Equip.', 5000000.00], ['Lanches e Refeições a Empregados', 0],
        ['Lanches e Refeições de Terceiros', 11069.00], ['Livros, Revistas e Jornais Serviço', 5535.00],
        ['Locação de Veículos', 420000.00], ['Manut. Cons. Arruamentos Serviço', 150000.00],
        ['Manut. Cons. de Instalações - Material', 55344.00], ['Manut. Cons. Dependências - Material', 31080.00],
        ['Manut. Cons. Dependências - Serviço', 1500000.00], ['Manut. Cons. Instalações - Serviço', 500000.00],
        ['Manut. Cons. Máquinas e Equip.– Material', 25900.00], ['Manut. Cons. Máquinas e Equip.– Serviço', 100000.00],
        ['Manut. Cons. Veículos - Serviços', 20720.00], ['Manut. Conserv. Ap.Telecomunicação – Serviço', 5535.00],
        ['Manut. Conserv. Móveis e Utensílios - Material', 0], ['Passagens Aéreas e Rodoviárias', 387411.00],
        ['Patrocínio - Material', 47000.00], ['Patrocínio - Serviço', 100000.00],
        ['Postais, Telegráficos e Correios', 11069.00], ['Promoções e Eventos - Material', 51800.00],
        ['Promoções e Eventos - Serviços', 290080.00], ['Publicidade Institucional', 250000.00],
        ['Publicidade Legal - Serviços', 267029.00], ['Segurança - EPI', 13706.00],
        ['Seguro Adm / Viagens / Funcionários', 192261.00], ['Seguro de Imóveis', 885511.00],
        ['Serviços Gerais', 155400.00], ['Serviços Técnicos Profissionais', 8105000.00],
        ['Suprimentos de Tecnologia e Informática', 45470.00], ['Tecnologia, Informática e Sistemas', 800000.00],
        ['Telefone', 99620.00], ['Transporte de Funcionários', 798702.00],
        ['Utensílios de Copa e Cozinha', 22138.00], ['Vale Alimentação + Vale Refeição', 2346210.00],
      ];
      linhas.forEach(([natureza, valor]) => {
        try { _db.prepare(`INSERT INTO orcamento_naturezas (orcamento_id, natureza, valor) VALUES (?, ?, ?)`).run(orc, natureza, valor); } catch {}
      });
    }
  }

  // Seed do catálogo fixo de colunas do DFD (17 colunas, 3 grupos visuais).
  // "numero_item" é tipo_input 'auto' — não gera linha em dfd_itens_valores,
  // o frontend lê direto de dfd_itens.numero_item (é sempre a 1ª coluna, sticky).
  {
    const seedColuna = (slug, label, grupo, tipo_input, lista, obrigatoria, ordem_padrao) => {
      try {
        _db.prepare(`
          INSERT INTO dfd_colunas_catalogo (slug, label, grupo, tipo_input, lista, obrigatoria, ordem_padrao)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(slug, label, grupo, tipo_input, lista || null, obrigatoria ? 1 : 0, ordem_padrao);
      } catch {}
    };
    seedColuna('numero_item',      'Nº',                       'A', 'auto',     null,             0, 1);
    seedColuna('tipo',             'Tipo',                     'A', 'select',   'tipo',           0, 2);
    seedColuna('subitem',          'Objeto',                   'A', 'texto',    null,             1, 3);
    seedColuna('encaminhar_para',  'Encaminhar para',          'A', 'texto',    null,             0, 4);
    seedColuna('descricao_objeto', 'Especificação do Objeto',  'A', 'textarea', null,             1, 5);
    seedColuna('unidade_medida',   'Unidade',                  'A', 'select',   'unidade_medida', 0, 6);
    seedColuna('quantidade',       'Qtd',                      'A', 'numero',   null,             0, 7);
    seedColuna('valor_estimado',   'Valor Est. Anual (R$)',    'A', 'moeda',    null,             0, 8);
    seedColuna('justificativa',    'Justificativa',            'A', 'textarea', null,             0, 9);
    seedColuna('prioridade',       'Prioridade',                'A', 'select',   'prioridade',     0, 10);
    seedColuna('data_desejada',    'Data Desejada',            'A', 'data',     null,             0, 11);
    seedColuna('dependencia',      'Tipo de Contratação',      'A', 'select',   'tipo_contratacao', 0, 12);
    seedColuna('fonte_pagadora',   'Fonte Pagadora',           'A', 'select',   'fonte_pagadora', 0, 13);
    seedColuna('possui_contrato',  'Possui Contrato?',         'B', 'select',   'sim_nao',        0, 14);
    seedColuna('numero_contrato',  'Nº Contrato',              'C', 'texto',    null,             0, 15);
    seedColuna('razao_social',     'Razão Social',             'C', 'texto',    null,             0, 16);
    seedColuna('data_vencimento',  'Vencimento',                'C', 'data',     null,             0, 17);
    // Grupo C (mesmo tratamento de "Possui Contrato?": some do popup quando
    // "Não" está selecionado, ganha sentinela "Não informado" em vez de NULL
    // pra dado histórico em branco — ver SLUGS_CONTRATO_SENTINELA em
    // routes/pac-importacao.js e valoresContratoDoForm() em pac-lancamento.js,
    // que já trata QUALQUER coluna do grupo C genericamente, sem código novo).
    seedColuna('contrato_renovado', 'O contrato será renovado?', 'C', 'select', 'sim_nao',        0, 18);
  }

  // Migração pra quem já tinha o catálogo seedado antes desta versão — o
  // seedColuna() acima só faz INSERT (silenciosamente ignorado se a linha já
  // existe), então bases já em uso continuam com o label/tipo antigo sem
  // isto. Idempotente e sem risco de sobrescrever customização: diferente de
  // email_templates, este catálogo nunca tem edição manual pelo admin (só
  // toggle ativo/ordem por DFD, em dfd_colunas_ativas) — sempre seguro
  // reafirmar o valor-alvo. Pedido do Alex, 2026-09-15.
  _db.exec(`UPDATE dfd_colunas_catalogo SET label = 'Objeto', tipo_input = 'texto', lista = NULL, obrigatoria = 1 WHERE slug = 'subitem'`);
  _db.exec(`UPDATE dfd_colunas_catalogo SET label = 'Especificação do Objeto' WHERE slug = 'descricao_objeto'`);
  _db.exec(`UPDATE dfd_colunas_catalogo SET label = 'Tipo de Contratação', lista = 'tipo_contratacao' WHERE slug = 'dependencia'`);
  // Natureza (pedido do Alex, 2026-09-08) NÃO é coluna do catálogo genérico —
  // 1ª tentativa botou como grupo 'A' igual Tipo/Subitem, e ela apareceu
  // junto das colunas "oficiais" que o setor edita em Lançamento (errado,
  // corrigido no mesmo dia). É classificação do DEPLA, só existe em
  // Consolidação, igual observacao_consolidacao/status_consolidacao abaixo
  // — coluna direta em dfd_itens, nunca configurável por DFD, sem "Colunas
  // ativas". A LISTA de valores (dfd_parametros_lista, lista='natureza',
  // seedLista acima) continua existindo — isso sim o DEPLA gerencia, em
  // Parâmetros, igual Tipo/Subitem/Prioridade — só o armazenamento no item
  // que não passa pelo mecanismo de dfd_colunas_catalogo/dfd_itens_valores.
  // Limpa o que a 1ª tentativa (mesmo dia) já tinha gravado nesse mecanismo.
  try {
    _db.exec(`DELETE FROM dfd_itens_valores WHERE coluna_id = (SELECT id FROM dfd_colunas_catalogo WHERE slug = 'natureza')`);
    _db.exec(`DELETE FROM dfd_colunas_ativas WHERE coluna_id = (SELECT id FROM dfd_colunas_catalogo WHERE slug = 'natureza')`);
    _db.exec(`DELETE FROM dfd_colunas_catalogo WHERE slug = 'natureza'`);
  } catch {}

  // Backfill (2026-09-06): dado já importado ANTES do auto-cadastro existir
  // (routes/pac-importacao.js, v4.17.3) ficou com Subitem gravado como texto
  // livre, sem virar opção em Parâmetros — achado com a planilha real do
  // Depad (categorias próprias: "Material de Copa", "Combustivel"...). Sem
  // isso, o dropdown de edição manual em Lançamento não oferece essas
  // categorias reais, só aceita quem já sabe digitar exatamente igual. Só
  // ADICIONA (nunca remove/altera), então rodar de novo a cada boot é
  // inofensivo — mesmo espírito das outras migrações idempotentes daqui.
  try {
    const colSubitem = _db.prepare(`SELECT id FROM dfd_colunas_catalogo WHERE slug = 'subitem'`).get();
    if (colSubitem) {
      const cadastrados = new Set(_db.prepare(`SELECT valor FROM dfd_parametros_lista WHERE lista = 'subitem'`).all().map(r => r.valor));
      const usados = _db.prepare(`
        SELECT DISTINCT valor FROM dfd_itens_valores WHERE coluna_id = ? AND valor IS NOT NULL AND valor != ''
      `).all(colSubitem.id);
      let ordem = _db.prepare(`SELECT COALESCE(MAX(ordem), 0) AS o FROM dfd_parametros_lista WHERE lista = 'subitem'`).get().o;
      const insNovo = _db.prepare(`INSERT INTO dfd_parametros_lista (lista, valor, ordem) VALUES ('subitem', ?, ?)`);
      usados.forEach(({ valor }) => {
        if (!cadastrados.has(valor)) { ordem++; try { insNovo.run(valor, ordem); } catch {} }
      });
    }
  } catch {}

  // Um DFD novo herda automaticamente toda coluna ativa=1 do catálogo (ver
  // POST /dfds em routes/pac.js), mas um DFD que já existia ANTES desta
  // coluna ser criada não ganha ela sozinho — precisa de backfill explícito
  // em dfd_colunas_ativas, senão "O contrato será renovado?" nunca aparece
  // nos DFDs que o Alex já estava testando.
  try {
    const col = _db.prepare(`SELECT id FROM dfd_colunas_catalogo WHERE slug = 'contrato_renovado'`).get();
    if (col) {
      const semColuna = _db.prepare(`
        SELECT d.id FROM dfds d
        WHERE NOT EXISTS (SELECT 1 FROM dfd_colunas_ativas dca WHERE dca.dfd_id = d.id AND dca.coluna_id = ?)
      `).all(col.id);
      const insBackfill = _db.prepare(`INSERT INTO dfd_colunas_ativas (dfd_id, coluna_id, ordem) VALUES (?, ?, 18)`);
      semColuna.forEach(d => insBackfill.run(d.id, col.id));
    }
  } catch {}

  // "Encaminhar para" — coluna do catálogo original cujo propósito de negócio
  // ninguém aqui sabe explicar mais (2026-09-06, pedido do Alex). Desativada
  // no catálogo (não entra em DFD novo, some do seletor de colunas do DEPLA)
  // E removida dos DFDs que já tinham ela ativada — sem isso continuaria
  // aparecendo nos DFDs existentes, porque a leitura das colunas ativas de um
  // DFD (routes/pac.js) junta com o catálogo sem filtrar por `ativa`. Dado já
  // digitado em dfd_itens_valores fica órfão (não apagado), sem efeito
  // colateral: só não some de exibição em lugar nenhum enquanto a coluna
  // permanecer desativada.
  try {
    _db.exec(`UPDATE dfd_colunas_catalogo SET ativa = 0 WHERE slug = 'encaminhar_para'`);
    _db.exec(`
      DELETE FROM dfd_colunas_ativas WHERE coluna_id IN
      (SELECT id FROM dfd_colunas_catalogo WHERE slug = 'encaminhar_para')
    `);
  } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS logs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id   INTEGER,
      username  TEXT,
      tipo      TEXT NOT NULL,
      acao      TEXT NOT NULL,
      descricao TEXT,
      ip        TEXT,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Motor de notificação por e-mail (transversal, ver mailer.js) ────────────
  // Primeira aplicação são os eventos do PAC (routes/pac.js), mas o schema não
  // referencia PAC em lugar nenhum — genérico o bastante pra SECOP/SECAD
  // usarem sem migração nova no futuro (pedido explícito do Alex).
  _db.exec(`
    -- Config SMTP da plataforma — 1 único registro ativo por vez (o servidor
    -- sempre lê "o mais recente"; não há suporte a múltiplos remetentes).
    CREATE TABLE IF NOT EXISTS email_config (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      host            TEXT,
      port            INTEGER,
      secure          INTEGER NOT NULL DEFAULT 0,
      usuario         TEXT,
      senha_enc       TEXT,
      remetente_email TEXT,
      remetente_nome  TEXT,
      ativo           INTEGER NOT NULL DEFAULT 0,
      tls_legado      INTEGER NOT NULL DEFAULT 0,
      testado_em      DATETIME,
      criado_em       DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em   DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Templates editáveis pelo admin (nascem via seed abaixo, mas o texto em
    -- si — assunto/corpo — pode ser reescrito na tela sem deploy novo).
    CREATE TABLE IF NOT EXISTS email_templates (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      slug                   TEXT    NOT NULL UNIQUE,
      nome                   TEXT    NOT NULL,
      assunto                TEXT    NOT NULL,
      corpo_html             TEXT    NOT NULL,
      corpo_texto            TEXT,
      variaveis_disponiveis  TEXT,
      ativo                  INTEGER NOT NULL DEFAULT 1,
      criado_em              DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em          DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Endereços que sempre recebem um template, além de quem o evento já
    -- resolve em runtime (ex.: cópia pro RH em todo e-mail de um tipo).
    CREATE TABLE IF NOT EXISTS email_destinatarios_fixos (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      template_slug TEXT    NOT NULL,
      email         TEXT    NOT NULL,
      nome          TEXT,
      ativo         INTEGER NOT NULL DEFAULT 1,
      criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Fila processada pelo motor (mailer.js, a cada 60s). chave_dedup não
    -- veio do desenho original — é um campo técnico novo, opcional: quem
    -- chama enfileirar() pode passar uma chave (ex.: "dfd:12:setor:3") pra
    -- evitar duplicar o MESMO aviso no mesmo dia (usado pelo job de lembrete
    -- de prazo, que roda 1x/dia e não pode reenviar se rodar 2x sem querer).
    CREATE TABLE IF NOT EXISTS email_fila (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      template_slug         TEXT    NOT NULL,
      assunto_resolvido     TEXT    NOT NULL,
      corpo_html_resolvido  TEXT    NOT NULL,
      corpo_texto_resolvido TEXT,
      destinatarios         TEXT    NOT NULL,
      status                TEXT    NOT NULL DEFAULT 'pendente',
      tentativas            INTEGER NOT NULL DEFAULT 0,
      max_tentativas        INTEGER NOT NULL DEFAULT 3,
      erro_msg              TEXT,
      agendado_para         DATETIME,
      chave_dedup           TEXT,
      criado_em             DATETIME DEFAULT CURRENT_TIMESTAMP,
      processado_em         DATETIME
    );

    -- Histórico permanente — nunca apagado automaticamente (nem pela Lixeira
    -- do SECOP, que é de outra tabela; este é o "extrato" de e-mail em si).
    CREATE TABLE IF NOT EXISTS email_log (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      fila_id         INTEGER,
      template_slug   TEXT,
      assunto         TEXT,
      destinatarios   TEXT,
      status_final    TEXT NOT NULL,
      erro_msg        TEXT,
      tentativas_total INTEGER NOT NULL DEFAULT 0,
      enviado_em      DATETIME,
      criado_em       DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (fila_id) REFERENCES email_fila(id) ON DELETE SET NULL
    );

    -- Alertas pro master/admin_sistema (fila travada, motor sem SMTP válido
    -- etc.) — aparece como badge no admin + banner no 1º login (ver auth.js).
    CREATE TABLE IF NOT EXISTS email_alertas (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      tipo         TEXT    NOT NULL,
      mensagem     TEXT    NOT NULL,
      resolvido    INTEGER NOT NULL DEFAULT 0,
      resolvido_em DATETIME,
      criado_em    DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_email_fila_status ON email_fila(status, agendado_para);
    CREATE INDEX IF NOT EXISTS idx_email_destinatarios_slug ON email_destinatarios_fixos(template_slug);
    CREATE INDEX IF NOT EXISTS idx_email_log_criado ON email_log(criado_em);
    CREATE INDEX IF NOT EXISTS idx_email_alertas_resolvido ON email_alertas(resolvido);
  `);
  // Migração pra quem já tinha email_config sem essa coluna (CREATE TABLE IF
  // NOT EXISTS não adiciona coluna nova numa tabela que já existe). "Servidor
  // legado" = relaxa TLS mínimo/cifras/verificação de certificado — achado
  // real, 2026-09-10: smtp.ceasaminas.com.br só fala TLSv1 com cifra fraca e
  // certificado vencido desde 2019, e o OpenSSL moderno do Node recusa isso
  // por padrão (o Outlook só funciona porque o Windows é mais permissivo).
  // Opção explícita, desligada por padrão, com aviso na tela — decisão do
  // Alex de aceitar o risco temporariamente até o TI corrigir o servidor.
  try { _db.exec(`ALTER TABLE email_config ADD COLUMN tls_legado INTEGER NOT NULL DEFAULT 0`); } catch {}

  // Janelas do job de lembrete de prazo (dias antes do vencimento do DFD) —
  // mesma tabela `config` que já guarda alerta_dias_laranja/vermelho, editável
  // na mesma aba "Parâmetros" do admin sem precisar de tela nova.
  [
    { chave: 'email_lembrete_dias_1', valor: '7' },
    { chave: 'email_lembrete_dias_2', valor: '2' },
  ].forEach(c => {
    try { _db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?)`).run(c.chave, c.valor); } catch {}
  });

  // Seed dos templates do PAC (1º conjunto de gatilhos) — texto 100% editável
  // depois pelo admin; isto aqui só garante que a linha existe na 1ª vez.
  // Variáveis globais (entram em todo template, além das específicas listadas
  // por slug): {{plataforma}}, {{ano}}, {{url_sistema}}.
  //
  // v2 do texto/visual (2026-09-11, pedido do Alex: "usando o logo do
  // CeasaMinas e com mensagem aderente ao tipo") — como o slug já existia
  // (seedTemplate original usa INSERT simples, silenciosamente ignorado se
  // a linha já existe), essa melhoria SÓ chega em quem já tinha a v1
  // seedada via a migração de UPDATE logo abaixo, controlada por
  // `email_templates_v2_aplicado` — roda uma vez só, nunca mais depois
  // disso, pra não sobrescrever um texto que o admin já tenha editado à mão
  // na tela depois desse ponto.
  {
    const logoBase64 = (() => {
      try { return fs.readFileSync(path.join(__dirname, 'public', 'img', 'Ceasa_Signea.png')).toString('base64'); }
      catch { return ''; }
    })();
    const cabecalho = logoBase64
      ? `<img src="data:image/png;base64,${logoBase64}" alt="CEASAMINAS" height="38" style="display:block;" />`
      : `<span style="color:#1A6B35;font-size:16px;font-weight:700;">{{plataforma}}</span>`;
    const envolver = corpo => `<div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;">
  <div style="background:#ffffff;padding:20px 24px;border:1px solid #e2e2e2;border-bottom:3px solid #1A6B35;border-radius:8px 8px 0 0;">
    ${cabecalho}
  </div>
  <div style="border:1px solid #e2e2e2;border-top:none;padding:28px 24px;color:#222;font-size:14px;line-height:1.65;">
    ${corpo}
  </div>
  <div style="border:1px solid #e2e2e2;border-top:none;border-radius:0 0 8px 8px;background:#f7f7f7;padding:16px 24px;color:#888;font-size:11px;text-align:center;line-height:1.6;">
    <div>DEPLA — Departamento de Planejamento</div>
    <div>CEASAMINAS · Centrais de Abastecimento de Minas Gerais S.A.</div>
    <div style="margin-top:6px;"><a href="{{url_sistema}}" style="color:#1A6B35;text-decoration:none;font-weight:600;">Acessar o {{plataforma}}</a> · © {{ano}}</div>
  </div>
</div>`;
    const botao = texto => `<p style="margin:24px 0 4px;"><a href="{{url_sistema}}" style="background:#1A6B35;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;display:inline-block;">${texto}</a></p>`;
    const paraTexto = html => html
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
      .replace(/\n{3,}/g, '\n\n').trim();

    const VARS_GLOBAIS = ['plataforma', 'ano', 'url_sistema'];
    const TEMPLATES = [
      ['pac.dfd.aberto', 'PAC: DFD aberto para lançamento',
        'PAC {{dfd_ano}}: DFD "{{dfd_titulo}}" aberto para lançamento — {{nome_setor}}',
        `<p>Prezado(a) ${'{{nome_gestor}}'},</p>
         <p>O Documento de Formalização de Demanda (DFD) <strong>{{dfd_titulo}}</strong>, referente ao Plano Anual de Contratações {{dfd_ano}}, já está disponível para lançamento pelo setor <strong>{{nome_setor}}</strong>.</p>
         <p>Prazo para conclusão do lançamento: <strong>{{dfd_prazo}}</strong>.</p>
         ${botao('Acessar o Lançamento')}`,
        ['dfd_titulo', 'dfd_ano', 'dfd_prazo', 'nome_gestor', 'nome_setor']],

      ['pac.dfd.lembrete.prazo', 'PAC: lembrete de prazo do DFD',
        'Lembrete PAC: faltam {{dias_restantes}} dia(s) para o prazo do DFD {{dfd_titulo}}',
        `<p>Prezado(a) {{nome_gestor}},</p>
         <p>Faltam <strong>{{dias_restantes}} dia(s)</strong> para o prazo de conclusão do lançamento do DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}), referente ao setor <strong>{{nome_setor}}</strong>.</p>
         <p>Prazo final: <strong>{{dfd_prazo}}</strong>.</p>
         <p>Recomendamos concluir o lançamento dos itens o quanto antes para não comprometer o cronograma do Plano Anual de Contratações.</p>
         ${botao('Acessar o Lançamento')}`,
        ['dfd_titulo', 'dfd_ano', 'dfd_prazo', 'dias_restantes', 'nome_gestor', 'nome_setor']],

      ['pac.dfd.lembrete.prazo.urgente', 'PAC: lembrete urgente de prazo',
        '⚠️ Urgente — {{dias_restantes}} dia(s) para o prazo do DFD {{dfd_titulo}}',
        `<div style="background:#FFF3CD;border:1px solid #FFE082;border-radius:6px;padding:12px 16px;margin-bottom:18px;color:#8a5a00;font-weight:700;">
           ⚠️ Atenção: prazo próximo do vencimento.
         </div>
         <p>Prezado(a) {{nome_gestor}},</p>
         <p>Restam apenas <strong>{{dias_restantes}} dia(s)</strong> para o vencimento do prazo do DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}) — o setor <strong>{{nome_setor}}</strong> ainda não concluiu o lançamento.</p>
         <p>Prazo final: <strong>{{dfd_prazo}}</strong>.</p>
         <p>Por favor, conclua o lançamento com urgência para não comprometer o cronograma do Plano Anual de Contratações.</p>
         ${botao('Acessar o Lançamento')}`,
        ['dfd_titulo', 'dfd_ano', 'dfd_prazo', 'dias_restantes', 'nome_gestor', 'nome_setor']],

      ['pac.dfd.setor.finalizado', 'PAC: setor finalizou o DFD',
        'PAC: setor {{nome_setor}} finalizou o lançamento — DFD {{dfd_titulo}}',
        `<p>O setor <strong>{{nome_setor}}</strong> (responsável: {{nome_gestor}}) concluiu o lançamento de itens no DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}).</p>
         <p>Setores ainda pendentes: <strong>{{setores_pendentes}}</strong>.</p>
         ${botao('Ver Acompanhamento')}`,
        ['dfd_titulo', 'dfd_ano', 'nome_setor', 'nome_gestor', 'setores_pendentes']],

      ['pac.dfd.pronto.consolidar', 'PAC: DFD pronto para consolidar',
        'PAC: DFD {{dfd_titulo}} pronto para consolidação',
        `<p>Todos os <strong>{{total_setores}}</strong> setor(es) participantes concluíram o lançamento no DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}), totalizando <strong>{{total_itens}}</strong> item(ns).</p>
         <p>O DFD já está pronto para a geração da consolidação.</p>
         ${botao('Gerar Consolidação')}`,
        ['dfd_titulo', 'dfd_ano', 'total_setores', 'total_itens']],

      ['pac.pedido.aberto', 'PAC: novo pedido de edição',
        'PAC: novo pedido de edição — {{nome_setor}} (DFD {{dfd_titulo}})',
        `<p>O setor <strong>{{nome_setor}}</strong> (solicitante: {{nome_gestor}}) enviou um pedido de <strong>{{tipo_pedido}}</strong> no DFD <strong>{{dfd_titulo}}</strong>.</p>
         <p><strong>Justificativa do solicitante:</strong><br>{{descricao_pedido}}</p>
         ${botao('Analisar Pedido')}`,
        ['dfd_titulo', 'nome_setor', 'nome_gestor', 'tipo_pedido', 'descricao_pedido']],

      ['pac.pedido.resposta', 'PAC: resposta a pedido de edição',
        'PAC: seu pedido de edição foi {{status_pedido}}',
        `<p>Prezado(a) {{nome_gestor}},</p>
         <p>Seu pedido de <strong>{{tipo_pedido}}</strong> no DFD <strong>{{dfd_titulo}}</strong> foi <strong>{{status_pedido}}</strong> pelo DEPLA.</p>
         <p><strong>Retorno do DEPLA:</strong><br>{{resposta_depla}}</p>
         ${botao('Ver na Plataforma')}`,
        ['dfd_titulo', 'tipo_pedido', 'status_pedido', 'resposta_depla', 'nome_gestor']],

      ['pac.consolidacao.iniciada', 'PAC: consolidação iniciada',
        'PAC: consolidação do DFD {{dfd_titulo}} foi iniciada',
        `<p>A consolidação do DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}) foi iniciada pelo DEPLA.</p>
         <p>Acompanhe o andamento dos itens do seu setor pela plataforma.</p>
         ${botao('Acompanhar')}`,
        ['dfd_titulo', 'dfd_ano']],

      ['pac.item.cancelado', 'PAC: item cancelado na consolidação',
        'PAC: item cancelado na consolidação — DFD {{dfd_titulo}}',
        `<p>Um item do setor <strong>{{nome_setor}}</strong> foi cancelado durante a consolidação do DFD <strong>{{dfd_titulo}}</strong>.</p>
         <p><strong>Item:</strong> {{codigo_pac}} — {{descricao_item}}</p>
         <p><strong>Justificativa do cancelamento:</strong><br>{{justificativa_cancelamento}}</p>
         ${botao('Ver Detalhes')}`,
        ['dfd_titulo', 'nome_setor', 'codigo_pac', 'descricao_item', 'justificativa_cancelamento']],

      ['pac.consolidacao.finalizada', 'PAC: consolidação finalizada',
        'PAC: DFD {{dfd_titulo}} consolidado — numeração final disponível',
        `<p>A consolidação do DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}) foi finalizada.</p>
         <p>Itens aprovados: <strong>{{total_itens_aprovados}}</strong> · Itens cancelados: <strong>{{total_itens_cancelados}}</strong>.</p>
         <p>A numeração final do PAC já está disponível na plataforma.</p>
         ${botao('Ver Numeração Final')}`,
        ['dfd_titulo', 'dfd_ano', 'total_itens_aprovados', 'total_itens_cancelados']],

      // Pedido do Alex, 2026-09-15: gestor de setor precisa saber quando o
      // DEPLA fecha o DFD manualmente (rota PATCH /dfds/:id/status), não só
      // quando o fechamento é automático (consolidação 100% concluída, que já
      // tem pac.consolidacao.finalizada acima).
      ['pac.dfd.fechado.gestao', 'PAC: DFD fechado pela gestão',
        'PAC: o DFD {{dfd_titulo}} foi fechado pela gestão',
        `<p>O DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}) foi <strong>fechado pela gestão</strong>, por {{nome_gestor}}.</p>
         <p>A partir de agora este DFD está em modo somente leitura.</p>
         ${botao('Ver DFD')}`,
        ['dfd_titulo', 'dfd_ano', 'nome_gestor']],

      ['pac.dfd.setor.reaberto', 'PAC: setor reaberto para lançamento',
        'PAC: seu lançamento foi reaberto — DFD {{dfd_titulo}}',
        `<p>O DEPLA reabriu o lançamento do setor <strong>{{nome_setor}}</strong> no DFD <strong>{{dfd_titulo}}</strong> ({{dfd_ano}}), que estava finalizado.</p>
         <p><strong>Motivo informado:</strong><br>{{motivo}}</p>
         <p>É possível voltar a incluir e editar itens normalmente até finalizar de novo.</p>
         ${botao('Acessar o Lançamento')}`,
        ['dfd_titulo', 'dfd_ano', 'nome_setor', 'nome_gestor', 'motivo']],
    ];

    const seedTemplate = (slug, nome, assunto, corpoBody, variaveis) => {
      const corpo_html = envolver(corpoBody);
      try {
        _db.prepare(`
          INSERT INTO email_templates (slug, nome, assunto, corpo_html, corpo_texto, variaveis_disponiveis)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(slug, nome, assunto, corpo_html, paraTexto(corpo_html), JSON.stringify([...variaveis, ...VARS_GLOBAIS]));
      } catch {}
    };
    TEMPLATES.forEach(t => seedTemplate(...t));

    // Migração única: quem já tinha os 10 templates da v1 (texto sem logo,
    // seedados antes de 2026-09-11) ganha o texto/visual novo por cima —
    // só roda 1 vez (flag em `config`), nunca mais depois disso, então um
    // texto editado manualmente pelo admin depois desta migração fica seguro.
    const jaAplicado = _db.prepare(`SELECT valor FROM config WHERE chave = 'email_templates_v2_aplicado'`).get();
    if (!jaAplicado) {
      const upd = _db.prepare(`
        UPDATE email_templates SET nome=?, assunto=?, corpo_html=?, corpo_texto=?, variaveis_disponiveis=?, atualizado_em=datetime('now')
        WHERE slug = ?
      `);
      TEMPLATES.forEach(([slug, nome, assunto, corpoBody, variaveis]) => {
        const corpo_html = envolver(corpoBody);
        upd.run(nome, assunto, corpo_html, paraTexto(corpo_html), JSON.stringify([...variaveis, ...VARS_GLOBAIS]), slug);
      });
      try { _db.prepare(`INSERT INTO config (chave, valor) VALUES ('email_templates_v2_aplicado', '1')`).run(); } catch {}
    }
  }

  // ── Módulo DETIN — Gestão de Contratos (pedido do Alex, 2026-09-17) ────────
  // Seed de departamento/módulo/rotinas/perfis já rodou mais acima (mesmos
  // arrays/seedPerfil que os outros 3 módulos usam). Aqui só as tabelas
  // PRÓPRIAS do módulo + os 20 contratos reais do levantamento inicial +
  // os 4 templates de alerta de vencimento.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS detin_contratos (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      numero_contrato        TEXT,
      fornecedor             TEXT    NOT NULL,
      setor_id               INTEGER REFERENCES setores(id),
      responsavel_id         INTEGER REFERENCES users(id),
      tipo                   TEXT    NOT NULL DEFAULT 'servico_continuado',
      modalidade             TEXT,
      numero_sei             TEXT,
      status                 TEXT    NOT NULL DEFAULT 'ativo',
      permite_renovacao      TEXT,
      data_assinatura        TEXT,
      data_inicio            TEXT,
      data_vencimento        TEXT,
      objeto                 TEXT,
      itens                  TEXT,
      valor_global           REAL,
      valor_anual            REAL,
      valor_mensal           REAL,
      valor_mensal_efetivo   REAL,
      frequencia_pagamento   TEXT    NOT NULL DEFAULT 'mensal',
      observacao_financeira  TEXT,
      anexo_nome             TEXT,
      observacoes            TEXT,
      excluido               INTEGER NOT NULL DEFAULT 0,
      criado_por             INTEGER REFERENCES users(id),
      criado_em              DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em          DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS detin_analises (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      titulo        TEXT    NOT NULL,
      criado_por    INTEGER REFERENCES users(id),
      criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP,
      finalizado    INTEGER NOT NULL DEFAULT 0,
      pdf_gerado_em DATETIME
    );

    CREATE TABLE IF NOT EXISTS detin_analise_contratos (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      analise_id             INTEGER NOT NULL REFERENCES detin_analises(id) ON DELETE CASCADE,
      contrato_id            INTEGER NOT NULL REFERENCES detin_contratos(id),
      resp_reducao_linear    TEXT,
      resp_alteracao_objeto  TEXT,
      resp_renovacao         TEXT,
      resp_sugestao_reducao  TEXT,
      resp_contrato_similar  TEXT,
      observacoes            TEXT,
      UNIQUE (analise_id, contrato_id)
    );

    CREATE TABLE IF NOT EXISTS detin_aditivos (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      contrato_id          INTEGER NOT NULL REFERENCES detin_contratos(id) ON DELETE CASCADE,
      numero_aditivo       TEXT,
      data                 TEXT,
      tipo                 TEXT,
      descricao            TEXT,
      novo_valor_mensal    REAL,
      nova_data_vencimento TEXT,
      criado_por           INTEGER REFERENCES users(id),
      criado_em            DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_detin_contratos_venc ON detin_contratos(data_vencimento);
    CREATE INDEX IF NOT EXISTS idx_detin_aditivos_contrato ON detin_aditivos(contrato_id);
  `);

  // 20 contratos reais do levantamento inicial do DETIN — roda 1 vez só
  // (flag em config), nunca de novo depois disso, pra não recriar linhas
  // que o Alex já editou/excluiu na tela. anexo_nome/anexo em si (BLOB) não
  // fazem parte do seed — anexar o PDF de cada contrato é manual, depois.
  if (!_db.prepare(`SELECT valor FROM config WHERE chave = 'detin_contratos_seed_aplicado'`).get()) {
    const setorDetin = _db.prepare(`SELECT id FROM setores WHERE nome = 'Detin'`).get();
    const master = _db.prepare(`SELECT id FROM users WHERE username = 'master'`).get();
    const setorId = setorDetin ? setorDetin.id : null;
    const masterId = master ? master.id : null;

    const CONTRATOS_SEED = [
      { numero: '43/2024', fornecedor: 'Consult', vencimento: '2026-08-01', mensal: 1194.80, anual: 14333.60, global: 43138.00, tipo: 'servico_continuado',
        objeto: 'Desenvolvimento de soluções para operação diária e modelo de caixa para saída com pagamentos (itens MLP) e PDV' },
      { numero: '29/2025', fornecedor: 'Consult', vencimento: '2026-09-03', mensal: 6490.00, anual: 77880.00, global: 163670.00, tipo: 'servico_continuado',
        objeto: 'Desenvolvimento de soluções para operação diária e modelo de caixa para saída com pagamentos (itens MLP)' },
      { numero: '17/2026', fornecedor: 'Consult', vencimento: '2027-02-24', mensal: 1100.00, anual: 13200.00, global: 21000.00, tipo: 'servico_continuado',
        objeto: 'Solução especializada de controle, validação, armazenamento e gestão de arquivos XML de NF-e com integração TOTVS' },
      { numero: '16/2024', fornecedor: 'EMC', vencimento: '2027-02-05', mensal: 33146.19, mensalEfetivo: 30780.60, global: 375999.96, anual: 397754.28, tipo: 'locacao',
        objeto: 'Locação de equipamentos de informática — notebooks e microcomputadores',
        obsFinanceira: 'Valor efetivo pago diverge do contratual' },
      { numero: '30/2022', fornecedor: 'EMC', vencimento: '2027-07-20', mensal: 20211.13, anual: 242533.56, tipo: 'locacao',
        objeto: 'Locação de servidores, unidade de backup LTO, rack com KVM, storage e microcomputador' },
      { numero: '50/2021', fornecedor: 'Prodemge', vencimento: '2026-12-14', mensal: 176.40, anual: 32976.00, tipo: 'servico_continuado',
        objeto: 'Integração à rede IP multisserviços e gerenciamento da rede IP multisserviços' },
      { numero: '52/2026', fornecedor: 'Prodemge', vencimento: '2031-07-09', mensal: 449.60, global: 63188.40, tipo: 'servico_continuado',
        objeto: 'Implantação, operação, manutenção e gerenciamento de rede IP multisserviços e portal de rede' },
      { numero: '58/2026', fornecedor: 'Prodemge', vencimento: '2027-08-03', mensal: 3547.20, anual: 7476.00, global: 13476.00, tipo: 'servico_continuado',
        objeto: 'Rede segura e eficiente para compartilhamento de informações, serviços e sistemas governamentais',
        obsFinanceira: 'Divisão mensal inconsistente com valor anual declarado — verificar memória de cálculo do contrato' },
      { numero: '66/2026', fornecedor: 'Prodemge', vencimento: '2027-09-08', mensal: 78.00, anual: 936.00, tipo: 'servico_continuado',
        objeto: 'Firewall de aplicação web — proteção contra ataques e vulnerabilidades web' },
      { numero: '10/2023', fornecedor: 'Simpress', vencimento: '2027-02-13', mensal: 8656.03, global: 127396.32, tipo: 'locacao',
        objeto: 'Locação de impressoras e scanner para unidade de Contagem e unidades do interior da CEASAMINAS' },
      { numero: '49/2024', fornecedor: 'TOTVS', vencimento: null, mensal: 2987.50, anual: 35850.00, tipo: 'licenca',
        objeto: 'Suporte técnico ao sistema integrado de gestão (licenciamento do ERP)',
        obsFinanceira: 'Vigência não estipulada no contrato — revisar documento original' },
      { numero: '16/2026', fornecedor: 'TOTVS', vencimento: '2027-02-04', mensal: 4156.00, anual: 49872.00, tipo: 'servico_continuado',
        objeto: 'Suporte técnico, manutenção e outros serviços tecnológicos de informática' },
      { numero: '19/2026', fornecedor: 'TOTVS', vencimento: '2027-02-23', mensal: 12063.33, anual: 144760.00, tipo: 'servico_continuado',
        objeto: 'Desenvolvimento de soluções customizadas, implantação, parametrização, módulos ERP, BI/Cubo — banco de horas presencial em Contagem/MG' },
      { numero: '32/2021', fornecedor: 'Global Line', vencimento: '2027-09-14', mensal: 159.90, anual: 2068.80, tipo: 'servico_continuado',
        objeto: 'Fornecimento de internet banda larga com WiFi' },
      { numero: '55/2026', fornecedor: 'Global Line', vencimento: '2027-07-23', mensal: 669.69, anual: 8036.39, tipo: 'servico_continuado',
        objeto: 'Link WiFi via fibra ótica, mínimo 3000bps e 150Mbps upload, instalação e manutenção de roteadores' },
      { numero: null, fornecedor: 'Global Line', vencimento: null, mensal: 1200.00, tipo: 'servico_continuado',
        objeto: 'Banda larga banco de alimentos', obsFinanceira: 'Sem contrato formal — serviço informal' },
      { numero: '28/2025', fornecedor: 'Scriptcase/Netmake', vencimento: '2027-08-13', mensal: null, global: 14676.80, tipo: 'licenca', frequencia: 'unico',
        objeto: 'Renovação de licença de ferramenta de desenvolvimento web ScriptCase — pagamento único' },
      { numero: '02/2022', fornecedor: "Let'sCom Soluções em Comunicação", vencimento: '2027-01-24', mensal: 2019.69, global: 24759.00, tipo: 'servico_continuado',
        objeto: 'Fornecimento de crachás para Cenpro, SECAD, DEREH e unidades do interior' },
      { numero: '14/2026', fornecedor: 'Avant', vencimento: '2027-01-24', mensal: null, global: 54510.00, tipo: 'licenca', frequencia: 'unico',
        objeto: '100 licenças Microsoft 365 versão Basic — pagamento único' },
      { numero: '37/2025', fornecedor: 'Agis', vencimento: '2026-11-06', mensal: null, global: 54589.00, tipo: 'licenca', frequencia: 'unico',
        objeto: '100 licenças Microsoft 365 versão Web — pagamento único' },
    ];

    const insContrato = _db.prepare(`
      INSERT INTO detin_contratos (
        numero_contrato, fornecedor, setor_id, tipo, status, data_vencimento,
        objeto, valor_global, valor_anual, valor_mensal, valor_mensal_efetivo,
        frequencia_pagamento, observacao_financeira, criado_por
      ) VALUES (?, ?, ?, ?, 'ativo', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    CONTRATOS_SEED.forEach(c => {
      insContrato.run(
        c.numero ?? null, c.fornecedor, setorId, c.tipo, c.vencimento ?? null, c.objeto,
        c.global ?? null, c.anual ?? null, c.mensal ?? null, c.mensalEfetivo ?? null,
        c.frequencia || 'mensal', c.obsFinanceira ?? null, masterId
      );
    });
    try { _db.prepare(`INSERT INTO config (chave, valor) VALUES ('detin_contratos_seed_aplicado', '1')`).run(); } catch {}
  }

  // Modalidades de Contratação (DETIN) — pedido do Alex, 2026-12-28: faltava
  // "Licitação" na lista fixa, e ele queria poder cadastrar novas opções sem
  // mexer em código. Catálogo próprio (valor=chave técnica, label=exibição),
  // gerenciado em Admin > Parâmetros (requireAdminSistema); a tela de
  // contrato só lê os ativos via GET /api/detin/modalidades. Diferente de
  // `tipo` (que tem cor/lógica de gráfico amarrada no código em 3 lugares —
  // esse continua fixo).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS detin_modalidades (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      valor  TEXT    NOT NULL UNIQUE,
      label  TEXT    NOT NULL,
      ordem  INTEGER NOT NULL DEFAULT 0,
      ativo  INTEGER NOT NULL DEFAULT 1
    );
  `);
  if (!_db.prepare(`SELECT valor FROM config WHERE chave = 'detin_modalidades_seed_aplicado'`).get()) {
    const insMod = _db.prepare(`INSERT INTO detin_modalidades (valor, label, ordem) VALUES (?, ?, ?)`);
    [
      ['dispensa', 'Dispensa'],
      ['pregao', 'Pregão'],
      ['licitacao', 'Licitação'],
      ['inexigibilidade', 'Inexigibilidade'],
      ['sem_licitacao', 'Sem licitação'],
      ['outro', 'Outro'],
    ].forEach(([valor, label], i) => { try { insMod.run(valor, label, i); } catch {} });
    try { _db.prepare(`INSERT INTO config (chave, valor) VALUES ('detin_modalidades_seed_aplicado', '1')`).run(); } catch {}
  }

  // Templates de alerta de vencimento (mesmo visual das outras rodadas, com o
  // logo do TI em vez do genérico) — enfileirados pelo job diário em
  // mailer.js (verificarVencimentosDetin). Igual ao bloco do PAC acima, roda
  // via INSERT simples (silenciosamente ignorado se o slug já existe).
  {
    const logoTiBase64 = (() => {
      try { return fs.readFileSync(path.join(__dirname, 'public', 'img', 'Logo Ceasa TI_transp.png')).toString('base64'); }
      catch { return ''; }
    })();
    const cabecalhoTi = logoTiBase64
      ? `<img src="data:image/png;base64,${logoTiBase64}" alt="CEASAMINAS - DETIN" height="38" style="display:block;" />`
      : `<span style="color:#1A3F6B;font-size:16px;font-weight:700;">{{plataforma}}</span>`;
    const envolverDetin = corpo => `<div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;">
  <div style="background:#ffffff;padding:20px 24px;border:1px solid #e2e2e2;border-bottom:3px solid #1A3F6B;border-radius:8px 8px 0 0;">
    ${cabecalhoTi}
  </div>
  <div style="border:1px solid #e2e2e2;border-top:none;padding:28px 24px;color:#222;font-size:14px;line-height:1.65;">
    ${corpo}
  </div>
  <div style="border:1px solid #e2e2e2;border-top:none;border-radius:0 0 8px 8px;background:#f7f7f7;padding:16px 24px;color:#888;font-size:11px;text-align:center;line-height:1.6;">
    <div>DETIN — Departamento de Tecnologia da Informação</div>
    <div>CEASAMINAS · Centrais de Abastecimento de Minas Gerais S.A.</div>
    <div style="margin-top:6px;"><a href="{{url_sistema}}" style="color:#1A3F6B;text-decoration:none;font-weight:600;">Acessar o {{plataforma}}</a> · © {{ano}}</div>
  </div>
</div>`;
    const botaoDetin = texto => `<p style="margin:24px 0 4px;"><a href="{{url_sistema}}" style="background:#1A3F6B;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;display:inline-block;">${texto}</a></p>`;
    const paraTextoDetin = html => html
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
      .replace(/\n{3,}/g, '\n\n').trim();
    const VARS_GLOBAIS_DETIN = ['plataforma', 'ano', 'url_sistema'];

    const varsAlerta = ['numero_contrato', 'fornecedor', 'objeto', 'data_vencimento', 'dias_restantes', 'nome_responsavel'];
    const TEMPLATES_DETIN = [
      ['detin.contrato.alerta.60', 'DETIN: contrato vence em 60 dias',
        'Contrato {{numero_contrato}} — {{fornecedor}} vence em 60 dias',
        `<p>O contrato <strong>{{numero_contrato}}</strong>, com o fornecedor <strong>{{fornecedor}}</strong>, vence em <strong>{{dias_restantes}} dia(s)</strong> ({{data_vencimento}}).</p>
         <p>Objeto: {{objeto}}</p>
         ${botaoDetin('Ver contrato')}`, varsAlerta],
      ['detin.contrato.alerta.30', 'DETIN: contrato vence em 30 dias',
        '⚠️ Contrato {{numero_contrato}} — {{fornecedor}} vence em 30 dias',
        `<p>O contrato <strong>{{numero_contrato}}</strong>, com o fornecedor <strong>{{fornecedor}}</strong>, vence em <strong>{{dias_restantes}} dia(s)</strong> ({{data_vencimento}}).</p>
         <p>Objeto: {{objeto}}</p>
         <p>Avalie a necessidade de renovação ou nova licitação.</p>
         ${botaoDetin('Ver contrato')}`, varsAlerta],
      ['detin.contrato.alerta.15', 'DETIN: contrato vence em 15 dias (urgente)',
        '🔴 Urgente: Contrato {{numero_contrato}} vence em 15 dias',
        `<p>O contrato <strong>{{numero_contrato}}</strong>, com o fornecedor <strong>{{fornecedor}}</strong>, vence em <strong>{{dias_restantes}} dia(s)</strong> ({{data_vencimento}}).</p>
         <p>Objeto: {{objeto}}</p>
         <p><strong>Ação necessária:</strong> este contrato está próximo do vencimento e precisa de atenção imediata.</p>
         ${botaoDetin('Ver contrato')}`, varsAlerta],
      ['detin.contrato.alerta.diario', 'DETIN: contagem regressiva de vencimento',
        '🔴 [DIA {{dias_restantes}}] Contrato {{numero_contrato}} — {{fornecedor}}',
        `<p>Faltam <strong>{{dias_restantes}} dia(s)</strong> para o vencimento do contrato <strong>{{numero_contrato}}</strong> ({{fornecedor}}), em {{data_vencimento}}.</p>
         <p>Objeto: {{objeto}}</p>
         ${botaoDetin('Ver contrato')}`, varsAlerta],
    ];
    TEMPLATES_DETIN.forEach(([slug, nome, assunto, corpoBody, variaveis]) => {
      const corpo_html = envolverDetin(corpoBody);
      try {
        _db.prepare(`
          INSERT INTO email_templates (slug, nome, assunto, corpo_html, corpo_texto, variaveis_disponiveis)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(slug, nome, assunto, corpo_html, paraTextoDetin(corpo_html), JSON.stringify([...variaveis, ...VARS_GLOBAIS_DETIN]));
      } catch {}
    });

    // Alerta de falha repetida na sincronização do Boletim de Preços (ver
    // boletim-sync.js) — mesmo visual DETIN acima, reaproveitado.
    const corpoBoletimFalha = `<p>A sincronização do Boletim de Preços do mercado <strong>{{mercado_cidade}}</strong> falhou <strong>{{tentativas}} vezes seguidas</strong>.</p>
       <p>Último erro: {{ultimo_erro}}</p>
       <p>Isso não impede a sincronização dos demais mercados, mas os dados deste mercado podem estar desatualizados para o parceiro que consome a API.</p>
       ${botaoDetin('Ver Sincronização')}`;
    try {
      _db.prepare(`
        INSERT INTO email_templates (slug, nome, assunto, corpo_html, corpo_texto, variaveis_disponiveis)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        'boletim.sync.falha', 'Boletim de Preços: falha repetida na sincronização',
        '⚠️ Boletim de Preços: falha repetida — {{mercado_cidade}}',
        envolverDetin(corpoBoletimFalha), paraTextoDetin(envolverDetin(corpoBoletimFalha)),
        JSON.stringify(['mercado_cidade', 'tentativas', 'ultimo_erro', ...VARS_GLOBAIS_DETIN])
      );
    } catch {}
  }

  // ── SECOP: edição sem dono + trava de concorrência + rastro do último editor
  // (pedido do Alex, 2026-10-29) ────────────────────────────────────────────
  // A trava histórica "só dono/admin edita" (podeEditarProcesso, routes/secop.js)
  // dá lugar a secop_edicao_livre sempre ligado — a única trava que resta é de
  // CONCORRÊNCIA: dois usuários não editam o mesmo processo ao mesmo tempo.
  // Mesmo padrão ping/TTL do validacao_lock do Depop (routes/secad.js).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS processo_lock (
      processo_id INTEGER PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      nome        TEXT,
      aberto_em   DATETIME DEFAULT CURRENT_TIMESTAMP,
      ultimo_ping DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  // Último usuário a alterar o processo (qualquer escrita, ver requireEditProcesso
  // em routes/secop.js) — aparece em vermelho ao lado de "Criado por".
  try { _db.exec(`ALTER TABLE processos ADD COLUMN atualizado_por_id INTEGER REFERENCES users(id)`); } catch {}

  // ── PAC: trava de concorrência POR LINHA na Consolidação (pedido do Alex,
  // 2026-11-26) ────────────────────────────────────────────────────────────
  // Diferente de processo_lock/validacao_lock (travam o recurso INTEIRO),
  // aqui a trava é por item (dfd_itens.id) — 2+ analistas do DEPLA podem
  // trabalhar em setores/linhas diferentes do MESMO DFD ao mesmo tempo, só
  // não na mesma linha. Mesmo padrão ping/TTL dos outros dois.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS consol_item_lock (
      item_id     INTEGER PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      nome        TEXT,
      aberto_em   DATETIME DEFAULT CURRENT_TIMESTAMP,
      ultimo_ping DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (item_id) REFERENCES dfd_itens(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  try { _db.prepare(`INSERT INTO config (chave, valor) VALUES ('secop_edicao_livre', '1')`).run(); } catch {}

  // Responsável pela elaboração passa a ser SEMPRE Rogério Diniz (pedido do
  // Alex, 2026-10-29, por questão jurídica — quem assina/responde pelo
  // processo não é necessariamente quem o cadastrou). Campo texto livre
  // (processos.responsavel) é fixado no backend a partir de agora (ver
  // POST/PUT /api/processos em routes/secop.js); aqui só a correção
  // retroativa dos processos já cadastrados, uma vez só (pedido explícito do
  // Alex de reescrever também o histórico).
  try {
    const jaFeito = _db.prepare(`SELECT valor FROM config WHERE chave = 'secop_responsavel_fixo_aplicado'`).get();
    if (!jaFeito) {
      _db.prepare(`UPDATE processos SET responsavel = 'Rogerio Diniz'`).run();
      _db.prepare(`INSERT INTO config (chave, valor) VALUES ('secop_responsavel_fixo_aplicado', '1')`).run();
    }
  } catch {}

  // ── DEPLA (módulo PAC): sub-módulo "Dados Concessionários" ─────────────────
  // (pedido do Alex, 2026-11-04) ──────────────────────────────────────────────
  // Planilha do CORPORE (uma linha por "termo"/contrato ZTERMO, com fan-out por
  // área — ver ZAREATERMO — e ~250 colunas de tarifa média mensal por tipo,
  // Jan–Out/2026) + dados de área/tarifa/ponto/outorga do depop.db
  // (TarifaContrato20Anos/AvaliacaoAreaRenovacao). Importação NUNCA é
  // destrutiva (mesmo padrão de renovacao_aceites_importacao): cada upload
  // vira um lote novo; "atual" é sempre o MAX(id). Sem FK entre secop.db e
  // depop.db de propósito — o cruzamento (id_contrato_depop/match_confianca)
  // é recalculado a cada importação, nunca lido de volta do depop.db depois.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS depla_concessionarios_importacao (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      nome_arquivo  TEXT,
      total_linhas  INTEGER NOT NULL,
      total_termos  INTEGER NOT NULL DEFAULT 0,
      casados       INTEGER NOT NULL DEFAULT 0,
      importado_por INTEGER REFERENCES users(id),
      criado_em     DATETIME NOT NULL DEFAULT (datetime('now'))
    );
  `);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS depla_concessionarios (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      importacao_id         INTEGER NOT NULL REFERENCES depla_concessionarios_importacao(id),
      cod_empresa           INTEGER,
      codigo                INTEGER NOT NULL,
      empresa               TEXT,
      cnpj                  TEXT,
      contrato_numero       TEXT,
      contrato_data_inicio  TEXT,
      cod_termo             TEXT NOT NULL,
      cod_contrato_juridico TEXT,
      metragem_planilha     REAL,
      id_contrato_depop     INTEGER,
      match_confianca       TEXT NOT NULL DEFAULT 'sem_match'
    );
  `);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_depla_conc_importacao ON depla_concessionarios(importacao_id)`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_depla_conc_codigo     ON depla_concessionarios(codigo)`);
  // Cidade/entreposto — achado em 2026-11-11: o CSV real do CORPORE (que
  // substituiu a planilha wide-pivot original) já traz a cidade por linha,
  // pra todo mundo (renovação ou não) — antes não existia esse dado na
  // planilha pra quem não tem renovação.
  try { _db.exec(`ALTER TABLE depla_concessionarios ADD COLUMN cidade_planilha TEXT`); } catch {}
  // Pivot da planilha (tipo de tarifa → valor médio) guardado em formato longo
  // — as colunas mudam de mês a mês (a query do CORPORE gera uma coluna por
  // PRD.DESCRICAO do período), então não dá pra fixar como colunas reais.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS depla_concessionarios_tarifa (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      concessionario_id INTEGER NOT NULL REFERENCES depla_concessionarios(id) ON DELETE CASCADE,
      descricao         TEXT NOT NULL,
      valor             REAL NOT NULL
    );
  `);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_depla_tarifa_conc ON depla_concessionarios_tarifa(concessionario_id)`);

  // ── Comunicação de Parcelamento (CPL) ────────────────────────────────────
  // Pedido do Alex, 2026-11-18: concessionário que já deu aceite à renovação
  // (ver renovacao_aceites, routes/secad-relatorios.js) mas cuja planilha de
  // aceite NÃO tinha o informe de quantas parcelas da outorga — a CPL usa
  // esta tela pra solicitar isso por e-mail e acompanhar quem já respondeu.
  // Uma linha por (codigo, numero_ccu), mesma chave de renovacao_aceites —
  // SEM FK pro depop.db (convenção já estabelecida no projeto: ligação só
  // por valor). Nasce via importação da planilha de aceite (quando ela trouxer
  // e-mail/telefone, ver routes/secad-relatorios.js) ou da planilha "já
  // informado" (routes/cpl-comunicacao.js).
  _db.exec(`
    CREATE TABLE IF NOT EXISTS cpl_parcelamento_concessionarios (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      codigo              INTEGER NOT NULL,
      numero_ccu          TEXT    NOT NULL,
      cnpj                TEXT,
      razao_social        TEXT,
      email1              TEXT,
      email2              TEXT,
      telefone            TEXT,
      telefone_whatsapp   TEXT,
      data_aceite         TEXT,
      habilitado          INTEGER NOT NULL DEFAULT 1,
      autorizado_cpl      INTEGER NOT NULL DEFAULT 1,
      parcelas_informado  INTEGER NOT NULL DEFAULT 0,
      parcelas_qtd        TEXT,
      parcelas_origem     TEXT,
      email_retornado     INTEGER NOT NULL DEFAULT 0,
      envios_qtd          INTEGER NOT NULL DEFAULT 0,
      ultimo_envio_em     DATETIME,
      observacao          TEXT,
      ocultado            INTEGER NOT NULL DEFAULT 0,
      criado_em           DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em       DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (codigo, numero_ccu)
    );

    -- Histórico de envios (um por e-mail de fato enfileirado) — alimenta
    -- "quantidade de envios" e a expansão de detalhe da linha. teste=1 nunca
    -- conta pra envios_qtd do concessionário (só fica no histórico).
    CREATE TABLE IF NOT EXISTS cpl_parcelamento_envios (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      concessionario_id  INTEGER NOT NULL,
      email_fila_id      INTEGER,
      teste              INTEGER NOT NULL DEFAULT 0,
      enviado_por        INTEGER,
      criado_em          DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (concessionario_id) REFERENCES cpl_parcelamento_concessionarios(id) ON DELETE CASCADE,
      FOREIGN KEY (email_fila_id) REFERENCES email_fila(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cpl_parc_codigo ON cpl_parcelamento_concessionarios(codigo, numero_ccu);
    CREATE INDEX IF NOT EXISTS idx_cpl_parc_envios ON cpl_parcelamento_envios(concessionario_id);
  `);
  // Cidade do concessionário (pedido do Alex, 2026-11-18, depois de ver a
  // tela em teste) — preenchida a partir de concessionario_cadastro.cidade
  // (depop.db, sync automático do Gateway a cada 6h), por codigo. Só exibição,
  // não é o mesmo conceito de "entreposto" usado no DEPLA (ver
  // [[project_secop_depla_concessionarios]] — lá é um campo de negócio
  // diferente, vindo de outro CSV).
  try { _db.exec(`ALTER TABLE cpl_parcelamento_concessionarios ADD COLUMN cidade TEXT`); } catch {}

  // ── E-mail: múltiplas contas (pedido do Alex, 2026-11-18) ───────────────
  // Generaliza email_config (1 registro único) pra N contas nomeadas — cada
  // template passa a referenciar qual conta usa (email_templates.conta_id).
  // email_config NÃO é apagada (nunca dropamos tabela neste projeto) — só
  // para de ser lida/escrita por código novo; a migração abaixo copia o
  // registro único dela pra email_contas na 1ª vez que este boot roda.
  _db.exec(`
    CREATE TABLE IF NOT EXISTS email_contas (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      nome            TEXT    NOT NULL,
      host            TEXT,
      port            INTEGER,
      secure          INTEGER NOT NULL DEFAULT 0,
      usuario         TEXT,
      senha_enc       TEXT,
      remetente_email TEXT,
      remetente_nome  TEXT,
      ativo           INTEGER NOT NULL DEFAULT 0,
      tls_legado      INTEGER NOT NULL DEFAULT 0,
      testado_em      DATETIME,
      criado_em       DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em   DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  try { _db.exec(`ALTER TABLE email_templates ADD COLUMN conta_id INTEGER REFERENCES email_contas(id)`); } catch {}
  try { _db.exec(`ALTER TABLE email_fila ADD COLUMN conta_id INTEGER REFERENCES email_contas(id)`); } catch {}

  // Migração única: quem já tinha email_config cadastrado (smtp.ceasaminas,
  // produção) ganha uma conta "Conta principal" equivalente, e TODO template
  // existente é apontado pra ela — pedido explícito do Alex ("deixe
  // configurado para a conta já cadastrada"). Roda só 1x (flag em `config`).
  try {
    if (!_db.prepare(`SELECT valor FROM config WHERE chave = 'email_contas_migracao_aplicada'`).get()) {
      const antigo = _db.prepare(`SELECT * FROM email_config ORDER BY id DESC LIMIT 1`).get();
      if (antigo) {
        const info = _db.prepare(`
          INSERT INTO email_contas (nome, host, port, secure, usuario, senha_enc, remetente_email, remetente_nome, ativo, tls_legado, testado_em)
          VALUES ('Conta principal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(antigo.host, antigo.port, antigo.secure, antigo.usuario, antigo.senha_enc,
          antigo.remetente_email, antigo.remetente_nome, antigo.ativo, antigo.tls_legado, antigo.testado_em);
        _db.prepare(`UPDATE email_templates SET conta_id = ? WHERE conta_id IS NULL`).run(info.lastInsertRowid);
      }
      _db.prepare(`INSERT INTO config (chave, valor) VALUES ('email_contas_migracao_aplicada', '1')`).run();
    }
  } catch {}

  // Template novo: template.conta_id continua NULL pra quem nasceu depois da
  // migração acima SEM conta nenhuma cadastrada ainda (instalação nova) — a
  // tela de admin mostra "Template sem e-mail" em vermelho até alguém
  // escolher a conta manualmente (pedido explícito do Alex).

  // Config da CPL: e-mail interno que recebe o aviso de "novo concessionário
  // com aceite pendente de parcelamento". Editável sem redeploy — mesma
  // convenção de outras chaves soltas em `config`.
  try { _db.prepare(`INSERT INTO config (chave, valor) VALUES ('cpl_email_aviso_novo', 'cpl@ceasaminas.com.br')`).run(); } catch {}
  // Limpa a chave do "modo teste" da 1ª versão (removida no mesmo dia —
  // testar e-mail passou a ser só em Admin → Comunicação → Templates).
  try { _db.exec(`DELETE FROM config WHERE chave = 'cpl_email_teste_interno'`); } catch {}

  // Templates de e-mail da CPL — formatação de formulário centralizado
  // (pedido explícito do Alex), com a logo da CEASAMINAS embutida em base64
  // (mesmo padrão dos templates do PAC, mas visual PRÓPRIO — não reaproveita
  // o envelope do PAC porque o texto é institucional/formal, formatado como
  // ofício, não como notificação de sistema).
  try {
    const logoBase64Cpl = (() => {
      try { return fs.readFileSync(path.join(__dirname, 'public', 'img', 'Ceasa_Signea.png')).toString('base64'); }
      catch { return ''; }
    })();
    const cabecalhoCpl = logoBase64Cpl
      ? `<img src="data:image/png;base64,${logoBase64Cpl}" alt="CEASAMINAS" height="46" style="display:block;margin:0 auto 6px;" />`
      : `<div style="font-size:17px;font-weight:700;color:#1A6B35;">CEASAMINAS</div>`;
    const envolverCpl = corpo => `<div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;background:#f2f2f2;padding:28px 10px;">
  <div style="background:#ffffff;border:1px solid #ddd;border-radius:10px;overflow:hidden;">
    <div style="background:#ffffff;padding:26px 30px 14px;text-align:center;border-bottom:3px solid #37474F;">
      ${cabecalhoCpl}
      <div style="font-size:12px;letter-spacing:.5px;color:#666;margin-top:4px;">COMISSÃO PERMANENTE DE LICITAÇÃO — CPL</div>
    </div>
    <div style="padding:30px 34px;color:#222;font-size:13.5px;line-height:1.7;text-align:justify;">
      ${corpo}
    </div>
    <div style="background:#f7f7f7;border-top:1px solid #e2e2e2;padding:16px 24px;color:#888;font-size:11px;text-align:center;line-height:1.6;">
      <div>Comissão Permanente de Licitação — CPL</div>
      <div>CEASAMINAS · Centrais de Abastecimento de Minas Gerais S.A. · Telefone: +55 31 3399-2056 / +55 31 3399-2057</div>
    </div>
  </div>
</div>`;
    const paraTextoCpl = html => html
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<\/li>/gi, '\n')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
      .replace(/\n{3,}/g, '\n\n').trim();

    const corpoSolicitacao = `
      <p style="text-align:center;font-weight:700;font-size:15px;margin-top:0;">SOLICITAÇÃO DE INFORMAÇÃO — PARCELAMENTO DA OUTORGA</p>
      <p>Prezado(a) Concessionário(a) <strong>{{concessionario_nome}}</strong>,</p>
      <p>A Comissão Permanente de Licitação (CPL) da CEASAMINAS, no âmbito do Edital de Chamamento de Interessados nº 001/2026 e do Termo de Compromisso de Conduta (TCC) firmado com o Ministério Público de Minas Gerais (MPMG), solicita a formalização da sua opção quanto ao pagamento do valor da outorga de prorrogação (contrato <strong>{{numero_ccu}}</strong>).</p>
      <p style="font-weight:700;margin-bottom:4px;">1. Opção de parcelamento da outorga</p>
      <p>Solicitamos informar, em resposta formal a este e-mail no prazo de 10 (dez) dias úteis, a quantidade de parcelas desejada para o pagamento da outorga (correspondente a 30% do valor da concessão da área).</p>
      <p>&bull; O pagamento poderá ser realizado à vista ou em até 180 (cento e oitenta) parcelas mensais e consecutivas.<br>
      &bull; As parcelas serão corrigidas pelo índice IPCA-E/IBGE, conforme estipulado na Cláusula Quarta do TCC e nos itens 4.3 e 9.2 do Edital Consolidado.</p>
      <p style="font-weight:700;margin-bottom:4px;">2. Vencimento da 1ª parcela</p>
      <p>Ressaltamos que a 1ª (primeira) parcela — ou o pagamento à vista — vencerá no prazo de até 3 (três) dias úteis, contados a partir da emissão do aviso formal de homologação do processo de renovação, o qual será comunicado via e-mail. As demais parcelas vencerão sucessivamente a cada 30 (trinta) dias.</p>
      <p style="font-weight:700;margin-bottom:4px;">3. Suspensão da análise dos documentos da renovação</p>
      <p>Alertamos que, até que a quantidade de parcelas seja formalmente informada por vossa empresa, o processo administrativo de renovação e a análise da documentação permanecerão <strong>SUSPENSOS</strong>. O trâmite regular do processo somente será retomado após o recebimento desta manifestação.</p>
      <p style="font-weight:700;margin-bottom:4px;">4. Ressalva institucional</p>
      <p>Esclarece-se que o envio desta solicitação se refere exclusivamente à instrução da condição financeira da outorga e <strong>NÃO IMPLICA</strong> aprovação, conferência definitiva ou habilitação da documentação cadastral, jurídica e fiscal apresentada na plataforma. A CEASAMINAS reserva-se o direito de notificar formalmente a empresa quanto a eventuais pendências documentais futuramente identificadas pela CPL.</p>
      <p style="background:#f7f0fb;border:1px solid #e3cdf2;border-radius:6px;padding:12px 16px;">Aguardamos o envio da informação com a indicação precisa do número de parcelas pretendido (ex: à vista, 12x, 60x, 120x ou 180x).</p>
      <p style="margin-top:22px;margin-bottom:0;">Atenciosamente,</p>
      <p style="margin-top:2px;"><strong>Comissão Permanente de Licitação — CPL</strong><br>Telefone: +55 31 3399-2056 / +55 31 3399-2057</p>`;

    const corpoAvisoNovo = `
      <p>Novo concessionário com aceite registrado na renovação, pendente de solicitação de parcelamento:</p>
      <p>&bull; <strong>{{concessionario_nome}}</strong> (código {{codigo}}, contrato {{numero_ccu}})<br>
      &bull; CNPJ: {{cnpj}}<br>
      &bull; E-mail: {{email}}<br>
      &bull; Data do aceite: {{data_aceite}}</p>
      <p>O registro já foi incluído na tela de Comunicação de Parcelamento, <strong>habilitado para envio</strong>. Acesse a tela para revisar e, se necessário, desautorizar o envio.</p>`;

    const seedCpl = (slug, nome, assunto, corpoBody, variaveis) => {
      const corpo_html = envolverCpl(corpoBody);
      try {
        _db.prepare(`
          INSERT INTO email_templates (slug, nome, assunto, corpo_html, corpo_texto, variaveis_disponiveis)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(slug, nome, assunto, corpo_html, paraTextoCpl(corpo_html), JSON.stringify(variaveis));
      } catch {}
    };
    seedCpl('cpl.parcelamento.solicitacao', 'CPL: solicitação de parcelamento da outorga',
      'Solicitação de Informação — Parcelamento da Outorga ({{numero_ccu}})', corpoSolicitacao,
      ['concessionario_nome', 'numero_ccu']);
    seedCpl('cpl.parcelamento.novo_concessionario', 'CPL: novo concessionário com aceite pendente',
      'CPL: novo concessionário com aceite pendente de parcelamento — {{concessionario_nome}}', corpoAvisoNovo,
      ['concessionario_nome', 'codigo', 'numero_ccu', 'cnpj', 'email', 'data_aceite']);

    // Diferente da migração acima (que só backfilla quem já existia ANTES
    // dela rodar), estes 2 templates nascem DEPOIS — sem isto ficariam "sem
    // e-mail" até o Alex entrar na tela e escolher manualmente. Como só
    // existe 1 conta cadastrada hoje, já aponta pra ela — continua editável
    // na tela normalmente se um dia houver mais de uma.
    const contaDefault = _db.prepare(`SELECT id FROM email_contas WHERE ativo = 1 ORDER BY atualizado_em DESC, id DESC LIMIT 1`).get();
    if (contaDefault) {
      _db.prepare(`UPDATE email_templates SET conta_id = ? WHERE conta_id IS NULL AND slug LIKE 'cpl.%'`).run(contaDefault.id);
    }

    // Corrige quem já tinha os 2 templates seedados com a barra roxa (1ª
    // versão, mesmo dia) — troca só se o HTML ainda tiver a cor antiga,
    // preserva qualquer edição manual que já tenha mudado isso.
    _db.prepare(`
      UPDATE email_templates SET corpo_html = REPLACE(corpo_html, '#6A1B9A', '#37474F')
      WHERE slug LIKE 'cpl.%' AND corpo_html LIKE '%#6A1B9A%'
    `).run();
  } catch {}
}

setupDb();

// Proxy transparente — delega sempre ao _db atual (permite reabrir sem reiniciar o servidor)
const db = new Proxy({}, {
  get(_, prop) {
    const val = _db[prop];
    return typeof val === 'function' ? val.bind(_db) : val;
  }
});

function gerarNumeroProcesso() {
  const ano = new Date().getFullYear();
  const row = db.prepare(
    `SELECT numero_processo FROM processos WHERE numero_processo LIKE ? ORDER BY id DESC LIMIT 1`
  ).get(`${ano}/%`);

  let seq = 1;
  if (row) {
    const parts = row.numero_processo.split('/');
    seq = parseInt(parts[1], 10) + 1;
  }
  return `${ano}/${String(seq).padStart(3, '0')}`;
}

// ── Base do Depop (arquivo separado: data/depop.db) ───────────────────────────
// Dataset de referência do módulo Depop (renovações), sincronizado a partir do
// SQL Server pelo conversor (databse/converter-depop.js). Fica num arquivo à
// parte de propósito: exportar/importar/re-sincronizar o Depop nunca toca no
// secop.db (dados operacionais). Se o arquivo ainda não existe, abrir aqui só
// cria um .db vazio — as tabelas vêm do conversor ou de uma importação.
const depopFilePath = path.join(dataDir, 'depop.db');
let _depop;

function setupDepop() {
  _depop = new DatabaseSync(depopFilePath);
  _depop.exec('PRAGMA journal_mode = WAL');

  // Cadastro de concessionário (nome/CNPJ/endereço/contrato) — diferente do
  // resto do depop.db, ESTA tabela é NOSSA (mesma exceção de comprovante_entrega
  // em anexos.db): sincronizada por secad-gateway-sync.js a partir do
  // CeasaConecta-Gateway (que consulta FCFO/ZTERMO/ZRAMOATIVIDADE no CORPORE
  // via SQL Server), não pelo conversor externo. Precisa ser IF NOT EXISTS
  // porque uma reimportação do depop.db (conversor) recria o arquivo do zero e
  // apagaria esta tabela também — ela reaparece sozinha no próximo boot/sync.
  // Ligada às tabelas do conversor (AvaliacaoAreaRenovacao etc.) só por
  // `codigo` (= CODCFO), nunca por FK — são fontes de dados independentes.
  // Base pro "novo módulo no Depop" que o Alex vai construir na 3ª etapa
  // (Gateway → sync → módulo), 2026-09-26.
  // codigo (CODCFO) NÃO é único nesta tabela de propósito: a consulta do
  // Gateway junta FCFO×ZTERMO, então uma empresa com N contratos aparece N
  // vezes (mesmo codigo, numero_contrato diferente) — descoberto testando
  // com dado real (2586 linhas da API viravam só 1709 se a chave fosse só
  // 'codigo', perdendo contrato de quem tem mais de um). Chave real é
  // (codigo, numero_contrato).
  _depop.exec(`
    CREATE TABLE IF NOT EXISTS concessionario_cadastro (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      codigo             INTEGER NOT NULL,
      numero_contrato    TEXT,
      nome               TEXT,
      fantasia           TEXT,
      cnpj               TEXT,
      ie                 TEXT,
      cod_ramo           INTEGER,
      descricao_ramo     TEXT,
      endereco           TEXT,
      numero             TEXT,
      bairro             TEXT,
      cidade             TEXT,
      telefone           TEXT,
      cep                TEXT,
      ativo              INTEGER,
      contrato_juridico  TEXT,
      atualizado_em      DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (codigo, numero_contrato)
    );
    CREATE INDEX IF NOT EXISTS idx_concessionario_cadastro_codigo ON concessionario_cadastro(codigo);
  `);
  // unidade (2026-09-28): agora vem pronta do Gateway (mapeada de
  // ZTERMO.UNIDADE no CORPORE, autoritativa) — substitui a heurística por
  // cidade que o módulo fazia sozinho antes. ADD COLUMN idempotente (banco
  // que já tinha a tabela sem essa coluna ganha ela aqui).
  try { _depop.exec(`ALTER TABLE concessionario_cadastro ADD COLUMN unidade TEXT`); } catch {}
  // cod_tipo_cliente/descricao_tipo_cliente (2026-09-28): FCFO.CODTCF +
  // FTCF.DESCRICAO — tipo de cliente (Concessionário, Produtor, Varejão...).
  try { _depop.exec(`ALTER TABLE concessionario_cadastro ADD COLUMN cod_tipo_cliente TEXT`); } catch {}
  try { _depop.exec(`ALTER TABLE concessionario_cadastro ADD COLUMN descricao_tipo_cliente TEXT`); } catch {}
}

setupDepop();

const depopDb = new Proxy({}, {
  get(_, prop) {
    const val = _depop[prop];
    return typeof val === 'function' ? val.bind(_depop) : val;
  }
});

// ── Anexos (arquivo separado: data/anexos.db) ─────────────────────────────────
// Guarda os comprovantes de entrega dos comunicados (a cópia assinada que volta
// como prova) — como BLOB. Fica num arquivo à parte de propósito: os anexos
// podem crescer bastante e NÃO devem inchar/arriscar o secop.db (contratos
// assinados). Tem export/import próprio, então viajam no backup sem tocar nos
// outros bancos. Diferente do depop.db, o schema é NOSSO — criamos a tabela aqui
// (idempotente), inclusive depois de uma importação. Liga ao depop.db só pelo
// id_avaliacao; `enviado_por`/`_nome` são desnormalizados (não há FK entre .db).
const anexosFilePath = path.join(dataDir, 'anexos.db');
let _anexos;

function setupAnexos() {
  _anexos = new DatabaseSync(anexosFilePath);
  _anexos.exec('PRAGMA journal_mode = WAL');
  _anexos.exec(`
    CREATE TABLE IF NOT EXISTS comprovante_entrega (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      id_avaliacao      INTEGER NOT NULL,
      nome_arquivo      TEXT,
      mime              TEXT,
      tamanho           INTEGER,
      conteudo          BLOB NOT NULL,
      enviado_por       INTEGER,
      enviado_por_nome  TEXT,
      criado_em         DATETIME DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_compr_aval ON comprovante_entrega(id_avaliacao);
  `);
  // Foto de perfil do usuário — mesmo padrão do comprovante (BLOB, arquivo à
  // parte): não existe upload-pra-disco em lugar nenhum deste projeto, então a
  // foto segue a mesma casa/mecânica em vez de inventar um padrão novo.
  _anexos.exec(`
    CREATE TABLE IF NOT EXISTS user_foto (
      user_id       INTEGER PRIMARY KEY,
      mime          TEXT NOT NULL,
      tamanho       INTEGER NOT NULL,
      conteudo      BLOB NOT NULL,
      atualizado_em DATETIME DEFAULT (datetime('now'))
    );
  `);
  // Nota Técnica de Avaliação de Área (Comunicados) — 1 único PDF vigente pra
  // todo mundo (não é por contrato), com assinatura digital própria — por isso
  // nunca é gerado pelo sistema, só anexado/substituído pelo master em
  // Parâmetros. Linha única (id=1, upsert) em vez de histórico: o pedido foi
  // "trocar o PDF sem depender de código", não manter versões antigas.
  _anexos.exec(`
    CREATE TABLE IF NOT EXISTS nota_tecnica (
      id                  INTEGER PRIMARY KEY CHECK (id = 1),
      nome_arquivo        TEXT,
      mime                TEXT,
      tamanho             INTEGER,
      conteudo            BLOB,
      atualizado_por      INTEGER,
      atualizado_por_nome TEXT,
      atualizado_em       DATETIME
    );
  `);
  // DETIN — PDF do contrato (1 por contrato, substituível) e PDF gerado de
  // cada análise — mesmo padrão BLOB de tudo mais neste arquivo ("não existe
  // upload-pra-disco em lugar nenhum deste projeto"). Chave é o próprio
  // id do registro em secop.db (contrato/análise), não um id próprio — só
  // existe 1 arquivo "vigente" por linha, sem histórico de versões.
  _anexos.exec(`
    CREATE TABLE IF NOT EXISTS detin_contrato_anexo (
      contrato_id         INTEGER PRIMARY KEY,
      nome_arquivo        TEXT,
      mime                TEXT,
      tamanho             INTEGER,
      conteudo            BLOB,
      atualizado_por      INTEGER,
      atualizado_por_nome TEXT,
      atualizado_em       DATETIME
    );
    CREATE TABLE IF NOT EXISTS detin_analise_pdf (
      analise_id   INTEGER PRIMARY KEY,
      nome_arquivo TEXT,
      mime         TEXT,
      tamanho      INTEGER,
      conteudo     BLOB,
      gerado_por   INTEGER,
      gerado_em    DATETIME
    );
  `);
}

setupAnexos();

const anexosDb = new Proxy({}, {
  get(_, prop) {
    const val = _anexos[prop];
    return typeof val === 'function' ? val.bind(_anexos) : val;
  }
});

// ── Boletim de Preços (arquivo separado: data/boletim.db) ────────────────────
// Espelho local, somente leitura pros consumidores, do Boletim de Preços
// coletado no SQL Server via CeasaConecta-Gateway (ver boletim-sync.js). Fica
// num arquivo à parte de propósito, mesma razão de depop.db/anexos.db: não
// inchar o secop.db com um volume que cresce todo dia (1 ano de histórico ×
// 7 mercados × ~200 produtos). A API externa (routes/boletim-externa.js) e o
// módulo de administração (routes/boletim-api.js) só leem/escrevem aqui,
// nunca no SQL Server diretamente.
const boletimFilePath = path.join(dataDir, 'boletim.db');
let _boletim;

function setupBoletim() {
  _boletim = new DatabaseSync(boletimFilePath);
  _boletim.exec('PRAGMA journal_mode = WAL');

  // Lista fechada de mercados válidos — mesma convenção de routes/secad.js no
  // Gateway (CASE fixo de unidade→cidade): "cidade" aqui é o nome curto que o
  // parceiro usa pra pedir o boletim (ex. "Contagem"), não o nome longo que a
  // procedure devolve por linha (esse vai em boletim_preco.mercado_nome_api,
  // só por referência interna).
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_mercados (
      codigo INTEGER PRIMARY KEY,
      cidade TEXT NOT NULL,
      ordem  INTEGER NOT NULL DEFAULT 0,
      ativo  INTEGER NOT NULL DEFAULT 1
    );
  `);
  [
    [214, 'Contagem', 1], [217, 'Juiz de Fora', 2], [218, 'Uberlândia', 3],
    [237, 'Caratinga', 4], [260, 'Governador Valadares', 5], [353, 'Barbacena', 6],
    [215, 'Uberaba', 7],
  ].forEach(([codigo, cidade, ordem]) => {
    try { _boletim.prepare(`INSERT INTO boletim_mercados (codigo, cidade, ordem) VALUES (?, ?, ?)`).run(codigo, cidade, ordem); } catch {}
  });

  // Chave natural (mercado_codigo, data_boletim, produto) — reprocessamento
  // (D0..D-3, 4x/dia) faz DELETE+INSERT por mercado+data (ver boletim-sync.js),
  // nunca upsert linha a linha, pela mesma razão de secad-gateway-sync.js:
  // reflete fielmente o que a procedure diz AGORA, sem lixo acumulado de
  // produto que saiu do boletim.
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_preco (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      mercado_codigo  INTEGER NOT NULL,
      data_boletim    TEXT    NOT NULL,
      produto         TEXT    NOT NULL,
      embalagem       TEXT,
      preco_min       REAL,
      preco_comum     REAL,
      preco_max       REAL,
      mercado_nome_api TEXT,
      atualizado_em   DATETIME DEFAULT (datetime('now')),
      UNIQUE (mercado_codigo, data_boletim, produto)
    );
    CREATE INDEX IF NOT EXISTS idx_boletim_preco_busca ON boletim_preco(mercado_codigo, data_boletim);
  `);

  // Histórico de cada execução do job — alimenta a tela "Sincronização" do
  // módulo admin (mercado, período, linhas lidas/gravadas, erro, duração).
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_sync_log (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      mercado_codigo  INTEGER NOT NULL,
      data_boletim    TEXT    NOT NULL,
      tipo            TEXT    NOT NULL,
      status          TEXT    NOT NULL,
      linhas_lidas    INTEGER NOT NULL DEFAULT 0,
      linhas_gravadas INTEGER NOT NULL DEFAULT 0,
      erro            TEXT,
      duracao_ms      INTEGER,
      criado_em       DATETIME DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_boletim_sync_log_busca ON boletim_sync_log(mercado_codigo, data_boletim);
  `);

  // Progresso da carga inicial (1 ano, dia a dia, por mercado) — retomável:
  // se cair no meio, o job continua de ultima_data_processada em diante, em
  // vez de recomeçar do zero.
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_carga_progresso (
      mercado_codigo         INTEGER PRIMARY KEY,
      data_inicio            TEXT    NOT NULL,
      data_fim                TEXT    NOT NULL,
      ultima_data_processada TEXT,
      concluido              INTEGER NOT NULL DEFAULT 0,
      iniciado_em            DATETIME DEFAULT (datetime('now')),
      atualizado_em          DATETIME
    );
  `);

  // Parceiros externos. A chave completa nunca é gravada — só o hash
  // (sha256) pra conferir no momento da requisição, mesmo espírito de nunca
  // guardar senha em claro. chave_prefixo é só os 8 primeiros caracteres,
  // pra identificar visualmente qual chave é qual numa lista sem poder
  // reconstruir o valor completo.
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_parceiros (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      nome                    TEXT    NOT NULL,
      chave_hash              TEXT    NOT NULL UNIQUE,
      chave_prefixo           TEXT    NOT NULL,
      ip_permitido            TEXT,
      limite_requisicoes_min  INTEGER NOT NULL DEFAULT 60,
      ativo                   INTEGER NOT NULL DEFAULT 1,
      ultimo_uso              DATETIME,
      criado_em               DATETIME DEFAULT (datetime('now')),
      criado_por              INTEGER
    );
  `);
  // Janela de validade opcional (datas, sem hora) — em branco nos dois
  // campos = sem limite, igual sempre foi antes desta coluna existir.
  try { _boletim.exec(`ALTER TABLE boletim_parceiros ADD COLUMN valido_de  DATE`); } catch {}
  try { _boletim.exec(`ALTER TABLE boletim_parceiros ADD COLUMN valido_ate DATE`); } catch {}

  // Log de consumo — leve de propósito (sem corpo de request/response),
  // retenção configurável via config.boletim_consumo_log_dias (purgado pelo
  // mesmo job de sincronização, ver boletim-sync.js).
  _boletim.exec(`
    CREATE TABLE IF NOT EXISTS boletim_consumo_log (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      parceiro_id    INTEGER,
      endpoint       TEXT,
      mercado_codigo INTEGER,
      status_http    INTEGER,
      erro           TEXT,
      criado_em      DATETIME DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_boletim_consumo_log_parceiro ON boletim_consumo_log(parceiro_id, criado_em);
  `);
}

setupBoletim();

const boletimDb = new Proxy({}, {
  get(_, prop) {
    const val = _boletim[prop];
    return typeof val === 'function' ? val.bind(_boletim) : val;
  }
});

module.exports = {
  db, setupDb, gerarNumeroProcesso,
  depopDb, setupDepop, depopFilePath,
  anexosDb, setupAnexos, anexosFilePath,
  boletimDb, setupBoletim, boletimFilePath,
};
