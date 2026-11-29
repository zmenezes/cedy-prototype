/* =========================================================================
   Cedy protótipo 0.1, motor determinístico.
   Princípio (D3/D5): o motor decide e executa as regras; agentes de IA apenas
   propõem (Cedy.engine.ia.*); toda ação relevante vai para a trilha (ledger)
   com ator, classe de risco e, quando financeira, snapshot do que foi exibido.

   Regras de negócio da modelagem do protótipo. Parâmetros marcados
   [INFERÊNCIA] são premissas ainda não validadas e estão em config/produtos
   para serem editados.
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = {};
  const now = () => C.clock.now();
  const cfg = () => db.cfg();
  const r2 = C.round2;

  /* ------------------------------ atores -------------------------------- */
  const A = {
    user(userId) { const u = db.get('users', userId); const o = u && db.get('orgs', u.orgId); return { tipo: 'humano', id: userId, nome: u ? `${u.nome}${o ? ' · ' + (o.fantasia || o.nome) : ''}` : 'Usuário' }; },
    motor(nome = 'Motor de regras') { return { tipo: 'motor', id: 'motor', nome }; },
    agente(id) { const a = db.get('agentes', id); return { tipo: 'agente', id, nome: a ? a.nome : id }; },
    sistema(nome = 'Sistema') { return { tipo: 'sistema', id: 'sistema', nome }; },
  };
  E.actors = A;
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});

  /* ------------------------------ precificação -------------------------- */
  const selicAm = () => (Math.pow(1 + cfg().selicAa / 100, 1 / 12) - 1) * 100;
  E.selicAm = selicAm;

  /**
   * Simula a operação. taxaAm em % a.m. (desconto simples sobre o prazo: deságio = taxa × prazo/30).
   * TS (taxa de serviço, paga pelo financiador): % do spread sobre a SELIC, com piso.
   */
  E.simular = function ({ face, prazoDias, taxaAm, produtoId }) {
    const p = db.get('produtos', produtoId) || db.get('produtos', 'premium');
    prazoDias = Math.max(1, prazoDias);
    const desagioPct = taxaAm * prazoDias / 30;
    const desagioValor = r2(face * desagioPct / 100);
    const liquido = r2(face - desagioValor);
    const cetAm = liquido > 0 ? (Math.pow(face / liquido, 30 / prazoDias) - 1) * 100 : 0;
    const selicPeriodo = face * selicAm() / 100 * prazoDias / 30;
    const spreadValor = Math.max(0, desagioValor - selicPeriodo);
    const spreadAm = Math.max(0, cetAm - selicAm());
    const tsBruto = r2(spreadValor * p.tsPct / 100);
    const piso = r2(Math.max(cfg().tsPiso, face * cfg().tsPisoPctAm / 100 * prazoDias / 30));
    const ts = Math.max(tsBruto, piso);
    return { face, prazoDias, taxaAm, desagioPct, desagioValor, liquido, cetAm, spreadAm, spreadValor, tsPct: p.tsPct, tsBruto, tsPiso: piso, ts, tsNoPiso: piso >= tsBruto,
      retornoFinanciador: r2(desagioValor - ts), retornoFinanciadorAm: face > 0 ? ((desagioValor - ts) / (face - desagioValor)) * 30 / prazoDias * 100 : 0, selicAm: selicAm() };
  };

  /** Prazo de pagamento ao cedente (AP): aceite até 14h30 => fundos até 17h do mesmo dia útil; senão próximo dia útil 17h. */
  E.prazoPagamento = function (ts) {
    const [ch, cm] = cfg().cutoffAceite.split(':').map(Number);
    const [ph, pm] = cfg().cutoffPagamento.split(':').map(Number);
    const t = cal.sp(ts);
    if (cal.isUtil(ts) && t.h * 60 + t.mi <= ch * 60 + cm) return { limite: cal.spTs(t.y, t.m, t.d, ph, pm), mesmoDia: true };
    return { limite: cal.nextUtil(ts, ph, pm), mesmoDia: false };
  };

  /** Prazo de assinatura da cessão (D15): N dias úteis depois do aceite, até o horário do corte de pagamento. N vem de E.par e fica congelado na operação no aceite. */
  E.prazoAssinatura = function (aceiteTs, ctx) {
    const dias = E.par.get('cessao.assinaturaPrazoDiasUteis', Object.assign({ ts: aceiteTs }, ctx || {}));
    const [ph, pm] = cfg().cutoffPagamento.split(':').map(Number);
    const t = cal.sp(aceiteTs);
    return cal.addUteis(cal.spTs(t.y, t.m, t.d, ph, pm), Math.max(1, dias));
  };
  /** Limite de pagamento previsto: depois das duas assinaturas é o limite gravado; enquanto falta assinar, é o que valeria se a última assinatura ocorresse agora. */
  E.pagamentoPrevisto = (op) => (op.status === 'cessao' ? E.prazoPagamento(now()) : { limite: op.pagamentoLimite, mesmoDia: op.pagamentoMesmoDia });

  /** Métricas da operação para uma taxa, usando o prazo médio ponderado até o vencimento. */
  E.metricasOp = function (op, taxaAm, baseTs) {
    const tit = op.tituloIds.map((id) => db.get('titulos', id)).filter(Boolean);
    const face = r2(C.sum(tit, (t) => t.valor));
    const base = E.prazoPagamento(baseTs || now()).limite;
    const prazoMedio = face ? Math.max(1, Math.round(C.sum(tit, (t) => t.valor * Math.max(1, cal.daysBetween(base, t.vencimento))) / face)) : 1;
    return Object.assign({ prazoMedio, nTitulos: tit.length }, E.simular({ face, prazoDias: prazoMedio, taxaAm, produtoId: op.produto }));
  };

  /* ------------------------------ validação ----------------------------- */
  function mod11(num43) { let peso = 2, s = 0; for (let i = num43.length - 1; i >= 0; i--) { s += Number(num43[i]) * peso; peso = peso === 9 ? 2 : peso + 1; } const r = s % 11; return r < 2 ? 0 : 11 - r; }
  E.chaveValida = (chave) => /^\d{44}$/.test(chave) && mod11(chave.slice(0, 43)) === Number(chave[43]);
  E.gerarChave = function ({ uf = 35, aamm = '2611', cnpj, modelo = 55, serie = 1, numero }) {
    const base = String(uf) + aamm + String(cnpj).replace(/\D/g, '').padStart(14, '0') + String(modelo).padStart(2, '0') + String(serie).padStart(3, '0') + String(numero).padStart(9, '0') + '1' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
    return base + mod11(base);
  };

  /** Regras de elegibilidade do título para o programa de produto; devolve flags {nivel:'erro'|'aviso'|'ok', codigo, msg} */
  E.validarTitulo = function (t, cedente) {
    const p = db.get('produtos', t.produto) || db.get('produtos', 'premium');
    const f = [];
    const prazo = cal.daysBetween(now(), t.vencimento);
    if (t.valor < p.ticketMin) f.push({ nivel: 'erro', codigo: 'TICKET', msg: `Valor abaixo do ticket mínimo do programa ${p.nome} (${fmt.brl(p.ticketMin, { round: true })}).` });
    if (prazo < p.prazoMin) f.push({ nivel: 'erro', codigo: 'PRAZO_MIN', msg: `Prazo de ${prazo} dias é menor que o mínimo do programa (${p.prazoMin} dias).` });
    if (prazo > p.prazoMax) f.push({ nivel: 'erro', codigo: 'PRAZO_MAX', msg: `Prazo de ${prazo} dias excede o máximo do programa (${p.prazoMax} dias).` });
    if (t.vencimento <= now()) f.push({ nivel: 'erro', codigo: 'VENCIDO', msg: 'Título já vencido.' });
    if (t.emissao > now() + 86400000) f.push({ nivel: 'erro', codigo: 'EMISSAO_FUTURA', msg: 'Data de emissão no futuro.' });
    if (t.tipo === 'NF-e' && t.chave) {
      if (!E.chaveValida(t.chave)) f.push({ nivel: 'erro', codigo: 'CHAVE', msg: 'Chave de acesso da NF-e inválida (44 dígitos, dígito verificador não confere).' });
      const dup = db.all('titulos').find((x) => x.id !== t.id && x.chave && x.chave === t.chave && (x.numero || '') === (t.numero || '') && x.status !== 'recusado');
      if (dup) f.push({ nivel: 'erro', codigo: 'DUPLICADO', msg: `NF-e já cadastrada na plataforma (${dup.id}).` });
    }
    if (t.cnpjEmitente && cedente && t.cnpjEmitente.replace(/\D/g, '') !== cedente.cnpj.replace(/\D/g, '')) f.push({ nivel: 'erro', codigo: 'EMITENTE', msg: 'O emitente da NF-e não é a empresa cedente.' });
    const sac = db.get('orgs', t.sacadoId);
    if (!sac) f.push({ nivel: 'aviso', codigo: 'SACADO_NOVO', msg: 'Sacado ainda não cadastrado: será consultado (SCR e restritivos) pela Mesa de Operações.' });
    else if (sac.restricao) f.push({ nivel: 'erro', codigo: 'SACADO_RESTRICAO', msg: `Sacado com restrição cadastral (${sac.restricao}).` });
    if (!t.lastro || !t.lastro.xml) f.push({ nivel: 'aviso', codigo: 'LASTRO_XML', msg: 'XML da NF-e não anexado.' });
    if ((p.lastro || []).some((l) => /entrega|aceite/i.test(l)) && !(t.lastro && t.lastro.comprovante)) { const pd = E.chk && E.chk.pendenciaDocumento(t); f.push({ nivel: 'aviso', codigo: 'LASTRO_COMPROVANTE', msg: pd ? 'Comprovante de entrega ou aceite não anexado (exigido pelo programa). O título é importado, mas fica em pendência de documento e não entra em operação até você anexar o comprovante.' : 'Comprovante de entrega/aceite não anexado (exigido pelo programa).' }); }
    { const pc = E.chk && E.chk.pendenciaConfirmacao(t); if (pc) f.push({ nivel: 'aviso', codigo: pc.codigo, msg: pc.msg }); }
    if (t.lastro && (t.lastro.aceiteSacado === 'contestado' || (t.lastro.confirmacaoLigacao && t.lastro.confirmacaoLigacao.resultado === 'contestou'))) f.push({ nivel: 'erro', codigo: 'CONTESTADO', msg: 'Sacado contestou a NF-e.' });
    return f;
  };

  /* --------------------------------- LAR -------------------------------- */
  /** Limite de Antecipação de Recebíveis (CM): meses 1-3 = 80% de faturamento/365 × prazo médio; depois pelos depósitos de sacados (90d). */
  E.exposicao = (orgId) => r2(C.sum(db.where('operacoes', (o) => o.cedenteId === orgId && ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial'].includes(o.status)), (o) => o.saldoAberto !== undefined ? o.saldoAberto : o.face));
  E.lar = function (orgId) {
    const o = db.get('orgs', orgId); if (!o || o.kind !== 'cedente') return null;
    const meses = Math.max(0, Math.floor((now() - (o.ativoDesde || now())) / (30 * 86400000)));
    const base = (o.faturamentoAnual || 0) / 365 * (o.prazoRecebimentoDias || 45);
    const porDepositos = (o.depositos90d || 0) / 90 * (o.prazoRecebimentoDias || 45);
    const inicial = meses < 3;
    const manual = o.larManual !== undefined && o.larManual !== null ? Number(o.larManual) : null;
    const limite = r2(manual !== null && !isNaN(manual) ? manual : (inicial ? base * 0.8 : porDepositos));
    const exposicao = E.exposicao(orgId);
    return { limite, exposicao, disponivel: Math.max(0, r2(limite - exposicao)), meses, fase: manual !== null && !isNaN(manual) ? 'manual' : (inicial ? 'inicial' : 'depositos'), base, porDepositos, manual };
  };

  /* ----------------------------- lotes e títulos ------------------------- */
  /** Cria lote de importação (borderô) com os títulos já validados pelas regras determinísticas. Agente de pré-validação propõe; Mesa decide. */
  E.importarTitulos = function ({ cedenteId, userId, itens, origem = 'xml', nomeArquivo }) {
    if (!E.flag('importacao')) return fail('A importação de títulos está desativada pela plataforma.', 'IMPORTACAO_DESATIVADA');
    const ced = db.get('orgs', cedenteId);
    const loteId = 'LT-' + String(db.all('lotes').length + 1).padStart(4, '0');
    const criados = [];
    db.batch(() => {
      itens.forEach((it, i) => {
        const id = 'T-' + (30000 + db.all('titulos').length + 1);
        const t = Object.assign({ id, orgId: cedenteId, tipo: 'NF-e', produto: 'premium', status: 'validando', operacaoId: null, loteId, criadoEm: now(), origem, lastro: { xml: origem === 'xml', pdf: false, comprovante: false, aceiteSacado: 'silencioso' } }, it);
        if (E.chk) E.chk.preparar(t);
        t.flags = E.validarTitulo(t, ced);
        if (E.chk) t.flags = t.flags.concat(E.chk.aplicar(t, ced));
        t.temErro = t.flags.some((f) => f.nivel === 'erro');
        if (t.temErro) t.status = 'recusado';
        db.put('titulos', t); criados.push(t);
      });
      const validos = criados.filter((t) => !t.temErro);
      const primeira = db.where('operacoes', (o) => o.cedenteId === cedenteId).length === 0;
      const slaH = primeira ? cfg().slaPrimeiraOpH : cfg().slaValidacaoH;
      const lote = { id: loteId, cedenteId, userId, nomeArquivo: nomeArquivo || 'importação manual', origem, criadoEm: now(), titulos: criados.map((t) => t.id), total: r2(C.sum(validos, (t) => t.valor)), primeiraOperacao: primeira, slaAte: E.slaAte(now(), slaH), status: validos.length ? 'validando' : 'recusado' };
      db.put('lotes', lote);
      ledger.append({ actor: A.user(userId), acao: 'titulos.importados', entidade: { kind: 'lote', id: loteId }, resumo: `${criados.length} título(s) importados (${validos.length} aptos, ${criados.length - validos.length} recusados pelas regras)`, classe: 'R1', detalhe: { origem, arquivo: nomeArquivo } });
      if (E.chk) E.chk.registrarLote(lote, criados);
      if (validos.length) {
        const ag = db.get('agentes', 'ag-prevalidacao');
        const avisos = C.sum(validos, (t) => t.flags.filter((f) => f.nivel === 'aviso').length);
        db.put('propostas', { id: C.uid('pp'), agenteId: 'ag-prevalidacao', tipo: 'aprovar_lote', entidade: { kind: 'lote', id: loteId }, resumo: `Aprovar lote ${loteId} de ${ced.fantasia || ced.nome}: ${validos.length} título(s), ${fmt.brl(lote.total)}`,
          evidencias: [`Regras determinísticas: ${validos.length} de ${criados.length} títulos sem erro`, avisos ? `${avisos} aviso(s) de lastro e checagem para a Mesa conferir` : 'Sem avisos de lastro ou checagem', `Sacado(s): ${[...new Set(validos.map((t) => (db.get('orgs', t.sacadoId) || { fantasia: 'novo' }).fantasia))].join(', ')}`],
          confianca: avisos ? 0.78 : 0.94, classe: 'R1', status: 'pendente', ts: now(), nivelAgente: ag ? ag.nivel : 'assistido' });
      }
      notify.send({ to: { role: 'ops' }, tipo: 'info', titulo: `Novo lote para validação: ${loteId}`, corpo: `${ced.fantasia || ced.nome}, ${validos.length} título(s), meta até ${fmt.datetime(lote.slaAte)}`, link: '/ops/mesa' });
      const semComp = !C.seeding && E.chk && E.chk.pendenciaDocumento ? validos.filter((t) => E.chk.pendenciaDocumento(t)) : [];
      if (semComp.length) notify.send({ to: { orgId: cedenteId }, tipo: 'alerta', titulo: `${fmt.plural(semComp.length, 'título precisa', 'títulos precisam')} de comprovante de entrega (${loteId})`, corpo: `${semComp.slice(0, 3).map((t) => t.numero).join(', ')}${semComp.length > 3 ? ' e outros' : ''}: anexe o comprovante agora, enquanto a Mesa valida. Sem ele, o título vai para pendência de documento depois da aprovação e não pode ser antecipado.`, link: '/cedente/titulos' });
    });
    return { ok: true, loteId, titulos: criados };
  };
  /** SLA em horas úteis dentro da janela 8h-18h de dias úteis. */
  E.slaAte = function (ts, horas) {
    const [ini, fim] = [cfg().horarioValidacao.ini, cfg().horarioValidacao.fim];
    let t = ts, restante = horas * 60;
    const aberto = (x) => { const p = cal.sp(x); return cal.isUtil(x) && p.h >= ini && p.h < fim; };
    // pula para a próxima janela aberta
    const proximaJanela = (x) => { if (aberto(x)) return x; const p = cal.sp(x); if (cal.isUtil(x) && p.h < ini) return cal.spTs(p.y, p.m, p.d, ini, 0); return cal.nextUtil(x, ini, 0); };
    t = proximaJanela(t);
    while (restante > 0) {
      const p = cal.sp(t); const fimDia = cal.spTs(p.y, p.m, p.d, fim, 0); const disp = Math.round((fimDia - t) / 60000);
      if (restante <= disp) return t + restante * 60000;
      restante -= disp; t = cal.nextUtil(t, ini, 0);
    }
    return t;
  };
  E.decidirLote = function (loteId, decisao, { userId, actor, motivo } = {}) {
    const lote = db.get('lotes', loteId); if (!lote) return fail('Lote não encontrado');
    if (lote.status !== 'validando') return fail('Lote já decidido');
    const act = actor || A.user(userId);
    const mesaInfo = E.mesa ? E.mesa.aoDecidir(lote, decisao, act, motivo) : null;
    db.batch(() => {
      let nPend = 0;
      lote.titulos.forEach((id) => { const t = db.get('titulos', id); if (t && t.status === 'validando') { const pend = decisao === 'aprovar' && E.chk.pendenciaDocumento(t); if (pend) nPend++; db.patch('titulos', id, { status: decisao !== 'aprovar' ? 'recusado' : pend ? 'pendencia_documento' : 'disponivel', motivoRecusa: decisao === 'aprovar' ? null : (motivo || 'Recusado pela Mesa de Operações') }); } });
      db.patch('lotes', loteId, Object.assign({ status: decisao === 'aprovar' ? 'aprovado' : 'recusado', decididoEm: now(), decididoPor: act.nome, motivo: motivo || null }, mesaInfo ? mesaInfo.patch : {}));
      db.all('propostas').filter((p) => p.entidade.kind === 'lote' && p.entidade.id === loteId && p.status === 'pendente').forEach((p) => db.patch('propostas', p.id, { status: 'aprovada', decididoPor: act.nome, decididoEm: now() }));
      ledger.append({ actor: act, acao: decisao === 'aprovar' ? 'lote.aprovado' : 'lote.recusado', entidade: { kind: 'lote', id: loteId }, resumo: decisao === 'aprovar' ? `Lote ${loteId} aprovado pela Mesa${act.tipo === 'motor' ? ' (motor, faixa ' + (mesaInfo ? mesaInfo.detalhe.faixa : '') + ')' : ''}: títulos liberados para antecipação` : `Lote ${loteId} recusado${motivo ? ': ' + motivo : ''}`, classe: 'R2', detalhe: mesaInfo ? mesaInfo.detalhe : null });
      notify.send({ to: { orgId: lote.cedenteId }, tipo: decisao === 'aprovar' ? 'sucesso' : 'alerta', titulo: decisao === 'aprovar' ? `Lote ${loteId} validado` : `Lote ${loteId} recusado`, corpo: decisao === 'aprovar' ? (nPend ? `${fmt.plural(nPend, 'título está', 'títulos estão')} em pendência de documento (comprovante de entrega): anexe para poder antecipar. Os demais estão disponíveis.` : 'Seus títulos estão disponíveis para antecipar.') : (motivo || 'Veja o motivo no detalhe do lote.'), link: '/cedente/titulos' });
    });
    return ok();
  };

  /** Anexa o comprovante de entrega ou aceite a um título em pendência de documento (decisão 16): sem outro bloqueio, o título é liberado para antecipação. */
  E.anexarComprovante = function (tituloId, { userId, arquivos } = {}) {
    const t = db.get('titulos', tituloId); if (!t) return fail('Título não encontrado.');
    const u = db.get('users', userId);
    if (!C.seeding && (!u || u.orgId !== t.orgId)) return fail('Só a empresa dona do título anexa o comprovante.', 'SEM_PERMISSAO');
    if (u && u.perfil === 'leitor') return fail('Perfil somente leitura não anexa documentos.', 'LEITOR');
    if (!['pendencia_documento', 'validando', 'disponivel'].includes(t.status)) return fail('Este título não aceita anexo de comprovante neste estado.', 'ESTADO');
    const ced = db.get('orgs', t.orgId); const nomes = (arquivos || []).filter(Boolean).join(', ');
    const lastro = Object.assign({}, t.lastro, { comprovante: true, comprovanteEm: now(), comprovanteArquivo: nomes || null });
    const flags = E.validarTitulo(Object.assign({}, t, { lastro }), ced);
    const aindaErro = flags.some((f) => f.nivel === 'erro');
    const libera = t.status === 'pendencia_documento' && !aindaErro;
    const erros = flags.filter((f) => f.nivel === 'erro').map((f) => f.msg);
    db.batch(() => {
      db.patch('titulos', t.id, { lastro, flags, temErro: aindaErro, status: libera ? 'disponivel' : t.status });
      ledger.append({ actor: A.user(userId), acao: 'titulo.comprovante_anexado', entidade: { kind: 'titulo', id: t.id }, resumo: `Comprovante de entrega anexado a ${t.numero}${nomes ? ' (' + nomes + ')' : ''}${libera ? ': título liberado para antecipação' : aindaErro ? `: segue sem poder antecipar (${erros.join('; ')})` : ''}`, classe: 'R1' });
      if (libera) notify.send({ to: { orgId: t.orgId }, tipo: 'sucesso', titulo: `${t.numero} liberado para antecipar`, corpo: 'Comprovante anexado: o título saiu da pendência de documento.', link: '/cedente/titulos' });
    });
    return ok({ liberado: libera, erros });
  };

  /* --------------------------- política / avaliação --------------------- */
  E.exposicaoFin = function (finId, { cedenteId, sacadoId } = {}) {
    const ops = db.where('operacoes', (o) => o.financiadorId === finId && ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial'].includes(o.status));
    let v = 0;
    ops.forEach((o) => {
      if (cedenteId && o.cedenteId !== cedenteId) return;
      o.tituloIds.forEach((id) => { const t = db.get('titulos', id); if (!t || ['liquidado', 'recomprado'].includes(t.status)) return; if (sacadoId && t.sacadoId !== sacadoId) return; v += t.valor; });
    });
    return r2(v);
  };
  /** Confere a operação contra a política do financiador. Determinístico, auditável. */
  E.checarPolitica = function (finId, op, taxaAm, politica) {
    const fin = db.get('orgs', finId); const pol = politica || (fin && fin.politica); const motivos = []; const okk = [];
    if (!pol) return { ok: true, motivos: [], aprovados: [], sem_politica: true };
    const m = E.metricasOp(op, taxaAm || pol.taxaMinima);
    const check = (cond, bom, ruim) => (cond ? okk.push(bom) : motivos.push(ruim));
    if (taxaAm != null) check(taxaAm + 1e-9 >= pol.taxaMinima, `Taxa ${fmt.taxa(taxaAm)} respeita o piso`, `Taxa ${fmt.taxa(taxaAm)} abaixo do piso da política (${fmt.taxa(pol.taxaMinima)})`);
    check(!pol.produtos || pol.produtos.includes(op.produto), 'Produto aceito pela política', `Produto ${op.produto} fora da política`);
    check(m.prazoMedio >= pol.prazoMin && m.prazoMedio <= pol.prazoMax, `Prazo médio ${m.prazoMedio}d dentro de ${pol.prazoMin}-${pol.prazoMax}d`, `Prazo médio ${m.prazoMedio}d fora de ${pol.prazoMin}-${pol.prazoMax}d`);
    check(m.face >= pol.ticketMin && m.face <= pol.ticketMax, 'Valor dentro do ticket', `Valor ${fmt.brl(m.face, { round: true })} fora do ticket (${fmt.brl(pol.ticketMin, { round: true })} a ${fmt.brl(pol.ticketMax, { round: true })})`);
    const ced = db.get('orgs', op.cedenteId);
    const limCed = (pol.limiteCedente || {})[op.cedenteId] ?? pol.limiteCedentePadrao;
    const expCed = E.exposicaoFin(finId, { cedenteId: op.cedenteId });
    if (limCed != null) check(expCed + m.face <= limCed, `Limite do cedente: ${fmt.brl(expCed + m.face, { round: true })} de ${fmt.brl(limCed, { round: true })}`, `Excede o limite do cedente (${fmt.brl(expCed + m.face, { round: true })} > ${fmt.brl(limCed, { round: true })})`);
    const sacs = [...new Set(op.tituloIds.map((id) => (db.get('titulos', id) || {}).sacadoId))]; const notaUsada = [];
    sacs.forEach((sid) => {
      const s = db.get('orgs', sid); if (!s) return;
      const face = C.sum(op.tituloIds.map((id) => db.get('titulos', id)).filter((t) => t && t.sacadoId === sid), (t) => t.valor);
      const lim = (pol.limiteSacado || {})[sid] ?? pol.limiteSacadoPadrao;
      if (lim != null) { const e = E.exposicaoFin(finId, { sacadoId: sid }); check(e + face <= lim, `Limite do sacado ${s.fantasia}: ${fmt.brl(e + face, { round: true })} de ${fmt.brl(lim, { round: true })}`, `Excede o limite do sacado ${s.fantasia}`); }
      const nr = E.rating.notaPara(sid, { finId, perfil: 'financiador' }); notaUsada.push(E.rating.notaUsada(nr));
      if (pol.ratingMin) check(E.rating.atende(nr.nota, pol.ratingMin), `Rating do sacado ${s.fantasia} (${nr.nota}, provedor ${nr.provedor}) atende`, `Rating do sacado ${s.fantasia} (${nr.nota}, provedor ${nr.provedor}) abaixo do mínimo (${pol.ratingMin})`);
      if ((pol.setoresBloqueados || []).includes(s.setor)) motivos.push(`Setor do sacado bloqueado (${s.setor})`);
    });
    if (pol.exigeRegresso && !op.regresso) motivos.push('Política exige operação com regresso');
    if ((pol.cedentesBloqueados || []).includes(op.cedenteId)) motivos.push('Cedente na lista de bloqueio');
    if (ced && (ced.bloqueados || []).includes(finId)) motivos.push('Você foi bloqueado por este cedente');
    return { ok: motivos.length === 0, motivos, aprovados: okk, metricas: m, notaUsada };
  };

  /* ------------------------------ operações ----------------------------- */
  const OPEN_ST = ['aberta'];
  E.melhorLance = (opId) => db.where('lances', (l) => l.opId === opId && ['ativo', 'superado'].includes(l.status)).sort((a, b) => a.taxaAm - b.taxaAm || a.criadoEm - b.criadoEm)[0] || null;
  E.lancesDaOp = (opId) => db.where('lances', (l) => l.opId === opId).sort((a, b) => b.criadoEm - a.criadoEm);
  const nextOpId = () => 'OP-26-' + String(430 + db.all('operacoes').length).padStart(4, '0');

  /** Rascunho -> publica na Vitrine/Balcão. regresso é OBRIGATÓRIO (true/false); na omissão a plataforma assume com regresso e registra. */
  E.criarOperacao = function ({ cedenteId, userId, tituloIds, canal = 'vitrine', financiadorAlvoId = null, regresso, tetoTaxa = null, validadeH = 24, snapshotTela }) {
    if (!E.mercadoAberto()) return fail('Mercado pausado pela plataforma: novas operações estão suspensas.', 'MERCADO_PAUSADO');
    { const bm = !C.seeding && E.pac && E.pac.bloqueioMsg(cedenteId); if (bm) return fail(bm, 'ACEITE_PENDENTE'); }
    { const rs = !C.seeding && E.pv && E.pv.bloqueioPublicacao(cedenteId, canal, financiadorAlvoId); if (rs) return fail(rs, 'RESTRICAO'); }
    if (!E.flag(canal === 'balcao' ? 'balcao' : 'vitrine')) return fail('O canal ' + (canal === 'balcao' ? 'Balcão' : 'Vitrine') + ' está desativado pela plataforma.', 'CANAL_DESATIVADO');
    const ced = db.get('orgs', cedenteId);
    if (!ced || ced.status !== 'ativo') return fail('Cadastro do cedente não está ativo.', 'CADASTRO');
    if (!tituloIds || !tituloIds.length) return fail('Selecione ao menos um título.');
    const tit = tituloIds.map((id) => db.get('titulos', id));
    { const vc = !C.seeding && tit.find((t) => t && E.statusTitulo(t) === 'vencido'); if (vc) return fail(`${vc.numero} venceu em ${fmt.date(vc.vencimento)}: título vencido não entra em operação.`, 'VENCIDO'); }
    { const pd = tit.find((t) => t && t.orgId === cedenteId && (t.status === 'pendencia_documento' || (t.status === 'disponivel' && !C.seeding && E.chk.pendenciaDocumento(t)))); if (pd) return fail(`${pd.numero} está em pendência de documento: anexe o comprovante de entrega ou aceite (exigido pelo programa ${(db.get('produtos', pd.produto) || { nome: pd.produto }).nome}) em Meus títulos antes de publicar.`, 'PENDENCIA_DOCUMENTO'); }
    if (tit.some((t) => !t || t.orgId !== cedenteId || !E.tituloOfertavel(t))) return fail('Há título indisponível na seleção.');
    { const pend = tit.find((t) => E.chk.confirmacaoPendente(t)); if (pend) return fail(`Título ${pend.numero} ainda sem confirmação do sacado (${E.chk.modoConfirmacao(pend).modo === 'ligacao' ? 'ligação gravada da Mesa' : 'portal do sacado'}).`, 'SACADO'); }
    const prods = [...new Set(tit.map((t) => t.produto))]; if (prods.length > 1) return fail('Uma operação aceita um programa de produto por vez.');
    const regressoOmitido = regresso === undefined || regresso === null;
    const reg = regressoOmitido ? true : !!regresso;
    const prod = db.get('produtos', prods[0]);
    if (!reg && !prod.permiteSemRegresso) return fail(`O programa ${prod.nome} só admite operação com regresso.`, 'REGRESSO');
    const face = r2(C.sum(tit, (t) => t.valor));
    const lar = E.lar(cedenteId);
    if (lar && face > lar.disponivel) return fail(`Valor acima do limite disponível (LAR): ${fmt.brl(lar.disponivel)}.`, 'LAR');
    if (canal === 'balcao' && !financiadorAlvoId) return fail('Selecione o financiador do Balcão.');
    const op = { id: nextOpId(), cedenteId, tituloIds, produto: prods[0], canal, financiadorAlvoId, regresso: reg, tetoTaxa: tetoTaxa || null, status: 'aberta', criadaEm: now(), publicadaEm: now(), validadeAte: now() + validadeH * 3600e3,
      face, nTitulos: tit.length, financiadorId: null, lanceVencedorId: null, userId };
    const met = E.metricasOp(op, 0); op.prazoMedio = met.prazoMedio;
    db.batch(() => {
      db.put('operacoes', op);
      tit.forEach((t) => db.patch('titulos', t.id, { status: 'em_operacao', operacaoId: op.id }));
      ledger.append({ actor: A.user(userId), acao: 'operacao.publicada', entidade: { kind: 'operacao', id: op.id }, resumo: `Operação ${op.id} publicada na ${canal === 'vitrine' ? 'Vitrine' : 'Balcão'}: ${tit.length} título(s), ${fmt.brl(face)}, prazo médio ${met.prazoMedio}d, ${reg ? 'com' : 'sem'} regresso${tetoTaxa ? `, aceite automático até ${fmt.taxa(tetoTaxa)}` : ''}`, classe: 'R2',
        snapshot: Object.assign({ tela: 'Revisão e publicação da operação', modalidadeRegresso: reg ? 'com regresso' : 'sem regresso', regressoOmitido, tetoTaxa }, snapshotTela || {}) });
      const alvos = canal === 'balcao' ? [db.get('orgs', financiadorAlvoId)] : db.where('orgs', (o) => o.kind === 'financiador' && o.status === 'ativo');
      alvos.filter(Boolean).forEach((f) => notify.send({ to: { orgId: f.id }, tipo: 'info', titulo: canal === 'balcao' ? 'Nova operação no seu Balcão' : 'Nova operação na Vitrine', corpo: `${op.id} · ${fmt.brl(face, { round: true })} · ${met.prazoMedio} dias`, link: '/financiador/vitrine/' + op.id }));
    });
    return ok({ op });
  };

  E.cancelarOperacao = function (opId, userId, motivo) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
    if (op.status !== 'aberta') return fail('Só é possível cancelar operações em leilão.');
    db.batch(() => {
      db.patch('operacoes', opId, { status: 'cancelada', encerradaEm: now(), motivo: motivo || 'Cancelada pelo cedente' });
      op.tituloIds.forEach((id) => db.patch('titulos', id, { status: 'disponivel', operacaoId: null }));
      db.where('lances', (l) => l.opId === opId && ['ativo', 'superado'].includes(l.status)).forEach((l) => { db.patch('lances', l.id, { status: 'encerrado' }); notify.send({ to: { orgId: l.finId }, tipo: 'alerta', titulo: `${opId} cancelada pelo cedente`, link: '/financiador/lances' }); });
      ledger.append({ actor: A.user(userId), acao: 'operacao.cancelada', entidade: { kind: 'operacao', id: opId }, resumo: `Operação ${opId} cancelada pelo cedente${motivo ? ': ' + motivo : ''}`, classe: 'R2' });
    });
    return ok();
  };

  /* ----- passo do leilão e teto de aceite automático ----- */
  /** Passo mínimo entre lances: a mesma fonte para E.darLance, o agente de crédito, o simulador e as telas (E.par, decisão D14). */
  E.passoLance = () => (E.par ? E.par.get('cfg.passoMinLance') : cfg().passoMinLance);
  /** Faixa do teto de aceite automático: igual na publicação e na edição (CE-S10). `alvo` é uma operação ou um contexto de parâmetro ({ produtoId, cedenteId }). */
  E.faixaTeto = (alvo) => { const ctx = alvo && alvo.tituloIds ? { op: alvo } : alvo; return { min: E.par.get('leilao.tetoMinPctAm', ctx), max: E.par.get('leilao.tetoMaxPctAm', ctx) }; };
  /**
   * Define, altera ou remove (valor null) o teto de aceite automático de uma operação em leilão. Só usuário do cedente (perfil que aceita).
   * Registra valor anterior e novo e quando foi definido; elevar acima do teto original da publicação exige `confirmarElevacao`.
   * Se a melhor oferta já está dentro do novo teto, o aceite automático dispara na hora.
   */
  E.definirTeto = function (opId, valor, { userId, confirmarElevacao = false } = {}) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
    const u = db.get('users', userId);
    if (!u || u.orgId !== op.cedenteId) return fail('Só o cedente da operação define o teto de aceite automático.', 'SEM_PERMISSAO');
    if (u.perfil === 'leitor') return fail('O perfil leitor só consulta: peça a um administrador ou operador da empresa.', 'LEITOR');
    if (op.status !== 'aberta') return fail('O teto só pode mudar enquanto a operação está em leilão.', 'ESTADO');
    const novo = valor === null || valor === undefined || valor === '' ? null : r2(valor);
    const anterior = op.tetoTaxa || null; const original = op.tetoOriginal !== undefined ? op.tetoOriginal : anterior;
    if (novo !== null) {
      const fx = E.faixaTeto(op);
      if (!(novo >= fx.min - 1e-9 && novo <= fx.max + 1e-9)) return fail(`O teto precisa ficar entre ${fmt.taxa(fx.min)} e ${fmt.taxa(fx.max)}.`, 'FAIXA');
      if (original !== null && novo > original + 1e-9 && !confirmarElevacao) return fail(`O teto original da publicação era ${fmt.taxa(original)}: subir para ${fmt.taxa(novo)} aceita ofertas piores do que as que você aprovou ao publicar. Confirme para continuar.`, 'CONFIRMAR_ELEVACAO');
    }
    if (novo === anterior) return ok({ inalterado: true });
    db.batch(() => {
      db.patch('operacoes', opId, { tetoTaxa: novo, tetoDefinidoEm: now(), tetoOriginal: original, tetoAnterior: anterior, tetoHistorico: (op.tetoHistorico || []).concat([{ ts: now(), de: anterior, para: novo, userId }]) });
      ledger.append({ actor: A.user(userId), acao: 'operacao.teto_alterado', entidade: { kind: 'operacao', id: opId }, resumo: `Teto de aceite automático de ${opId} ${novo !== null ? `alterado ${anterior !== null ? 'de ' + fmt.taxa(anterior) + ' ' : '(estava desligado) '}para ${fmt.taxa(novo)}` : `removido (era ${fmt.taxa(anterior)})`}${novo !== null && original !== null && novo > original + 1e-9 ? `; acima do original da publicação (${fmt.taxa(original)}), com confirmação` : ''}`, classe: 'R2', detalhe: { de: anterior, para: novo, original } });
    });
    const best = novo !== null ? E.melhorLance(opId) : null;
    if (best && best.taxaAm <= novo + 1e-9 && E.flag('aceiteAutomatico')) { const r = E.aceitarLance(opId, best.id, { auto: true }); return Object.assign(r, { aceiteAutomatico: true, lance: best }); }
    return ok();
  };

  /**
   * Valida um lance sem registrar nada, com as regras do motor: mercado, estado e prazo da operação, Balcão, bloqueio do cedente, passo do leilão
   * reverso, política e taxa válida. E.darLance usa esta função, e o simulador da política também (`politica` = rascunho): a decisão por regra é a mesma.
   */
  E.validarLance = function (opId, finId, taxaAm, { politica } = {}) {
    const op = db.get('operacoes', opId); const fin = db.get('orgs', finId);
    if (!op || !fin) return fail('Operação ou financiador inválido');
    if (!E.mercadoAberto()) return fail('Mercado pausado pela plataforma: novos lances estão suspensos.', 'MERCADO_PAUSADO');
    { const bm = !C.seeding && E.pac && E.pac.bloqueioMsg(finId); if (bm) return fail(bm, 'ACEITE_PENDENTE'); }
    if (op.status !== 'aberta') return fail('Esta operação não está mais em leilão.', 'ENCERRADA');
    if (now() > op.validadeAte) return fail('Oferta encerrada por prazo.', 'PRAZO');
    { const vc = !C.seeding && (op.tituloIds || []).map((id) => db.get('titulos', id)).find((t) => t && E.tituloVencido(t)); if (vc) return fail(`${vc.numero} venceu em ${fmt.date(vc.vencimento)}: título vencido não é ofertado.`, 'VENCIDO'); }
    if (fin.status !== 'ativo') return fail('Cadastro do financiador não está ativo.');
    if (op.canal === 'balcao' && op.financiadorAlvoId !== finId) return fail('Operação exclusiva de outro financiador (Balcão).');
    const ced = db.get('orgs', op.cedenteId); if ((ced.bloqueados || []).includes(finId)) return fail('O cedente não aceita ofertas deste financiador.');
    taxaAm = r2(taxaAm);
    if (!(taxaAm > 0)) return fail('Informe uma taxa maior que zero.');
    const melhor = E.melhorLance(opId); const passo = E.passoLance();
    if (melhor && taxaAm > r2(melhor.taxaAm - passo) + 1e-9) return fail(`Leilão reverso: a oferta precisa ser menor que ${fmt.taxa(melhor.taxaAm)} (passo mínimo ${fmt.taxa(passo)}). Máximo aceito agora: ${fmt.taxa(r2(melhor.taxaAm - passo))}`, 'LANCE_ALTO');
    const pol = E.checarPolitica(finId, op, taxaAm, politica);
    if (!pol.ok) return fail('Fora da sua política de crédito: ' + pol.motivos[0], 'POLITICA');
    const met = E.metricasOp(op, taxaAm);
    if (met.liquido <= 0) return fail('Taxa inválida para o prazo.');
    return ok({ op, fin, taxaAm, melhor, pol, met, passo });
  };

  E.darLance = function (opId, finId, taxaAm, { userId, auto = false, actor, simulado = false } = {}) {
    const v = E.validarLance(opId, finId, taxaAm); if (!v.ok) return v;
    const { op, fin, pol, met } = v; taxaAm = v.taxaAm;
    let lance;
    db.batch(() => {
      db.where('lances', (l) => l.opId === opId && l.status === 'ativo').forEach((l) => {
        db.patch('lances', l.id, { status: 'superado', superadoPor: finId, superadoEm: now() });
        if (l.finId !== finId) notify.send({ to: { orgId: l.finId }, tipo: 'alerta', titulo: `Sua oferta em ${opId} foi superada`, corpo: `Nova melhor taxa: ${fmt.taxa(taxaAm)}`, link: '/financiador/vitrine/' + opId });
      });
      lance = db.put('lances', { id: C.uid('lc'), opId, finId, taxaAm, criadoEm: now(), firmeAte: now() + cfg().firmezaHoras * 3600e3, status: 'ativo', auto, simulado, userId: userId || null, liquido: met.liquido, cetAm: met.cetAm });
      ledger.append({ actor: actor || (auto ? A.motor('Política de crédito (lance automático)') : A.user(userId)), acao: 'lance.registrado', entidade: { kind: 'operacao', id: opId }, resumo: `${fin.fantasia || fin.nome} ofertou ${fmt.taxa(taxaAm)} em ${opId} (líquido ${fmt.brl(met.liquido)})`, classe: 'R2', detalhe: { lanceId: lance.id, auto, firmeAte: lance.firmeAte, notaUsada: pol.notaUsada } });
      const ntOferta = notify.send({ to: { orgId: op.cedenteId }, tipo: 'info', titulo: `Nova oferta em ${opId}: ${fmt.taxa(taxaAm)}`, corpo: `${fmt.brl(met.liquido)} líquidos · ${op.canal === 'balcao' ? (fin.fantasia || fin.nome) : 'financiador anônimo até o aceite'}${op.tetoTaxa && taxaAm > op.tetoTaxa + 1e-9 ? ` · acima do seu teto de aceite automático (${fmt.taxa(op.tetoTaxa)}): não fecha sozinha` : ''}`, link: '/cedente/operacoes/' + opId });
      ntOferta.ofertaOpId = opId; // CE-03/CE-18: o aviso deixa de valer quando a operação é aceita (ver aceitarLance)
    });
    if (op.tetoTaxa && taxaAm <= op.tetoTaxa + 1e-9 && E.flag('aceiteAutomatico')) {
      const r = E.aceitarLance(opId, lance.id, { auto: true });
      return Object.assign(r, { lance, aceiteAutomatico: true });
    }
    return ok({ lance });
  };

  E.retirarLance = function (lanceId, userId) {
    const l = db.get('lances', lanceId); if (!l) return fail('Oferta não encontrada');
    if (!['ativo', 'superado'].includes(l.status)) return fail('Oferta não está ativa.');
    if (now() < l.firmeAte) return fail(`Oferta firme: só pode ser retirada após ${fmt.time(l.firmeAte)} (${fmt.dur(l.firmeAte - now())}).`, 'FIRME');
    db.batch(() => {
      db.patch('lances', lanceId, { status: 'retirado', retiradoEm: now() });
      const m = E.melhorLance(l.opId); if (m && m.status !== 'ativo') db.patch('lances', m.id, { status: 'ativo' });
      ledger.append({ actor: A.user(userId), acao: 'lance.retirado', entidade: { kind: 'operacao', id: l.opId }, resumo: `Oferta de ${fmt.taxa(l.taxaAm)} retirada após o período de firmeza`, classe: 'R2' });
      notify.send({ to: { orgId: db.get('operacoes', l.opId).cedenteId }, tipo: 'alerta', titulo: `Oferta retirada em ${l.opId}`, corpo: m ? `Melhor oferta agora: ${fmt.taxa(m.taxaAm)}` : 'Sem ofertas ativas.', link: '/cedente/operacoes/' + l.opId });
    });
    return ok();
  };

  E.aceitarLance = function (opId, lanceId, { userId, auto = false, snapshotTela } = {}) {
    const op = db.get('operacoes', opId); const l = db.get('lances', lanceId);
    if (!op || !l) return fail('Operação ou oferta inválida'); if (op.status !== 'aberta') return fail('Operação não está em leilão.');
    if (!['ativo', 'superado'].includes(l.status)) return fail('Oferta não está mais disponível.');
    const melhor = E.melhorLance(opId); if (melhor && melhor.id !== l.id && !auto) return fail('Existe oferta com taxa menor. O aceite vale para a menor taxa no momento do aceite.', 'NAO_MELHOR');
    { const bm = !C.seeding && !auto && E.pac && E.pac.bloqueioMsg(op.cedenteId); if (bm) return fail(bm, 'ACEITE_PENDENTE'); }
    const met = E.metricasOp(op, l.taxaAm, now());
    const pg = E.prazoPagamento(now());
    const fin = db.get('orgs', l.finId); const ced = db.get('orgs', op.cedenteId);
    let contrato;
    // CE-04: o teto que de fato disparou, quando foi definido e se mudou depois da publicação (E.definirTeto grava o histórico)
    const tetoVig = op.tetoTaxa || null; const tetoEm = op.tetoDefinidoEm || op.publicadaEm || op.criadaEm;
    const tetoOrig = op.tetoOriginal !== undefined ? op.tetoOriginal : op.tetoTaxa; const tetoMudou = !!op.tetoDefinidoEm && tetoOrig !== tetoVig;
    db.batch(() => {
      db.where('lances', (x) => x.opId === opId && x.id !== l.id && ['ativo', 'superado'].includes(x.status)).forEach((x) => {
        // FI-14: o lance anterior do próprio vencedor foi superado pelo lance que ganhou; não é derrota nem gera aviso de "fechada com outra oferta"
        if (x.finId === l.finId) { db.patch('lances', x.id, { status: 'encerrado', encerradoPor: 'vitoria_propria' }); return; }
        db.patch('lances', x.id, { status: 'perdido' }); notify.send({ to: { orgId: x.finId }, tipo: 'info', titulo: `${opId} foi fechada com outra oferta`, link: '/financiador/lances' });
      });
      db.patch('lances', l.id, { status: 'vencedor' });
      db.patch('operacoes', opId, { status: 'cessao', aceitaEm: now(), lanceVencedorId: l.id, financiadorId: l.finId, taxaFinal: l.taxaAm, prazoMedio: met.prazoMedio, desagioPct: met.desagioPct, desagio: met.desagioValor, liquido: met.liquido, cetAm: met.cetAm, ts: met.ts, tsPct: met.tsPct, tsNoPiso: met.tsNoPiso, pagamentoLimite: pg.limite, pagamentoMesmoDia: pg.mesmoDia, aceiteAutomatico: auto, saldoAberto: met.face });
      { const vc = E.pac && E.pac.versaoVigente('modelo-cessao'); contrato = db.put('contratos', { id: 'CC-' + opId.slice(3), opId, status: 'gerado', versao: vc ? 'Modelo de cessão v' + vc.versao : 'Cessão Cedy v0.1', geradoEm: now(), assinaturas: [], hashDoc: C.store.hash(opId + now()).toUpperCase(), partes: { cedenteId: op.cedenteId, financiadorId: l.finId } }); }
      db.patch('operacoes', opId, { contratoId: contrato.id });
      if (E.par) E.par.congelar(opId);
      const assinaturaLimite = E.prazoAssinatura(now(), { opId });
      db.patch('operacoes', opId, { assinaturaLimite });
      ledger.append({ actor: auto ? A.motor('Aceite automático (teto do cedente)') : A.user(userId), acao: 'operacao.aceita', entidade: { kind: 'operacao', id: opId }, resumo: `${auto ? 'Aceite automático' : 'Aceite'} da oferta ${fmt.taxa(l.taxaAm)} em ${opId}: líquido ${fmt.brl(met.liquido)}, CET ${fmt.taxa(met.cetAm)}, TS ${fmt.brl(met.ts)}; assinaturas até ${fmt.datetime(assinaturaLimite)}`, classe: 'R3',
        snapshot: Object.assign({ tela: auto ? `Aceite automático pelo teto de ${fmt.taxa(tetoVig)}, ${tetoMudou ? `definido em ${fmt.datetime(tetoEm)} (alterado depois da publicação; ${tetoOrig !== null ? 'o original era ' + fmt.taxa(tetoOrig) : 'na publicação estava desligado'})` : `definido na publicação em ${fmt.datetime(tetoEm)}`}` : 'Aceite da oferta', versaoTela: 'ui-0.2', taxaAm: l.taxaAm, liquido: met.liquido, desagio: met.desagioValor, cetAm: r2(met.cetAm), regresso: op.regresso ? 'com regresso' : 'sem regresso', tsPct: met.tsPct, pagamentoPrevisto: fmt.datetime(pg.limite) + ' se as duas partes assinassem no aceite (o limite vale a partir da 2ª assinatura)', prazoAssinatura: fmt.datetime(assinaturaLimite), termos: (E.pac && E.pac.versoesResumo([op.cedenteId, l.finId]).join(' · ')) || 'Termos Cedy 0.1 + Contrato de Cessão v0.1', parametrosCongelados: (E.par && E.par.snapshotTexto(opId)) || null }, auto ? { tetoTaxa: tetoVig, tetoDefinidoEm: fmt.datetime(tetoEm), tetoOriginal: tetoMudou ? tetoOrig : null } : {}, snapshotTela || {}) });
      // CE-03/CE-18: os avisos de "Nova oferta" desta operação deixam de valer com o aceite (manual ou automático): ficam resolvidos e lidos, com o motivo no texto
      db.where('notifs', (n) => n.ofertaOpId === opId && !n.resolvida).forEach((n) => { db.patch('notifs', n.id, { corpo: (n.corpo ? n.corpo + ' · ' : '') + `Oferta encerrada: ${opId} foi aceita (${fmt.taxa(l.taxaAm)}).`, ofertaEncerrada: true }); notify.resolve(n.id); });
      notify.send({ to: { orgId: l.finId }, tipo: 'sucesso', titulo: `Você venceu ${opId}`, corpo: `${fmt.taxa(l.taxaAm)}. Assine a cessão até ${fmt.datetime(assinaturaLimite)}. O prazo de pagamento começa quando as duas partes assinarem.`, link: '/financiador/operacoes/' + opId });
      notify.send({ to: { orgId: op.cedenteId }, tipo: 'sucesso', titulo: auto ? `Aceite automático em ${opId}` : `Aceite registrado em ${opId}`, corpo: `Financiador: ${fin.fantasia || fin.nome}. Assine a cessão com certificado ICP-Brasil até ${fmt.datetime(assinaturaLimite)}; sem as duas assinaturas até lá, a cessão expira.`, link: '/cedente/operacoes/' + opId });
    });
    return ok({ contrato, metricas: met });
  };

  E.assinarContrato = function (contratoId, parte, userId, cert) {
    const c = db.get('contratos', contratoId); if (!c) return fail('Contrato não encontrado');
    if (!['cedente', 'financiador'].includes(parte)) return fail('Parte inválida: use cedente ou financiador.');
    if (c.assinaturas.some((s) => s.parte === parte)) return fail('Esta parte já assinou.');
    const u = db.get('users', userId); if (!u) return fail('Usuário não encontrado.', 'SEM_PERMISSAO');
    const op0 = db.get('operacoes', c.opId);
    if (!op0 || op0.status !== 'cessao') return fail('A cessão não está mais aberta para assinatura.', 'ENCERRADA');
    if (u.orgId !== (parte === 'cedente' ? c.partes.cedenteId : c.partes.financiadorId)) return fail(parte === 'cedente' ? 'Só um usuário do cedente assina pelo cedente.' : 'Só um usuário do financiador assina pelo financiador.', 'SEM_PERMISSAO');
    if (u.perfil === 'leitor') return fail('O perfil leitor só consulta: peça a um administrador ou operador da empresa.', 'LEITOR');
    if (op0.assinaturaLimite && now() > op0.assinaturaLimite) return fail(`O prazo de assinatura terminou em ${fmt.datetime(op0.assinaturaLimite)}: a cessão expira sem as duas assinaturas.`, 'PRAZO');
    const sig = { parte, userId, nome: u.nome, em: now(), icp: Object.assign({ emissor: 'AC Certisign RFB G5', tipo: 'A3 (token)', serie: '4F2A' + Math.floor(1000 + Math.random() * 8999) }, cert || {}), hash: C.store.hash(c.hashDoc + userId + now()).toUpperCase() };
    db.batch(() => {
      // ordem livre (D15): qualquer parte assina primeiro; o limite de pagamento só nasce na 2ª assinatura
      const assin = c.assinaturas.concat([sig]);
      const completo = assin.length >= 2;
      const pg = completo ? E.prazoPagamento(now()) : null;
      db.patch('contratos', contratoId, { assinaturas: assin, status: completo ? 'assinado' : 'parcial', assinadoEm: completo ? now() : null });
      ledger.append({ actor: A.user(userId), acao: 'contrato.assinado', entidade: { kind: 'operacao', id: c.opId }, resumo: `${parte === 'cedente' ? 'Cedente' : 'Financiador'} assinou a cessão ${contratoId} com certificado ICP-Brasil${completo ? `; com as duas assinaturas, o pagamento ao cedente vale até ${fmt.datetime(pg.limite)}` : ''}`, classe: 'R3', detalhe: { hash: sig.hash, serie: sig.icp.serie } });
      if (completo) {
        db.patch('operacoes', c.opId, { status: 'aguardando_pagamento', assinadaEm: now(), pagamentoLimite: pg.limite, pagamentoMesmoDia: pg.mesmoDia });
        notify.send({ to: { orgId: c.partes.financiadorId }, tipo: 'alerta', titulo: `Cessão ${contratoId} assinada: pague até ${fmt.datetime(pg.limite)}`, link: '/financiador/operacoes/' + c.opId });
        notify.send({ to: { orgId: c.partes.cedenteId }, tipo: 'sucesso', titulo: `Cessão assinada por ambas as partes`, corpo: `Pagamento previsto até ${fmt.datetime(pg.limite)}.`, link: '/cedente/operacoes/' + c.opId });
      } else {
        const outro = parte === 'cedente' ? c.partes.financiadorId : c.partes.cedenteId;
        notify.send({ to: { orgId: outro }, tipo: 'info', titulo: `Falta a sua assinatura em ${contratoId}`, corpo: op0.assinaturaLimite ? `Assine até ${fmt.datetime(op0.assinaturaLimite)}; depois disso a cessão expira.` : undefined, link: (parte === 'cedente' ? '/financiador/operacoes/' : '/cedente/operacoes/') + c.opId, exigeAcao: { coll: 'contratos', id: contratoId, campo: 'status', enquanto: ['gerado', 'parcial'] } });
      }
    });
    return ok({ completo: db.get('contratos', contratoId).status === 'assinado', pagamentoLimite: db.get('operacoes', c.opId).pagamentoLimite });
  };

  /* ------------- ciclo de vida da cessão (D15): quem falta assinar, prazo, desistência e encerramento ------------- */
  /* Reputação: expiração por falta de assinatura e desistência do financiador. Encerramento pela Mesa fica só na trilha. */
  /** Quem ainda não assinou a cessão: 'cedente' | 'financiador' | 'ambos' | 'nenhum'. Fonte única para menu, listas, Início, assistente e stepper. */
  E.faltaAssinar = function (op) {
    if (!op || op.status !== 'cessao') return 'nenhum';
    const ct = op.contratoId && db.get('contratos', op.contratoId);
    const sigs = (ct && ct.assinaturas) || [];
    const ced = sigs.some((s) => s.parte === 'cedente'); const fin = sigs.some((s) => s.parte === 'financiador');
    return ced && fin ? 'nenhum' : ced ? 'financiador' : fin ? 'cedente' : 'ambos';
  };
  /** O cedente precisa agir nesta operação? Mesmo critério para o selo do menu, a aba "Aguardando você", o Início e o assistente. */
  E.precisaAcaoCedente = function (op) {
    if (!op) return false;
    switch (op.status) {
      case 'cessao': return ['cedente', 'ambos'].includes(E.faltaAssinar(op));
      case 'aberta': return !!E.melhorLance(op.id);
      case 'aguardando_pagamento': return now() > op.pagamentoLimite;
      case 'vencida': case 'parcial': return !!(op.recompra && op.recompra.status === 'devida');
      default: return false;
    }
  };
  E.MOTIVOS_CESSAO = {
    cessao_sem_assinatura: 'Cessão sem as duas assinaturas no prazo',
    cessao_desistencia_financiador: 'Financiador desistiu da cessão',
    cessao_encerrada_mesa: 'Mesa Cedy encerrou a cessão',
  };
  const ACAO_CESSAO = { cessao_sem_assinatura: 'operacao.cessao_expirada', cessao_desistencia_financiador: 'operacao.cessao_desistencia', cessao_encerrada_mesa: 'operacao.cessao_encerrada' };
  const LADO_ROTULO = { cedente: 'o cedente', financiador: 'o financiador', ambos: 'o cedente e o financiador' };
  /** Reputação por organização: contador de cessões que não chegaram às duas assinaturas por falha da empresa (expiração, desistência). Informativo, sem consequência automática (G27); só o financiador entra na escada de tarifa (G26). */
  E.reputacaoCessao = (orgId) => (db.get('orgs', orgId) || {}).reputacaoCessao || { total: 0, porMotivo: {}, ultimas: [], eventos: [] };
  /** Escada de tarifa de desistência do financiador (G26): isentas, janela móvel e % do líquido são parâmetros. `ocorrencias` conta as da janela; a próxima paga tarifa se ocorrencias + 1 > isentas. */
  E.escadaDesistencia = function (orgId, t = now()) {
    const isentas = E.par.get('cessao.desistenciaIsentas'); const janelaDias = E.par.get('cessao.desistenciaJanelaDias'); const pct = E.par.get('cessao.desistenciaTarifaPct');
    const ocorrencias = (E.reputacaoCessao(orgId).eventos || []).filter((e) => e.tarifavel && e.ts > t - janelaDias * 86400000).length;
    return { isentas, janelaDias, pct, ocorrencias, cobraProxima: ocorrencias + 1 > isentas, isentasRestantes: Math.max(0, isentas - ocorrencias) };
  };
  /** Registra a ocorrência e devolve a posição dela na escada ({ n, cobra, valor }) quando a empresa é financiador. */
  function registrarOcorrenciaCessao(orgId, opId, codigo) {
    const o = db.get('orgs', orgId); if (!o) return null;
    const r = JSON.parse(JSON.stringify(E.reputacaoCessao(orgId))); const t = now(); const tarifavel = o.kind === 'financiador';
    r.total += 1; r.porMotivo[codigo] = (r.porMotivo[codigo] || 0) + 1;
    r.ultimas = [{ opId, codigo, ts: t }].concat(r.ultimas).slice(0, 10);
    r.eventos = (r.eventos || []).concat([{ opId, codigo, ts: t, tarifavel }]).filter((e) => e.ts > t - 365 * 86400000);
    db.patch('orgs', orgId, { reputacaoCessao: r });
    if (!tarifavel) return null;
    const esc = E.escadaDesistencia(orgId, t);
    return { n: esc.ocorrencias, cobra: esc.ocorrencias > esc.isentas, isentas: esc.isentas, janelaDias: esc.janelaDias, pct: esc.pct };
  }
  /** Efeitos comuns de uma cessão que termina sem pagamento: títulos disponíveis, limite devolvido (a exposição só conta cessões vivas), titularidade revertida (liquid.js), ocorrência na reputação, trilha e avisos. */
  function liberarCessao(opId, { status, codigo, motivo, actor, classe }) {
    const op = db.get('operacoes', opId); const t = now(); const falta = E.faltaAssinar(op);
    const fin = db.get('orgs', op.financiadorId); const finNome = fin ? (fin.fantasia || fin.nome) : 'Financiador';
    const rotulo = E.MOTIVOS_CESSAO[codigo]; const texto = motivo || rotulo;
    const lados = codigo === 'cessao_encerrada_mesa' || falta === 'nenhum' ? [] : codigo === 'cessao_desistencia_financiador' ? ['financiador'] : falta === 'ambos' ? ['cedente', 'financiador'] : [falta];
    let escada = null;
    db.batch(() => {
      db.patch('operacoes', opId, { status, encerradaEm: t, motivo: texto, motivoEncerramento: codigo, faltavaAssinar: falta });
      op.tituloIds.forEach((id) => db.patch('titulos', id, { status: 'disponivel', operacaoId: null }));
      if (op.lanceVencedorId) db.patch('lances', op.lanceVencedorId, { status: 'encerrado' });
      if (op.contratoId) db.patch('contratos', op.contratoId, { status: 'cancelado', canceladoEm: t });
      lados.forEach((lado) => { const r = registrarOcorrenciaCessao(lado === 'cedente' ? op.cedenteId : op.financiadorId, opId, codigo); if (lado === 'financiador') escada = r; });
      /* G26: a partir da ocorrência fora da isenção, tarifa de % do líquido, lançada na fatura do mês (E.fecharMes) */
      const tarifa = escada && escada.cobra ? { valor: r2(op.liquido * escada.pct / 100), pct: escada.pct, n: escada.n, isentas: escada.isentas, janelaDias: escada.janelaDias } : null;
      if (tarifa) db.patch('operacoes', opId, { tarifaDesistencia: tarifa });
      const tarifaTxt = tarifa ? `tarifa de ${fmt.brl(tarifa.valor)} (${fmt.pct(tarifa.pct, 2)} do líquido) na próxima fatura` : escada ? `sem tarifa (ocorrência ${escada.n} de ${escada.isentas} isentas em ${escada.janelaDias} dias)` : 'sem tarifa';
      ledger.append({ ts: t, actor, acao: ACAO_CESSAO[codigo], entidade: { kind: 'operacao', id: opId }, classe: tarifa ? 'R3' : classe,
        resumo: `${rotulo} em ${opId}${codigo === 'cessao_sem_assinatura' ? `: faltou ${LADO_ROTULO[falta] || 'assinatura'} assinar até ${fmt.datetime(op.assinaturaLimite)}` : ''}${motivo && codigo !== 'cessao_sem_assinatura' ? `. Motivo: ${motivo}` : ''}. Títulos disponíveis, limite devolvido ao cedente, ${tarifaTxt}`,
        detalhe: { codigo, faltavaAssinar: falta, ocorrenciaEm: lados.map((l) => (l === 'cedente' ? op.cedenteId : op.financiadorId)), escada, tarifa } });
      const faltouTxt = falta === 'nenhum' ? '' : `Faltou ${LADO_ROTULO[falta]} assinar. `;
      const ced = { to: { orgId: op.cedenteId }, link: '/cedente/operacoes/' + opId }; const fn = { to: { orgId: op.financiadorId }, link: '/financiador/operacoes/' + opId };
      const finTxt = tarifa ? `Tarifa de ${fmt.brl(tarifa.valor)}: esta foi a ocorrência ${tarifa.n} em ${tarifa.janelaDias} dias (${tarifa.isentas} são isentas). Entra como item na sua fatura do mês.` : escada ? `Ocorrência ${escada.n} em ${escada.janelaDias} dias, sem tarifa (${escada.isentas} são isentas). A partir da ${escada.isentas + 1}ª, a tarifa de ${fmt.pct(escada.pct, 2)} do líquido entra na fatura.` : '';
      if (codigo === 'cessao_sem_assinatura') {
        notify.send(Object.assign({ tipo: 'alerta', titulo: `Cessão de ${opId} expirou sem as duas assinaturas`, corpo: `${faltouTxt}Os títulos voltaram a ficar disponíveis e o limite foi devolvido.` }, ced));
        notify.send(Object.assign({ tipo: 'alerta', titulo: `Cessão de ${opId} expirou sem as duas assinaturas`, corpo: `${faltouTxt}${lados.includes('financiador') ? 'A ocorrência ficou registrada na sua reputação na plataforma. ' + finTxt : 'A operação foi encerrada, sem tarifa.'}` }, fn));
      } else if (codigo === 'cessao_desistencia_financiador') {
        notify.send(Object.assign({ tipo: 'alerta', titulo: `${finNome} desistiu da cessão de ${opId}`, corpo: 'Os títulos voltaram a ficar disponíveis e o limite foi devolvido. Você pode publicar de novo.' }, ced));
        notify.send(Object.assign({ tipo: tarifa ? 'alerta' : 'info', titulo: `Desistência registrada em ${opId}`, corpo: `A ocorrência fica na sua reputação na plataforma. ${finTxt}` }, fn));
      } else {
        notify.send(Object.assign({ tipo: 'alerta', titulo: `A Mesa Cedy encerrou a cessão de ${opId}`, corpo: `Os títulos voltaram a ficar disponíveis e o limite foi devolvido. Motivo: ${texto}` }, ced));
        notify.send(Object.assign({ tipo: 'alerta', titulo: `A Mesa Cedy encerrou a cessão de ${opId}`, corpo: `Motivo: ${texto}` }, fn));
      }
    });
    if (E.liq && E.liq.sincronizar) E.liq.sincronizar();
    return db.get('operacoes', opId);
  }
  function lembrarCessao(o) {
    const falta = E.faltaAssinar(o); if (falta === 'nenhum') return;
    const lados = falta === 'ambos' ? ['cedente', 'financiador'] : [falta];
    db.batch(() => {
      db.patch('operacoes', o.id, { lembreteCessaoEnviado: true });
      lados.forEach((lado) => notify.send({ to: { orgId: lado === 'cedente' ? o.cedenteId : o.financiadorId }, tipo: 'alerta', titulo: `Assine a cessão de ${o.id} até ${fmt.datetime(o.assinaturaLimite)}`, corpo: 'Sem as duas assinaturas até lá, a cessão expira e os títulos voltam ao cedente.', link: (lado === 'cedente' ? '/cedente/operacoes/' : '/financiador/operacoes/') + o.id, exigeAcao: { coll: 'contratos', id: o.contratoId, campo: 'status', enquanto: ['gerado', 'parcial'] } }));
      ledger.append({ ts: now(), actor: A.sistema('Relógio'), acao: 'cessao.lembrete', entidade: { kind: 'operacao', id: o.id }, classe: 'R1', resumo: `Lembrete de assinatura da cessão de ${o.id} enviado ${falta === 'cedente' ? 'ao cedente' : falta === 'financiador' ? 'ao financiador' : 'ao cedente e ao financiador'} (prazo ${fmt.datetime(o.assinaturaLimite)})` });
    });
  }
  const ehUsuarioDe = (u, orgId) => !!u && u.orgId === orgId;
  const podeEncerrarComoMesa = (u) => {
    const org = u && db.get('orgs', u.orgId); if (!org || org.kind !== 'cedy') return false;
    if (u.perfil === 'superadmin') return true; if (u.perfil === 'leitor') return false; if (u.perfil === 'admin') return true;
    const p = C.OPS_PAPEIS && C.OPS_PAPEIS[u.papel]; return !!p && (p.perms.includes('*') || p.perms.includes('ops.cessao'));
  };
  /** Financiador vencedor desiste da cessão antes do prazo e antes de assinar. Sem tarifa (a tarifa de desistência é indicativa). */
  E.desistirCessao = function (opId, { userId } = {}) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
    const u = db.get('users', userId);
    if (!ehUsuarioDe(u, op.financiadorId)) return fail('Só o financiador vencedor desiste da cessão.', 'SEM_PERMISSAO');
    if (u.perfil === 'leitor') return fail('O perfil leitor só consulta: peça a um administrador ou operador da empresa.', 'LEITOR');
    if (op.status !== 'cessao') return fail(op.status === 'aguardando_pagamento' ? 'Com as duas assinaturas a cessão está firmada: o pagamento é sua obrigação.' : 'Esta operação não está em fase de assinatura da cessão.', 'ESTADO');
    if (!E.par.get('cessao.desistenciaPermitida', { op })) return fail('A desistência da cessão não está habilitada para este programa.', 'DESISTENCIA_BLOQUEADA');
    if (op.assinaturaLimite && now() > op.assinaturaLimite) return fail('O prazo de assinatura terminou: a cessão expira sozinha.', 'PRAZO');
    if (E.faltaAssinar(op) === 'cedente') return fail('Você já assinou a cessão: depois de assinar, só a expiração ou a Mesa encerram.', 'JA_ASSINOU');
    liberarCessao(opId, { status: 'cancelada', codigo: 'cessao_desistencia_financiador', motivo: null, actor: A.user(userId), classe: 'R3' });
    return ok();
  };
  /** Só a Mesa (permissão ops.cessao) encerra antes das duas assinaturas, com motivo obrigatório. O prazo expira automaticamente. */
  E.encerrarCessao = function (opId, { userId, motivo } = {}) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
    const u = db.get('users', userId); if (!u) return fail('Usuário não encontrado.', 'SEM_PERMISSAO');
    if (op.status === 'aguardando_pagamento') return fail('Com as duas assinaturas a cessão está firmada: o pagamento é obrigação do financiador e não se encerra por aqui.', 'ASSINADA');
    if (op.status !== 'cessao') return fail('Esta operação não está em fase de assinatura da cessão.', 'ESTADO');
    const texto = String(motivo || '').trim();
    if (!podeEncerrarComoMesa(u)) return fail('Só a Mesa autorizada encerra cessões. Sem as duas assinaturas no prazo, a cessão expira automaticamente.', 'SEM_PERMISSAO');
    const codigo = 'cessao_encerrada_mesa';
    if (texto.length < 10) return fail('Informe o motivo do encerramento (mínimo de 10 caracteres): ele fica na trilha.', 'MOTIVO');
    liberarCessao(opId, { status: 'cancelada', codigo, motivo: texto, actor: A.user(userId), classe: 'R3' });
    return ok();
  };

  /** Financiador paga direto ao cedente (D1: a Cedy não custodia). O banco parceiro confirma e o crédito aparece no extrato da conta de liquidação. */
  E.registrarPagamento = function (opId, userId) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
    if (op.status !== 'aguardando_pagamento') return fail(op.status === 'cessao' ? 'Aguardando assinaturas da cessão.' : 'Operação não está aguardando pagamento.');
    const noPrazo = now() <= op.pagamentoLimite;
    const fin = db.get('orgs', op.financiadorId); const ced = db.get('orgs', op.cedenteId);
    db.batch(() => {
      db.patch('operacoes', opId, { status: 'paga', pagoEm: now(), pagamentoNoPrazo: noPrazo, atrasoAvisado: true });
      op.tituloIds.forEach((id) => db.patch('titulos', id, { status: 'cedido' }));
      db.put('extrato', { id: C.uid('ex'), orgId: op.cedenteId, ts: now(), valor: op.liquido, tipo: 'credito', pagadorNome: fin.nome, pagadorCnpj: fin.cnpj, descricao: `Antecipação ${opId}`, status: 'conciliado', matches: [{ opId, valor: op.liquido, natureza: 'antecipacao' }] });
      ledger.append({ actor: A.user(userId), acao: 'operacao.paga', entidade: { kind: 'operacao', id: opId }, resumo: `Financiador pagou ${fmt.brl(op.liquido)} ao cedente${noPrazo ? '' : ' (após o limite de ' + fmt.datetime(op.pagamentoLimite) + ')'}; titularidade dos créditos conforme a regra do programa (congelada no aceite)`, classe: 'R3' });
      notify.send({ to: { orgId: op.cedenteId }, tipo: 'sucesso', titulo: `Recebido: ${fmt.brl(op.liquido)} (${opId})`, corpo: noPrazo ? 'Dentro do prazo.' : 'Pagamento após o limite previsto.', link: '/cedente/operacoes/' + opId });
      agendarPagamentosSacado(db.get('operacoes', opId));
    });
    return ok({ noPrazo });
  };

  /* --------------------- liquidação e conciliação (3 fatores) ------------ */
  // Simula o feed bancário: cada título cedido tem um plano de pagamento do sacado (determinístico por id).
  function agendarPagamentosSacado(op) {
    const r = C.rng(C.store.hash(op.id).split('').reduce((a, c) => a + c.charCodeAt(0), 0));
    const porSacado = C.groupBy(op.tituloIds.map((id) => db.get('titulos', id)).filter(Boolean), (t) => t.sacadoId + '|' + cal.key(t.vencimento));
    const plano = [];
    Object.values(porSacado).forEach((grupo) => {
      const venc = grupo[0].vencimento; const valor = r2(C.sum(grupo, (t) => t.valor)); const x = r();
      let ts = cal.spTs(cal.sp(venc).y, cal.sp(venc).m, cal.sp(venc).d, 11, 30), v = valor, cenario = 'exato';
      if (x > 0.82) { cenario = 'atrasado'; ts = cal.addUteis(ts, 2 + Math.floor(r() * 5)); }
      else if (x > 0.7) { cenario = 'parcial'; v = r2(valor * (0.6 + r() * 0.3)); }
      plano.push({ sacadoId: grupo[0].sacadoId, tituloIds: grupo.map((t) => t.id), ts: cal.toUtil(ts), valor: v, cenario, emitido: false, chaves: E.liq ? E.liq.chavesDoPlano(op, { tituloIds: grupo.map((t) => t.id) }) : [] });
    });
    db.patch('operacoes', op.id, { planoSacado: plano });
  }
  E.agendarPagamentosSacado = agendarPagamentosSacado;
  /**
   * Emite no feed bancário simulado o pagamento de uma linha do plano. Com documento de pagamento em todos os títulos (nosso número ou
   * referência única), o sacado paga um documento por título e cada crédito leva a chave; senão vale o crédito único e os 3 fatores.
   */
  E.emitirPlano = function (op, p) {
    const s = db.get('orgs', p.sacadoId);
    const base = { cedenteId: op.cedenteId, pagadorCnpj: s.cnpj, pagadorNome: s.nome, ts: p.ts };
    const chaves = E.liq ? E.liq.chavesDoPlano(op, p) : [];
    if (!chaves.length) { E.entradaExtrato(Object.assign(base, { valor: p.valor, descricao: p.cenario === 'parcial' ? 'Pagamento duplicata (parcial)' : 'Pagamento duplicata' })); return; }
    let resta = p.valor;
    chaves.forEach((k) => {
      if (resta <= 0.004) return;
      const v = r2(Math.min(resta, k.valorTitulo)); resta = r2(resta - v);
      E.entradaExtrato(Object.assign({}, base, { valor: v, [k.tipo === 'nossoNumero' ? 'nossoNumero' : 'referencia']: k.chave, descricao: (k.tipo === 'nossoNumero' ? 'Pagamento do boleto ' + k.chave : 'Pix ' + k.chave) + (v < k.valorTitulo - 0.004 ? ' (parcial)' : '') }));
    });
    p.chaves = chaves;
  };
  /** Data de vencimento contratual do grupo de títulos de uma linha do plano. A data do plano (ts) é a simulação do feed bancário e não deve ser exibida como previsão de pagamento. */
  E.vencimentoPlano = (p) => { const v = (p.tituloIds || []).map((id) => (db.get('titulos', id) || {}).vencimento).filter(Boolean); return v.length ? Math.min(...v) : p.ts; };

  /** Cria uma linha no extrato da conta de liquidação (entrada do feed bancário) e roda a conciliação. */
  E.entradaExtrato = function ({ cedenteId, valor, pagadorCnpj, pagadorNome, ts, descricao, nossoNumero, referencia }) {
    const l = db.put('extrato', { id: C.uid('ex'), orgId: cedenteId, ts: ts || now(), valor: r2(valor), tipo: 'credito', pagadorNome, pagadorCnpj, descricao: descricao || 'Crédito recebido', status: 'novo', matches: [], nossoNumero: nossoNumero || null, referencia: referencia || null });
    E.conciliar(l.id);
    return db.get('extrato', l.id);
  };

  /** Em aberto de um título: valor menos o que o sacado já pagou em parte (pagamento parcial conciliado). */
  const abertoTit = (t) => r2(t.valor - (t.pagoParcial || 0));
  E.abertoTitulo = abertoTit;
  function abertoOp(op) { return r2(C.sum(op.tituloIds.map((id) => db.get('titulos', id)).filter((t) => t && !['liquidado', 'recomprado'].includes(t.status)), abertoTit)); }
  E.saldoAberto = abertoOp;

  /**
   * Conciliação por 3 fatores (CM/AP): (1) fonte pagadora = CNPJ do sacado; (2) valor entre 50% e 110% do saldo aberto;
   * (3) data a partir de 2 dias antes do vencimento. Exato e único => liquida; vários exatos => empate (Mesa, 48h);
   * cobre tudo => rateio (vencidas primeiro) e sobra vira Recurso Livre; parcial/sem fonte => Mesa Conciliadora (24h).
   */
  E.conciliar = function (linhaId, { userId } = {}) {
    const l = db.get('extrato', linhaId); if (!l || !['novo', 'pendente_mesa'].includes(l.status)) return fail('Linha já tratada');
    const cedId = l.orgId; const tol = 0.5;
    const sac = db.where('orgs', (o) => o.kind === 'sacado' && o.cnpj.replace(/\D/g, '') === String(l.pagadorCnpj).replace(/\D/g, ''));
    const act = userId ? A.user(userId) : A.motor('Conciliação automática (3 fatores)');
    const abrir = (motivo, tipo, horas, sugestao) => {
      const caso = db.put('casosMesa', { id: C.uid('cm'), linhaId, cedenteId: cedId, tipo, motivo, abertoEm: now(), slaAte: now() + horas * 3600e3, status: 'aberto', sugestao: sugestao || null, valor: l.valor });
      db.patch('extrato', linhaId, { status: 'pendente_mesa', casoId: caso.id, motivo });
      ledger.append({ actor: act, acao: 'conciliacao.encaminhada', entidade: { kind: 'extrato', id: linhaId }, resumo: `Crédito de ${fmt.brl(l.valor)} encaminhado à Mesa Conciliadora: ${motivo}`, classe: 'R2' });
      notify.send({ to: { role: 'ops' }, tipo: 'alerta', titulo: 'Novo caso na Mesa Conciliadora', corpo: `${fmt.brl(l.valor)} · ${motivo}`, link: '/ops/conciliacao' });
      notify.send({ to: { orgId: cedId }, tipo: 'alerta', titulo: 'Crédito em análise pela Mesa Conciliadora', corpo: `${fmt.brl(l.valor)}: ${motivo}. Prazo de ${horas}h.`, link: '/cedente/conta' });
      return ok({ encaminhado: true, casoId: caso.id });
    };
    // Regra 1: chave do documento de pagamento (nosso número ou referência única). Achou o título = identificado, mesmo com valor diferente;
    // diferença de valor segue a lógica de parcial e de Recurso Livre. Sem chave ou sem correspondência: 3 fatores (reserva).
    const hit = E.liq && (l.nossoNumero || l.referencia) ? E.liq.acharPorChave(l, cedId) : null;
    if (hit) {
      const tm = hit.titulo; const om = hit.op; const aberto = abertoTit(tm);
      const chaveDoc = { tipo: hit.tipo, valor: hit.chave, tituloId: tm.id, numero: tm.numero };
      const actK = userId ? act : A.motor('Conciliação automática (chave do documento)');
      db.patch('extrato', linhaId, { regra: 'nossoNumero', chaveDoc });
      const c1 = { op: om, tits: [tm], aberto, venc: tm.vencimento, vencida: tm.vencimento < cal.startOfDay(l.ts) };
      if (l.valor >= aberto - tol) { aplicar(db.get('extrato', linhaId), [{ c: c1, valor: aberto }], actK, r2(l.valor - aberto)); return ok({ conciliado: true, regra: 'nossoNumero' }); }
      const r = abrir(l.valor >= aberto * 0.5 ? `pagamento parcial do documento ${hit.chave} (${fmt.pct((l.valor / aberto) * 100, 0)} de ${fmt.brl(aberto)}, título ${tm.numero})` : `valor do documento ${hit.chave} fora da faixa de 50% a 110% (título ${tm.numero})`, l.valor >= aberto * 0.5 ? 'parcial' : 'valor', 24,
        { alocacoes: [{ opId: om.id, valor: l.valor, parcial: true }], nota: `Identificado pela chave do documento (título ${tm.numero}); o valor pago é menor que o do documento.` });
      db.patch('casosMesa', r.casoId, { regra: 'nossoNumero', chaveDoc });
      return r;
    }
    if (l.nossoNumero || l.referencia) db.patch('extrato', linhaId, { regra: '3fatores', chaveSemCorrespondencia: true });
    if (!sac.length) return abrir(`pagador ${l.pagadorNome ? l.pagadorNome + ' ' : ''}${l.pagadorCnpj ? '(CNPJ ' + fmt.cnpj(l.pagadorCnpj) + ') ' : ''}não consta entre os sacados dos seus títulos`, 'sem_fonte', 24);
    const sid = sac[0].id; const sacNome = sac[0].fantasia || sac[0].nome;
    const ops = db.where('operacoes', (o) => o.cedenteId === cedId && ['paga', 'vencida', 'parcial'].includes(o.status) && o.tituloIds.some((id) => (db.get('titulos', id) || {}).sacadoId === sid && !['liquidado', 'recomprado'].includes((db.get('titulos', id) || {}).status)));
    const cand = ops.map((o) => {
      const tits = o.tituloIds.map((id) => db.get('titulos', id)).filter((t) => t && t.sacadoId === sid && !['liquidado', 'recomprado'].includes(t.status) && t.vencimento <= l.ts + 2 * 86400000); // fator 3: data (vence até 2 dias depois do crédito)
      if (!tits.length) return null;
      const aberto = r2(C.sum(tits, abertoTit)); const venc = Math.min(...tits.map((t) => t.vencimento));
      return { op: o, tits, aberto, venc, vencida: venc < cal.startOfDay(l.ts) };
    }).filter(Boolean);
    const exatos = cand.filter((c) => Math.abs(c.aberto - l.valor) <= tol);
    // Regra 2 (decisão 6): título disponível (não antecipado) do mesmo sacado. Valor exato e único (ou o número do título na descrição do Pix, se houver mais de um) baixa como "pago pelo sacado, sem antecipação".
    const dirCands = candidatosDiretos(db.where('titulos', (t) => t.orgId === cedId && t.sacadoId === sid && t.status === 'disponivel'));
    const tolD = E.par.get('conciliacao.pagoDiretoToleranciaBrl');
    const dirExatos = dirCands.filter((c) => Math.abs(c.valor - l.valor) <= tolD);
    if (!cand.length && !dirCands.length) return abrir(`pagador reconhecido (${sacNome}), mas sem título compatível: nenhum título antecipado dele vence perto da data do crédito e não há título disponível dele na sua base`, 'sem_fonte', 24);
    if (dirExatos.length || !cand.length) {
      const lista = (cs) => cs.map((c) => c.tits.map((t) => t.numero).join(' + ') + ' (' + fmt.brl(c.valor) + ')').join('; ');
      const sugDir = (cs) => ({ diretos: cs.map((c) => ({ tituloIds: c.tits.map((t) => t.id), numeros: c.tits.map((t) => t.numero), valor: c.valor })), nota: 'Título(s) não antecipado(s): o sacado pode ter pago direto ao cedente. A Mesa escolhe o título a baixar.' });
      let alvo = null;
      if (exatos.length + dirExatos.length === 1 && dirExatos.length === 1) alvo = dirExatos[0];
      else if (exatos.length + dirExatos.length > 1) { const cit = dirExatos.filter((c) => c.tits.every((t) => citaNumero(l.descricao, t))); if (cit.length === 1) alvo = cit[0]; }
      if (alvo) {
        if (!E.par.get('conciliacao.pagoDiretoAutomatico')) return abrir(`título não antecipado ${lista([alvo])}: a baixa direta automática está desligada nos parâmetros, a Mesa confirma`, 'direto', 24, sugDir([alvo]));
        baixarDireto(db.get('extrato', linhaId), alvo.tits, act);
        return ok({ conciliado: true, pagoDireto: true });
      }
      if (dirExatos.length) return abrir(`título não antecipado, mais de um candidato com o valor de ${fmt.brl(l.valor)}: ${lista(dirExatos)}${exatos.length ? '; também há operação antecipada com o mesmo valor (' + exatos.map((c) => c.op.id).join(', ') + ')' : ''}`, 'empate', 48, sugDir(dirExatos));
      const citados = dirCands.filter((c) => c.tits.every((t) => citaNumero(l.descricao, t)));
      const alvos = (citados.length ? citados : dirCands).slice(0, 3);
      return abrir(`valor diferente do título não antecipado: crédito de ${fmt.brl(l.valor)} contra ${lista(alvos)}${!citados.length && dirCands.length > 3 ? ' e outros' : ''}${citados.length ? ' (número citado no crédito)' : ''}`, 'valor', 24, sugDir(alvos));
    }
    const totalAberto = r2(C.sum(cand, (c) => c.aberto));
    const ordenado = cand.slice().sort((a, b) => (b.vencida - a.vencida) || (a.venc - b.venc));
    if (exatos.length === 1) { aplicar(l, [{ c: exatos[0], valor: exatos[0].aberto }], act); return ok({ conciliado: true }); }
    if (exatos.length > 1) return abrir(`empate: ${exatos.length} operações com o mesmo valor (${exatos.map((c) => c.op.id).join(', ')})`, 'empate', 48, { alocacoes: ordenado.slice(0, 1).map((c) => ({ opId: c.op.id, valor: c.aberto })), candidatos: exatos.map((c) => c.op.id), nota: 'Priorizar a operação vencida / mais antiga.' });
    if (l.valor >= totalAberto - tol) {
      aplicar(l, ordenado.map((c) => ({ c, valor: c.aberto })), act, r2(l.valor - totalAberto));
      return ok({ conciliado: true, rateio: true });
    }
    const dentroFaixa = cand.some((c) => l.valor >= c.aberto * 0.5 && l.valor <= c.aberto * 1.1) || (l.valor >= totalAberto * 0.5);
    if (dentroFaixa) {
      let restante = l.valor; const aloc = [];
      for (const c of ordenado) { if (restante <= 0.005) break; const v = r2(Math.min(restante, c.aberto)); aloc.push({ opId: c.op.id, valor: v, parcial: v < c.aberto }); restante = r2(restante - v); }
      return abrir(`pagamento parcial (${fmt.pct((l.valor / totalAberto) * 100, 0)} do saldo aberto de ${fmt.brl(totalAberto)})`, 'parcial', 24, { alocacoes: aloc, nota: 'Rateio sugerido: operações vencidas primeiro.' });
    }
    return abrir('valor fora da faixa de 50% a 110% do saldo aberto', 'valor', 24);
  };

  /* ----- Pix exato de título não antecipado (decisão 6): candidatos, número citado e baixa direta ----- */
  const normTxt = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  /** O texto do crédito (descrição do Pix) cita o número do título (inteiro ou o miolo numérico, com 4 dígitos ou mais). */
  function citaNumero(descricao, t) {
    const d = normTxt(descricao); if (!d) return false;
    const n = normTxt(t.numero); const miolo = normTxt(String(t.numero || '').replace(/^\D*/, '').split('/')[0]);
    return (n.length > 0 && d.includes(n)) || (miolo.length >= 4 && d.includes(miolo));
  }
  /** Candidatos à baixa direta: cada título e, havendo 2 ou mais, a soma dos que vencem no mesmo dia (o sacado paga o grupo de uma vez). */
  function candidatosDiretos(tits) {
    const out = tits.map((t) => ({ tits: [t], valor: r2(t.valor - (t.pagoParcial || 0)) }));
    const porDia = C.groupBy(tits, (t) => cal.key(t.vencimento));
    Object.values(porDia).forEach((g) => { if (g.length > 1) out.push({ tits: g, valor: r2(C.sum(g, (t) => t.valor - (t.pagoParcial || 0))) }); });
    return out;
  }
  /** Baixa títulos não antecipados como "pago pelo sacado, sem antecipação": sem repasse a financiador; sobra vira Recurso Livre. */
  function baixarDireto(linha, tits, act, sobra = 0) {
    db.batch(() => {
      tits.forEach((t) => db.patch('titulos', t.id, { status: 'pago_direto', pagoDiretoEm: linha.ts, pagoDiretoLinhaId: linha.id }));
      const matches = tits.map((t) => ({ opId: null, tituloId: t.id, numero: t.numero, valor: abertoTit(t), natureza: 'pago_direto' }));
      if (sobra > 0.5) matches.push({ opId: null, valor: sobra, natureza: 'recurso_livre' });
      db.patch('extrato', linha.id, { status: sobra > 0.5 ? 'recurso_livre' : 'conciliado', matches, regra: 'direto', tituloIds: tits.map((t) => t.id) });
      const nums = tits.map((t) => t.numero).join(', ');
      ledger.append({ actor: act, acao: 'conciliacao.pago_direto', entidade: { kind: 'extrato', id: linha.id }, classe: 'R3',
        resumo: `Crédito de ${fmt.brl(linha.valor)} do sacado baixou ${nums} como pago pelo sacado, sem antecipação (valor exato${act.tipo === 'motor' ? ', conciliação automática' : ''}); sem repasse a financiador${sobra > 0.5 ? `; ${fmt.brl(sobra)} liberados como Recurso Livre` : ''}`,
        detalhe: { tituloIds: tits.map((t) => t.id), regra: 'direto' } });
      notify.send({ to: { orgId: linha.orgId }, tipo: 'sucesso', titulo: `Crédito de ${fmt.brl(linha.valor)} conciliado: pago pelo sacado`, corpo: `${nums}: pago direto pelo sacado, sem antecipação.${sobra > 0.5 ? ` ${fmt.brl(sobra)} liberados como Recurso Livre.` : ''}`, link: '/cedente/conta' });
    });
  }

  /** aplica alocações; sobra vira Recurso Livre; repasse ao financiador em até 1 dia útil. */
  function aplicar(linha, aloc, act, sobra = 0) {
    db.batch(() => {
      const matches = [];
      aloc.forEach(({ c, valor }) => {
        const op = db.get('operacoes', c.op.id); const pago = valor >= c.aberto - 0.5;
        // Títulos cobertos por inteiro são liquidados; o que sobrar da alocação abate em parte o primeiro título ainda aberto
        // (o da chave do documento, quando houver), para o saldo em aberto não ignorar pagamento parcial.
        let restante = valor; const liquidados = new Set();
        const ord = c.tits.map((t) => db.get('titulos', t.id) || t).sort((a, b) => (b.id === c.prefTituloId) - (a.id === c.prefTituloId) || a.vencimento - b.vencimento);
        ord.forEach((t) => { const ab = abertoTit(t); if (restante >= ab - 0.01) { db.patch('titulos', t.id, { status: 'liquidado', liquidadoEm: linha.ts }); liquidados.add(t.id); restante = r2(restante - ab); } });
        const resto = ord.find((t) => !liquidados.has(t.id));
        if (restante > 0.005 && resto) {
          const pp = r2((resto.pagoParcial || 0) + restante);
          db.patch('titulos', resto.id, { pagoParcial: pp, pagamentosParciais: (resto.pagamentosParciais || []).concat([{ ts: linha.ts, valor: r2(restante), linhaId: linha.id }]) });
          if (pp >= resto.valor - 0.01) db.patch('titulos', resto.id, { status: 'liquidado', liquidadoEm: linha.ts });
        }
        const aberto = abertoOp(db.get('operacoes', op.id));
        const novoStatus = aberto <= 0.5 ? 'liquidada' : (op.status === 'vencida' ? 'vencida' : 'parcial');
        // pagamentosSacado: registro de tudo o que o sacado pagou na operação (base do acordo de repactuação, E.rep).
        // Recompra devida: o pagamento do sacado abate o saldo (principal) da recompra, nunca os encargos, para o cedente não pagar duas vezes.
        const patchOp = { status: novoStatus, saldoAberto: aberto, liquidadaEm: novoStatus === 'liquidada' ? linha.ts : op.liquidadaEm, pagamentosSacado: (op.pagamentosSacado || []).concat([{ ts: linha.ts, em: now(), valor: r2(valor), linhaId: linha.id }]) };
        const rc = op.recompra;
        if (rc && rc.status === 'devida' && rc.saldo > 0.005) { const ab = r2(Math.min(valor, rc.saldo)); patchOp.recompra = Object.assign({}, rc, { saldo: r2(rc.saldo - ab), valor: r2(rc.valor - ab), abatidoSacado: r2((rc.abatidoSacado || 0) + ab) }); }
        db.patch('operacoes', op.id, patchOp);
        matches.push({ opId: op.id, valor, natureza: pago ? 'liquidacao' : 'parcial' });
        const rp = cal.addUteis(Math.max(linha.ts, now()), 1);
        db.put('repasses', { id: C.uid('rp'), opId: op.id, finId: op.financiadorId, valor, criadoEm: now(), previstoPara: rp, status: 'agendado', linhaId: linha.id });
        notify.send({ to: { orgId: op.financiadorId }, tipo: 'sucesso', titulo: `Liquidação ${novoStatus === 'liquidada' ? 'total' : 'parcial'} de ${op.id}: ${fmt.brl(valor)}`, corpo: `Repasse previsto até ${fmt.date(rp)}.`, link: '/financiador/repasses' });
      });
      if (sobra > 0.5) matches.push({ opId: null, valor: sobra, natureza: 'recurso_livre' });
      db.patch('extrato', linha.id, { status: sobra > 0.5 ? 'recurso_livre' : 'conciliado', matches });
      ledger.append({ actor: act, acao: 'conciliacao.aplicada', entidade: { kind: 'extrato', id: linha.id }, resumo: `Crédito de ${fmt.brl(linha.valor)} conciliado em ${matches.filter((m) => m.opId).map((m) => m.opId).join(', ')}${linha.regra === 'nossoNumero' && linha.chaveDoc ? ` pela chave do documento (${linha.chaveDoc.tipo === 'referencia' ? 'referência' : 'nosso número'} ${linha.chaveDoc.valor}, título ${linha.chaveDoc.numero})` : ''}${sobra > 0.5 ? `; ${fmt.brl(sobra)} liberados como Recurso Livre` : ''}`, classe: 'R3' });
      notify.send({ to: { orgId: linha.orgId }, tipo: 'sucesso', titulo: `Crédito de ${fmt.brl(linha.valor)} conciliado`, corpo: sobra > 0.5 ? `${fmt.brl(sobra)} liberados como Recurso Livre.` : 'Liquidação registrada.', link: '/cedente/conta' });
    });
    if (E.rep) E.rep.sincronizar();
  }

  /** Mesa Conciliadora: aplica o rateio (sugerido ou editado). */
  E.resolverCaso = function (casoId, alocacoes, { userId, motivo, ciencia } = {}) {
    const caso = db.get('casosMesa', casoId); if (!caso || caso.status !== 'aberto') return fail('Caso já resolvido');
    const l = db.get('extrato', caso.linhaId);
    const total = r2(C.sum(alocacoes, (a) => a.valor));
    if (total > l.valor + 0.01) return fail('A soma do rateio excede o valor do crédito.');
    const aloc = alocacoes.filter((a) => a.valor > 0).map((a) => {
      const op = db.get('operacoes', a.opId);
      const tits = op.tituloIds.map((id) => db.get('titulos', id)).filter((t) => t && !['liquidado', 'recomprado'].includes(t.status));
      const pref = caso.chaveDoc && caso.chaveDoc.tituloId && tits.some((t) => t.id === caso.chaveDoc.tituloId) ? caso.chaveDoc.tituloId : null;
      return { c: { op, tits, aberto: r2(C.sum(tits, abertoTit)), prefTituloId: pref }, valor: a.valor };
    });
    const sobra = r2(l.valor - total);
    aplicar(l, aloc, A.user(userId), sobra);
    if (ciencia && sobra > 0.005) ledger.append({ actor: A.user(userId), acao: 'conciliacao.ciencia_sobra', entidade: { kind: 'extrato', id: caso.linhaId }, classe: 'R3', resumo: `Ciência registrada: ${fmt.brl(sobra)} (${fmt.num(l.valor > 0 ? (sobra / l.valor) * 100 : 0, 0)}% do crédito) viram Recurso Livre do cedente e não liquidam operação`, detalhe: { casoId, sobra, limitePct: ciencia.limitePct } });
    db.patch('casosMesa', casoId, { status: 'resolvido', resolvidoEm: now(), resolvidoPor: userId, motivo: motivo || null, cienciaSobra: ciencia ? { sobra, limitePct: ciencia.limitePct } : null });
    return ok();
  };

  /** Mesa Conciliadora: baixa como "pago pelo sacado, sem antecipação" os títulos não antecipados escolhidos para o caso; o que sobrar do crédito vira Recurso Livre. */
  E.resolverCasoDireto = function (casoId, tituloIds, { userId, motivo } = {}) {
    const caso = db.get('casosMesa', casoId); if (!caso || caso.status !== 'aberto') return fail('Caso já resolvido');
    const l = db.get('extrato', caso.linhaId); if (!l) return fail('Crédito não encontrado.');
    const tits = (tituloIds || []).map((id) => db.get('titulos', id));
    if (!tits.length) return fail('Escolha ao menos um título.');
    if (tits.some((t) => !t || t.orgId !== caso.cedenteId || t.status !== 'disponivel')) return fail('Há título que já não está disponível (não antecipado) para a baixa direta.', 'ESTADO');
    const total = r2(C.sum(tits, abertoTit));
    if (total > l.valor + 0.01) return fail(`A soma dos títulos (${fmt.brl(total)}) excede o crédito de ${fmt.brl(l.valor)}.`);
    baixarDireto(l, tits, A.user(userId), r2(l.valor - total));
    db.patch('casosMesa', casoId, { status: 'resolvido', resolvidoEm: now(), resolvidoPor: userId, motivo: motivo || null, resultado: 'pago_direto' });
    return ok();
  };

  /** G30: a Mesa reverte uma baixa direta feita por engano (motor ou humano). Títulos voltam a "disponivel", o crédito volta à Mesa Conciliadora em um caso novo e a sobra em Recurso Livre é desfeita (só se ainda não foi liberada). Motivo obrigatório, R3, permissão ops.conciliar. */
  E.reverterPagoDireto = function (linhaId, { userId, motivo } = {}) {
    const l = db.get('extrato', linhaId); const u = db.get('users', userId);
    if (!l) return fail('Crédito não encontrado.');
    const org = u && db.get('orgs', u.orgId); const papel = u && C.OPS_PAPEIS && C.OPS_PAPEIS[u.papel];
    const pode = !!org && org.kind === 'cedy' && u.perfil !== 'leitor' && (['superadmin', 'admin'].includes(u.perfil) || (!!papel && (papel.perms.includes('*') || papel.perms.includes('ops.conciliar'))));
    if (!pode) return fail('Só a Mesa com permissão de conciliação reverte uma baixa direta.', 'SEM_PERMISSAO');
    const tits = (l.tituloIds || []).map((id) => db.get('titulos', id)).filter(Boolean);
    if (l.regra !== 'direto' || !tits.length || tits.some((t) => t.status !== 'pago_direto' || t.pagoDiretoLinhaId !== l.id)) return fail('Este crédito não tem baixa direta a reverter.', 'ESTADO');
    if ((l.matches || []).some((m) => m.natureza === 'recurso_livre') && l.liberadoEm) return fail('A sobra deste crédito já foi liberada como Recurso Livre do cedente: não dá para reverter a baixa sem antes tratar a sobra.', 'RECURSO_LIVRE_LIBERADO');
    const texto = String(motivo || '').trim(); if (texto.length < 10) return fail('Informe o motivo da reversão (mínimo de 10 caracteres): ele fica na trilha.', 'MOTIVO');
    const nums = tits.map((t) => t.numero).join(', '); const sobra = r2(C.sum((l.matches || []).filter((m) => m.natureza === 'recurso_livre'), (m) => m.valor));
    let casoId = null;
    db.batch(() => {
      tits.forEach((t) => db.patch('titulos', t.id, { status: 'disponivel', pagoDiretoEm: null, pagoDiretoLinhaId: null }));
      const caso = db.put('casosMesa', { id: C.uid('cm'), linhaId, cedenteId: l.orgId, tipo: 'direto', motivo: `Baixa direta revertida pela Mesa (${nums}): ${texto}`, abertoEm: now(), slaAte: now() + 24 * 3600e3, status: 'aberto', sugestao: null, valor: l.valor, revertidoDe: tits.map((t) => t.id) }); casoId = caso.id;
      db.patch('extrato', linhaId, { status: 'pendente_mesa', matches: [], regra: null, tituloIds: null, casoId: caso.id, motivo: caso.motivo, baixaDiretaRevertidaEm: now() });
      ledger.append({ actor: A.user(userId), acao: 'conciliacao.pago_direto_revertido', entidade: { kind: 'extrato', id: linhaId }, classe: 'R3',
        resumo: `Mesa reverteu a baixa direta de ${nums} (crédito de ${fmt.brl(l.valor)}): títulos voltam a Disponível${sobra > 0.5 ? `, ${fmt.brl(sobra)} de Recurso Livre desfeitos` : ''} e o crédito volta à Mesa. Motivo: ${texto}`,
        detalhe: { tituloIds: tits.map((t) => t.id), sobraDesfeita: sobra, motivo: texto, casoId: caso.id } });
      notify.send({ to: { orgId: l.orgId }, tipo: 'alerta', titulo: `Baixa direta revertida: ${nums}`, corpo: `A Mesa reverteu a baixa. Os títulos voltaram a ficar disponíveis e o crédito de ${fmt.brl(l.valor)} está em análise na Mesa Conciliadora. Motivo: ${texto}`, link: '/cedente/conta' });
      notify.send({ to: { role: 'ops' }, tipo: 'alerta', titulo: 'Crédito de volta à Mesa Conciliadora', corpo: `${fmt.brl(l.valor)} · baixa direta revertida.`, link: '/ops/conciliacao/' + caso.id });
    });
    return ok({ casoId });
  };

  /** Recurso Livre passa a ser do cedente: sem retenção. */
  E.sacarRecursoLivre = (linhaId, userId) => { const l = db.get('extrato', linhaId); if (!l) return fail('Linha não encontrada'); db.patch('extrato', linhaId, { status: 'conciliado', liberadoEm: now() }); ledger.append({ actor: A.user(userId), acao: 'recurso_livre.liberado', entidade: { kind: 'extrato', id: linhaId }, resumo: 'Recurso Livre liberado para movimentação do cedente', classe: 'R2' }); return ok(); };

  /** Regresso: financiador aciona a recompra de operação vencida; cedente recompra. Encargos, prazo, carência e "quem paga" vêm de E.pv.encargos (parâmetros congelados no aceite). */
  E.acionarRegresso = function (opId, userId) {
    const op = db.get('operacoes', opId); if (!op || !['vencida', 'parcial'].includes(op.status)) return fail('Operação não está vencida.');
    if (!op.regresso) return fail('Operação sem regresso: não há recompra.');
    if (op.regressoAcionado) return fail('Regresso já acionado.');
    const car = E.pv.carencia(op);
    if (car.ativa) return fail(`Carência do regresso: ${car.dias} dias depois do vencimento. O regresso pode ser acionado a partir de ${fmt.date(car.liberaEm)}.`, 'CARENCIA');
    userId = userId || (C.store.session.get() || {}).userId;
    const enc = E.pv.encargos(op);
    db.batch(() => {
      db.patch('operacoes', opId, { regressoAcionado: true, recompra: { valor: enc.total, saldo: enc.saldo, encargos: enc.parteCedente, encargosTotal: enc.encargos, multa: enc.multa, mora: enc.mora, multaPct: enc.multaPct, moraPctAm: enc.moraPctAm, dias: enc.dias, quemPaga: enc.quemPaga, parteSacado: enc.parteSacado, prazoDiasUteis: enc.prazoRecompraDiasUteis, acionadoEm: now(), ate: enc.ate, status: 'devida' } });
      ledger.append({ actor: A.user(userId), acao: 'regresso.acionado', entidade: { kind: 'operacao', id: opId }, resumo: `Regresso acionado em ${opId}: recompra de ${fmt.brl(enc.total)} (saldo ${fmt.brl(enc.saldo)}, multa ${fmt.brl(enc.multa)}, mora ${fmt.brl(enc.mora)}) até ${fmt.date(enc.ate)}`, classe: 'R3',
        snapshot: { tela: 'Acionar regresso', dias: enc.dias, congeladoNoAceite: enc.congelado, parametros: enc.params, parteCedente: enc.parteCedente, parteSacadoInformada: enc.parteSacado } });
      notify.send({ to: { orgId: op.cedenteId }, tipo: 'erro', titulo: `Recompra devida: ${opId}`, corpo: `Saldo ${fmt.brl(enc.saldo)} + multa ${fmt.brl(enc.multa)} + mora ${fmt.brl(enc.mora)} (${enc.dias} dias) = ${fmt.brl(enc.total)}, até ${fmt.date(enc.ate)} (${enc.prazoRecompraDiasUteis} dias úteis).`, link: '/cedente/operacoes/' + opId, exigeAcao: { coll: 'operacoes', id: opId, campo: 'status', enquanto: ['vencida'] } });
    });
    return ok();
  };
  /** Saída da conta de liquidação do cedente (decisão 7): linha de extrato tipo "debito" (recompra, parcela de acordo). Não mexe em Recurso Livre nem em conciliação; só registra a saída com a referência da operação. */
  E.lancarDebito = function ({ cedenteId, valor, opId, natureza, descricao, contraparteId, parcela }) {
    const ct = contraparteId && db.get('orgs', contraparteId);
    return db.put('extrato', { id: C.uid('ex'), orgId: cedenteId, ts: now(), valor: r2(valor), tipo: 'debito', status: 'debitado', pagadorNome: ct ? ct.nome : null, pagadorCnpj: ct ? ct.cnpj : null, descricao, opId: opId || null, parcela: parcela || null, matches: [{ opId: opId || null, valor: r2(valor), natureza }] });
  };
  E.pagarRecompra = function (opId, userId) {
    const op = db.get('operacoes', opId); if (!op || !op.recompra || op.recompra.status !== 'devida') return fail('Sem recompra devida.');
    if (!['vencida', 'parcial'].includes(op.status)) return fail('A operação já foi regularizada: não há recompra a pagar.', 'NAO_VENCIDA');
    db.batch(() => {
      op.tituloIds.forEach((id) => { const t = db.get('titulos', id); if (t && t.status !== 'liquidado') db.patch('titulos', id, { status: 'recomprado' }); });
      db.patch('operacoes', opId, { status: 'recomprada', saldoAberto: 0, recompra: Object.assign({}, op.recompra, { status: 'paga', pagaEm: now() }) });
      db.put('repasses', { id: C.uid('rp'), opId, finId: op.financiadorId, valor: op.recompra.valor, criadoEm: now(), previstoPara: cal.addUteis(now(), 1), status: 'agendado', origem: 'recompra' });
      E.lancarDebito({ cedenteId: op.cedenteId, valor: op.recompra.valor, opId, natureza: 'recompra', descricao: `Recompra ${opId}`, contraparteId: op.financiadorId });
      ledger.append({ actor: A.user(userId), acao: 'regresso.recompra_paga', entidade: { kind: 'operacao', id: opId }, resumo: `Recompra de ${opId} paga pelo cedente (${fmt.brl(op.recompra.valor)})`, classe: 'R3' });
      notify.send({ to: { orgId: op.financiadorId }, tipo: 'sucesso', titulo: `Recompra recebida: ${opId}`, corpo: fmt.brl(op.recompra.valor), link: '/financiador/repasses' });
    });
    if (E.pv) E.pv.sincronizar();
    return ok();
  };

  /* --------------------------- passagem do tempo ------------------------- */
  /** Idempotente. Chamado a cada poucos segundos e após saltos do relógio de simulação. */
  E.tick = function () {
    const t = now();
    db.batch(() => {
      // 1) ofertas que passaram da validade sem aceite
      db.where('operacoes', (o) => o.status === 'aberta' && t > o.validadeAte).forEach((o) => {
        db.patch('operacoes', o.id, { status: 'expirada', encerradaEm: t });
        o.tituloIds.forEach((id) => db.patch('titulos', id, { status: 'disponivel', operacaoId: null }));
        db.where('lances', (l) => l.opId === o.id && ['ativo', 'superado'].includes(l.status)).forEach((l) => db.patch('lances', l.id, { status: 'encerrado' }));
        ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'operacao.expirada', entidade: { kind: 'operacao', id: o.id }, resumo: `Operação ${o.id} expirou sem aceite`, classe: 'R1' });
        notify.send({ to: { orgId: o.cedenteId }, tipo: 'alerta', titulo: `${o.id} expirou sem aceite`, corpo: 'Os títulos voltaram a ficar disponíveis.', link: '/cedente/titulos' });
      });
      // 1b) cessão sem as duas assinaturas: lembrete antes do prazo e expiração no prazo (D15)
      db.where('operacoes', (o) => o.status === 'cessao' && o.assinaturaLimite).forEach((o) => {
        if (t > o.assinaturaLimite) { liberarCessao(o.id, { status: 'expirada', codigo: 'cessao_sem_assinatura', actor: A.sistema('Relógio'), classe: 'R2' }); return; }
        if (!o.lembreteCessaoEnviado && t >= o.assinaturaLimite - E.par.get('cessao.lembreteHorasAntes', { op: o }) * 3600e3) lembrarCessao(o);
      });
      // 2) pagamento do financiador em atraso
      db.where('operacoes', (o) => o.status === 'aguardando_pagamento' && t > o.pagamentoLimite && !o.atrasoAvisado).forEach((o) => {
        db.patch('operacoes', o.id, { atrasoAvisado: true });
        notify.send({ to: { orgId: o.cedenteId }, tipo: 'alerta', titulo: `Pagamento de ${o.id} em atraso`, corpo: 'O financiador não pagou até o limite. A Cedy já acionou o financiador.', link: '/cedente/operacoes/' + o.id });
        notify.send({ to: { orgId: o.financiadorId }, tipo: 'erro', titulo: `Pagamento de ${o.id} em atraso`, corpo: 'Regularize para evitar desistência e tarifa.', link: '/financiador/operacoes/' + o.id, exigeAcao: { coll: 'operacoes', id: o.id, campo: 'status', enquanto: ['aguardando_pagamento'] } });
        ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'operacao.pagamento_atrasado', entidade: { kind: 'operacao', id: o.id }, resumo: `Pagamento de ${o.id} passou do limite (${fmt.datetime(o.pagamentoLimite)})`, classe: 'R2' });
      });
      // 3) feed bancário simulado: pagamentos de sacados com data ≤ agora
      db.where('operacoes', (o) => ['paga', 'vencida', 'parcial'].includes(o.status) && o.planoSacado).forEach((o) => {
        let changed = false;
        o.planoSacado.forEach((p) => {
          if (p.emitido || p.ts > t) return;
          p.emitido = true; changed = true;
          E.emitirPlano(o, p);
        });
        if (changed) db.patch('operacoes', o.id, { planoSacado: o.planoSacado });
      });
      // 4) vencimento sem pagamento => vencida
      db.where('operacoes', (o) => ['paga', 'parcial'].includes(o.status)).forEach((o) => {
        const venc = o.tituloIds.map((id) => db.get('titulos', id)).filter((x) => x && !['liquidado', 'recomprado'].includes(x.status));
        if (venc.length && venc.every((x) => x.vencimento + 86400000 < t) || (venc.some((x) => x.vencimento + 86400000 < t) && o.status === 'paga')) {
          venc.filter((x) => x.vencimento + 86400000 < t).forEach((x) => db.patch('titulos', x.id, { status: 'vencido' }));
          db.patch('operacoes', o.id, { status: 'vencida', saldoAberto: abertoOp(o) });
          ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'operacao.vencida', entidade: { kind: 'operacao', id: o.id }, resumo: `Operação ${o.id} vencida com saldo em aberto de ${fmt.brl(abertoOp(o))}`, classe: 'R2' });
          notify.send({ to: { orgId: o.financiadorId }, tipo: 'alerta', titulo: `${o.id} vencida sem liquidação`, corpo: !o.regresso ? 'Operação sem regresso.' : E.pv.carencia(o).ativa ? `O regresso fica disponível a partir de ${fmt.date(E.pv.carencia(o).liberaEm)} (carência de ${E.pv.carencia(o).dias} dias).` : 'Você pode acionar o regresso.', link: '/financiador/operacoes/' + o.id });
          notify.send({ to: { orgId: o.cedenteId }, tipo: 'alerta', titulo: `${o.id} vencida sem liquidação`, corpo: 'Verifique com o sacado.', link: '/cedente/operacoes/' + o.id });
        }
      });
      // 5) repasses agendados vencidos viram "pago"
      db.where('repasses', (r) => r.status === 'agendado' && r.previstoPara <= t).forEach((r) => db.patch('repasses', r.id, { status: 'pago', pagoEm: r.previstoPara }));
      // 6) lotes: autonomia da Mesa por faixa (E.mesa.tick) e, só em demonstração, a Mesa simulada (config.mesaSimulada, padrão desligada)
      E.mesa.tick(t);
      // 7) premiação (decisões 8 e 9): apura as competências cujo mês terminou e vigia o prazo das contestações
      apurarCompetencias(t);
      vigiarContestacoes(t);
      vigiarRetencaoKyc(t);
    });
  };

  /* ------------------------- mercado simulado --------------------------- */
  // Outros financiadores dão lances em operações abertas, dentro da própria política; o financiador da persona
  // só recebe lance automático quando habilitou o "lance automático" na política (decisão do motor, não da IA).
  E.mercadoTick = function (forcar) {
    const nao = (codigo, motivo) => ({ ok: false, codigo, motivo });
    if (!E.mercadoAberto()) return nao('MERCADO_PAUSADO', 'Mercado pausado pela plataforma: ninguém dá lance.');
    if (!forcar && !C.store.prefs.market) return nao('MERCADO_DESLIGADO', 'O mercado simulado está desligado.');
    const abertas = db.where('operacoes', (o) => o.status === 'aberta' && o.canal === 'vitrine' && now() < o.validadeAte);
    if (!abertas.length) return nao('SEM_OPERACAO', 'Nenhuma operação aberta na Vitrine (as do Balcão não recebem lance do mercado simulado).');
    const sess = C.store.session.get();
    const fins = db.where('orgs', (o) => o.kind === 'financiador' && o.status === 'ativo');
    const nome = (f) => f.fantasia || f.nome;
    const tentar = (op, f) => {
      const isPersona = !!sess && sess.orgId === f.id;
      if (isPersona && !(f.politica && f.politica.autoLance && f.politica.autoLance.ativo && E.flag('lanceAutomatico'))) return nao('PERSONA_SEM_AUTOLANCE', `${nome(f)} é a empresa logada e está sem lance automático ligado.`);
      const m = E.melhorLance(op.id);
      if (m && m.finId === f.id) return nao('JA_LIDERA', `${nome(f)} já lidera ${op.id}.`);
      const base = m ? m.taxaAm : (1.9 + Math.random() * 0.9);
      const piso = (f.politica && f.politica.taxaMinima) || 1.2;
      const taxa = r2(base - (0.01 + Math.floor(Math.random() * 5) * 0.01));
      if (taxa < piso) return nao('ABAIXO_PISO', `A taxa de ${fmt.taxa(taxa)} em ${op.id} ficaria abaixo do piso de ${nome(f)} (${fmt.taxa(piso)}).`);
      const r = E.darLance(op.id, f.id, taxa, { auto: isPersona, simulado: !isPersona, actor: A.motor(isPersona ? 'Política de crédito (lance automático)' : 'Mercado simulado') });
      return r.ok ? { ok: true, opId: op.id, finId: f.id, financiador: nome(f), taxaAm: taxa, aceiteAutomatico: !!r.aceiteAutomatico } : nao(r.codigo || 'RECUSADO', `${nome(f)} não pôde dar lance em ${op.id}: ${r.erro}`);
    };
    if (!forcar) {
      // modo automático: um sorteio de operação e financiador por rodada, com 55% de chance de agir
      const op = abertas[Math.floor(Math.random() * abertas.length)];
      const f = fins[Math.floor(Math.random() * fins.length)];
      if (!f) return nao('SEM_FINANCIADOR', 'Nenhum financiador ativo.');
      if (Math.random() > 0.55) return nao('SORTEIO', 'Rodada sem lance (sorteio).');
      return tentar(op, f);
    }
    // modo forçado: tenta os pares (operação, financiador) em ordem aleatória até um lance valer; senão explica por quê
    const pares = []; abertas.forEach((op) => fins.forEach((f) => pares.push([op, f])));
    for (let i = pares.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pares[i], pares[j]] = [pares[j], pares[i]]; }
    const motivos = new Map();
    for (const [op, f] of pares) { const r = tentar(op, f); if (r.ok) return r; if (!motivos.has(r.codigo)) motivos.set(r.codigo, r.motivo); }
    const lista = [...motivos.values()].slice(0, 3);
    return nao(motivos.size === 1 ? [...motivos.keys()][0] : 'NENHUM_ELEGIVEL', `Nenhum lance possível agora. ${lista.join(' ')}`);
  };

  /* --------------------------- fechamento mensal ------------------------- */
  /** Datas da competência de premiação: relatório no N-ésimo dia útil do mês seguinte, pagamento no dia D e fim da contestação (parâmetros de premiação, G35). */
  E.datasPremiacao = function (y, m) {
    const [py, pm] = m === 12 ? [y + 1, 1] : [y, m + 1];
    const relatorioEm = cal.nthUtil(py, pm, E.par.get('premiacao.relatorioDiaUtil'));
    return { relatorioEm, pagamentoEm: cal.toUtil(cal.spTs(py, pm, E.par.get('premiacao.pagamentoDia'), 12, 0)), contestavelAte: relatorioEm + E.par.get('premiacao.contestacaoDias') * 86400000 };
  };
  /** Gera faturas de TS/Taxa de Acesso por financiador e premiações por originador para a competência 'AAAA-MM'. */
  E.fecharMes = function (comp, { userId } = {}) {
    const [y, m] = comp.split('-').map(Number);
    const ini = cal.spTs(y, m, 1, 0, 0), fim = cal.spTs(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1, 0, 0);
    const ops = db.where('operacoes', (o) => o.pagoEm && o.pagoEm >= ini && o.pagoEm < fim);
    const criadas = { faturas: 0, premiacoes: 0 };
    db.batch(() => {
      const porFin = C.groupBy(ops, (o) => o.financiadorId);
      db.where('orgs', (o) => o.kind === 'financiador').forEach((f) => {
        if (db.where('faturas', (x) => x.finId === f.id && x.competencia === comp).length) return;
        const lista = porFin[f.id] || [];
        const mesesAtivo = Math.floor((fim - (f.ativoDesde || ini)) / (30 * 86400000));
        const carencia = mesesAtivo <= cfg().carenciaMeses;
        const isento = lista.length >= 1;
        const taxaAcesso = (carencia || isento) ? 0 : cfg().taxaAcessoMensal;
        const tsTotal = r2(C.sum(lista, (o) => o.ts));
        /* G26: tarifas de desistência (cessão encerrada pelo financiador fora da isenção) viram itens da fatura do mês */
        const tarifas = db.where('operacoes', (o) => o.financiadorId === f.id && o.tarifaDesistencia && o.encerradaEm >= ini && o.encerradaEm < fim).map((o) => ({ opId: o.id, valor: o.tarifaDesistencia.valor, pct: o.tarifaDesistencia.pct, n: o.tarifaDesistencia.n, motivo: o.motivoEncerramento }));
        const tarifaTotal = r2(C.sum(tarifas, (x) => x.valor));
        const total = r2(tsTotal + taxaAcesso + tarifaTotal);
        if (!lista.length && taxaAcesso === 0 && !tarifas.length) return;
        db.put('faturas', { id: `FT-${comp}-${f.id.slice(-2)}`, finId: f.id, competencia: comp, itens: lista.map((o) => ({ opId: o.id, face: o.face, ts: o.ts, tsPct: o.tsPct, noPiso: o.tsNoPiso })), tsTotal, tarifas, tarifaTotal, taxaAcesso, taxaAcessoMotivo: taxaAcesso ? 'cobrada' : carencia ? 'carência' : 'isenta (≥1 operação paga)', total, emitidaEm: fim, vencimento: cal.toUtil(fim + 10 * 86400000), status: total > 0 ? 'aberta' : 'isenta', boleto: '34191.' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0') + ' 1' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0') + ' 0' });
        criadas.faturas++;
      });
      const porCed = C.groupBy(ops, (o) => o.cedenteId);
      Object.entries(porCed).forEach(([cid, lista]) => {
        const ced = db.get('orgs', cid); if (!ced || !ced.indicadoPor) return;
        if (db.where('premiacoes', (p) => p.origId === ced.indicadoPor && p.cedenteId === cid && p.competencia === comp).length) return;
        const base = r2(C.sum(lista, (o) => o.ts));
        const primeira = Math.min(...db.where('operacoes', (o) => o.cedenteId === cid && o.pagoEm).map((o) => o.pagoEm));
        const dentro24 = (fim - primeira) < cfg().premiacaoJanelaMeses * 30 * 86400000;
        const ativo = db.where('operacoes', (o) => o.cedenteId === cid && o.pagoEm && o.pagoEm >= fim - cfg().inatividadeDias * 86400000).length >= 1;
        const indic = dentro24 ? r2(base * cfg().premiacaoIndicacao) : 0; const gest = ativo ? r2(base * cfg().premiacaoGestao) : 0;
        const minimo = E.par.get('cfg.premiacaoMinima'); const tot = r2(indic + gest);
        db.put('premiacoes', Object.assign({ id: C.uid('pm'), origId: ced.indicadoPor, cedenteId: cid, competencia: comp, baseTS: base, indicacao: indic, gestao: gest, total: tot, subId: E.splitSub(ced).subId, splitPct: E.splitSub(ced).splitPct, parteSub: r2((indic + gest) * E.splitSub(ced).splitPct / 100), parteOrig: r2((indic + gest) - r2((indic + gest) * E.splitSub(ced).splitPct / 100)), nOps: lista.length, status: tot > 0 && tot < minimo ? 'retido' : 'apurado' }, E.datasPremiacao(y, m)));
        criadas.premiacoes++;
        if (tot >= minimo && retencaoKycOrig(ced.indicadoPor)) notify.send({ to: { orgId: ced.indicadoPor }, tipo: 'alerta', titulo: `Premiação de ${comp} apurada, com pagamento retido`, corpo: `${fmt.brl(tot)} apurados. Retida até aprovação do cadastro (KYC): conclua o cadastro para receber.`, link: '/originador/premiacao' });
      });
      // mês sem operação paga dos indicados: uma linha zerada por originador, para a competência aparecer no extrato e no relatório (decisão 8)
      db.where('orgs', (o) => o.kind === 'originador' && o.status === 'ativo' && (o.ativoDesde || 0) < fim).forEach((o) => {
        if (db.where('premiacoes', (p) => p.origId === o.id && p.competencia === comp).length) return;
        if (!db.where('orgs', (c) => c.kind === 'cedente' && c.indicadoPor === o.id && c.ativoDesde && c.ativoDesde < fim).length) return;
        db.put('premiacoes', Object.assign({ id: C.uid('pm'), origId: o.id, cedenteId: null, competencia: comp, baseTS: 0, indicacao: 0, gestao: 0, total: 0, subId: null, splitPct: 0, parteSub: 0, parteOrig: 0, nOps: 0, status: 'sem_movimento' }, E.datasPremiacao(y, m)));
        criadas.zeradas = (criadas.zeradas || 0) + 1;
      });
      { const ap = Object.assign({}, cfg().apuracao || {}); if (!ap[comp]) { ap[comp] = now(); db.setCfg({ apuracao: ap }); } }
      ledger.append({ actor: userId ? A.user(userId) : A.motor('Apuração mensal'), acao: 'mes.fechado', entidade: { kind: 'competencia', id: comp }, resumo: `Competência ${comp} apurada${userId ? '' : ' automaticamente'}: ${criadas.faturas} fatura(s) de TS/acesso, ${criadas.premiacoes} premiação(ões) de originadores${criadas.zeradas ? ` e ${criadas.zeradas} linha(s) zerada(s) (mês sem operação paga)` : ''}`, classe: 'R2' });
    });
    return ok(criadas);
  };
  const fecharMesSistema = E.fecharMes; // o relógio apura mesmo durante um acesso "ver como" (a trava é só para ações de pessoas)

  /* ----- premiação: apuração automática, retenção por KYC, fila de devidas e contestação com prazo (decisões 8 a 10) ----- */
  /** Competências 'AAAA-MM' cujo mês já terminou e ainda não foram apuradas, da primeira já apurada até o mês anterior ao atual (cobre as puladas por saltos de relógio). */
  E.competenciasPendentes = function (t = now()) {
    const feitas = new Set(Object.keys(cfg().apuracao || {}).concat(db.all('faturas').map((f) => f.competencia), db.all('premiacoes').map((p) => p.competencia)));
    const ord = [...feitas].sort(); if (!ord.length) return [];
    const cur = cal.sp(t); const out = []; let [y, m] = ord[0].split('-').map(Number);
    while (y < cur.y || (y === cur.y && m < cur.m)) { const c = y + '-' + String(m).padStart(2, '0'); if (!feitas.has(c)) out.push(c); m++; if (m > 12) { m = 1; y++; } }
    return out;
  };
  function apurarCompetencias(t) {
    if (C.seeding || !E.par.get('premiacao.apuracaoAutomatica')) return;
    E.competenciasPendentes(t).forEach((c) => fecharMesSistema(c));
  }
  /** O cadastro (KYC) do originador não está aprovado e a regra de retenção está ligada. */
  function retencaoKycOrig(origId) {
    if (!E.par.get('premiacao.retencaoKyc')) return false;
    const k = db.get('kyc', 'kyc-' + origId); return !k || k.status !== 'aprovado';
  }
  /** Fim do prazo máximo da retenção (G34): fim da competência, ou a última decisão de manter, mais N dias (parâmetro). */
  function retencaoPrazoAte(p) {
    const [y, m] = p.competencia.split('-').map(Number);
    return Math.max(cal.spTs(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1, 0, 0), p.retencaoRevisadaEm || 0) + E.par.get('premiacao.retencaoKycDiasMax') * 86400000;
  }
  /** null se a premiação pode ser paga; senão { codigo, motivo, ateEm, vencida }. Apura normalmente, mas retém o pagamento. Passado o prazo máximo a retenção continua e vira alerta à Mesa: só uma pessoa libera, mantém ou cancela (G34). */
  E.premiacaoRetencao = function (p, t = now()) {
    if (!p || ['pago', 'sem_movimento', 'cancelada'].includes(p.status) || !(p.total > 0) || p.retencaoLiberada) return null;
    if (!retencaoKycOrig(p.origId)) return null;
    const ateEm = retencaoPrazoAte(p);
    return { codigo: 'kyc', motivo: 'Retida até aprovação do cadastro (KYC) do originador', ateEm, vencida: t > ateEm };
  };
  /** Premiações retidas por KYC cujo prazo máximo passou sem decisão da Mesa. */
  E.premiacoesRetencaoVencida = (t = now()) => db.where('premiacoes', (p) => { const r = E.premiacaoRetencao(p, t); return !!r && r.vencida; });
  /** A Mesa decide uma retenção por KYC: liberar (o pagamento segue o fluxo normal), manter com motivo (reinicia o prazo) ou cancelar. */
  E.decidirRetencaoKyc = function (premiacaoId, { acao, motivo, userId } = {}) {
    const p = db.get('premiacoes', premiacaoId); const u = db.get('users', userId);
    if (!p) return fail('Premiação não encontrada.');
    if (!u || u.orgId !== 'org-cedy' || u.perfil === 'leitor') return fail('Só a Mesa Cedy decide a retenção.', 'SEM_PERMISSAO');
    if (!E.premiacaoRetencao(p)) return fail('Esta premiação não está retida por KYC.', 'ESTADO');
    const texto = String(motivo || '').trim(); if (texto.length < 10) return fail('Informe o motivo (mínimo de 10 caracteres): ele fica na trilha.', 'MOTIVO');
    if (!['liberar', 'manter', 'cancelar'].includes(acao)) return fail('Escolha liberar, manter ou cancelar.', 'ACAO');
    const orig = db.get('orgs', p.origId); const nome = orig ? (orig.fantasia || orig.nome) : p.origId;
    const ROT = { liberar: 'liberou a retenção', manter: 'manteve a retenção', cancelar: 'cancelou a premiação' };
    db.batch(() => {
      db.patch('premiacoes', premiacaoId, acao === 'liberar' ? { retencaoLiberada: true, retencaoAlertadaEm: null } : acao === 'manter' ? { retencaoRevisadaEm: now(), retencaoAlertadaEm: null } : { status: 'cancelada', canceladaEm: now(), motivoCancelamento: texto });
      ledger.append({ actor: A.user(userId), acao: 'premiacao.retencao_' + acao, entidade: { kind: 'premiacao', id: premiacaoId }, resumo: `Mesa ${ROT[acao]} da premiação de ${nome} (${p.competencia}, ${fmt.brl(p.total)}): ${texto}`, classe: 'R2', detalhe: { motivo: texto, acao } });
      notify.send({ to: { orgId: p.origId }, tipo: acao === 'liberar' ? 'sucesso' : 'alerta', titulo: acao === 'liberar' ? 'Retenção da premiação liberada' : acao === 'manter' ? 'Premiação segue retida' : 'Premiação cancelada', corpo: `${fmt.brl(p.total)} (${p.competencia}). ${texto}`, link: '/originador/premiacao' });
    });
    return ok();
  };
  /** KYC reprovado cancela as premiações ainda não pagas do originador, com trilha (G34). */
  E.cancelarPremiacoesKycReprovado = function (origId, { userId } = {}) {
    const lista = db.where('premiacoes', (p) => p.origId === origId && ['apurado', 'aprovado', 'retido', 'em_contestacao'].includes(p.status) && p.total > 0);
    const orig = db.get('orgs', origId); const nome = orig ? (orig.fantasia || orig.nome) : origId;
    db.batch(() => {
      lista.forEach((p) => {
        db.patch('premiacoes', p.id, { status: 'cancelada', canceladaEm: now(), motivoCancelamento: 'Cadastro (KYC) reprovado' });
        ledger.append({ actor: userId ? A.user(userId) : A.motor('KYC reprovado'), acao: 'premiacao.cancelada_kyc', entidade: { kind: 'premiacao', id: p.id }, resumo: `Premiação de ${nome} (${p.competencia}, ${fmt.brl(p.total)}) cancelada: cadastro (KYC) reprovado`, classe: 'R2' });
      });
      if (lista.length) notify.send({ to: { orgId: origId }, tipo: 'alerta', titulo: 'Premiações canceladas por KYC reprovado', corpo: `${fmt.plural(lista.length, 'premiação cancelada', 'premiações canceladas')}: o cadastro foi reprovado.`, link: '/originador/premiacao' });
    });
    return ok({ canceladas: lista.length });
  };
  /** Fila "Devidas" da Mesa: apuradas cujo relatório já saiu e aguardam aprovação, e aprovadas cujo pagamento já venceu e aguardam pagamento. */
  E.premiacoesDevidas = function (t = now()) {
    const min = E.par.get('cfg.premiacaoMinima');
    const aprovar = db.where('premiacoes', (p) => p.status === 'apurado' && p.total >= min && p.relatorioEm <= t).sort((a, b) => a.relatorioEm - b.relatorioEm);
    const pagar = db.where('premiacoes', (p) => p.status === 'aprovado' && p.pagamentoEm <= t).sort((a, b) => a.pagamentoEm - b.pagamentoEm);
    return { aprovar, pagar, total: aprovar.length + pagar.length };
  };
  /** Fim do prazo da Mesa para responder a contestação aberta em ts. */
  E.contestacaoSlaAte = (ts) => cal.addUteis(ts, E.par.get('premiacao.contestacaoSlaDiasUteis'));
  /** Contestações em análise com o prazo da Mesa vencido. */
  E.contestacoesVencidas = (t = now()) => db.where('contestacoes', (c) => c.status === 'em_analise' && c.slaAte && t > c.slaAte);
  /** O originador contesta uma premiação: grava o prazo da Mesa (dias úteis, parâmetro), suspende o pagamento da linha e avisa os dois lados. */
  E.abrirContestacaoPremio = function ({ premiacaoId, motivo, anexo, userId }) {
    const p = db.get('premiacoes', premiacaoId); const u = db.get('users', userId);
    if (!p) return fail('Premiação não encontrada.');
    if (!C.seeding && (!u || u.orgId !== p.origId)) return fail('Só o originador da premiação a contesta.', 'SEM_PERMISSAO');
    if (u && u.perfil === 'leitor') return fail('Perfil somente leitura não contesta.', 'LEITOR');
    if (!['apurado', 'aprovado'].includes(p.status) || now() > p.contestavelAte) return fail('Esta premiação está fora da janela de contestação.', 'JANELA');
    const slaAte = E.contestacaoSlaAte(now()); const dias = E.par.get('premiacao.contestacaoSlaDiasUteis');
    let ct = null;
    db.batch(() => {
      ct = db.put('contestacoes', { id: C.uid('ct'), premiacaoId, origId: p.origId, motivo, anexo: anexo || null, abertaEm: now(), slaAte, slaDiasUteis: dias, responsavelId: null, status: 'em_analise' });
      db.patch('premiacoes', premiacaoId, { status: 'em_contestacao' });
      ledger.append({ actor: A.user(userId), acao: 'premiacao.contestada', entidade: { kind: 'premiacao', id: premiacaoId }, resumo: `Premiação de ${p.competencia} contestada: ${String(motivo).slice(0, 80)}. A Mesa responde até ${fmt.datetime(slaAte)} (${dias} dias úteis)`, classe: 'R2', detalhe: { contestacaoId: ct.id, slaAte } });
      notify.send({ to: { role: 'ops' }, tipo: 'alerta', titulo: 'Premiação contestada', corpo: `${p.competencia} · ${fmt.brl(p.total)} · responder até ${fmt.datetime(slaAte)}`, link: '/ops/faturamento' });
    });
    return ok({ contestacao: ct, slaAte, dias });
  };
  /** A Mesa assume a contestação (responsável pelo prazo). */
  E.assumirContestacao = function (ctId, { userId } = {}) {
    const c = db.get('contestacoes', ctId); const u = db.get('users', userId);
    if (!c || c.status !== 'em_analise') return fail('Contestação não está em análise.', 'ESTADO');
    if (!u || u.orgId !== 'org-cedy') return fail('Só a Mesa Cedy assume a contestação.', 'SEM_PERMISSAO');
    db.batch(() => {
      db.patch('contestacoes', ctId, { responsavelId: userId, assumidaEm: now() });
      ledger.append({ actor: A.user(userId), acao: 'contestacao.assumida', entidade: { kind: 'premiacao', id: c.premiacaoId }, resumo: `${u.nome} assumiu a contestação de premiação de ${(db.get('orgs', c.origId) || {}).fantasia || c.origId}`, classe: 'R1' });
      notify.send({ to: { orgId: c.origId }, tipo: 'info', titulo: 'Sua contestação está com a Mesa', corpo: `${u.nome} assumiu a análise. Resposta até ${fmt.date(c.slaAte)}.`, link: '/originador/premiacao' });
    });
    return ok();
  };
  /** Estado do repasse ao subparceiro (decisão 11): só é "devido" depois que a Cedy pagou a premiação; em contestação fica à parte. */
  E.repasseSubStatus = function (p) {
    if (!p || !p.parteSub || p.parteSub <= 0) return 'nao_aplica';
    if (p.repasseSub && p.repasseSub.status === 'repassado') return 'repassado';
    if (p.status === 'em_contestacao') return 'em_contestacao';
    return p.status === 'pago' ? 'devido' : 'aguardando';
  };
  E.REPASSE_SUB = { repassado: ['Repassado', 'green'], devido: ['Devido', 'amber'], aguardando: ['Aguardando pagamento da Cedy', 'neutral'], em_contestacao: ['Em contestação', 'blue'] };
  /** Paga premiações aprovadas (aplicação de "Marcar como paga"). Originador com KYC não aprovado: apura, mas o pagamento fica retido (decisão 10), com trilha e aviso. */
  E.pagarPremiacoes = function (ids, { userId, viaAprovacao } = {}) {
    const pagas = []; const retidas = [];
    db.batch(() => {
      (ids || []).forEach((id) => {
        const p = db.get('premiacoes', id); if (!p || p.status !== 'aprovado') return;
        const ret = E.premiacaoRetencao(p);
        if (ret) {
          retidas.push(id);
          db.patch('premiacoes', id, { retencao: ret.codigo, retidaEm: now() });
          ledger.append({ actor: userId ? A.user(userId) : A.motor('Pagamento de premiação'), acao: 'premiacao.pagamento_retido', entidade: { kind: 'premiacao', id }, resumo: `Pagamento da premiação de ${(db.get('orgs', p.origId) || {}).fantasia || p.origId} (${p.competencia}, ${fmt.brl(p.total)}) retido: ${ret.motivo}`, classe: 'R2', detalhe: { retencao: ret.codigo, viaAprovacao: !!viaAprovacao } });
          notify.send({ to: { orgId: p.origId }, tipo: 'alerta', titulo: 'Pagamento da premiação retido', corpo: `${fmt.brl(p.total)} (${p.competencia}): retida até aprovação do cadastro (KYC). Conclua o cadastro para receber.`, link: '/originador/premiacao' });
          return;
        }
        pagas.push(id);
        db.patch('premiacoes', id, { status: 'pago', pagoEm: now(), retencao: null });
      });
    });
    return ok({ pagas, retidas });
  };
  function vigiarContestacoes(t) {
    E.contestacoesVencidas(t).filter((c) => !c.slaAvisadoEm).forEach((c) => {
      db.patch('contestacoes', c.id, { slaAvisadoEm: t });
      const p = db.get('premiacoes', c.premiacaoId); const orig = db.get('orgs', c.origId);
      ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'contestacao.sla_estourado', entidade: { kind: 'premiacao', id: c.premiacaoId }, resumo: `Contestação de premiação de ${orig ? (orig.fantasia || orig.nome) : c.origId}${p ? ' (' + p.competencia + ')' : ''} passou do prazo da Mesa (${fmt.datetime(c.slaAte)}) sem decisão`, classe: 'R2' });
      notify.send({ to: { role: 'ops' }, tipo: 'erro', titulo: 'Contestação de premiação com prazo vencido', corpo: `${orig ? (orig.fantasia || orig.nome) : ''}${p ? ' · ' + p.competencia : ''} · venceu em ${fmt.date(c.slaAte)}${c.responsavelId ? '' : ', sem responsável'}.`, link: '/ops/faturamento' });
      notify.send({ to: { orgId: c.origId }, tipo: 'alerta', titulo: 'Sua contestação passou do prazo da Mesa', corpo: `A Mesa Cedy tinha até ${fmt.date(c.slaAte)} (${c.slaDiasUteis || E.par.get('premiacao.contestacaoSlaDiasUteis')} dias úteis) para responder e já foi alertada.`, link: '/originador/premiacao' });
    });
  }
  /** G34: retenção por KYC que passou do prazo máximo sem decisão vira alerta à Mesa, uma vez; o dinheiro segue retido até uma pessoa decidir. */
  function vigiarRetencaoKyc(t) {
    if (C.seeding) return;
    E.premiacoesRetencaoVencida(t).filter((p) => !p.retencaoAlertadaEm).forEach((p) => {
      db.patch('premiacoes', p.id, { retencaoAlertadaEm: t });
      const orig = db.get('orgs', p.origId); const nome = orig ? (orig.fantasia || orig.nome) : p.origId;
      ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'premiacao.retencao_vencida', entidade: { kind: 'premiacao', id: p.id }, resumo: `Premiação de ${nome} (${p.competencia}, ${fmt.brl(p.total)}) retida por KYC há mais de ${E.par.get('premiacao.retencaoKycDiasMax')} dias: aguarda decisão da Mesa`, classe: 'R2' });
      notify.send({ to: { role: 'ops' }, tipo: 'erro', titulo: 'Premiação retida por KYC passou do prazo', corpo: `${nome} · ${p.competencia} · ${fmt.brl(p.total)}. Decida: liberar, manter com motivo ou cancelar.`, link: '/ops/faturamento?aba=premios' });
    });
  }

  /* ---------------------- IA (somente propõe; motor decide) -------------- */
  /** Sacado confirma ou contesta o título (programa Confia / lastro). */
  E.confirmarSacado = function (tituloId, decisao, userId, motivo) {
    const t = db.get('titulos', tituloId); if (!t) return fail('Título não encontrado');
    // decisão 14 A: a confirmação do sacado vale até o vencimento; depois dele o título é cobrança, não pedido de confirmação
    if (!['liquidado', 'pago_direto'].includes(t.status) && E.tituloVencido(t)) return fail(`A confirmação encerrou no vencimento (${fmt.date(t.vencimento)}): ${t.numero} está vencido e não pode mais ser confirmado nem contestado.`, 'VENCIDO');
    const ced = db.get('orgs', t.orgId); const sac = db.get('orgs', t.sacadoId);
    db.batch(() => {
      const contestado = decisao !== 'aceito';
      db.patch('titulos', tituloId, Object.assign({ lastro: Object.assign({}, t.lastro, { aceiteSacado: contestado ? 'contestado' : 'aceito', aceiteEm: now(), aceiteMotivo: motivo || null }), flags: (t.flags || []).filter((f) => f.codigo !== 'AGUARDA_SACADO').concat(contestado ? [{ nivel: 'erro', codigo: 'CONTESTADO', msg: 'Sacado contestou a NF-e' + (motivo ? ': ' + motivo : '.') }] : []) },
        contestado && ['validando', 'disponivel'].includes(t.status) ? { status: 'recusado', temErro: true, motivoRecusa: 'Contestado pelo sacado' + (motivo ? ': ' + motivo : '') } : {}));
      ledger.append({ actor: A.user(userId), acao: decisao === 'aceito' ? 'titulo.confirmado_sacado' : 'titulo.contestado_sacado', entidade: { kind: 'titulo', id: tituloId }, resumo: `${sac.fantasia} ${decisao === 'aceito' ? 'confirmou' : 'contestou'} ${t.numero} (${fmt.brl(t.valor)})${motivo ? ': ' + motivo : ''}`, classe: 'R2' });
      notify.send({ to: { orgId: t.orgId }, tipo: decisao === 'aceito' ? 'sucesso' : 'erro', titulo: `${sac.fantasia} ${decisao === 'aceito' ? 'confirmou' : 'contestou'} ${t.numero}`, corpo: decisao === 'aceito' ? 'O título pode entrar em uma operação.' : (motivo || 'Veja o motivo.'), link: '/cedente/titulos' });
    });
    return ok();
  };

  E.ia = {
    /** Agente de Precificação: sugere teto/taxa ao cedente com base no histórico de lances fechados do produto. */
    sugerirTaxa(op) {
      const fechadas = db.where('operacoes', (o) => o.taxaFinal && o.produto === op.produto);
      const taxas = fechadas.map((o) => o.taxaFinal).sort((a, b) => a - b);
      const med = taxas.length ? taxas[Math.floor(taxas.length / 2)] : 1.85;
      const p25 = taxas.length ? taxas[Math.floor(taxas.length * 0.25)] : med - 0.15;
      const p75 = taxas.length ? taxas[Math.floor(taxas.length * 0.75)] : med + 0.2;
      const ajuste = (op.prazoMedio || 45) > 90 ? 0.12 : (op.prazoMedio || 45) < 30 ? -0.05 : 0;
      return { sugerida: r2(med + ajuste), faixa: [r2(p25 + ajuste), r2(p75 + ajuste)], amostra: taxas.length, confianca: Math.min(0.95, 0.5 + taxas.length * 0.04),
        racional: [`Mediana das últimas ${taxas.length} operações ${op.produto}: ${fmt.taxa(med)}`, ajuste ? `Ajuste de prazo (${op.prazoMedio}d): ${ajuste > 0 ? '+' : ''}${fmt.taxa(ajuste)}` : 'Prazo na faixa típica, sem ajuste', 'Sugestão apenas: o aceite e o teto são decisões suas.'] };
    },
    /**
     * Agente de Crédito do financiador: parecer sobre uma oportunidade; o lance só ocorre pelo motor/humano (decisão 12 C).
     * Duas taxas: `taxaJusta` (preço que o agente considera justo para o risco e o prazo) e `taxaParaLiderar` (melhor oferta atual menos o passo
     * mínimo do leilão). G43/G47: o agente nunca propõe abaixo do justo. `propostaExecutavel` só quando o fundo não lidera, a taxa para liderar é
     * igual ou maior que a justa, respeita o piso da política e a política aceita o lance naquela taxa; a proposta usa `taxaParaLiderar`, a mesma taxa
     * máxima que E.darLance aceita (nunca LANCE_ALTO). Para liderar abaixo do justo, a pessoa digita o lance: o parecer só informa as duas taxas.
     */
    parecer(op, finId) {
      const pol = E.checarPolitica(finId, op, null); const m = pol.metricas || E.metricasOp(op, 1.8);
      const sacs = [...new Set(op.tituloIds.map((id) => (db.get('titulos', id) || {}).sacadoId))].map((id) => db.get('orgs', id)).filter(Boolean);
      const pior = sacs.reduce((a, s) => { const n = E.rating.notaPara(s.id, { finId, perfil: 'financiador' }).nota; return 'ABCD'.indexOf(n) > 'ABCD'.indexOf(a) ? n : a; }, 'A');
      const score = Math.max(0, Math.min(100, Math.round(92 - 'ABCD'.indexOf(pior) * 14 - Math.max(0, m.prazoMedio - 60) * 0.15 - (op.regresso ? 0 : 12) - pol.motivos.length * 15)));
      const piso = (db.get('orgs', finId).politica || {}).taxaMinima || 1.5;
      const taxaJusta = r2(Math.max(piso, 1.55 + 'ABCD'.indexOf(pior) * 0.28 + Math.max(0, m.prazoMedio - 45) * 0.004));
      const passo = E.passoLance();
      const melhor = E.melhorLance(op.id);
      const lidera = !!melhor && melhor.finId === finId;
      const taxaParaLiderar = lidera ? null : melhor ? r2(melhor.taxaAm - passo) : taxaJusta;
      const abaixoPiso = taxaParaLiderar !== null && taxaParaLiderar < piso - 1e-9;
      const abaixoDoJusto = taxaParaLiderar !== null && taxaParaLiderar < taxaJusta - 1e-9;
      const polProposta = taxaParaLiderar !== null && !abaixoPiso ? E.checarPolitica(finId, op, taxaParaLiderar) : pol;
      const propostaExecutavel = !lidera && !abaixoPiso && !abaixoDoJusto && taxaParaLiderar > 0 && polProposta.ok;
      const semProposta = lidera ? `Você já lidera esta operação a ${fmt.taxa(melhor.taxaAm)}: não há o que cobrir.`
        : abaixoPiso ? `Para liderar seria preciso ${fmt.taxa(taxaParaLiderar)}, abaixo do seu piso de ${fmt.taxa(piso)}: sem proposta.`
        : abaixoDoJusto ? `Para liderar seria preciso ${fmt.taxa(taxaParaLiderar)}, abaixo do preço justo de ${fmt.taxa(taxaJusta)}: o agente não propõe abaixo do justo. Se quiser liderar assim, dê o lance você mesmo.`
        : !polProposta.ok ? `Fora da política: ${polProposta.motivos[0]}` : null;
      return { score, taxaJusta, taxaParaLiderar, lidera, propostaExecutavel, taxaProposta: propostaExecutavel ? taxaParaLiderar : null, semProposta,
        abaixoDoJusto, ajustavel: !lidera && taxaParaLiderar > 0 && polProposta.ok, melhorTaxa: melhor ? melhor.taxaAm : null, piso, passo,
        propostaId: `pc-${op.id}-${finId}-${melhor ? melhor.id : 'abertura'}`, geradaEm: melhor ? melhor.criadoEm : (op.publicadaEm || op.criadaEm),
        pior, politica: pol, politicaProposta: polProposta,
        racional: [...pol.aprovados.slice(0, 3), ...pol.motivos, `Pior rating entre sacados: ${pior} (nota informativa, segundo a sua política de provedor)`, op.regresso ? 'Operação com regresso reduz risco de crédito' : 'Sem regresso: risco do sacado integral',
          lidera ? `Você lidera a ${fmt.taxa(melhor.taxaAm)}` : melhor ? `Melhor oferta atual ${fmt.taxa(melhor.taxaAm)}; para liderar, ${fmt.taxa(taxaParaLiderar)} (passo mínimo ${fmt.taxa(passo)})` : 'Sem ofertas: a primeira abre o leilão', `Preço justo estimado: ${fmt.taxa(taxaJusta)}`], confianca: 0.62 + score / 300 };
    },
  };

  /* ====================== Agente de crédito: caixa, decisão por proposta e métricas (decisão 12 C; FI-04 a FI-07) ====================== */
  /** Proposta = (operação, fundo, melhor oferta no momento): `parecer().propostaId`. Cada decisão grava um registro próprio em `propostas`; quando o leilão muda a proposta é outra. */
  E.ia.credito = {
    nivel(finId) { const f = db.get('orgs', finId) || {}; const ag = db.get('agentes', 'ag-credito') || {}; return f.agenteCreditoNivel || ag.nivel || 'assistido'; },
    /** Decisões (aprovadas, ajustadas e rejeitadas) deste fundo, da mais recente à mais antiga: o histórico da caixa. */
    historico(finId) { return db.where('propostas', (p) => p.agenteId === 'ag-credito' && p.orgId === finId).sort((a, b) => b.ts - a.ts); },
    /** Caixa: propostas ainda não decididas (por id de proposta, nunca por operação) e operações em que o fundo já lidera (sem proposta). */
    caixa(finId) {
      const decididas = new Set(E.ia.credito.historico(finId).map((p) => p.propostaId));
      const itens = db.where('operacoes', (o) => o.status === 'aberta' && (o.canal === 'vitrine' || o.financiadorAlvoId === finId)).map((op) => ({ op, p: E.ia.parecer(op, finId) }));
      return { propostas: itens.filter((x) => !x.p.lidera && !decididas.has(x.p.propostaId)).sort((a, b) => b.p.score - a.p.score), lideranca: itens.filter((x) => x.p.lidera).sort((a, b) => b.p.score - a.p.score) };
    },
    /** Métricas derivadas das propostas decididas (nada vem do seed estático). Tempo = da proposta disponível (última mudança do leilão) até a decisão. */
    metricas(finId) {
      const hist = E.ia.credito.historico(finId); const d30 = now() - 30 * 86400000;
      const rec = hist.filter((p) => p.ts >= d30); const tempos = rec.filter((p) => p.geradaEm).map((p) => p.ts - p.geradaEm);
      const aprovadas = hist.filter((p) => p.status === 'aprovada').length; const rejeitadas = hist.filter((p) => p.status === 'rejeitada').length; const ajustadas = hist.filter((p) => p.ajustada).length;
      return { decisoes30d: rec.length, execucoes30d: rec.filter((p) => p.status === 'aprovada').length, tempoMedioMs: tempos.length ? Math.round(tempos.reduce((a, b) => a + b, 0) / tempos.length) : null,
        aprovadas, rejeitadas, ajustadas, taxaAceitePct: aprovadas + rejeitadas ? Math.round((aprovadas / (aprovadas + rejeitadas)) * 100) : null, correcoesPct: aprovadas ? Math.round((ajustadas / aprovadas) * 100) : null };
    },
    /**
     * Decide a proposta atual da operação: 'aprovar' (dá o lance de `taxaParaLiderar`), 'ajustar' (dá o lance de `taxa`) ou 'rejeitar' (com motivo).
     * Só usuário do financiador com perfil que opera; em modo Sombra o agente não executa. O lance passa por E.darLance (mesmas regras). A decisão grava
     * a proposta e a trilha com ator `ag-credito`, o aprovador no resumo e no detalhe.
     */
    decidir(opId, { acao, taxa, motivo, userId } = {}) {
      const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada');
      const u = db.get('users', userId); const fin = u && db.get('orgs', u.orgId);
      if (!fin || fin.kind !== 'financiador') return fail('Só um usuário de financiador decide propostas do agente de crédito.', 'SEM_PERMISSAO');
      if (u.perfil === 'leitor') return fail('O perfil leitor só consulta: peça a um administrador ou operador da empresa.', 'LEITOR');
      if (!['aprovar', 'ajustar', 'rejeitar'].includes(acao)) return fail('Ação inválida: use aprovar, ajustar ou rejeitar.');
      if (op.status !== 'aberta') return fail('Esta operação não está mais em leilão.', 'ENCERRADA');
      const nivel = E.ia.credito.nivel(fin.id);
      if (nivel === 'sombra') return fail('Em modo Sombra o agente só observa: dê o lance você mesmo na Vitrine.', 'SOMBRA');
      const p = E.ia.parecer(op, fin.id);
      if (E.ia.credito.historico(fin.id).some((x) => x.propostaId === p.propostaId)) return fail('Esta proposta já foi decidida.', 'JA_DECIDIDA');
      if (p.lidera) return fail(`Você já lidera esta operação a ${fmt.taxa(p.melhorTaxa)}: não há proposta.`, 'LIDERA');
      if (acao === 'rejeitar' && !String(motivo || '').trim()) return fail('Informe o motivo da rejeição.', 'MOTIVO');
      let taxaExec = null; let lanceId = null; let aceitoNaHora = false;
      if (acao !== 'rejeitar') {
        if (acao === 'aprovar' && !p.propostaExecutavel) return fail(p.semProposta || 'Não há proposta executável.', 'SEM_PROPOSTA');
        taxaExec = acao === 'aprovar' ? p.taxaParaLiderar : r2(taxa);
        const r = E.darLance(opId, fin.id, taxaExec, { userId });
        if (!r.ok) return r;
        lanceId = r.lance.id; aceitoNaHora = !!r.aceiteAutomatico;
      }
      const quem = A.user(userId).nome; const ajustada = acao === 'ajustar' && taxaExec !== p.taxaParaLiderar;
      const estado = acao === 'rejeitar' ? 'rejeitada' : ajustada ? 'ajustada' : 'aprovada';
      const resumo = acao === 'rejeitar' ? `Proposta de lance em ${opId} rejeitada por ${quem}: ${String(motivo).trim()}`
        : `Proposta de lance em ${opId} ${ajustada ? 'ajustada' : 'aprovada'} por ${quem}: lance de ${fmt.taxa(taxaExec)} (preço justo ${fmt.taxa(p.taxaJusta)}, para liderar ${fmt.taxa(p.taxaParaLiderar)})${taxaExec < p.taxaJusta - 1e-9 ? ': abaixo do preço justo, taxa digitada pela pessoa (o agente não propõe abaixo do justo)' : ''}`;
      db.batch(() => {
        db.put('propostas', { id: C.uid('pp'), agenteId: 'ag-credito', tipo: 'dar_lance', entidade: { kind: 'operacao', id: opId }, orgId: fin.id, propostaId: p.propostaId, geradaEm: p.geradaEm, resumo, evidencias: p.racional, confianca: p.confianca, classe: 'R2',
          status: acao === 'rejeitar' ? 'rejeitada' : 'aprovada', ajustada, motivo: acao === 'rejeitar' ? String(motivo).trim() : null, taxaJusta: p.taxaJusta, taxaParaLiderar: p.taxaParaLiderar, taxaProposta: p.taxaProposta, taxa: taxaExec, lanceId, ts: now(), nivelAgente: nivel, decididoPor: quem, decididoPorId: userId });
        ledger.append({ actor: A.agente('ag-credito'), acao: 'agente.proposta_' + estado, entidade: { kind: 'operacao', id: opId }, resumo, classe: 'R2',
          detalhe: { propostaId: p.propostaId, aprovador: { id: userId, nome: quem }, taxaJusta: p.taxaJusta, taxaParaLiderar: p.taxaParaLiderar, taxaExecutada: taxaExec, lanceId, motivo: acao === 'rejeitar' ? String(motivo).trim() : null } });
      });
      return ok({ estado, taxa: taxaExec, lanceId, aceiteAutomatico: aceitoNaHora, lance: lanceId ? db.get('lances', lanceId) : null });
    },
  };

  /* ====================== Plataforma: modo de mercado e funcionalidades ===================== */
  /** Funcionalidade ligada? (config.flags[nome] !== false) */
  E.flag = (nome) => ((cfg().flags || {})[nome]) !== false;
  E.mercadoAberto = () => !cfg().mercadoPausado;

  /* ====================== Subparceiros (originador de 2º nível) ===================== */
  /** Quanto da premiação de um indicado vai ao subparceiro (apenas subparceiro ativo). Congelado na apuração da competência. */
  E.splitSub = function (ced) {
    const sub = ced && ced.subparceiroId && db.get('subparceiros', ced.subparceiroId);
    return sub && sub.status === 'ativo' ? { subId: sub.id, splitPct: sub.splitPct || 0 } : { subId: sub ? sub.id : null, splitPct: 0 };
  };
  E.SPLIT_MIN = 10; E.SPLIT_MAX = 70;

  /* ====================== Aprovação em dois passos (quatro olhos) ===================== */
  E.APROVACAO_TIPOS = {
    config: { label: 'Parâmetro da plataforma', classe: 'R2' },
    programa: { label: 'Versão de programa de produto', classe: 'R2' },
    autonomia: { label: 'Autonomia de agente', classe: 'R3' },
    premiacao_pagar: { label: 'Pagamento de premiação', classe: 'R3' },
    fatura_isentar: { label: 'Isenção de fatura', classe: 'R2' },
    comunicado: { label: 'Comunicado contratual', classe: 'R3' },
    calibracao: { label: 'Calibração de parâmetro (agente)', classe: 'R2', exigeMotivo: true },
    calibracao_economica: { label: 'Calibração econômica (agente)', classe: 'R3', exigeMotivo: true, dupla: true },
    migracao_regra: { label: 'Migração para regra (agente de auditoria)', classe: 'R2', exigeMotivo: true },
    migracao_regra_r3: { label: 'Migração para regra, dinheiro ou cessão (agente de auditoria)', classe: 'R3', exigeMotivo: true, dupla: true },
  };
  /** Quem não é Superadmin pede; outro Superadmin aprova. payload define o efeito; antes/depois são só para exibir. */
  E.solicitarAprovacao = function ({ tipo, titulo, resumo, payload, antes, depois, userId, motivo }) {
    const t = E.APROVACAO_TIPOS[tipo]; if (!t) return fail('Tipo de solicitação desconhecido.');
    if (!motivo || String(motivo).trim().length < 10) return fail('Explique o motivo (mínimo de 10 caracteres).');
    const a = db.put('aprovacoes', { id: 'AP-' + String(db.all('aprovacoes').length + 1).padStart(4, '0'), tipo, classe: t.classe, titulo, resumo, payload, antes: antes || null, depois: depois || null, solicitanteId: userId, solicitadoEm: now(), expiraEm: cal.addUteis(now(), 5), status: 'pendente', motivo });
    ledger.append({ actor: db.get('users', userId) ? A.user(userId) : A.agente(userId), acao: 'aprovacao.solicitada', entidade: { kind: 'aprovacao', id: a.id }, resumo: `Solicitação ${a.id}: ${titulo}`, classe: t.classe, detalhe: { motivo } });
    notify.send({ to: { role: 'ops' }, tipo: 'info', titulo: 'Nova solicitação para aprovação: ' + titulo, corpo: resumo || '', link: '/super/aprovacoes' });
    return ok({ aprovacao: a });
  };
  E.aplicadoresAprovacao = {
    config: (p) => db.setCfg(p.patch),
    programa: (p) => { db.put('produtos', p.produto); },
    autonomia: (p) => (p.categoriaCom ? E.ia.com.aplicarPromocao(p.categoriaCom, p.promovidoPor) : db.patch('agentes', p.agenteId, p.patch)),
    premiacao_pagar: (p, ctx) => E.pagarPremiacoes(p.ids || [], { userId: ctx && ctx.userId, viaAprovacao: true }),
    fatura_isentar: (p) => db.patch('faturas', p.faturaId, { status: 'isenta', isentaMotivo: p.motivo || null, isentaEm: now() }),
    comunicado: (p) => { if (E.com && E.com.comunicado) E.com.comunicado._publicarAprovado(p.comunicadoId); },
    calibracao: (p, ctx) => E.ia.cal.aplicar(p, ctx),
    calibracao_economica: (p, ctx) => E.ia.cal.aplicar(p, ctx),
    migracao_regra: (p, ctx) => E.ia.aud.aplicar(p, ctx),
    migracao_regra_r3: (p, ctx) => E.ia.aud.aplicar(p, ctx),
  };
  /** Decide uma solicitação. Tipos com dupla (econômicos) exigem duas aprovações de Superadmins distintos; tipos com exigeMotivo pedem justificativa de 10 caracteres. */
  E.decidirAprovacao = function (id, decisao, userId, motivo) {
    const a = db.get('aprovacoes', id); if (!a) return fail('Solicitação não encontrada.');
    if (a.status !== 'pendente') return fail('Solicitação já decidida.');
    if (a.solicitanteId === userId) return fail('Dois olhos: quem solicitou não pode aprovar a própria solicitação.', 'MESMA_PESSOA');
    const u = db.get('users', userId); if (!u || u.perfil !== 'superadmin') return fail('Só o Superadmin decide solicitações.', 'SEM_PERMISSAO');
    const t = E.APROVACAO_TIPOS[a.tipo] || {}; const minMot = t.exigeMotivo ? 10 : 5;
    if ((decisao === 'rejeitar' || t.exigeMotivo) && (!motivo || motivo.trim().length < minMot)) return fail(decisao === 'rejeitar' ? `Informe o motivo da rejeição (mínimo de ${minMot} caracteres).` : 'Explique a decisão (mínimo de 10 caracteres).');
    if (decisao === 'aprovar' && a.tipo.indexOf('migracao_regra') === 0 && E.ia.aud) { const pre = E.ia.aud.preDecisao(a); if (!pre.ok) return pre; }
    const ja = a.assinaturas || [];
    if (decisao === 'aprovar' && t.dupla) {
      if (ja.some((x) => x.userId === userId)) return fail('Esta mudança exige dois Superadmins diferentes: você já assinou.', 'MESMA_PESSOA');
      if (!ja.length) {
        db.patch('aprovacoes', id, { assinaturas: [{ userId, ts: now(), motivo: motivo || null }] });
        ledger.append({ actor: A.user(userId), acao: 'aprovacao.primeira_assinatura', entidade: { kind: 'aprovacao', id }, resumo: `Primeira assinatura de ${u.nome} na solicitação ${id}: ${a.titulo}${motivo ? ' (' + motivo + ')' : ''}`, classe: a.classe });
        db.where('users', (x) => x.perfil === 'superadmin' && x.id !== userId).forEach((x) => notify.send({ to: { userId: x.id }, tipo: 'info', titulo: 'Falta a segunda assinatura: ' + a.titulo, corpo: `${u.nome} aprovou. Esta mudança precisa de dois Superadmins.`, link: '/super/aprovacoes' }));
        return ok({ parcial: true });
      }
    }
    db.batch(() => {
      if (decisao === 'aprovar') E.aplicadoresAprovacao[a.tipo](a.payload, { userId, aprovacao: a });
      const assinaturas = decisao === 'aprovar' && t.dupla ? [...ja, { userId, ts: now(), motivo: motivo || null }] : ja;
      db.patch('aprovacoes', id, { status: decisao === 'aprovar' ? 'aprovada' : 'rejeitada', decididoPor: userId, decididoEm: now(), motivoDecisao: motivo || null, assinaturas });
      ledger.append({ actor: A.user(userId), acao: decisao === 'aprovar' ? 'aprovacao.aprovada' : 'aprovacao.rejeitada', entidade: { kind: 'aprovacao', id }, resumo: `${decisao === 'aprovar' ? 'Aprovada' : 'Rejeitada'} a solicitação ${id}: ${a.titulo}${motivo ? ' (' + motivo + ')' : ''}`, classe: a.classe, snapshot: { antes: a.antes, depois: a.depois } });
      if (db.get('users', a.solicitanteId)) notify.send({ to: { userId: a.solicitanteId }, tipo: decisao === 'aprovar' ? 'sucesso' : 'alerta', titulo: `Solicitação ${decisao === 'aprovar' ? 'aprovada' : 'rejeitada'}: ${a.titulo}`, corpo: motivo || '', link: '/ops/solicitacoes' });
      if (a.tipo.indexOf('calibracao') === 0 && E.ia.cal) E.ia.cal.aposDecisao(a, decisao, motivo);
      if (a.tipo.indexOf('migracao_regra') === 0 && E.ia.aud) E.ia.aud.aposDecisao(a, decisao, motivo);
    });
    return ok();
  };

  /* ====================== "Ver como": acesso de suporte, somente leitura e auditado ===================== */
  E.iniciarVerComo = function ({ alvoUserId, justificativa, minutos }) {
    const S = C.store.session; const sess = S.get(); if (!sess) return fail('Sem sessão.');
    if (sess.impersonando) return fail('Já existe um acesso "ver como" ativo.');
    const por = db.get('users', sess.userId); if (!C.can('ops.verComo') && !(por && por.perfil === 'superadmin')) return fail('Sem permissão para "ver como".', 'SEM_PERMISSAO');
    if (!justificativa || justificativa.trim().length < 15) return fail('Escreva a justificativa (mínimo de 15 caracteres): ela fica na trilha e o cliente é avisado.');
    const alvo = db.get('users', alvoUserId); const org = alvo && db.get('orgs', alvo.orgId);
    if (!alvo || !org || org.kind === 'cedy') return fail('Usuário inválido: só é possível ver como usuário de empresa cliente.');
    const max = (cfg().seguranca || {}).verComoMaxMin || 30; const min = Math.min(Math.max(5, minutos || 15), max);
    ledger.append({ actor: A.user(por.id), acao: 'acesso.ver_como_iniciado', entidade: { kind: 'usuario', id: alvo.id }, resumo: `${por.nome} iniciou "ver como" ${alvo.nome} (${org.fantasia || org.nome}) por ${min} min. Justificativa: ${justificativa}`, classe: 'R3', detalhe: { justificativa, minutos: min } });
    db.put('eventosSeg', { id: C.uid('es'), ts: now(), tipo: 'ver_como', userId: por.id, orgId: org.id, severidade: 'alta', ip: '10.20.0.14', detalhe: `${por.nome} entrou como ${alvo.nome}: ${justificativa}` });
    notify.send({ to: { orgId: org.id }, tipo: 'alerta', titulo: 'Acesso de suporte da Cedy à sua conta', corpo: `${por.nome} acessou a conta em modo somente leitura por até ${min} min. Motivo: ${justificativa}`, link: '/' + C.roleOfOrg(org) + '/mensagens' });
    S.set({ userId: alvo.id, orgId: alvo.orgId, role: C.roleOfOrg(org), impersonando: { por: { userId: por.id, orgId: por.orgId, role: sess.role }, ate: now() + min * 60e3, justificativa, alvoUserId: alvo.id } });
    return ok({ rota: C.homeFor(S.get()) });
  };
  E.encerrarVerComo = function (motivo) {
    const S = C.store.session; const sess = S.get(); if (!sess || !sess.impersonando) return fail('Nenhum acesso "ver como" ativo.');
    const im = sess.impersonando; const por = db.get('users', im.por.userId); const alvo = db.get('users', im.alvoUserId);
    ledger.append({ actor: A.user(por.id), acao: 'acesso.ver_como_encerrado', entidade: { kind: 'usuario', id: alvo.id }, resumo: `${por.nome} encerrou "ver como" ${alvo.nome}${motivo ? ' (' + motivo + ')' : ''}`, classe: 'R3' });
    S.set({ userId: por.id, orgId: por.orgId, role: im.por.role });
    C.router.resetStack(); C.router.go(C.homeFor(S.get()));
    return ok();
  };

  /* Somente leitura no "ver como": as funções que mudam estado recusam enquanto o acesso está ativo. Módulos novos usam E.protegerLeitura(obj, nomes). */
  E.protegerLeitura = function (obj, nomes) {
    nomes.forEach((n) => {
      const f = obj[n]; if (typeof f !== 'function' || f.__leitura) return;
      obj[n] = function (...args) { const s = C.store.session.get(); if (s && s.impersonando) return { ok: false, erro: 'Modo "ver como": somente leitura.', codigo: 'SOMENTE_LEITURA' }; return f.apply(obj, args); };
      obj[n].__leitura = true;
    });
  };
  E.protegerLeitura(E, ['importarTitulos', 'decidirLote', 'criarOperacao', 'cancelarOperacao', 'darLance', 'retirarLance', 'aceitarLance', 'assinarContrato', 'registrarPagamento', 'resolverCaso', 'resolverCasoDireto', 'reverterPagoDireto', 'anexarComprovante', 'sacarRecursoLivre', 'acionarRegresso', 'pagarRecompra', 'confirmarSacado', 'fecharMes', 'solicitarAprovacao', 'decidirAprovacao', 'desistirCessao', 'encerrarCessao', 'abrirContestacaoPremio', 'assumirContestacao', 'pagarPremiacoes', 'decidirRetencaoKyc', 'cancelarPremiacoesKycReprovado']);
  E.protegerLeitura(E, ['definirTeto']); E.protegerLeitura(E.ia.credito, ['decidir']);

  /* Relógio: expira "ver como" e solicitações vencidas */
  const tick0 = E.tick;
  E.tick = function () {
    tick0();
    const s = C.store.session.get(); if (s && s.impersonando && now() > s.impersonando.ate) E.encerrarVerComo('expirou');
    db.where('aprovacoes', (a) => a.status === 'pendente' && now() > a.expiraEm).forEach((a) => db.patch('aprovacoes', a.id, { status: 'expirada' }));
  };

  C.engine = E;
})();
