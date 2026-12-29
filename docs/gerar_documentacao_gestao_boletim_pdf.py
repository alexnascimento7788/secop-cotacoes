# -*- coding: utf-8 -*-
# Gera docs/DOCUMENTACAO_GESTAO_BOLETIM.pdf a partir deste script. Depende de
# `reportlab` (pip install reportlab) — não faz parte das dependências do
# serviço em si, só uma ferramenta pra regenerar a documentação quando o
# módulo mudar. Rodar: python docs/gerar_documentacao_gestao_boletim_pdf.py
#
# Escopo: lado de GESTÃO (admin) do módulo "API Boletim de Preços" dentro do
# CEASA CONECTA — telas, rotas internas, sincronização, banco boletim.db,
# permissões. A API que o PARCEIRO externo consome (/api-externa/v1/...) é
# só mencionada de passagem aqui — ganha documento próprio depois.
import os
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import cm
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.platypus import (
    BaseDocTemplate, PageTemplate, Frame, Paragraph, Spacer, Table,
    TableStyle, NextPageTemplate, PageBreak, Preformatted
)
from reportlab.platypus.tableofcontents import TableOfContents

OUT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "DOCUMENTACAO_GESTAO_BOLETIM.pdf")

AZUL = colors.HexColor('#1A3F6B')
CINZA_CLARO = colors.HexColor('#F2F3F5')
CINZA_BORDA = colors.HexColor('#D6D9DE')

styles = getSampleStyleSheet()

styles.add(ParagraphStyle(
    name='CoverTitle', fontName='Helvetica-Bold', fontSize=24, leading=30,
    alignment=TA_CENTER, textColor=AZUL, spaceAfter=14,
))
styles.add(ParagraphStyle(
    name='CoverSubtitle', fontName='Helvetica', fontSize=13.5, leading=19,
    alignment=TA_CENTER, textColor=colors.HexColor('#444444'), spaceAfter=6,
))
styles.add(ParagraphStyle(
    name='CoverDate', fontName='Helvetica', fontSize=11, leading=16,
    alignment=TA_CENTER, textColor=colors.HexColor('#777777'),
))
styles.add(ParagraphStyle(
    name='TOCTitle', fontName='Helvetica-Bold', fontSize=18, leading=24,
    textColor=AZUL, spaceAfter=18,
))
styles.add(ParagraphStyle(
    name='H1Doc', fontName='Helvetica-Bold', fontSize=16, leading=20,
    textColor=AZUL, spaceBefore=4, spaceAfter=10,
))
styles.add(ParagraphStyle(
    name='H2Doc', fontName='Helvetica-Bold', fontSize=12.5, leading=16,
    textColor=colors.HexColor('#2C2C2C'), spaceBefore=12, spaceAfter=6,
))
styles.add(ParagraphStyle(
    name='BodyDoc', fontName='Helvetica', fontSize=10, leading=14.5,
    alignment=TA_LEFT, spaceAfter=6,
))
styles.add(ParagraphStyle(
    name='CodeDoc', fontName='Courier', fontSize=8.3, leading=11,
    backColor=CINZA_CLARO, borderColor=CINZA_BORDA, borderWidth=0.6,
    borderPadding=6, leftIndent=2,
))
styles.add(ParagraphStyle(
    name='TableCellHead', fontName='Helvetica-Bold', fontSize=8.7, leading=11,
    textColor=colors.white,
))
styles.add(ParagraphStyle(
    name='TableCell', fontName='Helvetica', fontSize=8.7, leading=11.5,
))
styles.add(ParagraphStyle(
    name='TableCellMono', fontName='Courier', fontSize=8.3, leading=11,
))

H1 = styles['H1Doc']
H2 = styles['H2Doc']
P = styles['BodyDoc']


def heading1(text, key):
    p = Paragraph(text, H1)
    p._bookmarkName = key
    return p


def heading2(text, key):
    p = Paragraph(text, H2)
    p._bookmarkName = key
    return p


def code_block(text):
    return Preformatted(text, styles['CodeDoc'])


