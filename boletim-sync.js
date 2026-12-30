// Sincroniza o Boletim de Preços dos mercados da CeasaMinas a partir do
// CeasaConecta-Gateway (procedure CeagerboletimprecoOrdemProduto, banco
// SQL Server diferente do CORPORE) — nunca chamado do navegador, só
// servidor a servidor, mesmo padrão de secad-gateway-sync.js. Usa o MESMO
// Gateway e a MESMA config de URL/chave (secad_gateway_url/
// secad_gateway_api_key) que a sincronização de concessionários já usa —
// é o mesmo serviço, só um endpoint novo nele (/boletim).
//
// 2 modos, pedido explícito do Alex:
// 1. Carga inicial (1 ano, dia a dia, por mercado) — retomável, disparada
//    manualmente pela tela de administração (nunca sozinha no boot).
// 2. Recorrente (4x/dia, horários configuráveis) — reprocessa hoje + D-1 a
//    D-3, porque preços de dias passados podem ser corrigidos na fonte.
//
// Gravação: substituição completa (DELETE+INSERT) por mercado+data a cada
// reprocessamento — mesma decisão de secad-gateway-sync.js (replica
// fielmente o que a fonte diz agora, sem lixo acumulado de produto que saiu
// do boletim). Resultset vazio (fim de semana/feriado/sem pregão) NÃO é
// erro — só fica registrado como "sem_movimento", sem mexer no que já
// estava gravado pra aquele mercado+data.
const { db, boletimDb } = require('./database');
const { enfileirar, resolverDestinatarios } = require('./mailer');

const INTERVALO_TICK_MS = 5 * 60 * 1000; // 5 min — granularidade suficiente pra bater um horário configurado tipo "07:00"
const PAUSA_ENTRE_CHAMADAS_MS = 400; // ritmo controlado pra não sobrecarregar o SQL Server de origem

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function getConfigGateway() {
  const url = db.prepare(`SELECT valor FROM config WHERE chave = 'secad_gateway_url'`).get()?.valor || '';
  const apiKey = db.prepare(`SELECT valor FROM config WHERE chave = 'secad_gateway_api_key'`).get()?.valor || '';
  return { url: url.trim(), apiKey: apiKey.trim() };
}
function configVal(chave, fallback = null) {
  const row = db.prepare(`SELECT valor FROM config WHERE chave = ?`).get(chave);
  return row && row.valor !== null && row.valor !== undefined ? row.valor : fallback;
}
function setConfig(chave, valor) {
  db.prepare(`INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`).run(chave, String(valor));
}

