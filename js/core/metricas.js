/* =========================================================================
   Cedy protótipo 0.1, métricas únicas (Onda 2, decisões 13, 14 e 18; E.met).
   Fonte única dos números que mais de uma tela mostra: o que o financiador tem
   "a vencer em 7 dias" e "em atraso" (separados), o que o cedente ainda recebe do
   financiador ("líquido a cair") e dos sacados ("pagamentos previstos"), a base
   dos relatórios do cedente (operações aceitas, face e líquido, média ponderada
   pela face) e a agenda de recebimentos. Também define o status derivado do
   título (vencido pela data), que Vitrine, Balcão e criação de operação respeitam.
   Só lê: nenhum escritor aqui. Regras de valor continuam em E.par.
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const now = () => C.clock.now();
  const DIA = 86400000;
  const r2 = C.round2;
  const M = (E.met = {});

  /** Janela padrão do "a vencer": hoje mais 6 dias (7 dias corridos, o dia de hoje incluído). */
  M.JANELA_DIAS = 7;
  const hoje0 = (ts) => cal.startOfDay(ts === undefined || ts === null ? now() : ts);
  const nome = (id) => { const o = db.get('orgs', id); return o ? (o.fantasia || o.nome) : id; };

  /** Horários de corte lidos da configuração (os mesmos de E.prazoPagamento): { aceite: '14h30', pagamento: '17h' }. Nenhum texto escreve o horário na mão. */
  M.corte = function () {
    const c = db.cfg(); const hh = (v) => String(v).replace(/^(\d+):00$/, '$1h').replace(':', 'h');
    return { aceite: hh(c.cutoffAceite), pagamento: hh(c.cutoffPagamento) };
  };

  /** Regras da premiação lidas dos parâmetros (E.par devolve os percentuais já em %, ex.: 10 para 10%). Chamar a cada render, nunca em nível de módulo:
   *  { indicacaoPct, gestaoPct, janelaMeses, inatividadeDias, minimo, indicacaoTxt: '10%', gestaoTxt: '30%', janelaTxt: '24 meses', inatividadeTxt: '90 dias', minimoTxt: 'R$ 100' (com centavos só se o mínimo não for inteiro) }. */
  M.regrasPremiacao = function () {
    const g = (k) => E.par.get('cfg.' + k);
    const pct = (v) => { const n = Math.round(v * 100) / 100; return fmt.pct(n, Number.isInteger(n) ? 0 : 2); };
    const indicacaoPct = g('premiacaoIndicacao'); const gestaoPct = g('premiacaoGestao');
    const janelaMeses = g('premiacaoJanelaMeses'); const inatividadeDias = g('inatividadeDias'); const minimo = g('premiacaoMinima');
    const relatorioDiaUtil = E.par.get('premiacao.relatorioDiaUtil'); const contestacaoDias = E.par.get('premiacao.contestacaoDias'); const pagamentoDia = E.par.get('premiacao.pagamentoDia'); const retencaoKycDias = E.par.get('premiacao.retencaoKycDiasMax');
    return {
      indicacaoPct, gestaoPct, janelaMeses, inatividadeDias, minimo, relatorioDiaUtil, contestacaoDias, pagamentoDia, retencaoKycDias,
      indicacaoTxt: pct(indicacaoPct), gestaoTxt: pct(gestaoPct),
      janelaTxt: fmt.plural(janelaMeses, 'mês', 'meses'), inatividadeTxt: fmt.plural(inatividadeDias, 'dia', 'dias'),
      minimoTxt: fmt.brl(minimo, { round: Number.isInteger(minimo) }),
      relatorioTxt: relatorioDiaUtil + 'º dia útil', contestacaoTxt: fmt.plural(contestacaoDias, 'dia', 'dias'), pagamentoTxt: 'dia ' + pagamentoDia, retencaoKycTxt: fmt.plural(retencaoKycDias, 'dia', 'dias'),
    };
  };

  /* ------------------------ título vencido, derivado da data (decisão 14 A) ------------------------ */
  /** Vencido = o dia do vencimento já passou (mesmo critério do sacado e da carteira do financiador). */
  E.tituloVencido = (t, ts) => !!t && !!t.vencimento && t.vencimento < hoje0(ts);
  const DERIVAVEIS = ['disponivel', 'pendencia_documento'];
  /** Status de exibição e de oferta do título: `disponivel` e `pendencia_documento` viram `vencido` pela data; os demais seguem o gravado. */
  E.statusTitulo = (t) => (t && DERIVAVEIS.includes(t.status) && E.tituloVencido(t) ? 'vencido' : (t ? t.status : undefined));
  /** Só título disponível e dentro do prazo entra em operação (Vitrine, Balcão, sugestões e Mesa). */
  E.tituloOfertavel = (t) => !!t && E.statusTitulo(t) === 'disponivel';

  /** Operação em leilão (Vitrine ou Balcão) sem nenhum título vencido pela data: só essa é ofertada. */
  E.opOfertavel = (op) => !!op && !(op.tituloIds || []).some((id) => E.tituloVencido(db.get('titulos', id)));

  const abertoTit = (t) => Math.max(0, r2((t.valor || 0) - (t.pagoParcial || 0)));
  const ENCERRADO_TIT = ['liquidado', 'recomprado', 'pago_direto'];

  /* ------------------------------ financiador (decisão 13 C) ------------------------------ */
  const OPEN_FIN = ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial'];
  /** Títulos que o financiador ainda espera receber do sacado: cedidos (operação paga) ou vencidos, com o valor em aberto. */
  M.titulosAReceberFin = function (finId) {
    const out = [];
    db.where('operacoes', (o) => o.financiadorId === finId && OPEN_FIN.includes(o.status)).forEach((op) => {
      (op.tituloIds || []).forEach((id) => {
        const t = db.get('titulos', id);
        if (t && ['cedido', 'vencido'].includes(t.status)) out.push({ op, t, aberto: abertoTit(t) });
      });
    });
    return out;
  };
  const resumir = (itens) => ({ valor: r2(C.sum(itens, (x) => x.aberto)), n: itens.length, nOps: new Set(itens.map((x) => x.op.id)).size, itens });
  const emAtrasoIt = (x, h0) => x.t.status === 'vencido' || x.t.vencimento < h0;

  /** Em atraso: o dia do vencimento já passou e o sacado não pagou. Nunca entra no "a vencer". */
  M.emAtraso = function (finId, ts) {
    const h0 = hoje0(ts);
    const r = resumir(M.titulosAReceberFin(finId).filter((x) => emAtrasoIt(x, h0)));
    r.maiorAtrasoDias = r.itens.length ? Math.max(...r.itens.map((x) => Math.max(0, cal.daysBetween(x.t.vencimento, ts === undefined ? now() : ts)))) : 0;
    return r;
  };
  /** A vencer nos próximos `dias` (hoje incluído), sem nenhum título vencido. */
  M.aVencerFin = function (finId, dias, ts) {
    dias = dias || M.JANELA_DIAS;
    const h0 = hoje0(ts);
    const r = resumir(M.titulosAReceberFin(finId).filter((x) => !emAtrasoIt(x, h0) && x.t.vencimento < h0 + dias * DIA));
    r.dias = dias; r.de = h0; r.ate = h0 + (dias - 1) * DIA;
    return r;
  };
  M.aVencer7d = (finId, ts) => M.aVencerFin(finId, 7, ts);
  /** Fluxo esperado: o atraso à parte e as próximas semanas (a primeira é exatamente o "a vencer em 7 dias"). */
  M.fluxoFin = function (finId, semanas, ts) {
    semanas = semanas || 8;
    const h0 = hoje0(ts);
    const itens = M.titulosAReceberFin(finId);
    const atraso = resumir(itens.filter((x) => emAtrasoIt(x, h0)));
    const ab = itens.filter((x) => !emAtrasoIt(x, h0));
    const sem = Array.from({ length: semanas }, (_, i) => {
      const ini = h0 + i * 7 * DIA, fim = ini + 7 * DIA;
      const r = resumir(ab.filter((x) => x.t.vencimento >= ini && x.t.vencimento < fim));
      return { ini, fim, valor: r.valor, n: r.n };
    });
    return { atraso, semanas: sem };
  };
  /** Datas de uma operação na carteira: primeiro e último vencimento entre os títulos ainda abertos e o recebimento previsto (dia útil). null se nada em aberto. */
  M.vencimentosOp = function (op, ts) {
    const abertos = (op.tituloIds || []).map((id) => db.get('titulos', id)).filter((t) => t && !ENCERRADO_TIT.includes(t.status));
    if (!abertos.length) return null;
    const v = abertos.map((t) => t.vencimento);
    const primeiro = Math.min(...v), ultimo = Math.max(...v), prevista = cal.toUtil(primeiro);
    const ref = ts === undefined ? now() : ts;
    return { primeiro, ultimo, prevista, difere: cal.key(primeiro) !== cal.key(prevista), nAbertos: abertos.length, atrasoDias: Math.max(0, cal.daysBetween(primeiro, ref)) };
  };
  M.ROTULO_VENC = 'Menor vencimento entre os títulos em aberto (dia do título). O recebimento previsto é o mesmo dia, ou o próximo dia útil quando cai em fim de semana ou feriado.';

  /* ------------------------------ cedente (decisão 13 C) ------------------------------ */
  /** Líquido que o financiador ainda vai pagar ao cedente: operações em cessão ou aguardando pagamento. Não inclui o que os sacados vão pagar. */
  M.liquidoACair = function (orgId) {
    const ops = db.where('operacoes', (o) => o.cedenteId === orgId && ['cessao', 'aguardando_pagamento'].includes(o.status));
    const parte = (lista) => ({ n: lista.length, valor: r2(C.sum(lista, (o) => o.liquido || 0)) });
    const cessao = ops.filter((o) => o.status === 'cessao');
    const aguardando = ops.filter((o) => o.status === 'aguardando_pagamento');
    return Object.assign(parte(ops), { ops, cessao: parte(cessao), aguardando: parte(aguardando), atrasadas: parte(aguardando.filter((o) => now() > o.pagamentoLimite)) });
  };

  /** Recebimento previsto de uma linha do plano do sacado: o vencimento do título, no próximo dia útil se cair em fim de semana ou feriado. */
  M.recebimentoPrevisto = (p) => cal.toUtil(E.vencimentoPlano(p));
  /**
   * Agenda única de recebimentos dos sacados (Início, Conta/Agenda e assistente). Um só critério de data: o vencimento do título
   * (E.vencimentoPlano) ajustado ao dia útil. `difere` indica que o vencimento do título e o recebimento previsto não são o mesmo dia.
   * o: { dias = 30, atrasados = false } (atrasados: o que já deveria ter entrado e ainda não entrou).
   */
  M.proximosRecebimentos = function (orgId, o) {
    o = o || {};
    const dias = o.dias || 30, h0 = hoje0(o.ts), fim = h0 + dias * DIA;
    const itens = [];
    db.where('operacoes', (op) => op.cedenteId === orgId && ['paga', 'vencida', 'parcial'].includes(op.status) && op.planoSacado).forEach((op) => {
      op.planoSacado.forEach((p) => {
        if (p.emitido) return;
        const venc = E.vencimentoPlano(p), prevista = cal.toUtil(venc), atrasado = prevista < h0;
        if (atrasado ? !o.atrasados : prevista >= fim) return;
        itens.push({ op, p, opId: op.id, sacadoId: p.sacadoId, sacado: nome(p.sacadoId), valor: p.valor, venc, prevista, difere: cal.key(venc) !== cal.key(prevista), atrasado });
      });
    });
    return itens.sort((a, b) => a.prevista - b.prevista || (a.opId < b.opId ? -1 : 1));
  };
  /** Pagamentos que os sacados vão fazer nos próximos `dias` (separado do líquido a cair do financiador). */
  M.pagamentosSacadoPrevistos = function (orgId, dias, ts) {
    dias = dias || M.JANELA_DIAS;
    const h0 = hoje0(ts);
    const todos = M.proximosRecebimentos(orgId, { dias, atrasados: true, ts });
    const itens = todos.filter((x) => !x.atrasado), atr = todos.filter((x) => x.atrasado);
    return { dias, de: h0, ate: h0 + (dias - 1) * DIA, valor: r2(C.sum(itens, (x) => x.valor)), n: itens.length, itens, atrasados: { n: atr.length, valor: r2(C.sum(atr, (x) => x.valor)), itens: atr } };
  };
  /** Texto das duas datas quando diferem ("vencimento do título" x "recebimento previsto"); um só texto quando coincidem. */
  M.textoDatas = function (it) {
    if (!it.difere) return `vence e recebe em ${fmt.date(it.venc)}`;
    return `vencimento do título ${fmt.date(it.venc)} (${fmt.weekday(it.venc)}), recebimento previsto ${fmt.date(it.prevista)} (próximo dia útil)`;
  };
  /** Aviso da janela de uma pergunta como "esta semana": de quando a quando, e como as datas são contadas. */
  M.janelaTexto = function (dias, ts) {
    dias = dias || M.JANELA_DIAS;
    const h0 = hoje0(ts);
    return `Janela: ${fmt.date(h0)} a ${fmt.date(h0 + (dias - 1) * DIA)} (${dias} dias corridos, hoje incluído, não é a semana do calendário). Vale o dia do vencimento do título; se cair em fim de semana ou feriado, o recebimento previsto é o próximo dia útil.`;
  };

  /* --------------------- base dos números do cedente (decisão 18 C) --------------------- */
  const ENCERRA_SEM_ACEITE = ['cancelada', 'expirada'];
  /** Operação aceita: tem taxa final e aceite, e não caiu (cancelada ou expirada depois do aceite não conta). */
  M.opAceita = (o) => !!(o && o.aceitaEm && o.taxaFinal && !ENCERRA_SEM_ACEITE.includes(o.status));
  /** spec: número de dias (30), 'ano' (desde 1º de janeiro) ou { dias }. Devolve { de, ate, dias, rotulo }. */
  M.periodo = function (spec, ts) {
    const ate = ts === undefined ? now() : ts;
    if (spec === 'ano') { const y = cal.sp(ate).y; return { de: cal.spTs(y, 1, 1), ate, dias: null, rotulo: `neste ano (${y})` }; }
    const dias = typeof spec === 'object' && spec ? spec.dias : spec;
    const rot = dias % 30 === 0 && dias > 30 ? `nos últimos ${dias / 30} meses` : `nos últimos ${dias} dias`;
    return { de: ate - dias * DIA, ate, dias, rotulo: rot };
  };
  const pond = (ops, f) => { const w = C.sum(ops, (o) => o.face); return w > 0 ? C.sum(ops, (o) => (f(o) || 0) * o.face) / w : null; };
  /**
   * Resumo do cedente: face e líquido lado a lado, sobre a mesma base (operações aceitas no período, inclusive em cessão e aguardando
   * pagamento), com taxa, CET e prazo ponderados pela face. Fonte do Início ("Antecipado em 30 dias") e dos Relatórios.
   */
  M.resumoOperacoes = function (orgId, spec, ts) {
    const per = M.periodo(spec, ts);
    const ops = db.where('operacoes', (o) => o.cedenteId === orgId && M.opAceita(o) && o.aceitaEm >= per.de && o.aceitaEm <= per.ate);
    const face = r2(C.sum(ops, (o) => o.face)), liquido = r2(C.sum(ops, (o) => o.liquido || 0));
    return {
      ops, n: ops.length, face, liquido, desagio: r2(C.sum(ops, (o) => o.desagio || 0)),
      taxaMedAm: ops.length ? pond(ops, (o) => o.taxaFinal) : null, cetMedAm: ops.length ? pond(ops, (o) => o.cetAm) : null, prazoMedio: ops.length ? Math.round(pond(ops, (o) => o.prazoMedio)) : null,
      de: per.de, ate: per.ate, periodo: per.rotulo,
      base: `Operações aceitas ${per.rotulo} (${fmt.date(per.de)} a ${fmt.date(per.ate)}), inclusive em assinatura e aguardando pagamento; taxa, CET e prazo ponderados pelo valor de face.`,
    };
  };
  /** Últimos `n` meses a partir de now() (o mês atual por último), com a mesma base do resumo (operações aceitas, por mês do aceite). */
  M.serieMensal = function (orgId, n, ts) {
    n = n || 6;
    const t = cal.sp(ts === undefined ? now() : ts);
    const meses = [];
    for (let i = n - 1; i >= 0; i--) {
      let m = t.m - i, y = t.y;
      while (m < 1) { m += 12; y--; }
      const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
      meses.push({ comp: `${y}-${String(m).padStart(2, '0')}`, label: cal.MES[m - 1], ini: cal.spTs(y, m, 1, 0, 0), fim: cal.spTs(ny, nm, 1, 0, 0) });
    }
    const aceitas = db.where('operacoes', (o) => o.cedenteId === orgId && M.opAceita(o));
    return meses.map((mm) => {
      const ops = aceitas.filter((o) => o.aceitaEm >= mm.ini && o.aceitaEm < mm.fim);
      return Object.assign({}, mm, { ops, n: ops.length, face: r2(C.sum(ops, (o) => o.face)), liquido: r2(C.sum(ops, (o) => o.liquido || 0)), taxaMedAm: ops.length ? r2(pond(ops, (o) => o.taxaFinal)) : null });
    });
  };

  /* ------------------------ pontualidade do sacado (decisão 15 A) ------------------------ */
  const pagoEmTit = (t) => (t.status === 'liquidado' ? t.liquidadoEm : t.status === 'pago_direto' ? t.pagoDiretoEm : null);
  /** Títulos ainda a pagar que podem estar vencidos: os demais status (validando, recusado, recomprado, pagos) ficam de fora. */
  const ABERTO_PONTUAL = ['disponivel', 'pendencia_documento', 'cedido', 'vencido'];
  /**
   * Pontualidade calculada dos títulos do sacado: fonte única do selo "Bom pagador" (Sacado, Fornecedores) e do fator de pontualidade do rating Cedy.
   * Só lê. `media` = desvio médio, em dias, entre o vencimento e o pagamento dos títulos pagos (liquidado e pago_direto); positivo é atraso, negativo
   * é adiantamento; null quando não há título pago (sem histórico). Os atrasos em aberto ficam à parte, fora da média: `vencidos` lista os títulos
   * a pagar com o vencimento passado (status vencido ou data vencida; título contestado pelo sacado não entra, como na visão do sacado), com os dias
   * de atraso até `ts` (padrão: agora), e `graves` os que passam de `maxDias`. `bom` = amostra mínima de pagos (G39), média dentro de `maxDesvio` e nenhum vencido grave.
   * Limites de E.par (sacado.bomPagadorDiasAtrasoMax, sacado.bomPagadorDesvioMedioMax e sacado.bomPagadorAmostraMinima). `texto` é o rótulo de exibição da média ('Sem histórico de pagamentos', 'X d de atraso', 'X d adiantado' ou 'No vencimento'). O rating não usa a amostra mínima.
   * Retorno: { nPagos, media, texto, vencidos, graves, maxDias, maxDesvio, amostraMin, amostraOk, desvioOk, bom }.
   */
  M.pontualidadeSacado = function (sacadoId, ts) {
    const ref = ts === undefined || ts === null ? now() : ts;
    const titulos = db.where('titulos', (t) => t.sacadoId === sacadoId);
    const pagos = titulos.filter((t) => pagoEmTit(t));
    const media = pagos.length ? C.sum(pagos, (t) => cal.daysBetween(t.vencimento, pagoEmTit(t))) / pagos.length : null;
    const par = { sacadoId };
    const maxDias = E.par.get('sacado.bomPagadorDiasAtrasoMax', par), maxDesvio = E.par.get('sacado.bomPagadorDesvioMedioMax', par), amostraMin = E.par.get('sacado.bomPagadorAmostraMinima', par);
    const aceite = (t) => (t.lastro && t.lastro.aceiteSacado) || 'silencioso';
    const vencidos = titulos
      .filter((t) => ABERTO_PONTUAL.includes(t.status) && aceite(t) !== 'contestado' && (t.status === 'vencido' || E.tituloVencido(t, ref)))
      .map((t) => ({ t, dias: cal.daysBetween(t.vencimento, ref) }));
    const graves = vencidos.filter((x) => x.dias > maxDias);
    const desvioOk = media !== null && media <= maxDesvio;
    const texto = media === null ? 'Sem histórico de pagamentos' : media > 0 ? `${fmt.num(media, 1)} d de atraso` : media < 0 ? `${fmt.num(-media, 1)} d adiantado` : 'No vencimento';
    const amostraOk = pagos.length >= amostraMin;
    return { nPagos: pagos.length, media, texto, vencidos, graves, maxDias, maxDesvio, amostraMin, amostraOk, desvioOk, bom: amostraOk && desvioOk && !graves.length };
  };

  /* ------------------------ Mesa Conciliadora x operação (FI-11) ------------------------ */
  /** Casos abertos da Mesa Conciliadora que dizem respeito a esta operação (por alocação sugerida, candidato de empate ou chave do documento). */
  M.casosAbertosDaOperacao = function (op) {
    if (!op || ['liquidada', 'recomprada', 'cancelada', 'expirada'].includes(op.status)) return [];
    return db.where('casosMesa', (c) => c.status === 'aberto' && c.cedenteId === op.cedenteId).filter((c) => {
      const s = c.sugestao || {};
      return (s.alocacoes || []).some((a) => a.opId === op.id) || (s.candidatos || []).includes(op.id) || (c.chaveDoc && (op.tituloIds || []).includes(c.chaveDoc.tituloId));
    });
  };
})();