def make_table(header, rows, col_widths):
    data = [[Paragraph(h, styles['TableCellHead']) for h in header]]
    for row in rows:
        data.append([Paragraph(c, styles['TableCellMono'] if i == 0 else styles['TableCell'])
                     for i, c in enumerate(row)])
    t = Table(data, colWidths=col_widths, repeatRows=1)
    t.setStyle(TableStyle([
        ('BACKGROUND', (0, 0), (-1, 0), AZUL),
        ('GRID', (0, 0), (-1, -1), 0.5, CINZA_BORDA),
        ('ROWBACKGROUNDS', (0, 1), (-1, -1), [colors.white, CINZA_CLARO]),
        ('VALIGN', (0, 0), (-1, -1), 'TOP'),
        ('LEFTPADDING', (0, 0), (-1, -1), 6),
        ('RIGHTPADDING', (0, 0), (-1, -1), 6),
        ('TOPPADDING', (0, 0), (-1, -1), 5),
        ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
    ]))
    return t


# ----------------------------------------------------------------------
# Conteudo
# ----------------------------------------------------------------------

story = []

# Capa
story.append(Spacer(1, 6.5 * cm))
story.append(Paragraph("CEASA CONECTA", styles['CoverTitle']))
story.append(Paragraph("API Boletim de Preços — Documentação de Gestão", styles['CoverSubtitle']))
story.append(Spacer(1, 0.4 * cm))
story.append(Paragraph(
    "Arquitetura, telas de administração, sincronização e permissões do módulo. "
    "(A API para o parceiro externo consumir tem documento próprio, à parte.)",
    styles['CoverSubtitle']))
story.append(Spacer(1, 2.5 * cm))
story.append(Paragraph("29 de dezembro de 2026", styles['CoverDate']))
story.append(NextPageTemplate('Conteudo'))
story.append(PageBreak())

# Indice
toc = TableOfContents()
toc.levelStyles = [
    ParagraphStyle(name='TOCLevel0', fontName='Helvetica-Bold', fontSize=11,
                   leading=18, firstLineIndent=0, leftIndent=0, textColor=AZUL),
    ParagraphStyle(name='TOCLevel1', fontName='Helvetica', fontSize=10,
                   leading=15, firstLineIndent=0, leftIndent=14,
                   textColor=colors.HexColor('#333333')),
]
story.append(Paragraph("Índice", styles['TOCTitle']))
story.append(toc)
story.append(PageBreak())

# 1. Visao geral
story.append(heading1("1. Visão geral do módulo", "sec1"))
story.append(Paragraph(
    "Módulo <b>API Boletim de Preços</b> (slug <font face='Courier'>boletim-api</font>), "
    "dentro do departamento <b>DETIN</b> no CEASA CONECTA. Função: coletar diariamente "
    "o Boletim de Preços dos mercados atacadistas da CEASAMINAS e disponibilizar esses "
    "dados, com controle de acesso por chave, para sistemas de terceiros (prefeituras, "
    "imprensa, parceiros comerciais).", P))
story.append(Paragraph(
    "O módulo tem duas faces bem separadas: a <b>gestão</b> (este documento) — telas de "
    "administração dentro do CEASA CONECTA, com login normal de usuário — e a "
    "<b>API externa</b> que o parceiro consome de fora, sem sessão, só com chave própria. "
    "Este documento cobre a gestão; a API externa é mencionada apenas estruturalmente "
    "na seção 7.", P))

# 2. Cadeia de dados
story.append(heading1("2. De onde vêm os dados (cadeia completa)", "sec2"))
story.append(Paragraph(
    "Os preços nunca são lidos do SQL Server diretamente por este sistema. A cadeia tem "
    "3 elos:", P))
cadeia = """SQL Server real (SERVERBRASIL\\itec, base CEAITEDBS0100)
      |  procedure CeagerboletimprecoOrdemProduto
      v
CeasaConecta-Gateway  (repositorio a parte, Docker/Portainer, porta 3099)
      |  GET /boletim?mercado=&data=   -- autenticado por X-API-Key INTERNA
      v
CEASA CONECTA - boletim-sync.js   (job em segundo plano, server-to-server)
      |  grava em data/boletim.db (SQLite local, DELETE+INSERT por mercado+data)
      v
Telas de gestao (este documento)  +  API externa /api-externa/v1/... (parceiro)"""
story.append(code_block(cadeia))
story.append(Paragraph(
    "Ou seja: as telas de gestão e a API do parceiro NUNCA tocam o Gateway nem o SQL "
    "Server em tempo real — elas só leem o espelho local <font face='Courier'>boletim.db</font>, "
    "que o job de sincronização mantém atualizado.", P))

