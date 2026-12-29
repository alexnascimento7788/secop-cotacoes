const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { db, anexosDb } = require('./database');
// Peças transversais de sessão/auth usadas pelas rotas /api/auth/* abaixo —
// o resto (registrarLog, gates de admin/módulo/rotina) só é usado dentro dos
// arquivos de rotas por módulo agora (routes/secop|secad|pac|admin.js).
const {
  getCookie, getInatividadeMinutos, renovarSessao, SESSAO_SQL, requireAuth,
  resolverPerfilId, modulosDoUsuario, registrarLog, CONSULTA_POST_OK,
} = require('./middleware');

const app = express();
// Limite padrão do body-parser é 100kb — pequeno demais pro payload JSON de
// uma importação de planilha do PAC (linhas + valores de cada coluna, já
// parseadas no navegador antes de mandar pro servidor): uma planilha real de
// setor passa fácil dos 100kb e cai em "PayloadTooLargeError" (achado
// testando a planilha real do DEPAD, 2026-09-06). 50mb cobre qualquer
// planilha realista com folga, sem impacto em nenhuma outra rota (todas as
// outras mandam corpos pequenos) — subido de 10mb pra 50mb depois da
// importação do DEPLA (Depla_2.xlsx vira ~24mb de JSON, 2026-11-05).
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Nenhuma resposta de /api/ pode ser cacheada por um proxy/CDN no meio do
// caminho (produção fica atrás de um reverse proxy em webservice2.ceasa.mg.
// gov.br) — sem isso, GETs como /api/auth/modulos podiam voltar cacheados
// com o `modulo_ativo` de ANTES de escolher o módulo, e a página bem
// recém-carregada lia esse valor velho e mandava de volta pra
// selecionar-modulo.html (efeito "fica indo e voltando"). Rotas que querem
// cache de propósito (ex.: foto de usuário) sobrescrevem isso depois, já que
// setam o header mais tarde na própria resposta.
// `Vary: Cookie` é defesa extra: mesmo se algum cache no meio do caminho
// ignorar `no-store` (proxy mal configurado), isso ainda diz que a resposta
// depende do cookie de sessão — sem isso, um cache que chaveia só pela URL
// pode servir a resposta de UM usuário pra outro (foi o caso relatado: logout
// e login com usuário diferente mostrando a sessão do usuário anterior).
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Vary', 'Cookie');
  next();
});

// Protege todas as rotas /api/ exceto /api/auth/*, /api/version (metadado
// público, sem dado sensível — precisa ficar acessível ANTES do login pra
// login.html mostrar a versão no rodapé, o mesmo endpoint que a sidebar já
// usa depois de autenticado) e /api/secad/relatorios/publico/* (página
// pública sem login, pedido do Alex 2026-10-26 — ver
// routes/secad-relatorios.js; o controle de acesso ali é por telefone/
// aparelho aprovado no Admin, não por sessão). /api-externa/* (Boletim de
// Preços pro parceiro) nem passa por aqui — ver comentário mais abaixo.
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/version'
      || req.path.startsWith('/secad/relatorios/publico/')) return next();
  requireAuth(req, res, next);
});

// /api-externa/* fica FORA de /api/ de propósito (prefixo próprio, isolado):
// `app.use('/api', ...)` do Express só intercepta o path /api OU /api/algo
// (fronteira de segmento), nunca /api-externa/algo — confirmado isoladamente
// antes de registrar. Por isso nem passa pelos 2 middlewares globais de
// /api/ logo acima (cache/Vary e requireAuth) nem pelo guard de "consulta"
// mais abaixo: tem autenticação própria por chave (ver autenticarParceiro em
// routes/boletim-externa.js), nunca sessão/cookie de usuário do sistema.
app.use(require('./routes/boletim-externa'));

// Somente leitura para o perfil "consulta" (CONSULTA_POST_OK vem de ./middleware)
app.use('/api', (req, res, next) => {
  if (!req.user || req.user.role !== 'consulta') return next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (CONSULTA_POST_OK.some(re => re.test(req.path))) return next();
  return res.status(403).json({ error: 'Usuário de consulta: acesso somente leitura.' });
});