// ── Datas (tratadas como dia-calendário puro, sem fuso, pra não escorregar
// 1 dia por causa de horário de verão/zona) ──────────────────────────────────
function isoParaYYYYMMDD(iso) { return iso.replace(/-/g, ''); }
function yyyymmddParaIso(s) { return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`; }
function hojeIso() { return new Date().toISOString().slice(0, 10); }
function somarDiasIso(iso, dias) {
  const [a, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + dias);
  return dt.toISOString().slice(0, 10);
}

function mercadosAtivos() {
  return boletimDb.prepare(`SELECT codigo, cidade FROM boletim_mercados WHERE ativo = 1 ORDER BY ordem`).all();
}

// ── Chamada ao Gateway ────────────────────────────────────────────────────────
async function chamarGatewayBoletim(mercadoCodigo, dataYYYYMMDD) {
  const { url, apiKey } = getConfigGateway();
  if (!url || !apiKey) throw new Error('Gateway não configurado (URL e/ou chave em branco).');
  const endpoint = `${url.replace(/\/+$/, '')}/boletim?mercado=${mercadoCodigo}&data=${dataYYYYMMDD}`;
  const resposta = await fetch(endpoint, { headers: { 'X-API-Key': apiKey } });
  if (!resposta.ok) {
    let corpo = null;
    try { corpo = await resposta.json(); } catch {}
    throw new Error(`Gateway respondeu ${resposta.status}${corpo?.erro ? ` (${corpo.erro})` : ''}`);
  }
  const corpo = await resposta.json();
  return Array.isArray(corpo.itens) ? corpo.itens : [];
}

// ── Núcleo: 1 mercado, 1 data ─────────────────────────────────────────────────
const insertPreco = boletimDb.prepare(`
  INSERT OR REPLACE INTO boletim_preco
    (mercado_codigo, data_boletim, produto, embalagem, preco_min, preco_comum, preco_max, mercado_nome_api, atualizado_em)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
`);
const registrarSyncLog = boletimDb.prepare(`
  INSERT INTO boletim_sync_log (mercado_codigo, data_boletim, tipo, status, linhas_lidas, linhas_gravadas, erro, duracao_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

// Retorna { ok, status } — status: 'ok' | 'sem_movimento' | 'erro'. Falha de
// UM mercado/data nunca propaga exceção pra quem chama em lote (ver
// executarRecorrente/continuarCargaInicial) — cada chamada é isolada.
async function sincronizarMercadoData(mercadoCodigo, dataIso, tipo) {
  const inicio = Date.now();
  const dataYYYYMMDD = isoParaYYYYMMDD(dataIso);
  try {
    const itens = await chamarGatewayBoletim(mercadoCodigo, dataYYYYMMDD);
    const duracao = Date.now() - inicio;

    if (!itens.length) {
      registrarSyncLog.run(mercadoCodigo, dataIso, tipo, 'sem_movimento', 0, 0, null, duracao);
      return { ok: true, status: 'sem_movimento' };
    }

    let gravados = 0;
    boletimDb.exec('BEGIN');
    try {
      boletimDb.prepare(`DELETE FROM boletim_preco WHERE mercado_codigo = ? AND data_boletim = ?`).run(mercadoCodigo, dataIso);
      for (const item of itens) {
        if (!item.produto) continue;
        insertPreco.run(
          mercadoCodigo, dataIso, item.produto, item.embalagem || null,
          item.preco_min ?? null, item.preco_comum ?? null, item.preco_max ?? null,
          item.mercado_nome_api || null
        );
        gravados++;
      }
      boletimDb.exec('COMMIT');
    } catch (e) {
      boletimDb.exec('ROLLBACK');
      throw e;
    }

    registrarSyncLog.run(mercadoCodigo, dataIso, tipo, 'ok', itens.length, gravados, null, duracao);
    limparAlertaFalha(mercadoCodigo);
    return { ok: true, status: 'ok' };
  } catch (e) {
    const duracao = Date.now() - inicio;
    registrarSyncLog.run(mercadoCodigo, dataIso, tipo, 'erro', 0, 0, e.message, duracao);
    await verificarFalhasRepetidas(mercadoCodigo);
    return { ok: false, status: 'erro', erro: e.message };
  }
}

// ── Alerta de falha repetida (3 tentativas seguidas em erro) ──────────────────
// Dedup: 1 alerta por mercado por dia (config), pra não encher a caixa de
// entrada do admin_sistema se o Gateway ficar fora do ar um dia inteiro.
function limparAlertaFalha(mercadoCodigo) {
  setConfig(`boletim_alerta_falha_${mercadoCodigo}`, '');
}
async function verificarFalhasRepetidas(mercadoCodigo) {
  const ultimas3 = boletimDb.prepare(`
    SELECT status, erro FROM boletim_sync_log WHERE mercado_codigo = ? ORDER BY id DESC LIMIT 3
  `).all(mercadoCodigo);
  if (ultimas3.length < 3 || !ultimas3.every(l => l.status === 'erro')) return;

  const jaAvisadoHoje = configVal(`boletim_alerta_falha_${mercadoCodigo}`) === hojeIso();
  if (jaAvisadoHoje) return;

  const mercado = boletimDb.prepare(`SELECT cidade FROM boletim_mercados WHERE codigo = ?`).get(mercadoCodigo);
  enfileirar('boletim.sync.falha', {
    mercado_cidade: mercado?.cidade || String(mercadoCodigo),
    tentativas: '3',
    ultimo_erro: ultimas3[0].erro || '(sem detalhe)',
  }, resolverDestinatarios('admin_sistema', {}));
  setConfig(`boletim_alerta_falha_${mercadoCodigo}`, hojeIso());
}

// ── Recorrente: hoje + D-1 a D-3, todos os mercados ativos ────────────────────
async function executarRecorrente() {
  const mercados = mercadosAtivos();
  const dias = [0, 1, 2, 3].map(n => somarDiasIso(hojeIso(), -n));
  for (const dia of dias) {
    for (const m of mercados) {
      await sincronizarMercadoData(m.codigo, dia, 'recorrente');
      await sleep(PAUSA_ENTRE_CHAMADAS_MS);
    }
  }
  purgarConsumoLog();
}

function purgarConsumoLog() {
  const dias = parseInt(configVal('boletim_consumo_log_dias', '90'), 10) || 90;
  try { boletimDb.prepare(`DELETE FROM boletim_consumo_log WHERE criado_em < datetime('now', '-' || ? || ' days')`).run(dias); } catch {}
}

// ── Carga inicial: 1 ano, dia a dia, por mercado, retomável ───────────────────
let _cargaRodando = false;

function progressoCarga() {
  return boletimDb.prepare(`SELECT * FROM boletim_carga_progresso ORDER BY mercado_codigo`).all();
}

// Disparada manualmente (botão na tela de Sincronização) — roda em segundo
// plano, não bloqueia a requisição que a disparou. Se o servidor cair no
// meio, `ultima_data_processada` já gravado permite continuar de onde parou
// numa próxima chamada, sem reprocessar tudo de novo.
async function dispararCargaInicial() {
  if (_cargaRodando) return { ok: false, erro: 'Carga inicial já está em andamento.' };
  _cargaRodando = true;
  (async () => {
    try {
      const mercados = mercadosAtivos();
      const hoje = hojeIso();
      const umAnoAtras = somarDiasIso(hoje, -365);
      const ontem = somarDiasIso(hoje, -1); // hoje em diante fica por conta da sincronização recorrente

      for (const m of mercados) {
        let progresso = boletimDb.prepare(`SELECT * FROM boletim_carga_progresso WHERE mercado_codigo = ?`).get(m.codigo);
        if (!progresso) {
          boletimDb.prepare(`
            INSERT INTO boletim_carga_progresso (mercado_codigo, data_inicio, data_fim) VALUES (?, ?, ?)
          `).run(m.codigo, umAnoAtras, ontem);
          progresso = { mercado_codigo: m.codigo, data_inicio: umAnoAtras, data_fim: ontem, ultima_data_processada: null, concluido: 0 };
        }
        if (progresso.concluido) continue;

        let dia = progresso.ultima_data_processada ? somarDiasIso(progresso.ultima_data_processada, 1) : progresso.data_inicio;
        while (dia <= progresso.data_fim) {
          await sincronizarMercadoData(m.codigo, dia, 'carga_inicial');
          boletimDb.prepare(`
            UPDATE boletim_carga_progresso SET ultima_data_processada = ?, atualizado_em = datetime('now') WHERE mercado_codigo = ?
          `).run(dia, m.codigo);
          dia = somarDiasIso(dia, 1);
          await sleep(PAUSA_ENTRE_CHAMADAS_MS);
        }
        boletimDb.prepare(`UPDATE boletim_carga_progresso SET concluido = 1, atualizado_em = datetime('now') WHERE mercado_codigo = ?`).run(m.codigo);
      }
    } catch (e) {
      console.error('[boletim-sync] carga inicial interrompida por erro inesperado:', e.message);
    } finally {
      _cargaRodando = false;
    }
  })();
  return { ok: true };
}

function cargaEmAndamento() { return _cargaRodando; }

function diaLocalIso(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}
function horaLocalHHMM(d = new Date()) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

// ── Motor em background (mesmo padrão de mailer.js/secad-gateway-sync.js) ────
let _motorIniciado = false;
function iniciarSincronizacaoBoletim() {
  if (_motorIniciado) return;
  _motorIniciado = true;

  setInterval(() => {
    const horarios = String(configVal('boletim_sync_horarios', '07:00,10:00,13:00,16:00')).split(',').map(h => h.trim()).filter(Boolean);
    const agora = horaLocalHHMM();
    const hoje = diaLocalIso();
    const chaveHoje = `boletim_sync_executados_${hoje}`;
    const jaExecutados = new Set(String(configVal(chaveHoje, '')).split(',').filter(Boolean));

    // Compara "já passou desse horário hoje" em vez de exigir o minuto exato:
    // o setInterval conta a partir do boot do servidor, não do relógio, então
    // um tick de 5min quase nunca cai exatamente em "07:00" — exigir match
    // exato fazia o agendamento nunca disparar de verdade. Dedup por
    // (dia, horário) evita rodar de novo o mesmo horário no mesmo dia.
    for (const h of horarios) {
      if (jaExecutados.has(h) || agora < h) continue;
      jaExecutados.add(h);
      setConfig(chaveHoje, [...jaExecutados].join(','));
      executarRecorrente().catch(e => console.error(`[boletim-sync] erro na sincronização recorrente (${h}):`, e.message));
    }
  }, INTERVALO_TICK_MS);
}

// ── Visão das execuções automáticas de hoje, pra tela de administração ───────
// pendente = horário ainda não chegou; perdida = já passou e não tem log
// nenhum perto dele (servidor caiu, ou o motor nem chegou a rodar);
// falhou = rodou mas todas as tentativas no período deram erro; ok = rodou.
function execucoesAutomaticasHoje() {
  const horarios = String(configVal('boletim_sync_horarios', '07:00,10:00,13:00,16:00')).split(',').map(h => h.trim()).filter(Boolean);
  const agora = horaLocalHHMM();
  const hoje = diaLocalIso();

  const rows = boletimDb.prepare(`
    SELECT criado_em, status FROM boletim_sync_log WHERE tipo = 'recorrente' AND criado_em >= datetime('now', '-26 hours')
  `).all().map(r => {
    const d = new Date(r.criado_em.replace(' ', 'T') + 'Z');
    return { dia: diaLocalIso(d), hora: horaLocalHHMM(d), status: r.status };
  }).filter(r => r.dia === hoje);

  return horarios.map(h => {
    if (agora < h) return { horario: h, status: 'pendente' };
    // janela de até 3h depois do horário previsto — tempo de sobra pra rodar
    // todos os mercados x 4 dias (hoje + D-1..D-3) mesmo num dia lento.
    const fimJanela = String(Math.min(23, parseInt(h.slice(0, 2), 10) + 3)).padStart(2, '0') + h.slice(2);
    const janela = rows.filter(r => r.hora >= h && r.hora <= fimJanela);
    if (!janela.length) return { horario: h, status: 'perdida' };
    const erros = janela.filter(r => r.status === 'erro').length;
    return { horario: h, status: erros === janela.length ? 'falhou' : 'ok', executado_em: janela[0].hora };
  });
}

module.exports = {
  iniciarSincronizacaoBoletim, sincronizarMercadoData, executarRecorrente,
  dispararCargaInicial, cargaEmAndamento, progressoCarga, mercadosAtivos,
  hojeIso, somarDiasIso, isoParaYYYYMMDD, yyyymmddParaIso,
  execucoesAutomaticasHoje,
};