# 3. Estrutura de arquivos
story.append(heading1("3. Estrutura de arquivos (neste repositório)", "sec3"))
estrutura = """Secop Cotacoes/
|-- boletim-sync.js              Motor de sincronizacao: carga inicial (1 ano,
|                                 manual) + recorrente (4x/dia, horarios
|                                 configuraveis, reprocessa hoje + D-1..D-3).
|-- routes/
|   |-- boletim-api.js            Rotas da GESTAO (sessao normal, modulo
|   |                             'boletim-api'): Painel, Sincronizacao,
|   |                             Parceiros, Consumo, Dados.
|   `-- boletim-externa.js        API do PARCEIRO (prefixo /api-externa/v1,
|                                 auth por chave propria, sem sessao) -
|                                 documento a parte.
|-- public/
|   |-- boletim-painel.html / .js
|   |-- boletim-sincronizacao.html / .js
|   |-- boletim-parceiros.html / .js
|   |-- boletim-consumo.html / .js
|   `-- boletim-dados.html / .js
`-- data/boletim.db               Arquivo SQLite a parte (mesmo padrao de
                                   depop.db/anexos.db) - nao incha o banco
                                   principal com um volume que cresce todo dia."""
story.append(code_block(estrutura))

# 4. As telas
story.append(heading1("4. As 5 telas de gestão", "sec4"))

story.append(heading2("4.1 Painel", "sec4a"))
story.append(Paragraph(
    "Visão geral: status da última sincronização por mercado (bolinha verde/amarela/"
    "vermelha), últimas falhas registradas, total de requisições de parceiros hoje, "
    "quantos parceiros estão ativos, e se uma carga inicial está em andamento.", P))

story.append(heading2("4.2 Sincronização", "sec4b"))
story.append(Paragraph(
    "Histórico das últimas 200 execuções do job (mercado, data, tipo, status, linhas "
    "lidas/gravadas, erro, duração), progresso da carga inicial por mercado "
    "(<font face='Courier'>ultima_data_processada</font>, retomável se o servidor cair no "
    "meio), e dois controles:", P))
story.append(Paragraph(
    "• <b>Carga inicial</b> — botão que dispara o job de 1 ano, dia a dia, por mercado "
    "(roda em segundo plano, nunca sozinho no boot do servidor).<br/>"
    "• <b>Reprocessamento manual</b> — escolher um mercado e um período pra forçar nova "
    "busca no Gateway, útil se algo saiu errado num dia específico.<br/>"
    "• <b>Parâmetros</b> — horários do job recorrente (padrão "
    "<font face='Courier'>07:00,10:00,13:00,16:00</font>) e dias de retenção do log de "
    "consumo (padrão 90).", P))

story.append(heading2("4.3 Parceiros e Chaves", "sec4c"))
story.append(Paragraph(
    "Cadastro de quem pode consumir a API externa. Ao criar um parceiro, a chave "
    "completa (32 bytes aleatórios) é mostrada <b>uma única vez</b>, na resposta da "
    "criação — depois disso só o hash (SHA-256) fica gravado, e a lista mostra apenas "
    "o prefixo (8 caracteres) pra identificação visual. Mesma lógica de nunca guardar "
    "senha em claro.", P))
story.append(Paragraph(
    "Cada parceiro tem: nome, IP permitido (opcional — lista separada por vírgula; "
    "em branco libera qualquer IP), limite de requisições por minuto (padrão 60) e "
    "campo ativo/inativo. Editar ou desativar não revela nem troca a chave — pra "
    "trocar a chave é preciso excluir e criar de novo.", P))

story.append(heading2("4.4 Consumo", "sec4d"))
story.append(Paragraph(
    "Relatórios sobre quem está usando a API: totais por parceiro (com contagem de "
    "erros), totais por endpoint, totais por cidade consultada, e uma lista dos "
    "últimos 100 erros (status HTTP ≥ 400) com o parceiro e o motivo. Filtrável por "
    "período e por parceiro.", P))