// requireModulo / requireRotina / ROTINA_FLAGS_VALIDAS vêm de ./middleware.
// O antigo gate do SECOP por lista de prefixos (SECOP_PREFIXOS) foi substituído
// pelo `requireModulo('secop')` explícito em cada rota de routes/secop.js. O
// antigo `app.use('/api/admin', requireAdminAny)` blanket saiu daqui também —
// cada rota de routes/admin.js já leva o gate explícito (mesma decisão).

// ── Endpoints de autenticação ─────────────────────────────────────────────────

app.post('/api/auth/login', (req, res) => {
  const { username, senha } = req.body;
  if (!username || !senha) return res.status(400).json({ error: 'Dados incompletos' });

  const user = db.prepare("SELECT * FROM users WHERE username = ? AND ativo = 1").get(username);
  if (!user) return res.status(401).json({ error: 'Usuário ou senha inválidos' });

  const hash = crypto.pbkdf2Sync(senha, user.salt, 100000, 64, 'sha512').toString('hex');
  if (hash !== user.senha_hash) return res.status(401).json({ error: 'Usuário ou senha inválidos' });

  // Senha provisória (usuário recém-criado pelo admin, ou senha redefinida): cria
  // uma sessão sem módulo só pra permitir a troca e força trocar antes de entrar.
  if (user.senha_provisoria) {
    const token   = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + getInatividadeMinutos() * 60 * 1000).toISOString();
    db.prepare("INSERT INTO sessions (token, user_id, expires, modulo_ativo) VALUES (?, ?, ?, NULL)")
      .run(token, user.id, expires);
    registrarLog(req, 'AUTH', 'LOGIN', 'Login com senha provisória (troca obrigatória)', user.username, user.id);
    res.cookie('secop_sid', token, { httpOnly: true, sameSite: 'strict', maxAge: 24 * 60 * 60 * 1000 });
    return res.json({ ok: true, trocar_senha: true });
  }

  // Sem nenhum módulo liberado o usuário não entra — nem cria sessão. O admin
  // precisa conceder acesso na área de Módulos.
  const mods = modulosDoUsuario(user);
  if (!mods.length) {
    registrarLog(req, 'AUTH', 'BLOQUEADO', 'Login bloqueado: usuário sem módulo liberado', user.username, user.id);
    return res.status(403).json({ error: 'Você não tem nenhum módulo liberado. Procure o administrador do sistema.' });
  }

  // Um único módulo entra direto (já registra o módulo na sessão); vários (ou
  // master) escolhem antes de entrar — modulo_ativo fica NULL até a escolha.
  const escolher = mods.length > 1;
  const moduloInicial = escolher ? null : mods[0].slug;
  const perfilInicial = escolher ? null : resolverPerfilId(user.id, mods[0].id);

  const token   = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + getInatividadeMinutos() * 60 * 1000).toISOString();

  db.prepare("DELETE FROM sessions WHERE user_id = ? AND expires < datetime('now')").run(user.id);
  db.prepare("INSERT INTO sessions (token, user_id, expires, modulo_ativo, perfil_id) VALUES (?, ?, ?, ?, ?)")
    .run(token, user.id, expires, moduloInicial, perfilInicial);

  registrarLog(req, 'AUTH', 'LOGIN', `Login realizado`, user.username, user.id);
  if (moduloInicial) registrarLog(req, 'MODULO', 'ENTROU', `Entrou no módulo "${mods[0].nome}"`, user.username, user.id);

  res.cookie('secop_sid', token, {
    // Cookie em si dura folgado — quem controla o timeout real é sessions.expires,
    // que rola a cada requisição autenticada (ver renovarSessao)
    httpOnly: true, sameSite: 'strict', maxAge: 24 * 60 * 60 * 1000
  });
  res.json({
    ok: true, username: user.username, role: user.role,
    escolher,
    home: escolher ? null : mods[0].home
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = getCookie(req, 'secop_sid');
  if (token) {
    const session = db.prepare(`
      SELECT s.user_id, u.username FROM sessions s
      JOIN users u ON u.id = s.user_id WHERE s.token = ?
    `).get(token);
    if (session) registrarLog(req, 'AUTH', 'LOGOUT', 'Logout realizado', session.username, session.user_id);
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }
  res.clearCookie('secop_sid');
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const token = getCookie(req, 'secop_sid');
  if (!token) return res.status(401).json({ error: 'Não autenticado' });
  const session = db.prepare(SESSAO_SQL).get(token);
  if (!session) return res.status(401).json({ error: 'Não autenticado' });
  renovarSessao(token);
  let tem_foto = false;
  try { tem_foto = !!anexosDb.prepare(`SELECT 1 FROM user_foto WHERE user_id = ?`).get(session.user_id); } catch {}
  res.json({ ...session, id: session.user_id, tem_foto });
});

