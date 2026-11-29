/* =========================================================================
   Cedy, motor da decisão D12: checagem do título, confirmação do sacado,
   rating por provedores e autonomia da Mesa de Operações.
   Tudo determinístico (Princípio 5): nenhuma etapa usa LLM. Parâmetros por
   E.par (Princípio 6). Os adaptadores externos (SEFAZ, registradora, SCR,
   restritivos) são SIMULADOS e declarados como tal.

   API:
     E.chk.CATALOGO, E.chk.ADAPTADORES
     E.chk.pipeline(produtoId)               etapas efetivas (programa)
     E.chk.executar(titulo, ctx)             resultado por etapa
     E.chk.aplicar(titulo, cedente)          grava t.checagem e devolve flags novas (importação)
     E.chk.etapasDe(titulo)                  etapas atuais do título (estado vivo)
     E.chk.resumoOp(op) / resumoLote(lote)   agregado por etapa
     E.chk.modoConfirmacao(t) / exigeConfirmacaoSacado(t) / confirmacaoPendente(t)
     E.chk.registrarLigacao({tituloId,userId,resultado,observacao})
     E.rating.notaPara(sacadoId, {finId, perfil, produtoId})
     E.rating.emitirCedy / definirNotaFinanciador / removerNotaFinanciador
     E.mesa.faixaDoLote / situacao / decisaoMotor / visaoDoCliente / resumo
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const E = C.engine;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const A = E.actors;
  const now = () => C.clock.now();
  const cfg = () => db.cfg();
  const r2 = C.round2;
  const DIA = 86400000;
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});
  const hashN = (str, n) => parseInt(C.store.hash(String(str)).slice(0, 8), 16) % n;
  const ehCedy = (userId) => { const u = db.get('users', userId); return !!u && u.orgId === 'org-cedy'; };

  /* ===================================================================
     RATING por provedores
     =================================================================== */
  const R = (E.rating = {});
  R.ORDEM = 'ABCD';
  R.PROVEDORES = {
    cedy: { id: 'cedy', nome: 'Cedy (determinístico)', ligado: true, fonte: 'Cálculo da Cedy a partir de dados do sacado e do histórico na plataforma' },
    financiador: { id: 'financiador', nome: 'Do financiador', ligado: true, fonte: 'Classificação carregada pelo próprio financiador (a Cedy não valida o método)' },
    externo: { id: 'externo', nome: 'Externo (declarado)', ligado: false, fonte: 'Provedor externo declarado e desligado: nenhuma nota externa é carregada' },
  };
  /** Risco do setor (0 a 100; maior = menos risco). [INFERÊNCIA]: a tabela depende de P43. */
  R.SETOR_RISCO = { Energia: 95, Telecom: 90, Siderurgia: 88, Automotivo: 85, Varejo: 72, Alimentos: 70, Imobiliário: 62, Saúde: 60, Agro: 58, Construção: 35 };
  R.PORTE = { Grande: 100, Médio: 70, Pequeno: 40 };
  R.COR = { A: 'green', B: 'teal', C: 'amber', D: 'red' };
  R.FATORES = [
    { id: 'pontualidade', rotulo: 'Pontualidade de pagamento', regra: 'Atraso médio dos títulos já pagos na Cedy (vencimento até o pagamento, em dias): cada dia acima de zero tira 6 pontos; sem título pago usa 60. Títulos vencidos em aberto não entram na média e são mostrados à parte.' },
    { id: 'restricoes', rotulo: 'Restrições cadastrais', regra: 'Sem restrição vale 100; com restrição (protesto, cadastro) vale 0.' },
    { id: 'porte', rotulo: 'Porte do sacado', regra: 'Grande 100, Médio 70, Pequeno 40; sem informação 50.' },
    { id: 'setor', rotulo: 'Risco do setor', regra: 'Tabela de risco por setor (energia e telecom no alto; construção no baixo).' },
    { id: 'concentracao', rotulo: 'Histórico na plataforma', regra: 'Títulos pagos em dia sobre o total já vencido na Cedy; sem histórico usa 70 (neutro) com peso de 3 títulos.' },
  ];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function historicoPlataforma(sacId) {
    // pago_direto (Pix exato de título não antecipado) conta como pago, com a data do pagamento direto
    const PAGO = ['liquidado', 'pago_direto'];
    const ts = db.where('titulos', (t) => t.sacadoId === sacId && [...PAGO, 'vencido', 'recomprado'].includes(t.status));
    const n = ts.length;
    const atrasados = ts.filter((t) => !PAGO.includes(t.status) || ((t.liquidadoEm || t.pagoDiretoEm) && (t.liquidadoEm || t.pagoDiretoEm) > t.vencimento + 2 * DIA)).length;
    const valor = clamp(Math.round(((n - atrasados) * 100 + 70 * 3) / (n + 3)), 0, 100);
    return { n, atrasados, valor };
  }
  const faixas = () => E.par.get('rating.cedy.faixas');
  const pesos = () => E.par.get('rating.cedy.pesos');
  const letra = (score) => { const f = faixas(); return score >= f.A ? 'A' : score >= f.B ? 'B' : score >= f.C ? 'C' : 'D'; };
  R.letraDeScore = letra;
  /** Pontuação central de cada letra (para média ponderada com notas sem score). */
  R.scoreDaLetra = (n) => { const f = faixas(); return n === 'A' ? (100 + f.A) / 2 : n === 'B' ? (f.A + f.B) / 2 : n === 'C' ? (f.B + f.C) / 2 : f.C / 2; };
  R.versaoPolitica = () => { const a = E.par.resolve('rating.cedy.pesos'); const b = E.par.resolve('rating.cedy.faixas'); return (a.versao || 'padrão') + ' / ' + (b.versao || 'padrão'); };
  R.validadeDias = () => E.par.get('rating.validadeDias');

  /** Fatores do provedor Cedy para um sacado. */
  R.fatores = function (sac) {
    const p = pesos();
    const pt = E.met.pontualidadeSacado(sac.id);
    const d = pt.media;
    const aberto = pt.vencidos.length ? `; ${pt.vencidos.length} título(s) vencido(s) em aberto, maior atraso de ${Math.max(...pt.vencidos.map((x) => x.dias))} dia(s), fora da média` : '';
    const hist = historicoPlataforma(sac.id);
    const bruto = {
      pontualidade: { valor: d === null ? 60 : clamp(Math.round(100 - 6 * Math.max(0, d)), 0, 100), detalhe: (d === null ? 'sem histórico de títulos pagos na plataforma (usa 60)' : `${d > 0 ? 'atraso' : 'pagamento'} médio de ${fmt.num(d, 1)} dia(s) em ${pt.nPagos} título(s) pago(s)`) + aberto },
      restricoes: { valor: sac.restricao ? 0 : 100, detalhe: sac.restricao ? 'restrição: ' + sac.restricao : 'sem restrição cadastral' },
      porte: { valor: R.PORTE[sac.porteSacado] !== undefined ? R.PORTE[sac.porteSacado] : 50, detalhe: sac.porteSacado ? 'porte ' + sac.porteSacado : 'porte não informado' },
      setor: { valor: R.SETOR_RISCO[sac.setor] !== undefined ? R.SETOR_RISCO[sac.setor] : 55, detalhe: sac.setor ? 'setor ' + sac.setor : 'setor não informado' },
      concentracao: { valor: hist.valor, detalhe: hist.n ? `${hist.n} título(s) vencidos na Cedy, ${hist.atrasados} com atraso` : 'sem histórico na plataforma' },
    };
    return R.FATORES.map((f) => ({ id: f.id, rotulo: f.rotulo, peso: p[f.id], valor: bruto[f.id].valor, contribuicao: r2(p[f.id] * bruto[f.id].valor / 100), detalhe: bruto[f.id].detalhe }));
  };
  /** Nota Cedy calculada agora (não grava). */
  R.calcularCedy = function (sacadoId) {
    const sac = db.get('orgs', sacadoId); if (!sac) return null;
    const fatores = R.fatores(sac);
    const score = r2(fatores.reduce((a, f) => a + f.contribuicao, 0));
    const data = now();
    return { id: null, sacadoId, provedorId: 'cedy', ownerId: null, nota: letra(score), score, fatores, fonte: R.PROVEDORES.cedy.fonte, data, validadeAte: data + R.validadeDias() * DIA, versaoPesos: R.versaoPolitica(), informativo: true, calculada: true };
  };
  const nextId = () => 'RT-' + String(db.all('ratings').length + 1).padStart(4, '0');
  /** Emite (grava) uma nova nota Cedy para o sacado. */
  R.emitirCedy = function (sacadoId, { userId, motivo, data } = {}) {
    const n = R.calcularCedy(sacadoId); if (!n) return fail('Sacado não encontrado.');
    if (data) { n.data = data; n.validadeAte = data + R.validadeDias() * DIA; }
    delete n.calculada; n.id = nextId(); n.motivo = motivo || null;
    db.put('ratings', n);
    ledger.append({ ts: data || undefined, actor: userId && db.get('users', userId) ? A.user(userId) : A.motor('Rating Cedy'), acao: 'rating.nota_emitida', entidade: { kind: 'org', id: sacadoId }, resumo: `Nota Cedy ${n.nota} (${fmt.num(n.score, 1)} pontos) emitida para ${(db.get('orgs', sacadoId) || {}).fantasia || sacadoId}, política ${n.versaoPesos}`, classe: 'R1', detalhe: { notaId: n.id, versaoPesos: n.versaoPesos, validadeAte: n.validadeAte } });
    return ok({ nota: n });
  };
  /** Classificação do financiador para um sacado (carga do próprio financiador, só o administrador). */
  R.definirNotaFinanciador = function ({ finId, sacadoId, nota, userId, data, validadeDias, fonte }) {
    if (!R.ORDEM.includes(nota) || String(nota).length !== 1) return fail('Escolha uma nota de A a D.');
    const u = db.get('users', userId); const fin = db.get('orgs', finId); const sac = db.get('orgs', sacadoId);
    if (!fin || fin.kind !== 'financiador' || !sac || sac.kind !== 'sacado') return fail('Financiador ou sacado inválido.');
    if (!C.seeding) { if (!u || u.orgId !== finId || u.perfil !== 'admin') return fail('Só o administrador do financiador carrega classificações.', 'SEM_PERMISSAO'); }
    const ts = data || now();
    const val = validadeDias || R.validadeDias();
    const rec = db.put('ratings', { id: nextId(), sacadoId, provedorId: 'financiador', ownerId: finId, nota, score: r2(R.scoreDaLetra(nota)), fatores: [{ id: 'interno', rotulo: 'Classificação interna do financiador', peso: 100, valor: r2(R.scoreDaLetra(nota)), contribuicao: r2(R.scoreDaLetra(nota)), detalhe: 'método próprio, não informado à Cedy' }], fonte: fonte || 'Carga do financiador (declarada; a Cedy não valida o método)', data: ts, validadeAte: ts + val * DIA, versaoPesos: null, informativo: true, carregadaPor: userId || null });
    ledger.append({ ts: data || undefined, actor: u ? A.user(userId) : A.sistema('Carga de classificações'), acao: 'rating.classificacao_financiador', entidade: { kind: 'org', id: sacadoId }, resumo: `${fin.fantasia || fin.nome} classificou ${sac.fantasia || sac.nome} como ${nota} (nota própria do financiador, válida até ${fmt.date(rec.validadeAte)})`, classe: 'R1', detalhe: { notaId: rec.id, finId } });
    return ok({ nota: rec });
  };
  R.removerNotaFinanciador = function ({ finId, sacadoId, userId }) {
    const u = db.get('users', userId);
    if (!u || u.orgId !== finId || u.perfil !== 'admin') return fail('Só o administrador do financiador altera classificações.', 'SEM_PERMISSAO');
    const lista = db.where('ratings', (r) => r.provedorId === 'financiador' && r.ownerId === finId && r.sacadoId === sacadoId);
    if (!lista.length) return fail('Não há classificação própria para este sacado.');
    db.batch(() => { lista.forEach((r) => db.del('ratings', r.id)); ledger.append({ actor: A.user(userId), acao: 'rating.classificacao_removida', entidade: { kind: 'org', id: sacadoId }, resumo: `Classificação própria removida de ${(db.get('orgs', sacadoId) || {}).fantasia || sacadoId} (${(db.get('orgs', finId) || {}).fantasia})`, classe: 'R1' }); });
    return ok();
  };

  const expirada = (n, ts) => !!n && n.validadeAte < (ts || now());
  /** Notas gravadas de um sacado (mais recentes primeiro). */
  R.historico = function (sacadoId, f) {
    f = f || {};
    return db.where('ratings', (r) => r.sacadoId === sacadoId && (!f.provedorId || r.provedorId === f.provedorId) && (f.ownerId === undefined || (r.ownerId || null) === (f.ownerId || null))).sort((a, b) => b.data - a.data);
  };
  /** Melhor nota do provedor: a mais recente gravada (pode estar expirada); no Cedy, nota calculada agora quando a gravada expirou. */
  function notaDoProvedor(sacadoId, prov, finId) {
    const ts = now();
    if (prov === 'cedy') {
      const g = R.historico(sacadoId, { provedorId: 'cedy' }).find((r) => r.data <= ts);
      if (g && !expirada(g, ts)) return { nota: g, expirada: false };
      return { nota: R.calcularCedy(sacadoId), expirada: false, recalculada: !!g };
    }
    if (prov === 'financiador') {
      if (!finId) return null;
      const g = R.historico(sacadoId, { provedorId: 'financiador', ownerId: finId }).find((r) => r.data <= ts);
      return g ? { nota: g, expirada: expirada(g, ts) } : null;
    }
    return null; // externo: desligado
  }
  const resumoNota = (x) => x && x.nota && ({ id: x.nota.id, provedor: x.nota.provedorId, nota: x.nota.nota, score: x.nota.score, data: x.nota.data, validadeAte: x.nota.validadeAte, expirada: !!x.expirada, fonte: x.nota.fonte, versaoPesos: x.nota.versaoPesos || null });
  function perfilAtual() {
    const s = C.store.session.get(); if (!s) return 'cedente';
    return s.role === 'financiador' ? 'financiador' : s.role === 'ops' ? 'ops' : s.role === 'sacado' ? 'sacado' : 'cedente';
  }
  const faixaSacado = (n) => (n === 'A' || n === 'B' ? 'adequado' : 'atenção');

  /**
   * Nota a mostrar ou usar, por perfil. Retorna
   * { nota, provedor, fonte, data, validadeAte, fatores, consolidacao, expirada, informativo, notas, regra, reserva, notaId, versaoPesos }.
   * perfil financiador: provedor preferido (rating.provedorFinanciador) e regra de consolidação (rating.consolidacao) sobre as notas válidas.
   */
  R.notaPara = function (sacadoId, o) {
    o = o || {};
    const sac = db.get('orgs', sacadoId); if (!sac) return null;
    const perfil = o.perfil || perfilAtual();
    const ses = C.store.session.get();
    const finId = o.finId || (perfil === 'financiador' && ses ? ses.orgId : null);
    const base = { informativo: true, sacadoId, perfil };
    const montar = (x, extra) => Object.assign({}, base, { nota: x.nota.nota, provedor: x.nota.provedorId, fonte: x.nota.fonte, data: x.nota.data, validadeAte: x.nota.validadeAte, fatores: x.nota.fatores, expirada: !!x.expirada, notaId: x.nota.id, versaoPesos: x.nota.versaoPesos || null, score: x.nota.score, recalculada: !!x.recalculada }, extra);

    if (perfil === 'sacado') {
      const exib = E.par.get('rating.exibirAoSacado', { orgId: sacadoId });
      const c = notaDoProvedor(sacadoId, 'cedy');
      if (exib === 'nada') return Object.assign({}, base, { oculto: true, exibicao: 'nada', provedor: 'cedy', consolidacao: 'provedor padrão', expirada: false });
      if (exib === 'faixa') return Object.assign({}, base, { oculto: false, exibicao: 'faixa', nota: null, faixa: faixaSacado(c.nota.nota), provedor: 'cedy', data: c.nota.data, validadeAte: c.nota.validadeAte, fatores: [], consolidacao: 'provedor padrão', expirada: false });
      return montar(c, { exibicao: 'nota', consolidacao: 'provedor padrão', regra: 'Nota do provedor Cedy.', notas: [resumoNota(c)] });
    }

    if (perfil !== 'financiador' || !finId) {
      let prov = E.par.get('rating.provedorPadrao', { produtoId: o.produtoId });
      let x = null; let nota = '';
      if (prov === 'financiador' && finId) x = notaDoProvedor(sacadoId, 'financiador', finId);
      if (!x || x.expirada) { x = notaDoProvedor(sacadoId, 'cedy'); if (prov !== 'cedy') nota = ' (provedor padrão indisponível: usada a nota Cedy)'; prov = 'cedy'; }
      return montar(x, { consolidacao: 'provedor padrão', regra: 'Nota do provedor padrão da plataforma' + nota + '.', notas: [resumoNota(x)] });
    }

    const pref = E.par.get('rating.provedorFinanciador', { orgId: finId });
    const cons = E.par.get('rating.consolidacao', { orgId: finId });
    const cand = { cedy: notaDoProvedor(sacadoId, 'cedy'), financiador: notaDoProvedor(sacadoId, 'financiador', finId), externo: null };
    const validas = ['cedy', 'financiador', 'externo'].map((p) => (cand[p] && !cand[p].expirada ? Object.assign({ prov: p }, cand[p]) : null)).filter(Boolean);
    const prefCand = cand[pref];
    const prefExpirada = !!(prefCand && prefCand.expirada);
    const notas = ['cedy', 'financiador'].map((p) => resumoNota(cand[p])).filter(Boolean);
    const rotuloProv = (p) => R.PROVEDORES[p].nome;
    if (cons === 'pior' && validas.length > 1) {
      const pior = validas.slice().sort((a, b) => R.ORDEM.indexOf(b.nota.nota) - R.ORDEM.indexOf(a.nota.nota) || (a.prov === pref ? -1 : 1))[0];
      return montar(pior, { consolidacao: 'pior', expirada: prefExpirada, notas, regra: `Pior nota entre ${validas.map((v) => rotuloProv(v.prov) + ' ' + v.nota.nota).join(' e ')}: vale ${pior.nota.nota} (${rotuloProv(pior.prov)}).`, reserva: false });
    }
    if (cons === 'media' && validas.length > 1) {
      const w = (v) => (v.prov === pref ? 2 : 1);
      const soma = validas.reduce((a, v) => a + w(v), 0);
      const score = r2(validas.reduce((a, v) => a + (v.nota.score !== undefined && v.nota.score !== null ? v.nota.score : R.scoreDaLetra(v.nota.nota)) * w(v), 0) / soma);
      const principal = validas.find((v) => v.prov === pref) || validas[0];
      return Object.assign(montar(principal, { consolidacao: 'media', expirada: prefExpirada, notas, regra: `Média ponderada (preferido peso 2, demais peso 1) de ${validas.map((v) => rotuloProv(v.prov) + ' ' + v.nota.nota).join(' e ')}: ${fmt.num(score, 1)} pontos.`, reserva: false }), { nota: letra(score), score, provedor: 'consolidada', fonte: 'Média ponderada das notas válidas dos provedores', fatores: principal.nota.fatores });
    }
    // preferido com reserva (também quando só há uma nota válida)
    let escolhida = validas.find((v) => v.prov === pref);
    let reserva = false;
    if (!escolhida) { escolhida = validas.find((v) => v.prov === 'cedy') || validas[0]; reserva = true; }
    const motivoReserva = reserva ? (prefCand ? ` A nota de ${rotuloProv(pref)} expirou em ${fmt.date(prefCand.nota.validadeAte)}: usada a reserva (${rotuloProv(escolhida.prov)}).` : ` Não há nota de ${rotuloProv(pref)} para este sacado: usada a reserva (${rotuloProv(escolhida.prov)}).`) : '';
    return montar(escolhida, { consolidacao: cons === 'preferido' ? 'preferido' : cons + ' (só um provedor válido)', expirada: prefExpirada, notas, reserva, regra: `Provedor preferido: ${rotuloProv(pref)}.${motivoReserva}` });
  };
  /** Versão curta para a trilha (qual nota e qual regra decidiram). */
  R.notaUsada = (n) => n && ({ sacadoId: n.sacadoId, nota: n.nota, provedor: n.provedor, notaId: n.notaId || null, consolidacao: n.consolidacao, regra: n.regra, expirada: !!n.expirada, reserva: !!n.reserva, data: n.data, versaoPesos: n.versaoPesos || null });
  /** Ordem de pior para melhor, para limites mínimos. */
  R.atende = (nota, minimo) => R.ORDEM.indexOf(nota || 'D') <= R.ORDEM.indexOf(minimo || 'D');
  R.rotuloFaixaSacado = faixaSacado;
  E.protegerLeitura(R, ['emitirCedy', 'definirNotaFinanciador', 'removerNotaFinanciador']);

  /* ===================================================================
     CHECAGEM do título (pipeline por programa)
     =================================================================== */
  const K = (E.chk = {});
  K.CATALOGO = [
    { id: 'regras', rotulo: 'Regras do motor (elegibilidade e lastro)', tipo: 'regra', responsavel: 'Motor de regras da Cedy', descricao: 'Ticket, prazo, chave da NF-e, duplicidade na Cedy, emitente, restrição cadastral e lastro anexado.' },
    { id: 'sefaz', rotulo: 'NF-e na SEFAZ (autorização e cancelamento)', tipo: 'adaptador', adaptador: 'sefaz', responsavel: 'Adaptador SEFAZ', descricao: 'Confere se a chave consta como autorizada e não cancelada.' },
    { id: 'registradora', rotulo: 'Registradora de duplicatas', tipo: 'adaptador', adaptador: 'registradora', responsavel: 'Adaptador de registradora', descricao: 'Procura a duplicata registrada em outra plataforma (duplicidade fora da Cedy).' },
    { id: 'scr', rotulo: 'SCR do sacado', tipo: 'adaptador', adaptador: 'scr', responsavel: 'Adaptador SCR', descricao: 'Consulta de crédito do sacado no Banco Central (exige consentimento).' },
    { id: 'restritivos', rotulo: 'Restritivos do sacado', tipo: 'adaptador', adaptador: 'restritivos', responsavel: 'Adaptador de restritivos', descricao: 'Protestos e cadastros restritivos do sacado.' },
    { id: 'boleto', rotulo: 'Boleto anexado (valor, vencimento, duplicidade)', tipo: 'regra', responsavel: 'Motor de regras da Cedy', descricao: 'Confere o boleto anexado pelo cedente quando o documento de pagamento é boleto (D11).' },
    { id: 'agente', rotulo: 'Pré-validação do agente de IA', tipo: 'agente', responsavel: 'Agente de pré-validação (só propõe)', descricao: 'O agente propõe aprovar ou recusar o lote; quem decide é a Mesa ou o motor.' },
    { id: 'confirmacao_sacado', rotulo: 'Confirmação do sacado', tipo: 'sacado', responsavel: 'Sacado', descricao: 'Silencioso, no portal ou por ligação gravada, conforme o programa, o sacado e o valor.' },
    { id: 'mesa', rotulo: 'Mesa de Operações', tipo: 'pessoa', responsavel: 'Mesa de Operações Cedy', descricao: 'Valida o lote no prazo da meta; pessoa decide, salvo faixa com autonomia liberada.' },
    { id: 'politica', rotulo: 'Política de crédito do financiador', tipo: 'financiador', responsavel: 'Cada financiador', descricao: 'Cada financiador avalia a operação contra a própria política no lance. A decisão de crédito é exclusivamente dele.' },
  ];
  const CAT = {}; K.CATALOGO.forEach((e) => { CAT[e.id] = e; });
  K.SEVERIDADES = { bloqueia: 'Bloqueia', avisa: 'Avisa', registra: 'Só registra' };
  K.TIPOS = { regra: 'Regra', adaptador: 'Adaptador', agente: 'Agente', pessoa: 'Pessoa', sacado: 'Sacado', financiador: 'Financiador' };
  K.ADAPTADORES = [
    { id: 'sefaz', nome: 'SEFAZ (consulta de NF-e)', ligado: true, real: false, entrada: 'chave de acesso', fonte: 'Simulação determinística pelo hash da chave de acesso. Nenhuma consulta é feita à SEFAZ.', efeito: 'Algumas chaves resultam em NF-e cancelada (simulado).' },
    { id: 'registradora', nome: 'Registradora de duplicatas', ligado: true, real: false, entrada: 'chave de acesso', fonte: 'Simulação determinística pelo hash da chave. Nenhuma registradora é consultada.', efeito: 'Raras chaves resultam em duplicata já registrada em outra plataforma (simulado).' },
    { id: 'scr', nome: 'SCR do Banco Central', ligado: true, real: false, entrada: 'CNPJ do sacado', fonte: 'Simulação a partir do cadastro e da pontualidade do sacado. Sem consulta e sem consentimento do sacado.', efeito: 'Aviso quando o sacado tem restrição ou atraso médio elevado (simulado).' },
    { id: 'restritivos', nome: 'Restritivos do sacado', ligado: true, real: false, entrada: 'CNPJ do sacado', fonte: 'Cadastro da própria Cedy (restrição registrada). Nenhum bureau é consultado.', efeito: 'Erro quando o sacado tem restrição cadastral registrada na Cedy.' },
    { id: 'bureau', nome: 'Bureau externo de rating', ligado: false, real: false, entrada: 'CNPJ do sacado', fonte: 'Declarado e desligado: nenhuma nota externa é carregada.', efeito: 'Nenhum. O provedor "Externo" do rating fica indisponível.' },
  ];
  const ADP = {}; K.ADAPTADORES.forEach((a) => { ADP[a.id] = a; });

  /** Pipeline efetivo do programa: catálogo + liga/desliga e severidade vindos de checagem.pipeline. */
  K.pipeline = function (produtoId, ctx) {
    const lista = E.par.get('checagem.pipeline', Object.assign({ produtoId }, ctx || {})) || [];
    const por = {}; lista.forEach((x) => { por[x.id] = x; });
    return K.CATALOGO.map((c) => {
      const p = por[c.id] || { severidade: 'registra', ativo: true };
      return Object.assign({}, c, { severidade: p.severidade, ativo: p.ativo !== false });
    });
  };
  K.rotuloSev = (s) => K.SEVERIDADES[s] || s;

  /* ---- simulação dos adaptadores (determinística; sem acertos durante o seed) ---- */
  const chaveBase = (chave) => String(chave).slice(0, 34);
  K.simular = {
    sefaz(chave) {
      if (!chave) return { resultado: 'aviso', msg: 'Sem chave de acesso: a NF-e não foi consultada na SEFAZ.' };
      if (!E.chaveValida(chave)) return { resultado: 'erro', msg: 'Chave inválida: não há consulta possível à SEFAZ.' };
      if (!C.seeding && hashN(chaveBase(chave) + '|sefaz', 40) === 0) return { resultado: 'erro', msg: 'NF-e cancelada na SEFAZ (resultado simulado).' };
      return { resultado: 'ok', msg: 'NF-e autorizada e sem cancelamento (resultado simulado).' };
    },
    registradora(chave) {
      if (!chave) return { resultado: 'nao_aplicavel', msg: 'Sem chave de acesso: duplicata não procurada em registradora.' };
      if (!C.seeding && hashN(chaveBase(chave) + '|reg', 60) === 0) return { resultado: 'erro', msg: 'Duplicata já registrada em outra plataforma (resultado simulado).' };
      return { resultado: 'ok', msg: 'Nenhum registro em outra plataforma (resultado simulado).' };
    },
    scr(sac) {
      if (!sac) return { resultado: 'pendente', msg: 'Sacado novo: a consulta ao SCR fica com a Mesa de Operações.' };
      if (sac.restricao) return { resultado: 'aviso', msg: 'Apontamento de restrição no SCR (resultado simulado).' };
      { const pt = E.met.pontualidadeSacado(sac.id); if (pt.media !== null && pt.media >= 10) return { resultado: 'aviso', msg: `Atraso médio de ${fmt.num(pt.media, 1)} dias nos ${pt.nPagos} título(s) pago(s) na Cedy (resultado simulado).` }; }
      return { resultado: 'ok', msg: 'Sem apontamentos relevantes no SCR (resultado simulado).' };
    },
    restritivos(sac) {
      if (!sac) return { resultado: 'pendente', msg: 'Sacado novo: restritivos consultados pela Mesa de Operações.' };
      if (sac.restricao) return { resultado: 'erro', msg: 'Restrição cadastral registrada: ' + sac.restricao + '.' };
      return { resultado: 'ok', msg: 'Sem restrição registrada na Cedy (nenhum bureau consultado).' };
    },
  };
  /** Gera uma chave válida cujo resultado simulado da SEFAZ é o pedido (demonstração e testes). */
  K.exemploChave = function (cnpj, resultado) {
    const alvo = resultado === 'cancelada' ? 'erro' : 'ok';
    const prev = C.seeding; C.seeding = false;
    try {
      for (let n = 900001; n < 990000; n++) {
        const ch = E.gerarChave({ uf: 35, aamm: '2611', cnpj, numero: n });
        if (K.simular.sefaz(ch).resultado === alvo) return ch;
      }
    } finally { C.seeding = prev; }
    return null;
  };

  const LOTE_DO = (t) => (t.loteId ? db.get('lotes', t.loteId) : null);
  const propostaDoLote = (loteId) => db.all('propostas').filter((p) => p.entidade && p.entidade.kind === 'lote' && p.entidade.id === loteId && p.tipo === 'aprovar_lote').sort((a, b) => b.ts - a.ts)[0] || null;

  /** Resultado de uma etapa para o título. flags = flags das regras já calculadas. */
  function avaliarEtapa(et, t, c) {
    const ts = now();
    const base = { id: et.id, rotulo: et.rotulo, tipo: et.tipo, responsavel: et.responsavel, severidade: et.severidade, real: et.tipo !== 'adaptador', ts };
    if (!et.ativo) return Object.assign(base, { resultado: 'nao_aplicavel', msg: 'Etapa desligada neste programa.' });
    const sac = db.get('orgs', t.sacadoId);
    const flags = c.flags || [];
    if (et.id === 'regras') {
      const er = flags.filter((f) => f.nivel === 'erro' && !f.checagem); const av = flags.filter((f) => f.nivel === 'aviso' && !f.checagem);
      return Object.assign(base, er.length ? { resultado: 'erro', msg: er[0].msg + (er.length > 1 ? ` (+${er.length - 1})` : '') } : av.length ? { resultado: 'aviso', msg: av[0].msg + (av.length > 1 ? ` (+${av.length - 1})` : '') } : { resultado: 'ok', msg: 'Todas as regras de elegibilidade e lastro foram atendidas.' });
    }
    if (et.tipo === 'adaptador') {
      const adp = ADP[et.adaptador];
      if (!adp || !adp.ligado) return Object.assign(base, { resultado: 'nao_aplicavel', msg: 'Adaptador desligado.', real: false });
      const r = et.id === 'sefaz' || et.id === 'registradora' ? K.simular[et.id](t.chave) : K.simular[et.id](sac);
      return Object.assign(base, r, { real: adp.real, msg: (adp.real ? '' : 'Simulado, não consultado de verdade: ') + r.msg.replace(' (resultado simulado)', '') });
    }
    if (et.id === 'boleto') {
      if (E.liq && E.liq.verificarBoleto) {
        let r = null; try { r = E.liq.verificarBoleto(t); } catch (e) { r = null; }
        if (r && r.nivel) return Object.assign(base, { resultado: r.nivel, msg: r.msg || 'Boleto verificado.' });
      }
      const doc = E.par.get('liquidacao.documentoPagamento', { produtoId: t.produto, cedenteId: t.orgId, sacadoId: t.sacadoId });
      return Object.assign(base, doc === 'boleto' ? { resultado: 'pendente', msg: 'Boleto ainda não anexado ou verificação indisponível.' } : { resultado: 'nao_aplicavel', msg: 'O programa não usa boleto como documento de pagamento.' });
    }
    if (et.id === 'agente') {
      const lote = LOTE_DO(t); const p = lote ? propostaDoLote(lote.id) : null;
      if (!p) return Object.assign(base, { resultado: lote && lote.status !== 'validando' ? 'nao_aplicavel' : 'pendente', msg: lote ? (lote.status !== 'validando' ? 'Lote já decidido; a proposta do agente foi encerrada.' : 'Sem proposta do agente para o lote.') : 'Título ainda sem lote.' });
      return Object.assign(base, { resultado: p.confianca >= 0.85 ? 'ok' : 'aviso', msg: `Proposta: aprovar o lote (confiança ${Math.round(p.confianca * 100)}%). O agente só propõe.` });
    }
    if (et.id === 'confirmacao_sacado') {
      const m = K.modoConfirmacao(t);
      if (m.modo === 'silencioso') return Object.assign(base, { resultado: 'nao_aplicavel', msg: 'Programa silencioso: o sacado não é consultado.' });
      const pend = K.pendenciaConfirmacao(t);
      const rot = m.modo === 'ligacao' ? 'ligação gravada pela Mesa' : 'portal do sacado';
      if ((t.lastro && t.lastro.aceiteSacado === 'contestado') || (t.lastro && t.lastro.confirmacaoLigacao && t.lastro.confirmacaoLigacao.resultado === 'contestou')) return Object.assign(base, { resultado: 'erro', msg: `O sacado contestou o título (${rot}).` });
      return Object.assign(base, pend ? { resultado: 'pendente', msg: `Aguardando a confirmação do sacado (${rot}${m.porValor ? ', exigida pelo valor' : ''}).` } : { resultado: 'ok', msg: `Sacado confirmou (${rot}).` });
    }
    if (et.id === 'mesa') {
      const lote = LOTE_DO(t);
      if (!lote) return Object.assign(base, { resultado: 'pendente', msg: 'Título ainda sem lote.' });
      if (lote.status === 'validando') { const s = E.mesa.situacao(lote); return Object.assign(base, { resultado: 'pendente', msg: `Lote ${lote.id} em validação (faixa ${s.faixaRotulo}, ${s.modoRotulo}). Meta até ${fmt.datetime(lote.slaAte)}.` }); }
      if (t.status === 'recusado' && (!lote || lote.status === 'aprovado')) return Object.assign(base, { resultado: 'erro', msg: 'Título recusado: ' + (t.motivoRecusa || 'não passou na validação') + '.' });
      return Object.assign(base, lote.status === 'aprovado' ? { resultado: 'ok', msg: `Lote ${lote.id} aprovado em ${fmt.datetime(lote.decididoEm)}.` } : { resultado: 'erro', msg: `Lote ${lote.id} recusado: ${lote.motivo || 'sem motivo informado'}.` });
    }
    if (et.id === 'politica') {
      return Object.assign(base, { resultado: 'pendente', msg: 'Avaliada por cada financiador no momento do lance. A decisão de crédito é exclusivamente dele.' });
    }
    return Object.assign(base, { resultado: 'pendente', msg: '' });
  }

  /** Executa o pipeline para um título. ctx: { cedente, flags } (as flags das regras, se já calculadas). */
  K.executar = function (t, ctx) {
    ctx = ctx || {};
    const ced = ctx.cedente || db.get('orgs', t.orgId);
    const flags = ctx.flags || (t.flags && !ctx.recalcular ? t.flags : E.validarTitulo(t, ced));
    const pipe = K.pipeline(t.produto, { cedenteId: t.orgId, sacadoId: t.sacadoId });
    return pipe.map((et) => avaliarEtapa(et, t, { flags }));
  };
  const ADAPT_APLICADOS = ['sefaz', 'registradora', 'scr', 'restritivos', 'boleto'];
  /**
   * Chamado na importação, depois das regras. Grava t.checagem (resultado por etapa) e devolve as flags novas:
   * bloqueia + erro => flag de erro (o título é recusado); avisa + (erro ou aviso) => aviso; registra => só registro.
   */
  K.aplicar = function (t, ced) {
    const regras = t.flags || [];
    const etapas = K.executar(t, { cedente: ced, flags: regras });
    const novas = [];
    etapas.forEach((e) => {
      if (!ADAPT_APLICADOS.includes(e.id) || e.severidade === 'registra') return;
      if (!['erro', 'aviso'].includes(e.resultado)) return;
      if (e.id === 'restritivos' && regras.some((f) => f.codigo === 'SACADO_RESTRICAO')) return; // já recusado pelas regras
      const erro = e.resultado === 'erro' && e.severidade === 'bloqueia';
      novas.push({ nivel: erro ? 'erro' : 'aviso', codigo: 'CHECAGEM_' + e.id.toUpperCase(), msg: `${e.rotulo}: ${e.msg}`, checagem: true });
    });
    t.checagem = { ts: now(), programa: t.produto, versaoPipeline: E.par.resolve('checagem.pipeline', { produtoId: t.produto }).versao || 'padrão',
      etapas: etapas.map((e) => ({ id: e.id, resultado: e.resultado, severidade: e.severidade, real: e.real, msg: e.msg, ts: e.ts })) };
    return novas;
  };
  /** Etapas atuais do título: estado vivo, preservando o carimbo de tempo da consulta original. */
  K.etapasDe = function (t) {
    const vivo = K.executar(t, {});
    const guard = (t.checagem && t.checagem.etapas) || [];
    return vivo.map((e) => { const g = guard.find((x) => x.id === e.id); return g && e.tipo === 'adaptador' ? Object.assign(e, { ts: g.ts }) : e; });
  };
  const PIOR = ['erro', 'aviso', 'pendente', 'ok', 'nao_aplicavel'];
  /** Agrega etapas de vários títulos: pior resultado por etapa. */
  K.agregar = function (titulos) {
    const por = {};
    titulos.forEach((t) => K.etapasDe(t).forEach((e) => {
      const a = por[e.id] = por[e.id] || Object.assign({}, e, { n: 0, contagem: { erro: 0, aviso: 0, pendente: 0, ok: 0, nao_aplicavel: 0 } });
      a.n++; a.contagem[e.resultado]++;
      if (PIOR.indexOf(e.resultado) < PIOR.indexOf(a.resultado)) { a.resultado = e.resultado; a.msg = e.msg; }
    }));
    const ordem = K.CATALOGO.map((c) => c.id);
    return Object.values(por).sort((a, b) => ordem.indexOf(a.id) - ordem.indexOf(b.id));
  };
  K.titulosDaOp = (op) => op.tituloIds.map((id) => db.get('titulos', id)).filter(Boolean);
  K.titulosDoLote = (l) => l.titulos.map((id) => db.get('titulos', id)).filter(Boolean);
  K.resumoOp = (op) => K.agregar(K.titulosDaOp(op));
  K.resumoLote = (l) => K.agregar(K.titulosDoLote(l).filter((t) => t.status !== 'recusado' || (t.checagem && true)));
  /** O que a Cedy NÃO verificou de verdade (fica com o financiador). */
  K.oQueFicaComVoce = function (op) {
    const itens = [];
    const ag = K.resumoOp(op);
    ag.forEach((e) => {
      if (e.tipo === 'adaptador' && e.resultado !== 'nao_aplicavel') itens.push({ id: e.id, titulo: e.rotulo, texto: 'Resultado simulado, não consultado de verdade. Confira por conta própria se a decisão de crédito depender disso.' });
      else if (e.id === 'confirmacao_sacado' && e.resultado === 'nao_aplicavel') itens.push({ id: e.id, titulo: e.rotulo, texto: 'Programa silencioso: a Cedy não perguntou ao sacado se a mercadoria foi entregue nem se a dívida existe.' });
      else if (e.resultado === 'nao_aplicavel' && e.id !== 'boleto') itens.push({ id: e.id, titulo: e.rotulo, texto: 'Etapa desligada ou não aplicável a este programa: não foi feita.' });
    });
    itens.push({ id: 'credito', titulo: 'Decisão de crédito', texto: 'Capacidade de pagamento do sacado e do cedente, limites e preço: a decisão é exclusivamente sua.' });
    itens.push({ id: 'lastro', titulo: 'Existência da operação comercial', texto: 'A Cedy confere se o lastro foi anexado, não se a mercadoria foi entregue ou o serviço prestado.' });
    itens.push({ id: 'rating', titulo: 'Nota do sacado', texto: 'Informativa: não é garantia nem recomendação.' });
    const seen = new Set(); return itens.filter((i) => (seen.has(i.id) ? false : seen.add(i.id)));
  };
  /** Registra no trilha um resumo por lote (chamado ao fim da importação). */
  K.registrarLote = function (lote, titulos) {
    const cont = { ok: 0, aviso: 0, erro: 0, pendente: 0, nao_aplicavel: 0 };
    const porEtapa = {};
    titulos.forEach((t) => ((t.checagem && t.checagem.etapas) || []).forEach((e) => { cont[e.resultado]++; (porEtapa[e.id] = porEtapa[e.id] || { erro: 0, aviso: 0 }); if (e.resultado === 'erro' || e.resultado === 'aviso') porEtapa[e.id][e.resultado]++; })); 
    const sim = titulos.filter((t) => t.checagem).length;
    ledger.append({ actor: A.motor('Pipeline de checagem'), acao: 'checagem.lote', entidade: { kind: 'lote', id: lote.id }, classe: 'R1',
      resumo: `Checagem do lote ${lote.id}: ${titulos.length} título(s), ${cont.erro} erro(s) e ${cont.aviso} aviso(s) nas etapas. Adaptadores externos simulados, não consultados de verdade.`,
      detalhe: { programa: titulos[0] ? titulos[0].produto : null, etapas: porEtapa, titulosChecados: sim, adaptadores: 'simulado' } });
  };

  /* ---------------------- confirmação do sacado (leitor único) ---------------------- */
  /** { modo: 'silencioso'|'portal'|'ligacao', porValor, acimaDe } para o título. */
  K.modoConfirmacao = function (t) {
    const ctx = { produtoId: t.produto, sacadoId: t.sacadoId, cedenteId: t.orgId };
    let modo = E.par.get('sacado.confirmacao.modo', ctx);
    const acimaDe = E.par.get('sacado.confirmacao.acimaDe', ctx);
    let porValor = false;
    if (modo === 'silencioso' && acimaDe > 0 && t.valor > acimaDe) { modo = 'portal'; porValor = true; }
    return { modo, porValor, acimaDe };
  };
  K.exigeConfirmacaoSacado = (t) => K.modoConfirmacao(t).modo !== 'silencioso';
  K.confirmado = function (t) {
    const L = t.lastro || {}; const m = K.modoConfirmacao(t).modo;
    if (m === 'ligacao') return !!(L.confirmacaoLigacao && L.confirmacaoLigacao.resultado === 'confirmou') || L.aceiteSacado === 'aceito';
    return L.aceiteSacado === 'aceito';
  };
  /** null se não há pendência; senão { codigo, msg, modo }. */
  K.pendenciaConfirmacao = function (t) {
    const m = K.modoConfirmacao(t);
    if (m.modo === 'silencioso' || K.confirmado(t)) return null;
    if (E.tituloVencido(t)) return null; // decisão 14 A: a confirmação do sacado encerra no vencimento
    const prog = t.produto === 'confia' ? ' (programa Confia)' : m.porValor ? ` (título acima de ${fmt.brl(m.acimaDe, { round: true })})` : '';
    return m.modo === 'ligacao' ? { codigo: 'AGUARDA_LIGACAO', modo: 'ligacao', msg: 'Aguardando a confirmação do sacado por ligação gravada da Mesa' + prog + '.' } : { codigo: 'AGUARDA_SACADO', modo: 'portal', msg: 'Aguardando a confirmação do sacado' + prog + '.' };
  };
  K.confirmacaoPendente = (t) => !!K.pendenciaConfirmacao(t);
  /** Comprovante de entrega (decisão 16): o programa exige quando o lastro dele lista "comprovante de entrega ou aceite" (produtos.lastro); o parâmetro lastro.comprovanteBloqueia decide se a falta trava a publicação (padrão) ou é só aviso. */
  K.exigeComprovante = function (t) {
    const p = db.get('produtos', t.produto); if (!p) return false;
    return (p.lastro || []).some((l) => /entrega|aceite/i.test(l));
  };
  /** null se o título está em ordem; senão { codigo, documento, msg } com o que falta antes de publicar. */
  K.pendenciaDocumento = function (t) {
    if (!K.exigeComprovante(t) || (t.lastro && t.lastro.comprovante)) return null;
    if (!E.par.get('lastro.comprovanteBloqueia', { produtoId: t.produto, cedenteId: t.orgId })) return null;
    const p = db.get('produtos', t.produto);
    return { codigo: 'PENDENCIA_DOCUMENTO', documento: 'comprovante', msg: `Pendência de documento: comprovante de entrega ou aceite (exigido pelo programa ${p ? p.nome : t.produto}). Anexe o documento para o título poder entrar em operação.` };
  };
  /** Prepara o lastro na importação: portal marca pendente (o sacado vê no portal); ligação cria o registro de ligação pendente. */
  K.preparar = function (t) {
    if (C.seeding) return;
    const m = K.modoConfirmacao(t); const L = t.lastro = Object.assign({}, t.lastro);
    if (m.modo === 'portal' && !['aceito', 'contestado'].includes(L.aceiteSacado)) L.aceiteSacado = 'pendente';
    if (m.modo === 'ligacao' && !L.confirmacaoLigacao) L.confirmacaoLigacao = { resultado: 'pendente' };
  };
  K.RESULTADOS_LIGACAO = { confirmou: 'Sacado confirmou o título', contestou: 'Sacado contestou o título', sem_contato: 'Sem contato com o sacado' };
  /** A Mesa registra o resultado da ligação gravada (R2). O sacado não vê nada. */
  K.registrarLigacao = function ({ tituloId, userId, resultado, observacao }) {
    const t = db.get('titulos', tituloId); if (!t) return fail('Título não encontrado.');
    if (!ehCedy(userId)) return fail('Só a Mesa de Operações registra a ligação ao sacado.', 'SEM_PERMISSAO');
    if (!K.RESULTADOS_LIGACAO[resultado]) return fail('Escolha o resultado da ligação.');
    if (K.modoConfirmacao(t).modo !== 'ligacao') return fail('Este título não usa confirmação por ligação.');
    if (!observacao || String(observacao).trim().length < 10) return fail('Descreva a ligação (mínimo de 10 caracteres).');
    const sac = db.get('orgs', t.sacadoId);
    let rec;
    db.batch(() => {
      const gravacao = 'GRV-' + C.store.hash(tituloId + '|' + now()).slice(0, 8).toUpperCase();
      rec = db.put('checagens', { id: 'CK-' + String(db.all('checagens').length + 1).padStart(4, '0'), tipo: 'ligacao', tituloId, loteId: t.loteId || null, sacadoId: t.sacadoId || null, userId, resultado, observacao: String(observacao).trim(), ts: now(), gravacao, gravacaoSimulada: true });
      const lastro = Object.assign({}, t.lastro, { confirmacaoLigacao: { resultado, em: now(), por: userId, registro: rec.id, gravacao } });
      const patch = { lastro };
      let flags = (t.flags || []).filter((f) => f.codigo !== 'AGUARDA_LIGACAO');
      if (resultado === 'confirmou') { /* sem flags de pendência */ }
      else if (resultado === 'contestou') {
        flags = flags.concat([{ nivel: 'erro', codigo: 'CONTESTADO', msg: 'Sacado contestou a NF-e por ligação: ' + String(observacao).trim() }]);
        if (['validando', 'disponivel'].includes(t.status)) Object.assign(patch, { status: 'recusado', temErro: true, motivoRecusa: 'Contestado pelo sacado (ligação gravada)' });
      } else flags = flags.concat([{ nivel: 'aviso', codigo: 'AGUARDA_LIGACAO', msg: 'Sem contato com o sacado na ligação: nova tentativa pendente.' }]);
      patch.flags = flags;
      db.patch('titulos', tituloId, patch);
      ledger.append({ actor: A.user(userId), acao: 'titulo.confirmacao_ligacao', entidade: { kind: 'titulo', id: tituloId }, classe: 'R2',
        resumo: `Mesa registrou ligação gravada ao sacado ${sac ? sac.fantasia : '—'} sobre ${t.numero}: ${K.RESULTADOS_LIGACAO[resultado]}`,
        detalhe: { registro: rec.id, gravacao, gravacaoSimulada: true, observacao: rec.observacao, baseLegal: 'em aberto (P51)' } });
      if (resultado === 'contestou') notify.send({ to: { orgId: t.orgId }, tipo: 'erro', titulo: `Confirmação do sacado negada em ${t.numero}`, corpo: 'A Mesa registrou a contestação do sacado por contato direto.', link: '/cedente/titulos' });
    });
    return ok({ registro: rec });
  };
  E.protegerLeitura(K, ['registrarLigacao']);

  /* ---------------------- mesa e links de leitura ---------------------- */
  K.pipelineDoPrograma = (produtoId) => K.pipeline(produtoId);
  K.ultimaConsulta = function (adaptadorId) {
    let ts = 0;
    db.all('titulos').forEach((t) => { const e = t.checagem && t.checagem.etapas && t.checagem.etapas.find((x) => x.id === adaptadorId); if (e && e.ts > ts) ts = e.ts; });
    return ts || null;
  };

  /* ===================================================================
     MESA de Operações: faixas, autonomia, visibilidade
     =================================================================== */
  const M = (E.mesa = {});
  M.FAIXAS = [
    { id: 'valor_alto', rotulo: 'Valor alto', desc: 'Total do lote a partir do limiar de valor alto.' },
    { id: 'primeira_operacao', rotulo: 'Primeira operação', desc: 'Primeira operação do cedente na plataforma.' },
    { id: 'sacado_novo', rotulo: 'Sacado novo', desc: 'Há sacado ainda não cadastrado ou sem histórico na plataforma.' },
    { id: 'com_avisos', rotulo: 'Com avisos', desc: 'Há avisos de lastro ou de checagem em algum título.' },
    { id: 'rotina', rotulo: 'Rotina', desc: 'Nenhuma das faixas acima.' },
  ];
  M.MODOS = { pessoa: 'Pessoa decide sempre', sombra: 'Sombra (pessoa decide, motor compara)', assistido: 'Assistido (motor propõe, pessoa confirma)', autonomo: 'Autônomo com amostragem humana' };
  M.MODOS_CURTO = { pessoa: 'Pessoa decide', sombra: 'Sombra', assistido: 'Assistido', autonomo: 'Autônomo' };
  const faixaRot = (id) => (M.FAIXAS.find((f) => f.id === id) || { rotulo: id }).rotulo;
  const prodDoLote = (lote) => { const t = lote.titulos.map((id) => db.get('titulos', id)).find(Boolean); return t ? t.produto : null; };
  M.limiares = (lote) => E.par.get('mesa.autonomia.limiares', { produtoId: lote ? prodDoLote(lote) : null });
  M.faixaDoLote = function (lote) {
    const lim = M.limiares(lote);
    const ts = lote.titulos.map((id) => db.get('titulos', id)).filter(Boolean);
    const validos = ts.filter((t) => t.status !== 'recusado');
    const alvo = validos.length ? validos : ts;
    if (lote.total >= lim.valorAlto) return 'valor_alto';
    if (lote.primeiraOperacao) return 'primeira_operacao';
    const novo = alvo.some((t) => (t.flags || []).some((f) => f.codigo === 'SACADO_NOVO') || (t.sacadoId && !db.all('titulos').some((x) => x.sacadoId === t.sacadoId && x.loteId !== lote.id && x.loteId && (db.get('lotes', x.loteId) || {}).status === 'aprovado')));
    if (novo) return 'sacado_novo';
    if (alvo.some((t) => (t.flags || []).some((f) => f.nivel === 'aviso'))) return 'com_avisos';
    return 'rotina';
  };
  M.modoDaFaixa = function (faixa, produtoId) {
    const lista = E.par.get('mesa.autonomia.faixas', { produtoId }) || [];
    const f = lista.find((x) => x.id === faixa); return f ? f.modo : 'pessoa';
  };
  /** Decisão do motor para o lote: aprova só se não há erro nos títulos que seguem; senão encaminha para pessoa. */
  M.decisaoMotor = function (lote) {
    const ts = lote.titulos.map((id) => db.get('titulos', id)).filter((t) => t && t.status === 'validando');
    const erros = ts.filter((t) => (t.flags || []).some((f) => f.nivel === 'erro'));
    if (!ts.length) return { decisao: 'encaminhar', motivos: ['Sem título apto no lote.'] };
    if (erros.length) return { decisao: 'encaminhar', motivos: [`${erros.length} título(s) com erro nas regras ou na checagem.`] };
    const pend = ts.filter((t) => K.confirmacaoPendente(t) && K.modoConfirmacao(t).modo === 'ligacao');
    if (pend.length) return { decisao: 'encaminhar', motivos: [`${pend.length} título(s) aguardam confirmação por ligação.`] };
    return { decisao: 'aprovar', motivos: ['Nenhum erro nas regras nem na checagem do lote.'] };
  };
  M.situacao = function (lote) {
    const faixa = M.faixaDoLote(lote); const produtoId = prodDoLote(lote);
    const modo = M.modoDaFaixa(faixa, produtoId);
    const motor = lote.status !== 'validando' && lote.decisaoMotor ? { decisao: lote.decisaoMotor, motivos: lote.motivosMotor || [] } : M.decisaoMotor(lote);
    const decisorTipo = modo === 'autonomo' && motor.decisao === 'aprovar' ? 'motor' : 'pessoa';
    return { faixa, faixaRotulo: faixaRot(faixa), modo, modoRotulo: M.MODOS_CURTO[modo], motor, decisorTipo,
      quemDecide: modo === 'autonomo' ? (motor.decisao === 'aprovar' ? 'Motor, no fim do prazo, com amostragem humana' : 'Pessoa (o motor encaminhou: há erro)') : modo === 'assistido' ? 'Pessoa, com a proposta do motor pré-selecionada' : modo === 'sombra' ? 'Pessoa (o motor decide em sombra e a concordância é medida)' : 'Pessoa da Mesa' };
  };
  /** Chamado por E.decidirLote: devolve o que gravar no lote e no detalhe da trilha (decisor, modo, faixa, concordância). */
  M.aoDecidir = function (lote, decisao, act, motivo) {
    const s = M.situacao(lote);
    const tipo = act && act.tipo === 'motor' ? 'motor' : act && act.tipo === 'agente' ? 'agente' : 'pessoa';
    const simulada = !!(act && act.simulada);
    const detalhe = { faixa: s.faixa, modoMesa: simulada ? 'simulada (demonstração)' : s.modo, decisor: tipo, decisaoMotor: s.motor.decisao };
    const patch = { decididoPorId: tipo === 'pessoa' && !simulada && act && act.id && db.get('users', act.id) ? act.id : null, decididoTipo: simulada ? 'motor' : tipo, faixa: s.faixa, modoMesa: simulada ? 'simulada' : s.modo, decisaoMotor: s.motor.decisao, motivosMotor: s.motor.motivos };
    if (tipo === 'pessoa' && !simulada && ['sombra', 'assistido'].includes(s.modo)) {
      const concorda = (decisao === 'aprovar') === (s.motor.decisao === 'aprovar');
      detalhe.concordancia = concorda; patch.concordaMotor = concorda;
      db.put('checagens', { id: 'CK-' + String(db.all('checagens').length + 1).padStart(4, '0'), tipo: s.modo, loteId: lote.id, faixa: s.faixa, pessoa: decisao, motor: s.motor.decisao, concorda, ts: now(), userId: patch.decididoPorId });
    }
    if (tipo === 'motor' && !simulada && s.modo === 'autonomo') {
      const lim = M.limiares(lote);
      const amostra = hashN(lote.id + '|amostra', 100) < lim.amostragemPct;
      patch.amostraRevisao = amostra; detalhe.amostraRevisao = amostra;
      if (amostra) db.put('checagens', { id: 'CK-' + String(db.all('checagens').length + 1).padStart(4, '0'), tipo: 'amostra', loteId: lote.id, faixa: s.faixa, status: 'pendente', ts: now() });
    }
    return { patch, detalhe };
  };
  /** Passo 6 do tick: autonomia por faixa e, só em demonstração, a Mesa simulada. */
  M.tick = function (t) {
    db.where('lotes', (l) => l.status === 'validando' && t >= l.slaAte).forEach((l) => {
      const s = M.situacao(l);
      if (s.modo === 'autonomo' && s.motor.decisao === 'aprovar') { E.decidirLote(l.id, 'aprovar', { actor: A.motor('Mesa Cedy (motor, modo autônomo)'), motivo: null }); return; }
      if (cfg().mesaSimulada) E.decidirLote(l.id, 'aprovar', Object.assign({ actor: Object.assign({}, A.user('u-ops-1'), { simulada: true }), motivo: null }));
    });
  };
  M.amostras = (status) => db.where('checagens', (c) => c.tipo === 'amostra' && (!status || c.status === status)).sort((a, b) => b.ts - a.ts);
  M.revisarAmostra = function (id, { userId, parecer, observacao }) {
    const c = db.get('checagens', id); if (!c || c.tipo !== 'amostra') return fail('Amostra não encontrada.');
    if (c.status !== 'pendente') return fail('Amostra já revisada.');
    const u = db.get('users', userId); if (!u || u.orgId !== 'org-cedy') return fail('Só a Mesa Cedy revisa amostras.', 'SEM_PERMISSAO');
    if (!['correta', 'incorreta'].includes(parecer)) return fail('Informe o parecer da revisão.');
    db.patch('checagens', id, { status: 'revisada', parecer, observacao: observacao || null, revisadaPor: userId, revisadaEm: now() });
    ledger.append({ actor: A.user(userId), acao: 'mesa.amostra_revisada', entidade: { kind: 'lote', id: c.loteId }, classe: 'R2', resumo: `Amostra do lote ${c.loteId} (decisão do motor) revisada por pessoa: aprovação ${parecer}`, detalhe: { checagem: id, parecer, observacao: observacao || null } });
    return ok();
  };
  /** Resumo para o Superadmin: concordância da sombra por faixa, amostras, modos vigentes. */
  M.resumo = function () {
    const faixas = M.FAIXAS.map((f) => {
      const sh = db.where('checagens', (c) => ['sombra', 'assistido'].includes(c.tipo) && c.faixa === f.id);
      const modoGlob = M.modoDaFaixa(f.id, null);
      const porProg = db.all('produtos').map((p) => ({ id: p.id, nome: p.nome, modo: M.modoDaFaixa(f.id, p.id) })).filter((x) => x.modo !== modoGlob);
      return Object.assign({}, f, { modo: modoGlob, porPrograma: porProg, n: sh.length, concordam: sh.filter((c) => c.concorda).length, pct: sh.length ? Math.round(100 * sh.filter((c) => c.concorda).length / sh.length) : null });
    });
    const sh = db.where('checagens', (c) => ['sombra', 'assistido'].includes(c.tipo));
    const ams = M.amostras();
    return { faixas, sombra: { n: sh.length, concordam: sh.filter((c) => c.concorda).length, pct: sh.length ? Math.round(100 * sh.filter((c) => c.concorda).length / sh.length) : null }, amostras: ams, pendentes: ams.filter((a) => a.status === 'pendente'),
      autonomos: db.where('lotes', (l) => l.decididoTipo === 'motor' && l.modoMesa === 'autonomo').length, limiares: E.par.get('mesa.autonomia.limiares') };
  };
  E.protegerLeitura(M, ['revisarAmostra']);

  /**
   * O que o cliente (viewerOrgId) pode ver da Mesa para o lote ou operação, conforme mesa.visibilidade.
   * { rotulo, nivel, decisor:{tipo, rotulo}, sla, horario, motivo, analista:{nome, funcao}|null, linha }
   */
  M.visaoDoCliente = function (alvo, viewerOrgId) {
    let lote = alvo && alvo.titulos && alvo.cedenteId && alvo.slaAte !== undefined ? alvo : null;
    if (!lote && alvo && alvo.tituloIds) { const t = alvo.tituloIds.map((id) => db.get('titulos', id)).find((x) => x && x.loteId); lote = t ? db.get('lotes', t.loteId) : null; }
    const nivel = E.par.get('mesa.visibilidade', { orgId: viewerOrgId });
    const h = cfg().horarioValidacao || { ini: 8, fim: 18 };
    const horario = `${h.ini}h às ${h.fim}h, em dias úteis`;
    if (!lote) return { rotulo: 'Mesa Cedy', nivel, decisor: { tipo: 'pessoa', rotulo: 'Mesa Cedy' }, sla: null, horario: nivel === 'mesa' ? null : horario, motivo: null, analista: null, linha: 'A Mesa de Operações Cedy confere os títulos antes da Vitrine.' };
    const decidido = lote.status !== 'validando';
    const s = M.situacao(lote);
    const tipo = decidido ? (lote.decididoTipo || 'pessoa') : s.decisorTipo;
    const TIPO_ROT = { pessoa: 'Pessoa da Mesa', motor: 'Motor de regras da Cedy', agente: 'Agente de IA' };
    const TIPO_TXT = { pessoa: 'pessoa da Mesa', motor: 'motor de regras da Cedy', agente: 'agente de IA' };
    const quem = viewerOrgId === lote.cedenteId;
    const base = { nivel, lote: lote.id };
    if (nivel === 'mesa') return Object.assign(base, { rotulo: 'Mesa Cedy', decisor: null, sla: null, horario: null, motivo: null, analista: null, linha: decidido ? `A Mesa Cedy ${lote.status === 'aprovado' ? 'aprovou' : 'recusou'} o lote.` : 'A Mesa Cedy está conferindo o lote.' });
    const u = lote.decididoPorId ? db.get('users', lote.decididoPorId) : null;
    const papel = u && u.papel && C.OPS_PAPEIS && C.OPS_PAPEIS[u.papel] ? C.OPS_PAPEIS[u.papel].label : null;
    const analista = u && (nivel === 'nome' || (nivel === 'tipo' && quem)) ? { nome: u.nome, funcao: u.cargo || papel || 'Mesa de Operações' } : null;
    const motivo = lote.status === 'recusado' ? (lote.motivo || 'não informado') : null;
    const partes = [decidido ? `${lote.status === 'aprovado' ? 'Aprovado' : 'Recusado'} por ${TIPO_TXT[tipo]}${analista ? ' (' + analista.nome + ', ' + analista.funcao + ')' : ''}` : `Em validação por ${TIPO_TXT[tipo]}`, decidido ? null : `meta até ${fmt.datetime(lote.slaAte)}`, `Mesa atende das ${horario}`].filter(Boolean);
    return Object.assign(base, { rotulo: 'Mesa de Operações', decisor: { tipo, rotulo: TIPO_ROT[tipo] }, sla: decidido ? null : { ate: lote.slaAte }, horario, motivo, analista, linha: partes.join(' · ') });
  };

  /* ---- gancho do tick: o passo 6 chama E.mesa.tick (engine.js) ---- */
})();