story.append(heading2("4.5 Dados", "sec4e"))
story.append(Paragraph(
    "Consulta direta ao que está gravado em <font face='Courier'>boletim_preco</font> — "
    "filtro por mercado, data e nome do produto (busca parcial), até 500 linhas. É a "
    "tela pra conferir \"o que a API realmente está devolvendo\" sem precisar chamar a "
    "API de fora.", P))

# 5. Sincronizacao em detalhe
story.append(heading1("5. Como funciona a sincronização", "sec5"))
story.append(Paragraph(
    "<b>Gravação</b>: substituição completa (DELETE + INSERT) por mercado+data a cada "
    "execução — nunca upsert linha a linha. Reflete fielmente o que a procedure diz "
    "agora, sem deixar lixo acumulado de produto que saiu do boletim (mesma decisão já "
    "usada na sincronização de concessionários, <font face='Courier'>secad-gateway-sync.js</font>).", P))
story.append(Paragraph(
    "<b>Resultset vazio</b> (fim de semana, feriado, sem pregão naquele mercado) "
    "<b>não é erro</b> — fica registrado como <font face='Courier'>sem_movimento</font>, sem "
    "mexer no que já estava gravado pra aquele mercado+data.", P))
story.append(Paragraph(
    "<b>Alerta de falha</b>: se um mercado falhar 3 vezes seguidas, dispara um e-mail "
    "pro admin_sistema via motor de mensageria (Admin > Comunicação) — no máximo 1 "
    "alerta por mercado por dia, pra não encher a caixa de entrada se o Gateway ficar "
    "fora do ar o dia todo.", P))
story.append(Paragraph(
    "<b>Mercados ativos hoje</b> (whitelist, mesma usada no Gateway):", P))
story.append(make_table(
    ["código", "cidade", "código", "cidade"],
    [
        ["214", "Contagem", "260", "Governador Valadares"],
        ["217", "Juiz de Fora", "353", "Barbacena"],
        ["218", "Uberlândia", "215", "Uberaba"],
        ["237", "Caratinga", "", ""],
    ],
    [2.5 * cm, 5.8 * cm, 2.5 * cm, 5.2 * cm]
))

# 6. Permissoes
story.append(heading1("6. Permissões", "sec6"))
story.append(Paragraph(
    "Módulo <font face='Courier'>boletim-api</font>, departamento DETIN. Dentro dele, 5 "
    "rotinas (uma por tela), cada uma com granularidade ver/incluir/alterar/excluir "
    "conforme o perfil do usuário:", P))
story.append(make_table(
    ["rotina", "ações possíveis"],
    [
        ["boletim-painel", "ver"],
        ["boletim-sincronizacao", "ver, incluir (disparar carga/reprocessar/mudar parâmetros)"],
        ["boletim-parceiros", "ver, incluir, alterar, excluir"],
        ["boletim-consumo", "ver"],
        ["boletim-dados", "ver"],
    ],
    [4.5 * cm, 11.5 * cm]
))
story.append(Paragraph(
    "Master e perfil \"consulta\" enxergam tudo. Qualquer outro perfil só vê o que o "
    "administrador liberou explicitamente em Admin > Perfis.", P))

# 7. A API externa (so estrutural)
story.append(heading1("7. A API externa do parceiro (visão estrutural)", "sec7"))
story.append(Paragraph(
    "Fora do escopo deste documento (terá documentação própria), mas o essencial pra "
    "contexto: vive em <font face='Courier'>routes/boletim-externa.js</font>, sob o prefixo "
    "<font face='Courier'>/api-externa/v1</font>, fora da árvore <font face='Courier'>/api/</font> "
    "de propósito — não usa sessão/cookie, autentica por cabeçalho "
    "<font face='Courier'>X-API-Key</font> própria de cada parceiro (gerada na tela "
    "Parceiros e Chaves), nunca a chave do Gateway. Hoje expõe 3 rotas somente-leitura: "
    "<font face='Courier'>GET /mercados</font>, <font face='Courier'>GET /boletim</font> "
    "(por cidade + data) e <font face='Courier'>GET /saude</font>.", P))