// Módulos que o usuário logado pode acessar + qual está ativo na sessão. Serve a
// tela de seleção de módulo e a montagem da sidebar (marca/accent) no auth.js.
// requireAuth explícito: rotas /api/auth/* são isentas do middleware global, mas
// estas precisam de req.user.
app.get('/api/auth/modulos', requireAuth, (req, res) => {
  const modulos = modulosDoUsuario(req.user);
  res.json({ modulos, modulo_ativo: req.user.modulo_ativo });
});

// Rotinas do módulo ATIVO na sessão + o que o Perfil do usuário libera em cada
// uma (ver/incluir/alterar/excluir). Usado pelo auth.js pra barrar/mostrar
// páginas de rotina dentro de um módulo (ex.: PAC Lançamento vs Gestão), um
// nível mais fundo que o módulo em si. Master e consulta veem tudo.
app.get('/api/auth/rotinas', requireAuth, (req, res) => {
  if (!req.user.modulo_ativo) return res.json({ rotinas: [] });
  const mod = db.prepare(`SELECT id FROM modulos WHERE slug = ?`).get(req.user.modulo_ativo);
  if (!mod) return res.json({ rotinas: [] });
  if (req.user.username === 'master' || req.user.role === 'consulta') {
    const rows = db.prepare(`SELECT slug, nome, ordem FROM rotinas WHERE modulo_id = ? AND ativo = 1 ORDER BY ordem`).all(mod.id);
    return res.json({ rotinas: rows.map(r => ({ ...r, ver: true, incluir: true, alterar: true, excluir: true })) });
  }
  const rows = db.prepare(`
    SELECT r.slug, r.nome, r.ordem,
           COALESCE(pr.ver, 0) AS ver, COALESCE(pr.incluir, 0) AS incluir,
           COALESCE(pr.alterar, 0) AS alterar, COALESCE(pr.excluir, 0) AS excluir
    FROM rotinas r LEFT JOIN perfil_rotinas pr ON pr.rotina_id = r.id AND pr.perfil_id = ?
    WHERE r.modulo_id = ? AND r.ativo = 1 ORDER BY r.ordem
  `).all(req.user.perfil_id, mod.id);
  res.json({ rotinas: rows });
});

// Registra o módulo escolhido na sessão. Valida que o usuário realmente tem
// acesso a ele (master pode qualquer módulo ativo).
app.post('/api/auth/selecionar-modulo', requireAuth, (req, res) => {
  const { slug } = req.body || {};
  if (!slug) return res.status(400).json({ error: 'Módulo não informado' });
  const permitido = modulosDoUsuario(req.user).find(m => m.slug === slug);
  if (!permitido) return res.status(403).json({ error: 'Você não tem acesso a este módulo' });
  const token = getCookie(req, 'secop_sid');
  const perfilId = resolverPerfilId(req.user.user_id, permitido.id);
  db.prepare(`UPDATE sessions SET modulo_ativo = ?, perfil_id = ? WHERE token = ?`).run(slug, perfilId, token);
  registrarLog(req, 'MODULO', 'ENTROU', `Entrou no módulo "${permitido.nome}"`);
  res.json({ ok: true, home: permitido.home });
});

