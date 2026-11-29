/* =========================================================================
   Cedy, liquidação, documento de pagamento, titularidade e notificação do sacado (D11).
   Tudo vem de parâmetros congelados na operação no aceite (Princípio 6):
     liquidacao.modo (A cedente emite o boleto | B conta escrow + boleto do banco parceiro | C declarado, sem fluxo)
     liquidacao.documentoPagamento (boleto | pix | conta)
     titularidade.momento (pagamento | assinatura)
     sacado.notificacao.modo (silencioso | cedy | financiador | confirmacao)
   Regras determinísticas; texto jurídico ILUSTRATIVO (P13, P42): nada aqui declara efeito jurídico.

   API (Cedy.engine.liq):
     config(opOuTitulo)                    { modo, comportamento, declarado, documento, titularidade, notificacao }
     gerarBoleto({banco,agencia,conta,carteira,nossoNumero,valor,vencimento})  linha digitável de 47 dígitos com DV mod10/mod11
     lerLinha(linha)                       { ok, motivos[], valor, vencimento, nossoNumero, banco, codigoBarras }
     emitirDemo(tituloId, {valor, vencimento})   boleto de demonstração "emitido no banco do cedente"
     anexarBoleto({tituloId,userId,linhaDigitavel,nossoNumero,valor,vencimento,arquivo?,parcela?})
     documentoDoTitulo(tituloId) / docsDoTitulo(tituloId) / verificarBoleto(titulo) / instrucao(titulo)
     credorAtual(opOuTitulo)               { orgId, desde, regra } (leitor único da titularidade)
     notificacaoDe(opId, sacadoId) / confirmarRecebimentoNotificacao(id, userId)
     acharPorChave(linhaExtrato, cedenteId) / chavesDoPlano(op, plano)   (conciliação por chave do documento)
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const A = E.actors;
  const now = () => C.clock.now();
  const r2 = C.round2;
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});
  const L = (E.liq = {});
  const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
  const pad = (v, n) => String(v).padStart(n, '0').slice(-n);
  const tit = (id) => db.get('titulos', id);
  const ABERTO_POS = ['paga', 'vencida', 'parcial'];
  const POS_ACEITE = ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial', 'liquidada', 'recomprada'];
  const orgNome = (id) => { const o = db.get('orgs', id); return o ? (o.fantasia || o.nome) : id; };

  /* ----------------------------- boleto: dígitos -------------------------- */
  function mod10(s) { let soma = 0; let peso = 2; for (let i = s.length - 1; i >= 0; i--) { const p = Number(s[i]) * peso; soma += p > 9 ? Math.floor(p / 10) + (p % 10) : p; peso = peso === 2 ? 1 : 2; } return (10 - (soma % 10)) % 10; }
  function mod11(s) { let soma = 0; let peso = 2; for (let i = s.length - 1; i >= 0; i--) { soma += Number(s[i]) * peso; peso = peso === 9 ? 2 : peso + 1; } const r = 11 - (soma % 11); return r === 0 || r === 10 || r === 11 ? 1 : r; }
  L.mod10 = mod10; L.mod11 = mod11;
  const diaNum = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 86400000);
  const BASE_2025 = diaNum(2025, 2, 22); const BASE_1997 = diaNum(1997, 10, 7);
  /** fator de vencimento da FEBRABAN: dias desde 07/10/1997; a partir de 22/02/2025 o fator recomeça em 1000. */
  function fatorVenc(ts) { const s = cal.sp(ts); const n = diaNum(s.y, s.m, s.d); return n >= BASE_2025 ? 1000 + ((n - BASE_2025) % 9000) : n - BASE_1997; }
  function venceDoFator(f) { const n = BASE_2025 + (f - 1000); const dt = new Date(n * 86400000); return cal.spTs(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), 0, 0, 0); }
  const sameDay = (a, b) => cal.key(a) === cal.key(b);
  /** formata os 47 dígitos como em um boleto: AAAAA.AAAAA BBBBB.BBBBBB CCCCC.CCCCCC D EEEEFFFFFFFFFF */
  L.formatarLinha = (l) => { const d = digits(l); return d.length === 47 ? `${d.slice(0, 5)}.${d.slice(5, 10)} ${d.slice(10, 15)}.${d.slice(15, 21)} ${d.slice(21, 26)}.${d.slice(26, 32)} ${d.slice(32, 33)} ${d.slice(33)}` : String(l || ''); };

  L.gerarBoleto = function ({ banco, agencia, conta, carteira = '09', nossoNumero, valor, vencimento }) {
    const b3 = pad(digits(banco), 3); const fator = pad(fatorVenc(vencimento), 4); const v10 = pad(Math.round(valor * 100), 10);
    const livre = pad(digits(agencia), 4) + pad(digits(carteira), 2) + pad(digits(nossoNumero), 11) + pad(digits(conta), 7) + '0';
    const dv = mod11(b3 + '9' + fator + v10 + livre);
    const barras = b3 + '9' + dv + fator + v10 + livre;
    const c1 = b3 + '9' + livre.slice(0, 5); const c2 = livre.slice(5, 15); const c3 = livre.slice(15, 25);
    const linha = c1 + mod10(c1) + c2 + mod10(c2) + c3 + mod10(c3) + dv + fator + v10;
    return { linhaDigitavel: linha, codigoBarras: barras, nossoNumero: pad(digits(nossoNumero), 11), banco: b3 };
  };
  /** Confere os dígitos verificadores dos três campos e o geral; extrai valor, vencimento e nosso número (layout do emissor simulado). */
  L.lerLinha = function (linha) {
    const d = digits(linha); const motivos = [];
    if (d.length !== 47) return { ok: false, motivos: ['A linha digitável precisa ter 47 dígitos (há ' + d.length + ').'] };
    const c1 = d.slice(0, 9), c2 = d.slice(10, 20), c3 = d.slice(21, 31);
    if (mod10(c1) !== Number(d[9])) motivos.push('Dígito verificador do campo 1 não confere.');
    if (mod10(c2) !== Number(d[20])) motivos.push('Dígito verificador do campo 2 não confere.');
    if (mod10(c3) !== Number(d[31])) motivos.push('Dígito verificador do campo 3 não confere.');
    const livre = c1.slice(4) + c2 + c3; const fator = d.slice(33, 37); const v10 = d.slice(37);
    const dvGeral = Number(d[32]);
    if (mod11(d.slice(0, 4) + fator + v10 + livre) !== dvGeral) motivos.push('Dígito verificador geral (código de barras) não confere.');
    const f = Number(fator);
    return { ok: !motivos.length, motivos, banco: d.slice(0, 3), valor: Number(v10) / 100, vencimento: f >= 1000 ? venceDoFator(f) : null, nossoNumero: livre.slice(6, 17), codigoBarras: d.slice(0, 4) + d[32] + fator + v10 + livre };
  };

  /* ------------------------------ configuração ---------------------------- */
  const opDe = (x) => (!x ? null : x.tituloIds ? x : x.operacaoId ? db.get('operacoes', x.operacaoId) : null);
  L.config = function (x) {
    const op = opDe(x); const t = x && !x.tituloIds ? x : null;
    const ctx = op ? { op } : t ? { produtoId: t.produto, cedenteId: t.orgId, sacadoId: t.sacadoId } : {};
    const modo = E.par.get('liquidacao.modo', ctx);
    return { modo, comportamento: modo === 'C' ? 'A' : modo, declarado: modo === 'C', documento: E.par.get('liquidacao.documentoPagamento', ctx), titularidade: E.par.get('titularidade.momento', ctx), notificacao: E.par.get('sacado.notificacao.modo', ctx) };
  };
  L.MODO_ROTULO = { A: 'A: o cedente emite o boleto', B: 'B: conta escrow, boleto do banco parceiro', C: 'C: duplicata escritural (declarado)' };
  L.DOC_ROTULO = { boleto: 'Boleto', pix: 'Chave Pix com referência única', conta: 'Dados da conta de liquidação' };
  L.NOTIF_ROTULO = { silencioso: 'Silencioso', cedy: 'A plataforma notifica', financiador: 'O financiador notifica', confirmacao: 'Notificação com confirmação de recebimento' };
  L.AVISO_C = 'Duplicata escritural: modo declarado, sem fluxo no protótipo';

  /* ------------------------------- documentos ----------------------------- */
  L.docsDoTitulo = (tid) => db.where('docsPagamento', (d) => d.tituloId === tid).sort((a, b) => a.versao - b.versao);
  L.documentoDoTitulo = (tid) => { const l = L.docsDoTitulo(tid).filter((d) => d.status !== 'substituido'); return l[l.length - 1] || null; };
  const refPix = (t) => 'CEDY-' + pad(digits((db.get('operacoes', t.operacaoId) || {}).id || ''), 4) + '-T' + digits(t.id);
  L.referenciaPix = refPix;
  const BANCOS = { '001': 'Banco do Brasil', '033': 'Santander', '104': 'Caixa Econômica', '237': 'Bradesco', '274': 'BMP (Money Plus)', '341': 'Itaú Unibanco', '756': 'Sicoob' };
  L.BANCOS = BANCOS;
  const BANCO_CED = { 'c-aurora': '341', 'c-tecnoparts': '237', 'c-sertao': '001', 'c-horizonte': '033', 'c-nova': '104', 'c-campo': '756' };
  const bancoDe = (orgId) => BANCO_CED[orgId] || ['341', '237', '001', '033', '104', '756'][C.store.hash(String(orgId)).charCodeAt(0) % 6];
  const proxId = () => 'DP-' + String(db.all('docsPagamento').length + 1).padStart(4, '0');

  /** Boleto de demonstração, como se o cedente o tivesse emitido no próprio banco (nosso número derivado da NF, único por título). */
  L.emitirDemo = function (tituloId, o) {
    o = o || {}; const t = tit(tituloId); if (!t) return null;
    const banco = bancoDe(t.orgId);
    const nn = pad(digits(t.numero), 11);
    const valor = o.valor != null ? o.valor : t.valor; const venc = o.vencimento || t.vencimento;
    const b = L.gerarBoleto({ banco, agencia: '1' + pad(digits(t.orgId) || C.store.hash(t.orgId).replace(/\D/g, ''), 3), conta: pad(C.store.hash('conta' + t.orgId).replace(/\D/g, '') || '1', 7), carteira: '09', nossoNumero: nn, valor, vencimento: venc });
    return { linhaDigitavel: b.linhaDigitavel, nossoNumero: nn, valor, vencimento: venc, banco, bancoNome: BANCOS[banco], codigoBarras: b.codigoBarras };
  };

  /**
   * Anexa o boleto de uma duplicata (título). Valida valor, vencimento, dígitos e duplicidade; grava versão e trilha (R1).
   * Status: `valido` ou `divergente` (com os motivos). Trocar um boleto cria nova versão e marca a anterior `substituido`.
   */
  L.anexarBoleto = function ({ tituloId, userId, linhaDigitavel, nossoNumero, valor, vencimento, arquivo, parcela }) {
    const t = tit(tituloId); if (!t) return fail('Título não encontrado.');
    const u = db.get('users', userId); if (!u || u.orgId !== t.orgId) return fail('Só o cedente do título anexa o boleto.', 'SEM_PERMISSAO');
    if (u.perfil === 'leitor') return fail('O perfil leitor só consulta.', 'SEM_PERMISSAO');
    const op = t.operacaoId ? db.get('operacoes', t.operacaoId) : null;
    if (!op || !['cessao', 'aguardando_pagamento', 'paga', 'parcial', 'vencida'].includes(op.status)) return fail('O boleto é anexado depois do aceite da operação.');
    if (['liquidado', 'recomprado'].includes(t.status)) return fail('Este título já foi encerrado.');
    const cfg = L.config(op);
    if (cfg.comportamento !== 'A' || cfg.documento !== 'boleto') return fail(cfg.comportamento === 'B' ? 'Neste programa o banco parceiro emite o documento de pagamento.' : 'Este programa não usa boleto anexado pelo cedente (documento: ' + L.DOC_ROTULO[cfg.documento].toLowerCase() + ').');
    const linha = digits(linhaDigitavel); const nn = digits(nossoNumero); const v = Number(valor);
    if (!linha) return fail('Informe a linha digitável.'); if (!nn) return fail('Informe o nosso número.'); if (!(v > 0)) return fail('Informe o valor do boleto.'); if (!vencimento) return fail('Informe o vencimento do boleto.');
    const esperado = parcela && Array.isArray(t.parcelas) && t.parcelas[parcela - 1] ? t.parcelas[parcela - 1].valor : t.valor;
    const motivos = [];
    const lida = L.lerLinha(linha);
    if (!lida.ok) lida.motivos.forEach((m) => motivos.push(m));
    else {
      if (Math.abs(lida.valor - v) > 0.005) motivos.push(`A linha digitável traz ${fmt.brl(lida.valor)}, diferente do valor informado (${fmt.brl(v)}).`);
      if (lida.vencimento && !sameDay(lida.vencimento, vencimento)) motivos.push(`A linha digitável traz vencimento ${fmt.date(lida.vencimento)}, diferente do informado (${fmt.date(vencimento)}).`);
    }
    if (Math.abs(v - esperado) > 0.005) motivos.push(`Valor do boleto (${fmt.brl(v)}) difere do valor do título (${fmt.brl(esperado)}).`);
    if (!sameDay(vencimento, t.vencimento)) motivos.push(`Vencimento do boleto (${fmt.date(vencimento)}) difere do vencimento do título (${fmt.date(t.vencimento)}).`);
    db.where('docsPagamento', (d) => d.status !== 'substituido' && d.tituloId !== tituloId && d.tipo === 'boleto').forEach((d) => {
      if (digits(d.nossoNumero) === nn) motivos.push(`Nosso número já usado em outro título (${(tit(d.tituloId) || {}).numero || d.tituloId}).`);
      if (digits(d.linhaDigitavel) === linha) motivos.push(`Linha digitável já usada em outro título (${(tit(d.tituloId) || {}).numero || d.tituloId}).`);
    });
    const anterior = L.documentoDoTitulo(tituloId); const versao = L.docsDoTitulo(tituloId).length + 1;
    const ced = db.get('orgs', t.orgId);
    const doc = { id: proxId(), opId: op.id, tituloId, tipo: 'boleto', origem: 'cedente', versao, status: motivos.length ? 'divergente' : 'valido', motivos, linhaDigitavel: linha, codigoBarras: lida.ok ? lida.codigoBarras : null, nossoNumero: nn, valor: r2(v), vencimento, banco: lida.banco || null, bancoNome: BANCOS[lida.banco] || null,
      beneficiario: ced.nome, beneficiarioCnpj: ced.cnpj, arquivo: arquivo || `boleto-${nn}.pdf`, simulado: true, anexadoPor: userId, anexadoEm: now(), substituiu: anterior ? anterior.id : null };
    db.batch(() => {
      if (anterior) db.patch('docsPagamento', anterior.id, { status: 'substituido', substituidoPor: doc.id, substituidoEm: now() });
      db.put('docsPagamento', doc);
      ledger.append({ actor: A.user(userId), acao: 'liquidacao.boleto_anexado', entidade: { kind: 'titulo', id: t.id }, classe: 'R1',
        resumo: `Boleto anexado ao título ${t.numero} (${op.id}): nosso número ${nn}, ${fmt.brl(v)}, vencimento ${fmt.date(vencimento)}${anterior ? ', versão ' + versao + ' substitui a anterior' : ''}. Resultado: ${doc.status}${motivos.length ? ' (' + motivos.length + ' motivo' + (motivos.length > 1 ? 's' : '') + ')' : ''}`,
        detalhe: { opId: op.id, docId: doc.id, versao, status: doc.status, motivos }, snapshot: { nossoNumero: nn, linhaDigitavel: linha, valor: v, vencimento: fmt.date(vencimento), arquivo: doc.arquivo, simulado: true } });
    });
    return ok({ doc, status: doc.status, motivos });
  };

  /** Boleto do banco parceiro (modo B): gerado sozinho, sem ação do cedente. */
  L.gerarDocsBanco = function (op) {
    const cfg = L.config(op); if (cfg.comportamento !== 'B' || cfg.documento !== 'boleto') return 0;
    const ced = db.get('orgs', op.cedenteId); const conta = ced.contaLiquidacao || {}; let n = 0;
    db.batch(() => {
      op.tituloIds.forEach((id) => {
        const t = tit(id); if (!t || L.documentoDoTitulo(id)) return;
        const nn = pad('77' + pad(digits(t.numero), 9), 11);
        const b = L.gerarBoleto({ banco: '274', agencia: conta.agencia || '0001', conta: digits(conta.conta), carteira: '09', nossoNumero: nn, valor: t.valor, vencimento: t.vencimento });
        db.put('docsPagamento', { id: proxId(), opId: op.id, tituloId: id, tipo: 'boleto', origem: 'banco_parceiro', versao: 1, status: 'valido', motivos: [], linhaDigitavel: b.linhaDigitavel, codigoBarras: b.codigoBarras, nossoNumero: nn, valor: t.valor, vencimento: t.vencimento, banco: '274', bancoNome: BANCOS['274'], beneficiario: ced.nome, beneficiarioCnpj: ced.cnpj, conta: Object.assign({}, conta), arquivo: `boleto-bmp-${nn}.pdf`, simulado: true, anexadoPor: null, anexadoEm: now() });
        n++;
      });
      if (n) ledger.append({ actor: A.motor('Banco parceiro (simulado)'), acao: 'liquidacao.documentos_banco', entidade: { kind: 'operacao', id: op.id }, classe: 'R1', resumo: `Modo B: o banco parceiro emitiu ${n} documento(s) de pagamento (boleto simulado) em ${op.id}, com a conta de liquidação de ${orgNome(op.cedenteId)} como beneficiária`, detalhe: { opId: op.id, qtd: n } });
    });
    return n;
  };

  /** Leitura para a checagem do título (D12). nivel: ok | aviso | erro | pendente. */
  L.verificarBoleto = function (titulo) {
    const t = typeof titulo === 'string' ? tit(titulo) : titulo; if (!t) return { nivel: 'pendente', msg: 'Título não encontrado.' };
    const cfg = L.config(t);
    if (cfg.documento !== 'boleto') return { nivel: 'ok', msg: 'Não se aplica: o programa usa ' + L.DOC_ROTULO[cfg.documento].toLowerCase() + '.' };
    const op = opDe(t); const doc = L.documentoDoTitulo(t.id);
    if (!doc) {
      const dias = Math.ceil((cal.startOfDay(t.vencimento) - cal.startOfDay(now())) / 86400000);
      if (op && POS_ACEITE.includes(op.status) && dias <= 2) return { nivel: 'erro', msg: dias < 0 ? 'Boleto não anexado e o título já venceu.' : 'Boleto não anexado a ' + dias + ' dia(s) do vencimento.' };
      return { nivel: 'pendente', msg: cfg.comportamento === 'B' ? 'O banco parceiro emite o boleto depois do aceite.' : 'Boleto ainda não anexado: o cedente anexa depois do aceite, até o vencimento.' };
    }
    if (doc.status === 'divergente') return { nivel: 'aviso', msg: 'Boleto divergente: ' + (doc.motivos || []).join(' ') };
    return { nivel: 'ok', msg: `Boleto válido (nosso número ${doc.nossoNumero}).` };
  };

  /**
   * Instrução de pagamento do título para o sacado, conforme o modo e o documento. `pendente` = ainda sem documento;
   * `quemFornece` diz quem precisa providenciar.
   */
  L.instrucao = function (t) {
    const op = opDe(t); const cfg = L.config(op || t); const ced = db.get('orgs', t.orgId) || {};
    const base = { modo: cfg.modo, comportamento: cfg.comportamento, declarado: cfg.declarado, tipo: cfg.documento, valor: t.valor, vencimento: t.vencimento, beneficiario: ced.nome, beneficiarioCnpj: ced.cnpj, conta: ced.contaLiquidacao || null, origem: cfg.comportamento === 'B' ? 'banco_parceiro' : 'cedente', quemFornece: cfg.comportamento === 'B' ? 'o banco parceiro' : 'o fornecedor' };
    if (cfg.documento === 'boleto') { const doc = L.documentoDoTitulo(t.id); return Object.assign(base, { doc, pendente: !doc, divergente: !!doc && doc.status === 'divergente' }); }
    if (cfg.documento === 'pix') return Object.assign(base, { pendente: false, pix: { chave: cfg.comportamento === 'B' ? 'pix-' + digits(ced.cnpj) + '@bmp-simulado' : fmt.cnpj(ced.cnpj), tipoChave: cfg.comportamento === 'B' ? 'aleatória (conta escrow, simulada)' : 'CNPJ', referencia: op ? refPix(t) : null } });
    return Object.assign(base, { pendente: false, referencia: t.numero });
  };
  L.chaveDoTitulo = function (t) {
    const op = opDe(t); const cfg = L.config(op || t);
    if (cfg.documento === 'boleto') { const d = L.documentoDoTitulo(t.id); return d ? { tipo: 'nossoNumero', valor: d.nossoNumero } : null; }
    if (cfg.documento === 'pix' && op) return { tipo: 'referencia', valor: refPix(t) };
    return null;
  };
  /** chaves de todos os títulos de uma linha do plano de pagamento do sacado (vazio se algum não tiver documento). */
  L.chavesDoPlano = function (op, p) {
    const ts = (p.tituloIds || []).map(tit).filter((t) => t && !['liquidado', 'recomprado'].includes(t.status)).sort((a, b) => a.vencimento - b.vencimento || a.valor - b.valor);
    const out = [];
    for (const t of ts) { const k = L.chaveDoTitulo(t); if (!k) return []; out.push({ tituloId: t.id, tipo: k.tipo, chave: k.valor, valorTitulo: t.valor }); }
    return out;
  };
  /** Procura o título cujo documento tem a chave da linha de extrato (nosso número ou referência única). */
  L.acharPorChave = function (linha, cedenteId) {
    let t = null; let tipo = null; let chave = null;
    const nn = digits(linha.nossoNumero);
    if (nn) {
      const d = db.where('docsPagamento', (x) => x.status !== 'substituido' && x.tipo === 'boleto' && digits(x.nossoNumero) === nn)[0];
      if (d) { t = tit(d.tituloId); tipo = 'nossoNumero'; chave = d.nossoNumero; }
    } else if (linha.referencia) {
      t = db.where('titulos', (x) => x.orgId === cedenteId && x.operacaoId && refPix(x) === linha.referencia)[0] || null; tipo = 'referencia'; chave = linha.referencia;
    }
    if (!t || t.orgId !== cedenteId) return null;
    const op = opDe(t); if (!op || !ABERTO_POS.includes(op.status) || ['liquidado', 'recomprado'].includes(t.status)) return null;
    return { titulo: t, op, tipo, chave };
  };
  L.regraRotulo = (linha) => (linha && linha.tipo === 'debito' ? 'Saída da conta, sem conciliação' : linha && linha.regra === 'direto' ? 'Valor exato de título não antecipado (CNPJ do sacado, valor e número)' : linha && linha.regra === 'nossoNumero' ? (linha.chaveDoc && linha.chaveDoc.tipo === 'referencia' ? 'Referência única do Pix' : 'Nosso número do boleto') : 'Três fatores (fonte, valor e data)');

  /* ----------------------------- titularidade ----------------------------- */
  L.REGRA = {
    inicial: 'O crédito fica com o cedente até a regra do programa passá-lo ao financiador',
    pagamento: 'Passou ao financiador quando ele pagou o cedente',
    assinatura: 'Passou ao financiador quando as duas partes assinaram a cessão',
    reversao: 'Voltou ao cedente porque a operação foi cancelada ou recusada depois da cessão',
    recompra: 'Voltou ao cedente com a recompra',
  };
  L.regraTexto = (cod, momento) => (cod === 'inicial' ? (momento === 'assinatura' ? 'Com o cedente até as duas partes assinarem a cessão' : 'Com o cedente até o financiador pagar') : (L.REGRA[cod] || cod));
  /** Leitor único da titularidade: { orgId, desde, regra } (regra = código; texto em L.regraTexto). */
  L.credorAtual = function (x) {
    const op = opDe(x); const t = x && !x.tituloIds ? x : null;
    if (!op) return { orgId: t ? t.orgId : null, desde: t ? t.criadoEm : null, regra: 'inicial' };
    const ced = op.cedenteId;
    if (['cancelada', 'expirada'].includes(op.status)) return { orgId: ced, desde: op.encerradaEm || null, regra: 'reversao' };
    if (op.status === 'recomprada' || (t && t.status === 'recomprado')) return { orgId: ced, desde: (op.recompra && op.recompra.pagaEm) || null, regra: 'recompra' };
    if (op.credor) return { orgId: op.credor.orgId, desde: op.credor.desde, regra: op.credor.regra };
    const mom = L.config(op).titularidade; const ct = op.contratoId && db.get('contratos', op.contratoId);
    if (op.financiadorId && mom === 'pagamento' && op.pagoEm) return { orgId: op.financiadorId, desde: op.pagoEm, regra: 'pagamento' };
    if (op.financiadorId && mom === 'assinatura' && ct && ct.assinadoEm) return { orgId: op.financiadorId, desde: ct.assinadoEm, regra: 'assinatura' };
    return { orgId: ced, desde: op.aceitaEm || op.criadaEm || null, regra: 'inicial' };
  };

  function mudarCredor(op, orgId, regra, actor) {
    op = db.get('operacoes', op.id); const antes = op.credor && op.credor.orgId; if (antes === orgId) return false;
    db.batch(() => {
      db.patch('operacoes', op.id, { credor: { orgId, desde: now(), regra } });
      op.tituloIds.forEach((id) => { if (tit(id)) db.patch('titulos', id, { credorId: orgId }); });
      ledger.append({ actor, acao: 'titularidade.alterada', entidade: { kind: 'operacao', id: op.id }, classe: 'R3',
        resumo: `Titularidade dos créditos de ${op.id}: ${antes ? orgNome(antes) : '—'} para ${orgNome(orgId)}. ${L.regraTexto(regra, L.config(op).titularidade)}`,
        snapshot: { de: antes || null, para: orgId, regra, momentoDoPrograma: L.config(op).titularidade } });
    });
    return true;
  }
  L.mudarCredor = mudarCredor;

  /* ------------------------- notificação do sacado ------------------------ */
  L.notificacaoDe = (opId, sacadoId) => db.where('notificacoesSacado', (n) => n.opId === opId && n.sacadoId === sacadoId && n.status !== 'revogada')[0] || null;
  const TEXTO_BASE = 'Aviso ilustrativo do protótipo (P42): não declara efeito jurídico, que depende de parecer.';
  function textoAviso(op, tits, modo) {
    const fin = db.get('orgs', op.financiadorId); const ced = db.get('orgs', op.cedenteId);
    const lista = tits.map((t) => `${t.numero} (${fmt.brl(t.valor)}, vence em ${fmt.date(t.vencimento)})`).join('; ');
    return `${TEXTO_BASE} O crédito dos títulos ${lista} foi cedido por ${ced.nome} a ${fin.nome}. Siga pagando pelo documento de pagamento indicado (boleto, Pix ou conta), na data de vencimento.` + (modo === 'confirmacao' ? ' Confirme o recebimento deste aviso no portal.' : '') + (modo === 'financiador' ? ' Aviso enviado pelo financiador.' : ' Aviso enviado pela Cedy em nome das partes.');
  }
  /** Um registro por sacado da operação, quando o crédito passa ao financiador. */
  L.notificarSacados = function (op) {
    op = db.get('operacoes', op.id); const modo = E.par.get('sacado.notificacao.modo', { op });
    const grupos = C.groupBy(op.tituloIds.map(tit).filter(Boolean), (t) => t.sacadoId);
    db.batch(() => Object.keys(grupos).forEach((sid) => {
      if (L.notificacaoDe(op.id, sid)) return;
      const tits = grupos[sid]; const silencioso = modo === 'silencioso';
      const rec = db.put('notificacoesSacado', { id: 'NS-' + String(db.all('notificacoesSacado').length + 1).padStart(4, '0'), opId: op.id, sacadoId: sid, tituloIds: tits.map((t) => t.id), credorId: op.financiadorId, modo,
        status: silencioso ? 'nao_aplicavel' : 'enviada', criadaEm: now(), enviadaEm: silencioso ? null : now(), confirmadaEm: null, confirmadaPor: null, remetente: modo === 'financiador' ? 'financiador' : 'cedy', texto: silencioso ? null : textoAviso(op, tits, modo) });
      ledger.append({ actor: A.motor('Notificação do sacado'), acao: silencioso ? 'sacado.notificacao_nao_aplicavel' : 'sacado.notificacao_enviada', entidade: { kind: 'operacao', id: op.id }, classe: 'R1',
        resumo: silencioso ? `Programa silencioso: nenhum aviso de cessão ao sacado ${orgNome(sid)} em ${op.id}` : `Aviso de cessão enviado ao sacado ${orgNome(sid)} em ${op.id} (${L.NOTIF_ROTULO[modo].toLowerCase()})`, detalhe: { notificacaoId: rec.id, modo } });
      if (!silencioso) notify.send({ to: { orgId: sid }, tipo: 'info', classe: modo === 'confirmacao' ? 'obrigatoria' : undefined, titulo: modo === 'confirmacao' ? 'Aviso de cessão: confirme o recebimento' : 'Aviso de cessão de crédito', corpo: `${fmt.plural(tits.length, 'título cedido', 'títulos cedidos')} em ${op.id}. Continue pagando pelo documento indicado.`, link: '/sacado/titulos',
        exigeAcao: modo === 'confirmacao' ? { coll: 'notificacoesSacado', id: rec.id, campo: 'status', enquanto: ['enviada'] } : null });
    }));
  };
  L.confirmarRecebimentoNotificacao = function (id, userId) {
    const n = db.get('notificacoesSacado', id); if (!n) return fail('Aviso não encontrado.');
    const u = db.get('users', userId); if (!u || u.orgId !== n.sacadoId) return fail('Só o sacado destinatário confirma o recebimento.', 'SEM_PERMISSAO');
    if (u.perfil === 'leitor') return fail('O perfil leitor só consulta.', 'SEM_PERMISSAO');
    if (n.status !== 'enviada') return fail(n.status === 'confirmada' ? 'O recebimento já foi confirmado.' : 'Este aviso não pede confirmação.');
    if (n.modo !== 'confirmacao') return fail('Este programa não pede confirmação de recebimento.');
    db.batch(() => {
      db.patch('notificacoesSacado', id, { status: 'confirmada', confirmadaEm: now(), confirmadaPor: userId });
      ledger.append({ actor: A.user(userId), acao: 'sacado.notificacao_confirmada', entidade: { kind: 'operacao', id: n.opId }, classe: 'R2', resumo: `Sacado ${orgNome(n.sacadoId)} confirmou o recebimento do aviso de cessão de ${n.opId}`, detalhe: { notificacaoId: id } });
      const op = db.get('operacoes', n.opId);
      [op.cedenteId, op.financiadorId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'sucesso', titulo: `Sacado confirmou o aviso de cessão (${n.opId})`, corpo: orgNome(n.sacadoId), link: (o === op.cedenteId ? '/cedente/operacoes/' : '/financiador/operacoes/') + n.opId }));
    });
    return ok();
  };
  function revogarNotificacoes(op) {
    db.where('notificacoesSacado', (n) => n.opId === op.id && ['enviada', 'confirmada'].includes(n.status)).forEach((n) => {
      db.patch('notificacoesSacado', n.id, { status: 'revogada', revogadaEm: now() });
      notify.send({ to: { orgId: n.sacadoId }, tipo: 'info', titulo: 'Aviso de cessão sem efeito', corpo: `O crédito de ${op.id} voltou ao fornecedor. Siga o documento de pagamento do fornecedor.`, link: '/sacado/titulos' });
    });
  }

  /* ------------------------ ganchos do ciclo da operação ------------------ */
  function wrap(nome, depois) {
    const f0 = E[nome];
    E[nome] = function () { const r = f0.apply(E, arguments); if (r && r.ok) { try { depois(r, ...arguments); } catch (e) { console.error('liq.' + nome, e); } } return r; };
  }
  wrap('aceitarLance', (r, opId) => {
    const op = db.get('operacoes', opId); const cfg = L.config(op);
    db.batch(() => {
      db.patch('operacoes', opId, { credor: { orgId: op.cedenteId, desde: now(), regra: 'inicial' } });
      op.tituloIds.forEach((id) => db.patch('titulos', id, { credorId: op.cedenteId }));
      ledger.append({ actor: A.motor('Regras de liquidação'), acao: 'liquidacao.regras_definidas', entidade: { kind: 'operacao', id: opId }, classe: 'R1',
        resumo: `Regras de liquidação congeladas em ${opId}: modo ${cfg.modo}, documento ${L.DOC_ROTULO[cfg.documento].toLowerCase()}, titularidade ${cfg.titularidade === 'assinatura' ? 'na assinatura' : 'no pagamento'}, aviso ao sacado: ${L.NOTIF_ROTULO[cfg.notificacao].toLowerCase()}`, snapshot: cfg });
    });
    L.gerarDocsBanco(db.get('operacoes', opId));
  });
  wrap('assinarContrato', (r, contratoId, parte, userId) => {
    if (!r.completo) return;
    const ct = db.get('contratos', contratoId); const op = db.get('operacoes', ct.opId);
    if (L.config(op).titularidade === 'assinatura' && mudarCredor(op, op.financiadorId, 'assinatura', A.user(userId))) L.notificarSacados(op);
  });
  wrap('registrarPagamento', (r, opId, userId) => {
    const op = db.get('operacoes', opId);
    if (L.config(op).titularidade === 'pagamento' && mudarCredor(op, op.financiadorId, 'pagamento', A.user(userId))) L.notificarSacados(op);
    L.gerarDocsBanco(op);
  });
  wrap('cancelarOperacao', () => L.sincronizar());
  /** Se a operação foi cancelada ou expirou depois de o crédito passar ao financiador, ele volta ao cedente (trilha R3) e os avisos perdem efeito. */
  L.sincronizar = function () {
    db.where('operacoes', (o) => ['cancelada', 'expirada'].includes(o.status) && o.credor && o.credor.orgId !== o.cedenteId).forEach((o) => {
      if (mudarCredor(o, o.cedenteId, 'reversao', A.sistema('Regras de liquidação'))) revogarNotificacoes(o);
    });
    // modo B: o boleto emitido pelo banco parceiro no aceite deixa de valer quando a cessão cai (o título volta ao cedente e pode ser publicado de novo)
    db.where('docsPagamento', (d) => d.origem === 'banco_parceiro' && d.status === 'valido' && ['cancelada', 'expirada'].includes((db.get('operacoes', d.opId) || {}).status)).forEach((d) => {
      db.patch('docsPagamento', d.id, { status: 'substituido', substituidoEm: now(), motivos: (d.motivos || []).concat('Operação encerrada antes do pagamento') });
    });
  };
  const tick0 = E.tick;
  E.tick = function () { tick0(); L.sincronizar(); };

  /** Semente: completa a titularidade de operações criadas sem passar pelos ganchos. */
  L.backfill = function () {
    db.where('operacoes', (o) => POS_ACEITE.includes(o.status) && !o.credor).forEach((o) => {
      const c = L.credorAtual(o); db.patch('operacoes', o.id, { credor: { orgId: c.orgId, desde: c.desde || o.aceitaEm, regra: c.regra } });
      o.tituloIds.forEach((id) => { if (tit(id) && !tit(id).credorId) db.patch('titulos', id, { credorId: c.orgId }); });
    });
  };

  E.protegerLeitura(L, ['anexarBoleto', 'confirmarRecebimentoNotificacao']);
})();
