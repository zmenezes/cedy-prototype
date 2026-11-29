/* =========================================================================
   Cedy, repactuação (RP): acordo de pagamento do cedente com o financiador
   sobre operação vencida. Decisões e alternativas em
   docs/arquitetura-cedy/07-repactuacao.md (RP1 a RP16).

   Resumo do modelo
   - Um só instrumento: acordo com N parcelas. N = 1 é a prorrogação; N >= 2 é o
     parcelamento da recompra. É um aditivo entre cedente e financiador, só em operação
     com regresso: o título, o sacado e a cessão não mudam. A operação continua vencida,
     marcada como repactuada.
   - Quem decide é o financiador (credor). O cedente pede ou aceita. A Mesa Cedy
     acompanha, registra o reembolso de principal pago em duplicidade e nunca decide.
   - Valor parcelado = principal (saldo) + encargos do atraso (menos desconto escolhido
     pelo financiador, só sobre encargos), com juros simples sobre o saldo devedor. Cada
     parcela amortiza principal e encargos na mesma proporção do valor parcelado.
     Tudo vem de E.par (grupo "Repactuação"); a proposta guarda o snapshot dos termos
     e dos parâmetros (inclusive liberaRestricao).
   - A proposta vale para o principal da proposta: se o saldo mudar antes do aceite, ela
     cai. Expira no fim do dia útil da validade e nunca depois da véspera da 1ª parcela.
   - Vigente: a régua para, o regresso fica suspenso e a restrição ao cedente é liberada
     se o snapshot disser. Parcela não paga depois da tolerância quebra o acordo: o
     regresso volta com recompra devida pelo saldo restante (principal + encargos em
     aberto + juros vencidos), nunca pelo valor original.
   - Pagamento do sacado (inteiro ou parcial) durante o acordo abate o principal em
     aberto das últimas parcelas para as primeiras; encargos e juros já pagos não voltam.
     Se o principal recebido (cedente + sacado) passar do principal da base, o excesso
     é reembolso ao cedente (Mesa registra). Sacado quita o título: acordo extinto.
   - Última parcela paga (ou todas abatidas): os títulos voltam ao cedente (recomprada).

   API (Cedy.engine.rep)
     limites(op)  elegibilidade(opId)  simular(op, {n, primeira, descontoPct})  base(op)
     solicitar / propor / aceitar / recusar / cancelar / pagarParcela / registrarReembolso
     de(opId) ativa(opId) vigente(opId) proximaParcela(r) contas(opId) liberaRestricao(op)
     tick() sincronizar()
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const A = E.actors;
  const P = E.par;
  const PV = E.pv;
  const now = () => C.clock.now();
  const r2 = C.round2;
  const DIA = 86400000;
  const EPS = 0.005;
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});
  const VENCIDAS = ['vencida', 'parcial'];
  const ATIVOS = ['solicitada', 'proposta', 'vigente'];
  const EFETIVADOS = ['vigente', 'quebrada', 'quitada', 'extinta'];
  const nomeOrg = (id) => { const o = id && db.get('orgs', id); return o ? (o.fantasia || o.nome) : (id || ''); };
  const brl = (v) => fmt.brl(v);
  const fimDoDia = (ts) => cal.startOfDay(ts) + DIA - 1;
  const linkOp = (orgId, r) => (orgId === r.cedenteId ? '/cedente/operacoes/' : '/financiador/operacoes/') + r.opId;

  const REP = (E.rep = {});
  REP.STATUS = {
    solicitada: ['Pedido do cedente', 'amber'], proposta: ['Proposta enviada', 'blue'], vigente: ['Acordo vigente', 'green'], quitada: ['Acordo quitado', 'green'],
    recusada: ['Recusada', 'neutral'], expirada: ['Proposta expirada', 'neutral'], cancelada: ['Cancelada', 'neutral'], quebrada: ['Acordo quebrado', 'red'], extinta: ['Extinto: o sacado pagou', 'neutral'],
  };
  const nextId = () => 'RP-' + String(db.all('repactuacoes').length + 1).padStart(4, '0');

  /* ------------------------------ autorização ---------------------------- */
  // O "ver como" é barrado por E.protegerLeitura (fim do arquivo). Aqui: empresa certa e perfil que age (admin ou operador).
  const PERFIS_QUE_AGEM = ['admin', 'operador'];
  function autorizar(userId, orgId, msg) {
    const u = db.get('users', userId);
    if (!u || u.orgId !== orgId) return fail(msg, 'SEM_PERMISSAO');
    if (!PERFIS_QUE_AGEM.includes(u.perfil)) return fail('O perfil leitor só consulta: peça a um administrador ou operador da empresa.', 'LEITOR');
    return null;
  }
  /** Mesma regra de C.can para a Mesa, aplicada ao usuário informado (não à sessão). */
  function podeMesa(u, perm) {
    if (!u || u.orgId !== 'org-cedy') return false;
    if (u.perfil === 'superadmin') return true;
    if (u.perfil === 'leitor' || u.papel === 'auditor') return false;
    if (u.perfil === 'admin') return true;
    const p = C.OPS_PAPEIS && C.OPS_PAPEIS[u.papel];
    return !!p && (p.perms.includes('*') || p.perms.includes(perm));
  }

  /* ------------------------------- consulta ------------------------------ */
  REP.de = (opId) => db.where('repactuacoes', (r) => r.opId === opId).sort((a, b) => b.criadaEm - a.criadaEm);
  REP.ativa = (opId) => REP.de(opId).find((r) => ATIVOS.includes(r.status)) || null;
  REP.vigente = (opId) => REP.de(opId).find((r) => r.status === 'vigente') || null;
  REP.proximaParcela = (r) => (r.termos.parcelas.find((p) => p.status === 'aberta') || null);
  /** Restrição ao cedente: vale o snapshot da proposta aceita, nunca o parâmetro vigente. Usado por E.pv.restricao. */
  REP.liberaRestricao = function (op) { const r = op && REP.vigente(op.id); return !!(r && r.parametros && r.parametros.liberaRestricao); };

  REP.limites = function (op) {
    const g = (id) => P.get(id, { op });
    return { habilitada: g('repactuacao.habilitada'), parcelasMax: g('repactuacao.parcelasMax'), prazoTotalDiasMax: g('repactuacao.prazoTotalDiasMax'), primeiraParcelaDiasMax: g('repactuacao.primeiraParcelaDiasMax'),
      jurosPctAm: g('repactuacao.jurosPctAm'), descontoMaxPctEncargos: g('repactuacao.descontoMaxPctEncargos'), validadePropostaDiasUteis: g('repactuacao.validadePropostaDiasUteis'),
      toleranciaQuebraDiasUteis: g('repactuacao.toleranciaQuebraDiasUteis'), maxPorOperacao: g('repactuacao.maxPorOperacao'), liberaRestricao: g('repactuacao.liberaRestricao') };
  };

  /** A operação aceita um acordo agora? { ok } ou { ok:false, erro, codigo }. */
  REP.elegibilidade = function (opId) {
    const op = typeof opId === 'string' ? db.get('operacoes', opId) : opId;
    if (!op) return fail('Operação não encontrada.', 'SEM_OPERACAO');
    const L = REP.limites(op);
    if (!L.habilitada) return fail('A repactuação não está habilitada para este programa ou financiador.', 'DESABILITADA');
    if (!VENCIDAS.includes(op.status) || PV.diasAtraso(op) < 1) return fail('O acordo vale só para operação vencida.', 'NAO_VENCIDA');
    if (!op.regresso) return fail('Operação sem regresso: o risco é do financiador e um acordo teria de ser feito com o sacado, fora da plataforma.', 'SEM_REGRESSO');
    if (REP.ativa(op.id)) return fail('Já existe um acordo em andamento para esta operação.', 'ATIVA');
    const usados = REP.de(op.id).filter((r) => EFETIVADOS.includes(r.status)).length;
    if (usados >= L.maxPorOperacao) return fail(`Esta operação já teve ${usados} acordo${usados > 1 ? 's' : ''} (limite: ${L.maxPorOperacao}).`, 'LIMITE');
    if (REP.base(op).saldo <= EPS) return fail('Não há principal em aberto para repactuar.', 'SEM_SALDO');
    return ok({ limites: L });
  };

  /**
   * Base do acordo. saldo = principal ainda devido; encargos = encargos do cedente.
   * Recompra devida (regresso acionado ou acordo anterior quebrado): valores da recompra, cujo saldo já é abatido pelos
   * pagamentos do sacado (E.conciliar). Sem regresso acionado: saldo em aberto mais encargos do cedente até hoje.
   */
  REP.base = function (op, ts) {
    const r = op.recompra;
    if (op.regressoAcionado && r && r.status === 'devida') return { origem: 'recompra', saldo: r2(r.saldo), encargos: r2(r.encargos), multa: r.multa, mora: r.mora, dias: r.dias };
    const e = PV.encargos(op, { ts });
    return { origem: 'saldo', saldo: e.saldo, encargos: e.parteCedente, multa: e.multa, mora: e.mora, dias: e.dias };
  };
  /** A base da proposta ainda é a da operação? Encargos crescem com os dias e ficam como propostos; principal e origem não podem mudar. */
  const baseMudou = (r, op) => { const b = REP.base(op); const t = r.termos.base; return b.origem !== t.origem || Math.abs(b.saldo - t.saldo) > 0.01; };

  /**
   * Simula o acordo. Entrada: { n, primeira (ts), descontoPct, ts }. Devolve { ok:true, ...termos } ou { ok:false, erros }.
   * Datas: primeira parcela em dia útil, as seguintes de 30 em 30 dias corridos, ajustadas para dia útil.
   * Parcela: amort = principal + encargos (rateio proporcional), juros = saldo devedor × taxa × dias do período / 30.
   */
  REP.simular = function (op, o) {
    o = o || {}; const ts = o.ts || now(); const L = REP.limites(op); const hoje = cal.startOfDay(ts);
    const n = Number(o.n == null ? 1 : o.n); const desc = Number(o.descontoPct || 0);
    const bruta = cal.startOfDay(o.primeira || cal.addDays(hoje, Math.min(10, L.primeiraParcelaDiasMax)));
    const erros = [];
    if (!Number.isInteger(n) || n < 1 || n > L.parcelasMax) erros.push(`O número de parcelas vai de 1 a ${L.parcelasMax}.`);
    if (!(desc >= 0 && desc <= L.descontoMaxPctEncargos)) erros.push(`O desconto sobre multa e mora vai de 0% a ${L.descontoMaxPctEncargos}%.`);
    const dPrim = cal.daysBetween(hoje, bruta);
    if (dPrim < 1) erros.push('A primeira parcela deve ser a partir de amanhã.');
    if (dPrim > L.primeiraParcelaDiasMax) erros.push(`A primeira parcela vence em até ${L.primeiraParcelaDiasMax} dias.`);
    if (erros.length) return { ok: false, erros };
    const base = REP.base(op, ts);
    const descontoValor = r2(base.encargos * desc / 100);
    const encargosLiq = r2(base.encargos - descontoValor);
    const valorParcelado = r2(base.saldo + encargosLiq);
    const primeira = cal.toUtil(bruta);
    let devedor = valorParcelado; let prev = hoje; const parcelas = []; let somaP = 0; let somaE = 0;
    for (let i = 1; i <= n; i++) {
      const vence = cal.toUtil(cal.addDays(primeira, 30 * (i - 1)));
      const principal = i === n ? r2(base.saldo - somaP) : r2(base.saldo / n);
      const encargos = i === n ? r2(encargosLiq - somaE) : r2(encargosLiq / n);
      const amort = r2(principal + encargos); const dias = cal.daysBetween(prev, vence);
      const juros = r2(devedor * (L.jurosPctAm / 100) * dias / 30);
      parcelas.push({ n: i, vence, dias, principal, encargos, principal0: principal, encargos0: encargos, amort, juros, valor: r2(amort + juros), status: 'aberta', pagaEm: null });
      somaP = r2(somaP + principal); somaE = r2(somaE + encargos); devedor = r2(devedor - amort); prev = vence;
    }
    const ultima = parcelas[parcelas.length - 1].vence; const prazoDias = cal.daysBetween(hoje, ultima);
    if (prazoDias > L.prazoTotalDiasMax) return { ok: false, erros: [`O prazo total do acordo vai até ${L.prazoTotalDiasMax} dias; este chega a ${prazoDias}.`] };
    const total = r2(C.sum(parcelas, (p) => p.valor)); const jurosTotal = r2(C.sum(parcelas, (p) => p.juros));
    return ok({ tipo: n === 1 ? 'prorrogacao' : 'parcelamento', n, base, descontoPct: desc, descontoValor, encargosLiq, valorParcelado, jurosPctAm: L.jurosPctAm, parcelas, total, jurosTotal, primeira, ultima, prazoDias, geradoEm: ts });
  };

  /* ------------------------- contas de principal --------------------------- */
  /** Parcelas de registros antigos (sem rateio principal/encargos): completa a partir dos termos. */
  function normalizar(t) {
    if (t.parcelas.every((p) => p.principal0 != null && p.dias != null)) return t.parcelas;
    const fator = t.valorParcelado > 0 ? t.base.saldo / t.valorParcelado : 1; let prev = cal.startOfDay(t.geradoEm || t.primeira);
    return t.parcelas.map((p) => {
      const principal0 = p.principal0 != null ? p.principal0 : r2(p.amort * fator); const encargos0 = p.encargos0 != null ? p.encargos0 : r2(p.amort - principal0);
      const dias = p.dias != null ? p.dias : cal.daysBetween(prev, p.vence); prev = p.vence;
      return Object.assign({}, p, { principal0, encargos0, principal: p.principal != null ? p.principal : principal0, encargos: p.encargos != null ? p.encargos : encargos0, dias });
    });
  }
  const principalPago = (r) => (r.termos ? r2(C.sum(normalizar(r.termos).filter((p) => p.status === 'paga'), (p) => p.principal)) : 0);

  /**
   * Contas de principal da operação desde o primeiro aceite (op.repactuacaoBase):
   * base = principal na data do primeiro aceite; cedente = principal pago em parcelas (todos os acordos efetivados);
   * sacado = pagamentos do sacado conciliados depois do aceite (op.pagamentosSacado, gravado por E.conciliar);
   * devedor = principal que ainda cabe ao acordo; excesso = principal recebido em duplicidade (reembolso ao cedente).
   * Encargos e juros nunca entram no reembolso.
   */
  REP.contas = function (opId) {
    const op = typeof opId === 'string' ? db.get('operacoes', opId) : opId; const b = op && op.repactuacaoBase; if (!b) return null;
    const sacado = r2(C.sum((op.pagamentosSacado || []).slice(b.idxSacado), (p) => p.valor));
    const cedente = r2(C.sum(REP.de(op.id).filter((r) => EFETIVADOS.includes(r.status)), principalPago));
    return { base: b.saldo, cedente, sacado, devedor: Math.max(0, r2(b.saldo - cedente - sacado)), excesso: Math.max(0, r2(cedente + sacado - b.saldo)) };
  };

  /* ------------------------------- transições ---------------------------- */
  const evento = (r, acao, userId, extra) => db.patch('repactuacoes', r.id, (x) => ({ historico: (x.historico || []).concat([Object.assign({ ts: now(), acao, userId: userId || null }, extra || {})]) }));

  /** Cedente pede o acordo ao financiador (não define valores: quem propõe é o credor). */
  REP.solicitar = function ({ opId, userId, parcelas, motivo }) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada.', 'SEM_OPERACAO');
    const neg = autorizar(userId, op.cedenteId, 'Só o cedente da operação pede o acordo.'); if (neg) return neg;
    const el = REP.elegibilidade(op); if (!el.ok) return el;
    if (!motivo || String(motivo).trim().length < 10) return fail('Explique o motivo do pedido (mínimo de 10 caracteres).');
    const n = Number(parcelas || 1);
    if (!Number.isInteger(n) || n < 1 || n > el.limites.parcelasMax) return fail(`O número de parcelas vai de 1 a ${el.limites.parcelasMax}.`);
    let r;
    db.batch(() => {
      r = db.put('repactuacoes', { id: nextId(), opId, cedenteId: op.cedenteId, finId: op.financiadorId, origem: 'cedente', status: 'solicitada', criadaEm: now(), solicitacao: { parcelas: n, motivo: String(motivo).trim(), por: userId, em: now() }, termos: null, historico: [] });
      evento(r, 'solicitada', userId);
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.solicitada', entidade: { kind: 'operacao', id: opId }, classe: 'R2',
        resumo: `${nomeOrg(op.cedenteId)} pediu acordo de pagamento de ${opId} ao financiador (${n} parcela${n > 1 ? 's' : ''}): ${String(motivo).trim()}`, detalhe: { repactuacaoId: r.id } });
      notify.send({ to: { orgId: op.financiadorId }, tipo: 'alerta', classe: 'operacional', titulo: `Pedido de acordo: ${opId}`, corpo: `${nomeOrg(op.cedenteId)} pediu para repactuar a operação vencida (${n} parcela${n > 1 ? 's' : ''}). Responda com uma proposta ou recuse.`, link: '/financiador/operacoes/' + opId });
    });
    return ok({ repactuacao: db.get('repactuacoes', r.id) });
  };

  /** Financiador propõe os termos (de um pedido do cedente ou por iniciativa própria). */
  REP.propor = function ({ opId, userId, n, primeira, descontoPct, obs }) {
    const op = db.get('operacoes', opId); if (!op) return fail('Operação não encontrada.', 'SEM_OPERACAO');
    const neg = autorizar(userId, op.financiadorId, 'Só o financiador da operação propõe o acordo.'); if (neg) return neg;
    const existente = REP.ativa(opId);
    if (existente && existente.status !== 'solicitada') return fail(existente.status === 'vigente' ? 'Já existe um acordo vigente para esta operação.' : 'Já existe uma proposta aguardando o cedente. Cancele-a para enviar outra.', 'ATIVA');
    if (!existente) { const el = REP.elegibilidade(op); if (!el.ok) return el; }
    else {
      const L = REP.limites(op);
      if (!L.habilitada || !op.regresso || !VENCIDAS.includes(op.status)) return fail('A operação não aceita acordo agora.', 'NAO_ELEGIVEL');
      if (REP.base(op).saldo <= EPS) return fail('Não há principal em aberto para repactuar.', 'SEM_SALDO');
    }
    const sim = REP.simular(op, { n, primeira, descontoPct });
    if (!sim.ok) return fail(sim.erros[0], 'TERMOS');
    const L = REP.limites(op);
    // Validade: fim do dia útil do prazo, e nunca depois da véspera da 1ª parcela (o aceite não pode nascer com parcela vencida).
    const validadeAte = Math.min(fimDoDia(cal.addUteis(now(), L.validadePropostaDiasUteis)), cal.startOfDay(sim.primeira) - 1);
    const snapshotParams = { parcelasMax: L.parcelasMax, prazoTotalDiasMax: L.prazoTotalDiasMax, primeiraParcelaDiasMax: L.primeiraParcelaDiasMax, jurosPctAm: L.jurosPctAm, descontoMaxPctEncargos: L.descontoMaxPctEncargos, toleranciaQuebraDiasUteis: L.toleranciaQuebraDiasUteis, liberaRestricao: !!L.liberaRestricao };
    let id;
    db.batch(() => {
      const termos = { tipo: sim.tipo, n: sim.n, base: sim.base, descontoPct: sim.descontoPct, descontoValor: sim.descontoValor, encargosLiq: sim.encargosLiq, valorParcelado: sim.valorParcelado, jurosPctAm: sim.jurosPctAm, parcelas: sim.parcelas, total: sim.total, totalAtual: sim.total, jurosTotal: sim.jurosTotal, primeira: sim.primeira, ultima: sim.ultima, prazoDias: sim.prazoDias, geradoEm: sim.geradoEm };
      const campos = { status: 'proposta', origem: existente ? existente.origem : 'financiador', termos, parametros: snapshotParams, proposta: { por: userId, em: now(), validadeAte, obs: String(obs || '').trim() } };
      if (existente) { db.patch('repactuacoes', existente.id, campos); id = existente.id; }
      else { id = nextId(); db.put('repactuacoes', Object.assign({ id, opId, cedenteId: op.cedenteId, finId: op.financiadorId, criadaEm: now(), historico: [] }, campos)); }
      const r = db.get('repactuacoes', id);
      evento(r, 'proposta', userId);
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.proposta', entidade: { kind: 'operacao', id: opId }, classe: 'R2',
        resumo: `${nomeOrg(op.financiadorId)} propôs acordo para ${opId}: ${sim.tipo === 'prorrogacao' ? 'prorrogação' : sim.n + ' parcelas'}, total ${brl(sim.total)}${sim.descontoValor > 0 ? `, com ${brl(sim.descontoValor)} de desconto sobre multa e mora` : ''}`,
        snapshot: { tela: 'Proposta de acordo', termos: { n: sim.n, principal: sim.base.saldo, encargos: sim.base.encargos, valorParcelado: sim.valorParcelado, total: sim.total, descontoPct: sim.descontoPct, jurosPctAm: sim.jurosPctAm, primeira: sim.primeira, ultima: sim.ultima, validadeAte }, parametros: snapshotParams }, detalhe: { repactuacaoId: r.id } });
      notify.send({ to: { orgId: op.cedenteId }, tipo: 'alerta', classe: 'obrigatoria', titulo: `Proposta de acordo para ${opId}`, corpo: `${nomeOrg(op.financiadorId)} propôs ${sim.tipo === 'prorrogacao' ? 'prorrogar' : 'parcelar em ' + sim.n + ' vezes'} o pagamento: total de ${brl(sim.total)}. Responda até ${fmt.datetime(validadeAte)}.`, link: '/cedente/operacoes/' + opId, exigeAcao: { coll: 'repactuacoes', id: r.id, campo: 'status', enquanto: ['proposta'] } });
    });
    return ok({ repactuacao: db.get('repactuacoes', id) });
  };

  /** Proposta que deixou de valer (saldo mudou, operação regularizada): cai como cancelada pelo sistema. */
  function invalidar(r, motivo) {
    db.patch('repactuacoes', r.id, { status: 'cancelada', encerradaEm: now(), cancelamento: { por: null, motivo } });
    evento(r, 'cancelada', null, { motivo });
    ledger.append({ actor: A.sistema('Motor'), acao: 'repactuacao.cancelada', entidade: { kind: 'operacao', id: r.opId }, classe: 'R1', resumo: `${r.status === 'proposta' ? 'Proposta' : 'Pedido'} de acordo de ${r.opId} cancelado pelo sistema: ${motivo}`, detalhe: { repactuacaoId: r.id } });
    if (r.status === 'proposta') [r.cedenteId, r.finId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'info', classe: 'operacional', titulo: `Proposta de acordo cancelada: ${r.opId}`, corpo: motivo, link: linkOp(o, r) }));
  }

  /** Cedente aceita a proposta. O acordo passa a valer: operação repactuada, régua suspensa, restrição conforme o snapshot. */
  REP.aceitar = function ({ repId, userId }) {
    REP.tick();
    const r = db.get('repactuacoes', repId);
    if (r && r.status === 'expirada') return fail('A proposta expirou. Peça uma nova ao financiador.', 'EXPIRADA');
    if (r && r.status === 'cancelada' && r.cancelamento && !r.cancelamento.por) return fail(r.cancelamento.motivo, 'TERMOS_DESATUALIZADOS');
    if (!r || r.status !== 'proposta') return fail('Esta proposta não está mais disponível.', 'INDISPONIVEL');
    const neg = autorizar(userId, r.cedenteId, 'Só o cedente da operação aceita o acordo.'); if (neg) return neg;
    const op = db.get('operacoes', r.opId);
    if (!op || !VENCIDAS.includes(op.status)) return fail('A operação deixou de estar vencida: o acordo não é mais necessário.', 'NAO_VENCIDA');
    if (baseMudou(r, op)) { db.batch(() => invalidar(r, 'O saldo da operação mudou depois da proposta. O financiador precisa enviar outra.')); return fail('O saldo da operação mudou depois da proposta: ela foi cancelada. Peça uma nova ao financiador.', 'TERMOS_DESATUALIZADOS'); }
    if (cal.startOfDay(r.termos.primeira) <= cal.startOfDay(now())) { db.batch(() => invalidar(r, 'A data da primeira parcela já chegou. O financiador precisa enviar outra.')); return fail('A primeira parcela da proposta já venceu: ela foi cancelada. Peça uma nova ao financiador.', 'TERMOS_DESATUALIZADOS'); }
    const idxSacado = (op.pagamentosSacado || []).length; const saldoTitulo = E.saldoAberto(op);
    db.batch(() => {
      const patchOp = { repactuada: true, repactuacaoId: r.id };
      if (!op.repactuacaoBase) patchOp.repactuacaoBase = { saldo: r.termos.base.saldo, idxSacado, em: now(), repactuacaoId: r.id };
      if (op.recompra && op.recompra.status === 'devida') patchOp.recompra = Object.assign({}, op.recompra, { status: 'repactuada', repactuacaoId: r.id });
      db.patch('operacoes', op.id, patchOp);
      db.patch('repactuacoes', r.id, { status: 'vigente', aceite: { por: userId, em: now(), idxSacado, saldoTitulo } });
      evento(r, 'aceita', userId);
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.aceita', entidade: { kind: 'operacao', id: op.id }, classe: 'R2',
        resumo: `${nomeOrg(op.cedenteId)} aceitou o acordo de ${op.id} com ${nomeOrg(op.financiadorId)}: ${r.termos.n} parcela${r.termos.n > 1 ? 's' : ''}, total ${brl(r.termos.total)}, última em ${fmt.date(r.termos.ultima)}`,
        snapshot: { tela: 'Aceite do acordo', termos: { n: r.termos.n, principal: r.termos.base.saldo, total: r.termos.total, valorParcelado: r.termos.valorParcelado, primeira: r.termos.primeira, ultima: r.termos.ultima }, parametros: r.parametros, avisoExibido: 'O título e o sacado não mudam. Parcela não paga depois da tolerância quebra o acordo e a recompra volta a ser devida.' }, detalhe: { repactuacaoId: r.id } });
      notify.send({ to: { orgId: op.financiadorId }, tipo: 'sucesso', classe: 'operacional', titulo: `Acordo aceito: ${op.id}`, corpo: `${nomeOrg(op.cedenteId)} aceitou. Primeira parcela em ${fmt.date(r.termos.primeira)}: ${brl(r.termos.parcelas[0].valor)}.`, link: '/financiador/operacoes/' + op.id });
      PV.sincronizar();
    });
    return ok();
  };

  REP.recusar = function ({ repId, userId, motivo }) {
    const r = db.get('repactuacoes', repId);
    if (!r || !['proposta', 'solicitada'].includes(r.status)) return fail('Este acordo não está aguardando resposta.', 'INDISPONIVEL');
    const ehCed = r.status === 'proposta';
    const neg = autorizar(userId, ehCed ? r.cedenteId : r.finId, ehCed ? 'Só o cedente recusa a proposta.' : 'Só o financiador responde ao pedido.'); if (neg) return neg;
    if (!motivo || String(motivo).trim().length < 5) return fail('Informe o motivo (mínimo de 5 caracteres).');
    const quem = ehCed ? 'cedente' : 'financiador'; const outro = ehCed ? r.finId : r.cedenteId;
    db.batch(() => {
      db.patch('repactuacoes', r.id, { status: 'recusada', encerradaEm: now(), recusa: { por: userId, quem, motivo: String(motivo).trim() } });
      evento(r, 'recusada', userId, { motivo: String(motivo).trim() });
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.recusada', entidade: { kind: 'operacao', id: r.opId }, classe: 'R2', resumo: `${ehCed ? 'Cedente recusou a proposta' : 'Financiador recusou o pedido'} de acordo de ${r.opId}: ${String(motivo).trim()}`, detalhe: { repactuacaoId: r.id } });
      notify.send({ to: { orgId: outro }, tipo: 'info', classe: 'operacional', titulo: `Acordo recusado: ${r.opId}`, corpo: String(motivo).trim(), link: linkOp(outro, r) });
    });
    return ok();
  };

  /** Financiador retira a proposta enviada; cedente retira o pedido. */
  REP.cancelar = function ({ repId, userId, motivo }) {
    const r = db.get('repactuacoes', repId);
    if (!r || !['proposta', 'solicitada'].includes(r.status)) return fail('Este acordo não está aguardando resposta.', 'INDISPONIVEL');
    const dono = r.status === 'proposta' ? r.finId : r.cedenteId; const outro = dono === r.finId ? r.cedenteId : r.finId;
    const neg = autorizar(userId, dono, r.status === 'proposta' ? 'Só o financiador retira a proposta.' : 'Só o cedente retira o pedido.'); if (neg) return neg;
    db.batch(() => {
      db.patch('repactuacoes', r.id, { status: 'cancelada', encerradaEm: now(), cancelamento: { por: userId, motivo: String(motivo || '').trim() || 'Retirada.' } });
      evento(r, 'cancelada', userId);
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.cancelada', entidade: { kind: 'operacao', id: r.opId }, classe: 'R1', resumo: `${r.status === 'proposta' ? 'Proposta' : 'Pedido'} de acordo de ${r.opId} retirado`, detalhe: { repactuacaoId: r.id } });
      notify.send({ to: { orgId: outro }, tipo: 'info', classe: 'operacional', titulo: `Acordo retirado: ${r.opId}`, corpo: 'A outra parte retirou a ' + (r.status === 'proposta' ? 'proposta.' : 'solicitação.'), link: linkOp(outro, r) });
    });
    return ok();
  };

  /** Acordo cumprido (última parcela paga ou o restante abatido pelo sacado): títulos voltam ao cedente, operação recomprada. */
  function quitar(r, op, actor, userId) {
    const parcelas = db.get('repactuacoes', r.id).termos.parcelas;
    const pago = r2(C.sum(parcelas.filter((p) => p.status === 'paga'), (p) => p.valor));
    db.patch('repactuacoes', r.id, { status: 'quitada', quitadaEm: now(), encerradaEm: now() });
    evento(r, 'quitada', userId || null);
    op.tituloIds.forEach((id) => { const t = db.get('titulos', id); if (t && t.status !== 'liquidado') db.patch('titulos', id, { status: 'recomprado' }); });
    db.patch('operacoes', op.id, { status: 'recomprada', saldoAberto: 0, repactuada: false, regressoAcionado: true, recompra: Object.assign({}, op.recompra || {}, { valor: pago, status: 'paga', pagaEm: now(), viaRepactuacao: r.id }) });
    ledger.append({ actor, acao: 'repactuacao.quitada', entidade: { kind: 'operacao', id: op.id }, classe: 'R3', resumo: `Acordo de ${op.id} quitado: ${brl(pago)} pagos pelo cedente em parcelas${parcelas.some((p) => p.status === 'abatida') ? ', o restante abatido por pagamento do sacado' : ''}; os títulos voltam ao cedente`, detalhe: { repactuacaoId: r.id } });
    notify.send({ to: { orgId: op.cedenteId }, tipo: 'sucesso', classe: 'operacional', titulo: `Acordo quitado: ${op.id}`, corpo: 'Os títulos voltaram para você e a restrição por esta operação acabou.', link: '/cedente/operacoes/' + op.id });
    notify.send({ to: { orgId: op.financiadorId }, tipo: 'sucesso', classe: 'operacional', titulo: `Acordo quitado: ${op.id}`, corpo: 'O cedente cumpriu o acordo; os títulos voltaram a ele.', link: '/financiador/operacoes/' + op.id });
  }

  /** Cedente paga a próxima parcela (simulado, como a recompra). Sem parcela aberta depois dela: acordo quitado. */
  REP.pagarParcela = function ({ repId, userId }) {
    const r0 = db.get('repactuacoes', repId); if (!r0) return fail('Acordo não encontrado.', 'INDISPONIVEL');
    const neg = autorizar(userId, r0.cedenteId, 'Só o cedente paga a parcela.'); if (neg) return neg;
    REP.tick(); // quebra por tolerância, extinção e abatimento do sacado antes de cobrar
    const r = db.get('repactuacoes', repId);
    if (r.status !== 'vigente') return fail(r.status === 'quebrada' ? 'O acordo foi quebrado: agora vale a recompra do saldo restante.' : r.status === 'extinta' ? 'O sacado pagou o título: o acordo foi extinto.' : 'Não há acordo vigente.', 'INDISPONIVEL');
    const op = db.get('operacoes', r.opId); const parc = REP.proximaParcela(r);
    if (!op || !VENCIDAS.includes(op.status)) return fail('A operação já foi regularizada.', 'NAO_VENCIDA');
    if (!parc) return fail('Sem parcela em aberto.', 'SEM_PARCELA');
    let quitado = false;
    db.batch(() => {
      const parcelas = r.termos.parcelas.map((p) => (p.n === parc.n ? Object.assign({}, p, { status: 'paga', pagaEm: now() }) : p));
      db.patch('repactuacoes', r.id, { termos: Object.assign({}, r.termos, { parcelas }) });
      db.put('repasses', { id: C.uid('rp'), opId: op.id, finId: op.financiadorId, valor: parc.valor, criadoEm: now(), previstoPara: cal.addUteis(now(), 1), status: 'agendado', origem: 'repactuacao', repactuacaoId: r.id, parcela: parc.n });
      E.lancarDebito({ cedenteId: op.cedenteId, valor: parc.valor, opId: op.id, natureza: 'parcela_acordo', descricao: `Parcela ${parc.n}/${r.termos.n} do acordo de ${op.id}`, contraparteId: op.financiadorId, parcela: parc.n });
      evento(r, 'parcela_paga', userId, { parcela: parc.n });
      quitado = !parcelas.some((p) => p.status === 'aberta');
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.parcela_paga', entidade: { kind: 'operacao', id: op.id }, classe: 'R3', resumo: `Parcela ${parc.n} de ${r.termos.n} do acordo de ${op.id} paga pelo cedente (${brl(parc.valor)}: principal ${brl(parc.principal != null ? parc.principal : parc.amort)}, juros ${brl(parc.juros)})${quitado ? ': acordo quitado' : ''}`, detalhe: { repactuacaoId: r.id, parcela: parc.n } });
      notify.send({ to: { orgId: op.financiadorId }, tipo: 'sucesso', classe: 'operacional', titulo: `Parcela ${parc.n}/${r.termos.n} recebida: ${op.id}`, corpo: `${brl(parc.valor)}. Repasse previsto em 1 dia útil.`, link: '/financiador/repasses' });
      if (quitado) quitar(r, op, A.user(userId), userId);
    });
    if (quitado) PV.sincronizar(); else REP.sincronizar();
    return ok({ quitado });
  };

  /** Mesa registra a devolução ao cedente do principal pago em duplicidade (sacado pagou depois de o cedente pagar parcelas). */
  REP.registrarReembolso = function ({ repId, userId, observacao }) {
    const r = db.get('repactuacoes', repId); const u = db.get('users', userId);
    if (!r || !r.reembolso || r.reembolso.status !== 'pendente') return fail('Não há reembolso pendente.', 'INDISPONIVEL');
    if (!podeMesa(u, 'ops.conciliar')) return fail(u && u.orgId === 'org-cedy' ? 'Seu papel não registra reembolso: é tarefa da Mesa Conciliadora.' : 'Só a Mesa Cedy registra o reembolso.', 'SEM_PERMISSAO');
    db.batch(() => {
      db.patch('repactuacoes', r.id, { reembolso: Object.assign({}, r.reembolso, { status: 'devolvido', devolvido: r2((r.reembolso.devolvido || 0) + r.reembolso.valor), em: now(), por: userId, observacao: String(observacao || '').trim() || null }) });
      evento(r, 'reembolso', userId, { valor: r.reembolso.valor });
      ledger.append({ actor: A.user(userId), acao: 'repactuacao.reembolso', entidade: { kind: 'operacao', id: r.opId }, classe: 'R3', resumo: `Mesa registrou o reembolso de ${brl(r.reembolso.valor)} de principal ao cedente ${nomeOrg(r.cedenteId)}: o sacado pagou ${r.opId} depois de parcelas do acordo`, detalhe: { repactuacaoId: r.id } });
      [r.cedenteId, r.finId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'info', classe: 'operacional', titulo: `Reembolso do acordo de ${r.opId}`, corpo: o === r.cedenteId ? `Você recebe de volta ${brl(r.reembolso.valor)}, parte do principal pago em duplicidade.` : `${brl(r.reembolso.valor)} de principal foram devolvidos ao cedente: o sacado pagou o título.`, link: linkOp(o, r) }));
    });
    return ok();
  };

  /* --------------------------------- tempo ------------------------------- */
  function quebrar(r, ts) {
    const op = db.get('operacoes', r.opId); if (!op) return;
    const abertas = r.termos.parcelas.filter((p) => p.status === 'aberta'); if (!abertas.length) return;
    const principal = r2(C.sum(abertas, (p) => p.principal != null ? p.principal : p.amort)); const encargos = r2(C.sum(abertas, (p) => p.encargos || 0));
    const juros = r2(C.sum(abertas.filter((p) => p.vence <= ts), (p) => p.juros)); const saldo = r2(principal + encargos); const valor = r2(saldo + juros);
    const prazo = P.get('regresso.prazoRecompraDiasUteis', { op }); const ate = cal.addUteis(ts, prazo);
    db.patch('repactuacoes', r.id, { status: 'quebrada', encerradaEm: ts, quebra: { em: ts, parcela: abertas[0].n, saldo, principal, encargos, juros, valor } });
    // Recompra só do que falta: principal em aberto (o sacado ainda abate) + encargos e juros vencidos do acordo. Nada já pago é cobrado de novo.
    db.patch('operacoes', op.id, { repactuada: false, regressoAcionado: true, recompra: { valor, saldo: principal, encargos: r2(encargos + juros), encargosTotal: r2(encargos + juros), encargosAcordo: encargos, jurosAcordo: juros, dias: PV.diasAtraso(op, ts), prazoDiasUteis: prazo, acionadoEm: ts, ate, status: 'devida', origem: 'quebra_acordo', repactuacaoId: r.id } });
    evento(r, 'quebrada', null, { parcela: abertas[0].n });
    ledger.append({ ts, actor: A.sistema('Relógio'), acao: 'repactuacao.quebrada', entidade: { kind: 'operacao', id: op.id }, classe: 'R3',
      resumo: `Acordo de ${op.id} quebrado: parcela ${abertas[0].n} não paga até ${fmt.date(cal.addUteis(abertas[0].vence, r.parametros.toleranciaQuebraDiasUteis))}. A recompra de ${brl(valor)} (principal ${brl(principal)}, encargos ${brl(encargos)}, juros vencidos ${brl(juros)}) voltou a ser devida até ${fmt.date(ate)} e a restrição ao cedente volta`, detalhe: { repactuacaoId: r.id } });
    notify.send({ to: { orgId: op.cedenteId }, tipo: 'erro', classe: 'obrigatoria', titulo: `Acordo quebrado: ${op.id}`, corpo: `A parcela ${abertas[0].n} não foi paga. A recompra de ${brl(valor)} é devida até ${fmt.date(ate)}.`, link: '/cedente/operacoes/' + op.id, exigeAcao: { coll: 'operacoes', id: op.id, campo: 'status', enquanto: ['vencida'] } });
    notify.send({ to: { orgId: op.financiadorId }, tipo: 'alerta', classe: 'operacional', titulo: `Acordo quebrado: ${op.id}`, corpo: `O cedente deixou de pagar a parcela ${abertas[0].n}. O regresso voltou: recompra de ${brl(valor)} até ${fmt.date(ate)}.`, link: '/financiador/operacoes/' + op.id });
  }

  /** Idempotente. Expira propostas, quebra acordos com parcela vencida além da tolerância e reconcilia com o estado da operação. */
  REP.tick = function () {
    if (C.seeding) return;
    const t = now();
    db.batch(() => {
      REP.sincronizar(); // abatimentos do sacado antes de decidir a quebra
      db.where('repactuacoes', (r) => r.status === 'proposta' && t > r.proposta.validadeAte).forEach((r) => {
        db.patch('repactuacoes', r.id, { status: 'expirada', encerradaEm: t });
        evento(r, 'expirada', null);
        ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'repactuacao.expirada', entidade: { kind: 'operacao', id: r.opId }, classe: 'R1', resumo: `Proposta de acordo de ${r.opId} expirou sem aceite do cedente`, detalhe: { repactuacaoId: r.id } });
        [r.cedenteId, r.finId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'info', classe: 'operacional', titulo: `Proposta de acordo expirada: ${r.opId}`, corpo: 'O prazo para aceitar terminou. O financiador pode enviar outra.', link: linkOp(o, r), ts: t }));
      });
      db.where('repactuacoes', (r) => r.status === 'vigente').forEach((r) => {
        const p = REP.proximaParcela(r); if (!p) return;
        if (t >= cal.addDays(cal.addUteis(p.vence, r.parametros.toleranciaQuebraDiasUteis), 1)) quebrar(r, t);
      });
      REP.sincronizar();
    });
  };

  /** Reparte o principal ainda devido (contas.devedor) nas parcelas não pagas, abatendo das últimas para as primeiras, e recalcula os juros. */
  function reconciliar(r, op) {
    const k = REP.contas(op); if (!k) return;
    const parcelas = normalizar(r.termos).map((p) => Object.assign({}, p));
    const naoPagas = parcelas.filter((p) => p.status !== 'paga'); if (!naoPagas.length) return;
    naoPagas.forEach((p) => { p.principal = p.principal0; });
    let corte = Math.max(0, r2(C.sum(naoPagas, (p) => p.principal0) - k.devedor));
    for (let i = naoPagas.length - 1; i >= 0 && corte > EPS; i--) { const p = naoPagas[i]; const c = r2(Math.min(corte, p.principal)); p.principal = r2(p.principal - c); corte = r2(corte - c); }
    const taxa = r.termos.jurosPctAm / 100;
    let devedor = r2(C.sum(naoPagas, (p) => p.principal + p.encargos));
    naoPagas.forEach((p) => {
      p.amort = r2(p.principal + p.encargos); p.juros = devedor > EPS ? r2(devedor * taxa * p.dias / 30) : 0; p.valor = r2(p.amort + p.juros);
      p.status = p.valor <= EPS ? 'abatida' : 'aberta'; devedor = r2(devedor - p.amort);
    });
    const antes = JSON.stringify(r.termos.parcelas); if (antes === JSON.stringify(parcelas)) return;
    const totalAtual = r2(C.sum(parcelas.filter((p) => p.status !== 'abatida'), (p) => p.valor));
    // Referência para o aviso: o que o sacado já tinha pago até o aceite deste acordo não é "novo" abatimento.
    const noAceite = r2(C.sum((op.pagamentosSacado || []).slice(op.repactuacaoBase.idxSacado, Math.max(op.repactuacaoBase.idxSacado, (r.aceite && r.aceite.idxSacado) || 0)), (p) => p.valor));
    const sacadoAntes = r.abatimento && r.abatimento.sacado != null ? r.abatimento.sacado : noAceite;
    db.patch('repactuacoes', r.id, { termos: Object.assign({}, r.termos, { parcelas, totalAtual }), abatimento: { sacado: k.sacado, devedor: k.devedor, em: now() } });
    if (k.sacado > sacadoAntes + EPS) {
      const v = r2(k.sacado - sacadoAntes);
      evento(r, 'abatimento_sacado', null, { valor: v });
      ledger.append({ actor: A.motor('Repactuação'), acao: 'repactuacao.abatimento', entidade: { kind: 'operacao', id: op.id }, classe: 'R2', resumo: `Pagamento de ${brl(v)} do sacado abateu o principal do acordo de ${op.id}: principal ainda devido no acordo ${brl(k.devedor)}, total a pagar agora ${brl(totalAtual)}`, detalhe: { repactuacaoId: r.id } });
      [r.cedenteId, r.finId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'info', classe: 'operacional', titulo: `Acordo de ${op.id} recalculado`, corpo: `O sacado pagou ${brl(v)}. As parcelas restantes foram reduzidas; total a pagar agora ${brl(totalAtual)}.`, link: linkOp(o, r) }));
    }
  }

  /** Reembolso ao cedente: principal recebido acima da base (REP.contas.excesso) menos o já devolvido. Fica no acordo efetivado mais recente. */
  function apurarReembolso(op) {
    const k = REP.contas(op); if (!k) return;
    const acordos = REP.de(op.id).filter((r) => EFETIVADOS.includes(r.status)); const alvo = acordos[0]; if (!alvo) return;
    const devolvido = r2(C.sum(acordos, (r) => (r.reembolso && r.reembolso.devolvido) || 0));
    const pendente = r2(k.excesso - devolvido); const atual = alvo.reembolso;
    if (pendente <= EPS) return;
    if (atual && atual.status === 'pendente' && Math.abs(atual.valor - pendente) <= EPS) return;
    db.patch('repactuacoes', alvo.id, { reembolso: Object.assign({}, atual || {}, { valor: pendente, totalDevido: k.excesso, devolvido: (atual && atual.devolvido) || 0, status: 'pendente', geradoEm: (atual && atual.geradoEm) || now(), atualizadoEm: now() }) });
    ledger.append({ actor: A.motor('Repactuação'), acao: 'repactuacao.reembolso_pendente', entidade: { kind: 'operacao', id: op.id }, classe: 'R2', resumo: `Reembolso de ${brl(pendente)} de principal ao cedente pendente na Mesa: cedente pagou ${brl(k.cedente)} e o sacado ${brl(k.sacado)} sobre a base de ${brl(k.base)}. Encargos e juros pagos ficam com o financiador`, detalhe: { repactuacaoId: alvo.id } });
    notify.send({ to: { role: 'ops' }, tipo: 'alerta', classe: 'operacional', titulo: `Reembolso pendente: ${op.id}`, corpo: `${brl(pendente)} de principal a devolver ao cedente (pago em duplicidade com o sacado).`, link: '/ops/cobranca?tab=acordos' });
    notify.send({ to: { orgId: alvo.cedenteId }, tipo: 'info', classe: 'operacional', titulo: `Reembolso a receber: ${op.id}`, corpo: `O sacado pagou depois das suas parcelas. A Mesa vai registrar a devolução de ${brl(pendente)} de principal.`, link: '/cedente/operacoes/' + op.id });
  }

  /** Reconcilia com o estado da operação: pedidos e propostas sem base caem; vigente se extingue ou é abatido pelo sacado; reembolso apurado. */
  let sincronizando = false;
  REP.sincronizar = function () {
    if (sincronizando) return;
    sincronizando = true;
    try {
      const t = now(); const quitar0 = [];
      db.batch(() => {
        db.where('repactuacoes', (r) => ATIVOS.includes(r.status)).forEach((r0) => {
          const r = db.get('repactuacoes', r0.id); if (!ATIVOS.includes(r.status)) return;
          const op = db.get('operacoes', r.opId); const vencida = op && VENCIDAS.includes(op.status);
          if (r.status === 'proposta' && vencida && baseMudou(r, op)) { invalidar(r, 'O saldo da operação mudou depois da proposta. O financiador precisa enviar outra.'); return; }
          if (vencida) { if (r.status === 'vigente') { reconciliar(r, op); const x = db.get('repactuacoes', r.id); if (!x.termos.parcelas.some((p) => p.status === 'aberta')) quitar0.push(x.id); } return; }
          if (r.status === 'vigente') {
            if (op && op.status === 'recomprada') return;
            db.patch('repactuacoes', r.id, { status: 'extinta', encerradaEm: t });
            db.patch('operacoes', r.opId, { repactuada: false });
            evento(r, 'extinta', null);
            ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'repactuacao.extinta', entidade: { kind: 'operacao', id: r.opId }, classe: 'R2', resumo: `Acordo de ${r.opId} extinto: o sacado pagou o título; as parcelas que faltavam deixam de ser devidas`, detalhe: { repactuacaoId: r.id } });
            [r.cedenteId, r.finId].forEach((o) => notify.send({ to: { orgId: o }, tipo: 'info', classe: 'operacional', titulo: `Acordo extinto: ${r.opId}`, corpo: 'O sacado pagou o título. As parcelas que faltavam deixam de ser devidas.', link: linkOp(o, r), ts: t }));
          } else invalidar(r, 'Operação regularizada.');
        });
        quitar0.forEach((id) => { const r = db.get('repactuacoes', id); const op = db.get('operacoes', r.opId); if (r.status === 'vigente' && op) quitar(r, op, A.motor('Repactuação'), null); });
        [...new Set(db.where('repactuacoes', (r) => EFETIVADOS.includes(r.status)).map((r) => r.opId))].forEach((opId) => { const op = db.get('operacoes', opId); if (op) apurarReembolso(op); });
      });
      if (quitar0.length) PV.sincronizar();
    } finally { sincronizando = false; }
  };

  /* ------------------------ integração com o pós-vencimento -------------- */
  const sinc0 = PV.sincronizar;
  PV.sincronizar = function () { sinc0.apply(PV, arguments); try { REP.sincronizar(); } catch (e) { console.error('rep.sincronizar', e); } };
  const tick0 = PV.tick;
  PV.tick = function () { tick0.apply(PV, arguments); try { REP.tick(); } catch (e) { console.error('rep.tick', e); } };

  const proximo0 = PV.proximo;
  PV.proximo = function (op) {
    const r = REP.ativa(op.id);
    if (r && r.status === 'solicitada') return { quem: 'financiador', texto: `Financiador: responder ao pedido de acordo do cedente (${r.solicitacao.parcelas} parcela${r.solicitacao.parcelas > 1 ? 's' : ''})`, ate: null };
    if (r && r.status === 'proposta') return { quem: 'cedente', texto: `Cedente: responder à proposta de acordo até ${fmt.datetime(r.proposta.validadeAte)}`, ate: r.proposta.validadeAte };
    if (r && r.status === 'vigente') { const p = REP.proximaParcela(r); return p ? { quem: 'cedente', texto: `Cedente: pagar a parcela ${p.n} de ${r.termos.n} do acordo (${brl(p.valor)}) até ${fmt.date(p.vence)}`, ate: p.vence } : null; }
    return proximo0.call(PV, op);
  };

  const linha0 = PV.linhaDoTempo;
  PV.linhaDoTempo = function (op, perspectiva) {
    const res = linha0.call(PV, op, perspectiva); const t = now();
    REP.de(op.id).forEach((r) => {
      const add = (ts, icon, tone, title, text, futuro) => res.itens.push({ ts, icon, tone, title, text: text || null, futuro: !!futuro, actor: null });
      if (r.solicitacao) add(r.solicitacao.em, 'message-square', 'amber', 'Cedente pediu um acordo', `${r.solicitacao.parcelas} parcela(s) desejada(s)${perspectiva === 'mesa' ? ': ' + r.solicitacao.motivo : ''}`);
      if (r.proposta) add(r.proposta.em, 'file-signature', 'blue', r.termos.tipo === 'prorrogacao' ? 'Financiador propôs prorrogação' : `Financiador propôs parcelamento em ${r.termos.n} vezes`, `Total ${brl(r.termos.total)}`);
      if (r.aceite) add(r.aceite.em, 'handshake', 'green', 'Cedente aceitou o acordo', `Primeira parcela em ${fmt.date(r.termos.primeira)}`);
      (r.historico || []).filter((h) => h.acao === 'abatimento_sacado').forEach((h) => add(h.ts, 'circle-dollar-sign', 'blue', 'Pagamento do sacado abateu o acordo', brl(h.valor)));
      if (r.termos) r.termos.parcelas.forEach((p) => {
        if (p.status === 'paga') add(p.pagaEm, 'circle-check', 'green', `Parcela ${p.n} de ${r.termos.n} paga`, brl(p.valor));
        else if (r.status === 'vigente' && p.status === 'aberta') add(p.vence, 'calendar-days', p.vence < t ? 'red' : 'neutral', `Parcela ${p.n} de ${r.termos.n}: ${brl(p.valor)}`, p.vence < t ? 'Em atraso' : 'Prevista', p.vence >= t);
      });
      if (r.status === 'quitada' && r.quitadaEm) add(r.quitadaEm, 'circle-check', 'green', 'Acordo quitado: os títulos voltaram ao cedente');
      ['recusada', 'expirada', 'cancelada', 'quebrada', 'extinta'].forEach((s) => { if (r.status === s && r.encerradaEm) add(r.encerradaEm, s === 'quebrada' ? 'triangle-alert' : 'x', s === 'quebrada' ? 'red' : 'neutral', { recusada: 'Acordo recusado', expirada: 'Proposta expirada', cancelada: 'Acordo retirado', quebrada: 'Acordo quebrado: a recompra voltou', extinta: 'Acordo extinto: o sacado pagou' }[s]); });
    });
    res.itens.sort((x, y) => x.ts - y.ts);
    return res;
  };

  /** Com acordo vigente o regresso fica suspenso: acionar seria cobrar duas vezes o mesmo saldo. */
  const regresso0 = E.acionarRegresso;
  E.acionarRegresso = function (opId) {
    const op = db.get('operacoes', opId);
    if (op && op.repactuada) return fail('Há acordo de repactuação vigente: o regresso fica suspenso até a quitação ou a quebra do acordo.', 'ACORDO_VIGENTE');
    return regresso0.apply(E, arguments);
  };

  E.protegerLeitura(REP, ['solicitar', 'propor', 'aceitar', 'recusar', 'cancelar', 'pagarParcela', 'registrarReembolso']);
})();