// Reautenticação (step-up): confirma a senha do usuário JÁ logado antes de
// liberar o conteúdo de admin.html (Configurações/Lixeira) — não troca a
// sessão nem o cookie, só valida a senha de novo
app.post('/api/auth/confirmar-senha', (req, res) => {
  const token = getCookie(req, 'secop_sid');
  if (!token) return res.status(401).json({ error: 'Não autenticado' });
  const session = db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires > datetime('now') AND u.ativo = 1
  `).get(token);
  if (!session) return res.status(401).json({ error: 'Não autenticado' });
  if (session.username !== 'master' && session.role !== 'admin_sistema' && session.role !== 'admin_operacional') {
    return res.status(403).json({ error: 'Acesso restrito' });
  }
  const { senha } = req.body;
  if (!senha) return res.status(400).json({ error: 'Informe a senha' });
  const hash = crypto.pbkdf2Sync(senha, session.salt, 100000, 64, 'sha512').toString('hex');
  if (hash !== session.senha_hash) return res.status(401).json({ error: 'Senha incorreta' });
  renovarSessao(token);
  res.json({ ok: true });
});

// Troca de senha provisória no 1º acesso (usuário JÁ logado com a sessão criada
// no login provisório). Ao trocar, limpa o flag senha_provisoria e o usuário
// segue pro fluxo normal (escolha de módulo / cadastro do SECAD).
app.post('/api/auth/trocar-senha', (req, res) => {
  const token = getCookie(req, 'secop_sid');
  if (!token) return res.status(401).json({ error: 'Não autenticado' });
  const session = db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires > datetime('now') AND u.ativo = 1
  `).get(token);
  if (!session) return res.status(401).json({ error: 'Não autenticado' });

  const { senha_atual, nova_senha } = req.body || {};
  if (!nova_senha || String(nova_senha).length < 6) {
    return res.status(400).json({ error: 'A nova senha deve ter ao menos 6 caracteres.' });
  }
  // Se a senha atual for informada, confere (defesa a mais); não é obrigatória
  // porque o usuário acabou de autenticar com ela no login.
  if (senha_atual) {
    const hAtual = crypto.pbkdf2Sync(String(senha_atual), session.salt, 100000, 64, 'sha512').toString('hex');
    if (hAtual !== session.senha_hash) return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(nova_senha), salt, 100000, 64, 'sha512').toString('hex');
  db.prepare("UPDATE users SET senha_hash = ?, salt = ?, senha_provisoria = 0 WHERE id = ?").run(hash, salt, session.id);
  renovarSessao(token);
  registrarLog(req, 'AUTH', 'SENHA', 'Trocou a senha provisória no 1º acesso', session.username, session.id);
  res.json({ ok: true });
});



// Rotas do SECOP (cotações) — ver routes/secop.js
app.use(require('./routes/secop'));

// Rotas do SECAD (ex-Depop) — ver routes/secad.js
app.use(require('./routes/secad'));

// Relatórios de adesão à renovação (importação de planilha + indicadores) —
// ver routes/secad-relatorios.js
app.use(require('./routes/secad-relatorios'));

// Rotas do PAC/DEPLA (DFD) — ver routes/pac.js
app.use(require('./routes/pac'));

// Motor de importação de planilhas + Console SQL do PAC (master/admin_sistema
// só) — ver routes/pac-importacao.js
app.use(require('./routes/pac-importacao'));

// Sub-módulo DEPLA "Dados Concessionários" (planilha CORPORE + depop.db) —
// ver routes/pac-concessionarios.js
app.use(require('./routes/pac-concessionarios'));

// Rotas do DETIN (Gestão de Contratos) — ver routes/detin.js
app.use(require('./routes/detin'));

// Administração da API do Boletim de Preços (módulo 'boletim-api', sessão
// normal) — ver routes/boletim-api.js. A API que o parceiro consome é
// routes/boletim-externa.js, registrada à parte mais acima.
app.use(require('./routes/boletim-api'));