# 8. Situacao atual
story.append(heading1("8. Situação atual e pendências (29/12/2026)", "sec8"))
story.append(Paragraph(
    "• Carga inicial (1 ano) concluída — os 7 mercados têm histórico real gravado. "
    "No primeiro deploy houve uma falha total do Gateway (ainda na branch antiga) que "
    "fez a carga \"concluir\" com zero dado em todos os mercados; corrigido com o "
    "deploy da branch nova e reprocessamento manual do período inteiro.<br/>"
    "• O Gateway (repositório à parte) está em produção no Portainer rodando a branch "
    "<font face='Courier'>feature/boletim-precos</font> — endpoint /boletim confirmado "
    "funcionando contra o SQL Server real. Branch ainda não mergeada em "
    "<font face='Courier'>main</font> no repositório do Gateway.<br/>"
    "• Painel ganhou indicadores de falha agrupados por mercado (1 card por cidade, com "
    "contagem e status \"aberta/resolvida\"), substituindo a lista crua de execuções.<br/>"
    "• <b>Pedido em aberto</b>: trocar o parâmetro de cidade (nome) da API externa por "
    "código IBGE do município — decisão de escopo ainda pendente de confirmação, agora "
    "que a carga inicial já terminou.", P))


# ----------------------------------------------------------------------
# Templates de pagina (capa sem numero, conteudo com numero no rodape)
# ----------------------------------------------------------------------

PAGE_W, PAGE_H = A4
MARGIN = 2.2 * cm


def draw_footer(canvas_obj, doc_obj):
    canvas_obj.saveState()
    canvas_obj.setFont('Helvetica', 8.5)
    canvas_obj.setFillColor(colors.HexColor('#888888'))
    canvas_obj.drawCentredString(PAGE_W / 2, 1.1 * cm, f"Página {doc_obj.page}")
    canvas_obj.setStrokeColor(CINZA_BORDA)
    canvas_obj.line(MARGIN, 1.5 * cm, PAGE_W - MARGIN, 1.5 * cm)
    canvas_obj.setFont('Helvetica-Bold', 8)
    canvas_obj.setFillColor(AZUL)
    canvas_obj.drawString(MARGIN, PAGE_H - 1.3 * cm, "CEASA CONECTA")
    canvas_obj.setFont('Helvetica', 8)
    canvas_obj.setFillColor(colors.HexColor('#888888'))
    canvas_obj.drawRightString(PAGE_W - MARGIN, PAGE_H - 1.3 * cm, "API Boletim de Preços — Gestão")
    canvas_obj.restoreState()


def draw_cover(canvas_obj, doc_obj):
    canvas_obj.saveState()
    canvas_obj.setFillColor(AZUL)
    canvas_obj.rect(0, PAGE_H - 1.0 * cm, PAGE_W, 1.0 * cm, fill=1, stroke=0)
    canvas_obj.rect(0, 0, PAGE_W, 0.4 * cm, fill=1, stroke=0)
    canvas_obj.restoreState()


doc = BaseDocTemplate(OUT_PATH, pagesize=A4,
                       leftMargin=MARGIN, rightMargin=MARGIN,
                       topMargin=2.6 * cm, bottomMargin=2.0 * cm,
                       title="CEASA CONECTA - API Boletim de Precos - Documentacao de Gestao")

frame_full = Frame(MARGIN, 2.0 * cm, PAGE_W - 2 * MARGIN, PAGE_H - 4.6 * cm, id='full')

doc.addPageTemplates([
    PageTemplate(id='Capa', frames=[frame_full], onPage=draw_cover),
    PageTemplate(id='Conteudo', frames=[frame_full], onPage=draw_footer),
])


def afterFlowable(self, flowable):
    if hasattr(flowable, '_bookmarkName'):
        text = flowable.getPlainText()
        style_name = flowable.style.name
        level = 0 if style_name == 'H1Doc' else 1
        key = flowable._bookmarkName
        self.canv.bookmarkPage(key)
        self.notify('TOCEntry', (level, text, self.page, key))


BaseDocTemplate.afterFlowable = afterFlowable

doc.multiBuild(story)
print("PDF gerado em:", OUT_PATH)