// Rotas do módulo Concessionários Cadastro — ver routes/concessionarios-cadastro.js
app.use(require('./routes/concessionarios-cadastro'));

// Rotas do módulo CPL — Comunicação Concessionários (parcelamento da
// outorga) — ver routes/cpl-comunicacao.js. Exporta também
// sincronizarNovosAceites, usada por routes/secad-relatorios.js.
app.use(require('./routes/cpl-comunicacao').router);

// Rotas de Admin (usuários/departamentos/rotinas/perfis/módulos/backup/logs +
// catálogos transversais) — ver routes/admin.js. Exporta IS_HOMOLOG também
// (só esse arquivo precisa saber se está em homolog, mas /api/version — logo
// abaixo — usa o mesmo valor no corpo da resposta).
const { router: adminRouter, IS_HOMOLOG } = require('./routes/admin');
app.use(adminRouter);

// Motor de notificação por e-mail (Admin → Comunicação) — transversal, ver
// mailer.js. Rotas de API primeiro; iniciarMotor() só liga o processamento em
// segundo plano depois que o servidor já está de pé (dentro do listen abaixo).
app.use(require('./routes/email'));

// ── Versão ───────────────────────────────────────────────────────────────────
// Precisa vir ANTES do catch-all "Serve SPA" abaixo — senão o catch-all intercepta
// /api/version primeiro (Express casa rotas na ordem de registro), o `if` dele só
// trata caminhos fora de /api e não chama next() nem responde, e a requisição
// fica pendurada pra sempre (foi isso que deixava o indicador de versão nunca
// aparecer: o fetch('/api/version') do front nunca resolvia).
app.get('/api/version', (_req, res) => {
  // Lê o arquivo direto (não require()) — require() cacheia pro resto da vida
  // do processo, então um servidor de longa duração continuaria anunciando a
  // versão de quando ele SUBIU, mesmo depois de um git pull sem reiniciar
  // (é justamente o tipo de coisa que confunde ao comparar prints/ambientes).
  let version = '?';
  try { version = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; } catch {}
  res.json({ version, homolog: IS_HOMOLOG });
});

// ── Serve SPA ─────────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
    return;
  }
  // Achado testando a remoção de /api/pac/meu-setor-default (v4.22.2): uma
  // rota /api/ que não bate em NENHUM router acima caía aqui sem resposta
  // nenhuma — a conexão ficava pendurada pra sempre em vez de dar 404.
  res.status(404).json({ error: 'Rota não encontrada' });
});

// Rede de segurança: qualquer exceção não tratada em QUALQUER rota (não só
// PAC) cai aqui em vez de virar a página HTML de erro padrão do Express —
// o frontend sempre espera `res.json()`, então uma resposta HTML nesse caso
// vira um "Erro ao X" genérico e o motivo real se perde. Precisa dos 4
// argumentos (err primeiro) pra o Express reconhecer como error handler;
// precisa vir por último, depois de toda rota/middleware normal.
app.use((err, req, res, _next) => {
  console.error('Erro não tratado:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Erro interno no servidor.' });
});

// purgarLixeira() + setInterval agora rodam dentro de routes/secop.js
// (autoexecuta ao carregar o módulo, já acontece via o require acima).

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  const { version } = require('./package.json');
  console.log(`SECOP Cotações v${version} rodando em http://localhost:${PORT}`);
  // Só depois que o servidor já está de pé — motor roda em background
  // (setInterval de 60s + job diário), nunca bloqueia o startup.
  require('./mailer').iniciarMotor();
  // Sincronização de concessionários via CeasaConecta-Gateway (ver
  // secad-gateway-sync.js) — mesmo padrão de motor em background do mailer.
  require('./secad-gateway-sync').iniciarSincronizacao();
  // Sincronização recorrente do Boletim de Preços (ver boletim-sync.js) —
  // mesmo padrão. A carga inicial (1 ano) NUNCA dispara sozinha aqui: só
  // manualmente, pela tela de administração (Sincronização).
  require('./boletim-sync').iniciarSincronizacaoBoletim();
});
