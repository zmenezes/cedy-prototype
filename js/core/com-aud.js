/* =========================================================================
   Cedy: agente de auditoria e determinismo (9º agente), E.ia.aud.
   Princípio "determinístico primeiro" (D10): toda verificação, análise, filtro
   e regra que puder ser determinística é determinística; LLM só onde a
   capacidade exige linguagem natural ou visão, e com justificativa registrada.
   O agente nunca liga regra nem desliga agente: mede, classifica e propõe.
   - mede por consulta (usoIA, métricas dos agentes, migrações): sem LLM
   - classifica cada capacidade em Regra, Híbrida ou Precisa de LLM (por perfil)
   - sombra: a regra roda ao lado do LLM e mede concordância
   - cascata: aprovada a regra, ela resolve o que cobre e o LLM trata o resíduo
   - critério por classe de risco (valores de referência [INFERÊNCIA], editáveis)
   - R2 e R3: toda divergência é revisada por pessoa antes da aprovação
   - R3 (dinheiro, taxa, cessão, conta): dois Superadmins e vigência no próximo dia útil
   - cadência: 1 pedido aberto por capacidade, no máximo 3 pedidos novos por semana;
     pedido recusado só volta com dado novo (amostra 20% maior)
   - vigilância: regra em produção com concordância abaixo do critério ou resíduo
     acima do limite gera proposta de devolver ao LLM
   - reversão registrada na trilha, por um Superadmin
   Segurança e retenção/residência de dados ficam fora do alcance (como no D9).
   ========================================================================= */
(function () {
  const C = window.Cedy; const E = C.engine; const { db, ledger, notify } = C.store;
  const A = E.actors; const fmt = C.fmt; const now = () => C.clock.now(); const cal = C.cal;
  const DAY = 86400000;
  const AUD = (E.ia.aud = {}); AUD.AGENTE = 'ag-auditoria';
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const arred = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
  const num = (v, d = 1) => String(arred(v, d)).replace('.', ',');
  const brl = (v) => fmt.brl(v, { round: true });

  AUD.NATUREZAS = { regra: 'Regra', hibrida: 'Híbrida', llm: 'Precisa de LLM' };
  AUD.MODOS = { llm: 'Só LLM', sombra: 'Regra em sombra', cascata: 'Regra primeiro' };
  AUD.PROTEGIDAS = [
    { id: 'seguranca', rotulo: 'Segurança', itens: 'tentativas de login, duração da sessão, senha mínima, 2FA e lista de IP' },
    { id: 'retencao', rotulo: 'Retenção e residência de dados', itens: 'prazos de retenção e residência dos dados no Brasil' },
  ];
  /** valores de referência [INFERÊNCIA]: recalibrar com dados do piloto (P36) */
  const DEF = { maxPedidosSemana: 3, residuoMaxPct: 30, ultimoCicloEm: 0,
    criterios: { R0: { n: 100, pct: 95 }, R1: { n: 100, pct: 95 }, R2: { n: 200, pct: 98 }, R3: { n: 500, pct: 99.5 } } };
  AUD.cfg = () => { const c = db.cfg().auditoria || {}; return Object.assign({}, DEF, c, { criterios: Object.assign({}, DEF.criterios, c.criterios || {}) }); };
  const salvarCfg = (patch) => db.setCfg({ auditoria: Object.assign({}, db.cfg().auditoria || {}, patch) });
  AUD.criterio = (classe) => AUD.cfg().criterios[classe] || DEF.criterios.R2;
  AUD.exigeRevisao = (classe) => classe === 'R2' || classe === 'R3';

  /* ------------------------------ classificação determinística ------------------------------ */
  /** perfil: {estruturada, linguagemNatural, visao, variacaoSaida}. Sem LLM: só lê o perfil. */
  AUD.classificar = function (cap) {
    const p = cap.perfil || {}; const ev = [];
    if (p.variacaoSaida !== undefined) ev.push(`A saída foi a mesma em ${num((1 - p.variacaoSaida) * 100, 0)}% das execuções`);
    if (p.visao) return { natureza: 'llm', evidencia: ['Lê imagem ou PDF escaneado: exige visão', ...ev] };
    if (p.linguagemNatural && !p.estruturada) return { natureza: 'llm', evidencia: ['Entrada e saída em texto livre: exige linguagem natural', ...ev] };
    if (p.linguagemNatural) return { natureza: 'hibrida', evidencia: ['Entrada estruturada com uma parte em texto livre: regra primeiro, LLM no resíduo', ...ev] };
    return { natureza: 'regra', evidencia: ['Entrada estruturada e saída previsível: uma regra resolve', ...ev] };
  };

  /* ------------------------------ medição (consulta, sem LLM) ------------------------------ */
  const custo30d = (cap) => C.round2(C.sum(db.where('usoIA', (u) => u.agenteId === cap.agenteId && u.dia >= now() - 30 * DAY), (u) => u.custoBRL) * (cap.fracaoCusto || 0));
  const exec30d = (cap) => { const a = db.get('agentes', cap.agenteId); return Math.round(((a && a.metricas && a.metricas.execucoes30d) || 0) * (cap.fracaoCusto || 0)); };
  const migsDe = (capId) => db.where('migracoes', (m) => m.capId === capId).sort((a, b) => b.criadaEm - a.criadaEm);
  const VIVAS = ['sombra', 'pedido', 'agendada', 'ativa', 'rejeitada'];
  AUD.migVigente = (capId) => migsDe(capId).find((m) => VIVAS.includes(m.status)) || null;
  AUD.migDe = (capId) => AUD.migVigente(capId) || migsDe(capId)[0] || null;
  const pctConc = (m) => (m.n ? (m.concordantes / m.n) * 100 : 0);
  AUD.pctConc = pctConc;
  const pedidosNaSemana = () => db.where('aprovacoes', (a) => a.tipo.indexOf('migracao_regra') === 0 && a.solicitanteId === AUD.AGENTE && a.solicitadoEm >= now() - 7 * DAY).length;

  /** estado de cada capacidade: precisa_llm, nativa, candidata, sombra_coletando, sombra_abaixo, recomendar_regra,
      recomendar_devolucao, em_pedido, ativa_ok, recusado_sem_dado_novo, suspensa, aguarda_cadencia */
  AUD.analisar = function () {
    const cfg = AUD.cfg(); let usados = pedidosNaSemana();
    return db.all('capacidades').sort((a, b) => a.nome.localeCompare(b.nome)).map((cap) => {
      const cls = AUD.classificar(cap); const crit = AUD.criterio(cap.classe); const mig = AUD.migVigente(cap.id) || null;
      const ult = mig ? null : migsDe(cap.id)[0] || null;
      const cobertura = mig ? mig.cobertura : (cap.sim && cap.sim.cobertura) || 0;
      const custo = custo30d(cap);
      const base = { cap, id: cap.id, natureza: cls.natureza, evidenciaClasse: cls.evidencia, modo: cap.modo, mig, criterio: crit, pct: mig ? pctConc(mig) : 0, custo30d: custo, exec30d: exec30d(cap),
        cobertura, economia: cls.natureza === 'llm' ? 0 : C.round2(custo * cobertura) };
      const com = (estado) => Object.assign(base, { estado });
      if (cls.natureza === 'llm') return com('precisa_llm');
      if (!mig) return com(ult ? 'suspensa' : cap.modo === 'cascata' ? 'nativa' : 'candidata');
      if (mig.status === 'sombra' || mig.status === 'rejeitada') {
        const amostra = mig.n >= crit.n; const ok = pctConc(mig) >= crit.pct;
        if (mig.status === 'rejeitada' && !(mig.n >= (mig.nRecusa || 0) * 1.2 && amostra && ok)) return com('recusado_sem_dado_novo');
        if (!amostra) return com('sombra_coletando');
        if (!ok) return com('sombra_abaixo');
        if (usados >= cfg.maxPedidosSemana) return com('aguarda_cadencia');
        usados++; return com('recomendar_regra');
      }
      if (mig.status === 'pedido' || mig.status === 'agendada') return com('em_pedido');
      /* ativa: vigilância (função 3) */
      const d = mig.devolucao;
      if (d && d.status === 'pedido') return com('em_pedido');
      const degradada = (mig.concordanciaAtiva !== undefined && mig.concordanciaAtiva < crit.pct) || (mig.residuoPct !== undefined && mig.residuoPct > cfg.residuoMaxPct);
      if (!degradada) return com('ativa_ok');
      if (d && d.status === 'rejeitada' && (mig.casosAtiva || 0) < (d.nRecusa || 0) * 1.2) return com('recusado_sem_dado_novo');
      if (usados >= cfg.maxPedidosSemana) return com('aguarda_cadencia');
      usados++; return com('recomendar_devolucao');
    });
  };

  /** painel: custo, potencial, economia e cobertura por regra */
  AUD.resumo = function () {
    const ana = AUD.analisar();
    const custoTotal = C.round2(C.sum(db.where('usoIA', (u) => u.dia >= now() - 30 * DAY), (u) => u.custoBRL));
    const emRegra = ana.filter((a) => a.modo === 'cascata' && a.estado !== 'nativa');
    const potencial = C.round2(C.sum(ana.filter((a) => a.natureza !== 'llm' && a.modo !== 'cascata'), (a) => a.economia));
    const realizada = C.round2(C.sum(emRegra, (a) => a.economia));
    const execTotal = C.sum(ana.filter((a) => a.cap.fracaoCusto > 0), (a) => a.exec30d);
    const execRegra = C.sum(emRegra, (a) => a.exec30d * a.cobertura);
    return { custoTotal, potencial, realizada, pctExecRegra: execTotal ? (execRegra / execTotal) * 100 : 0,
      precisaLLM: ana.filter((a) => a.natureza === 'llm').length, total: ana.length };
  };

  /* ------------------------------ sombra ------------------------------ */
  function divergenciasAte(m, cap, divs, quer) {
    const pool = (cap.sim && cap.sim.divergencias && cap.sim.divergencias.length) ? cap.sim.divergencias
      : [{ entrada: 'Caso do histórico', llm: 'Resposta do LLM', regra: 'Resposta da regra', explicacao: 'Divergência registrada para revisão por pessoa.' }];
    const out = divs.slice();
    while (out.length < quer) { const b = pool[out.length % pool.length]; out.push(Object.assign({ id: `DV-${m.id}-${out.length + 1}`, revisada: null }, b)); }
    return out;
  }
  /** Inicia a regra em sombra: não muda comportamento nenhum (só observa). O rascunho vem dos casos do histórico. */
  AUD.iniciarSombra = function (capId, userId) {
    const cap = db.get('capacidades', capId); if (!cap) return fail('Capacidade não encontrada.');
    if (AUD.classificar(cap).natureza === 'llm') return fail('Esta capacidade precisa de LLM: não há regra a testar.');
    if (AUD.migVigente(capId)) return fail('Já existe uma migração em andamento para esta capacidade.');
    const sim = cap.sim || {}; const id = 'MG-' + String(db.all('migracoes').length + 1).padStart(4, '0');
    const n = sim.historicoCasos || 40; const concordantes = Math.round(n * (sim.concordanciaAlvo || 97) / 100);
    const rg = cap.rascunhoRegra || { tipo: 'politica', dono: 'A definir', resumo: 'Rascunho gerado a partir dos casos do histórico.', condicoes: [] };
    const m = { id, capId, direcao: 'para_regra', status: 'sombra', regra: Object.assign({ id: 'RG-' + capId.replace(/^cap-/, '').toUpperCase(), versao: 1 }, rg),
      n, concordantes, divergencias: [], cobertura: sim.cobertura || 0.7, concordanciaAlvo: sim.concordanciaAlvo || 97, taxaDia: sim.taxaDia || 6, criadaEm: now(), ultimaAtualizacaoEm: now(), historicoCasos: n };
    m.divergencias = divergenciasAte(m, cap, [], n - concordantes);
    db.put('migracoes', m); db.patch('capacidades', capId, { modo: 'sombra', modoDesde: now() });
    ledger.append({ actor: userId && db.get('users', userId) ? A.user(userId) : A.agente(AUD.AGENTE), acao: 'auditoria.sombra_iniciada', entidade: { kind: 'capacidade', id: capId }, resumo: `Regra em sombra: ${cap.nome} (${n} casos do histórico, ${num(pctConc(m))}% de concordância)`, classe: 'R0', detalhe: { regra: m.regra.id, casosHistorico: n } });
    return { ok: true, mig: db.get('migracoes', id) };
  };

  function crescer(m, cap, dias) {
    const add = Math.round((m.taxaDia || 0) * dias); if (add <= 0) return null;
    if (m.status === 'ativa') return { casosAtiva: (m.casosAtiva || 0) + add };
    const n = m.n + add; const concordantes = Math.round((n * m.concordanciaAlvo) / 100);
    return { n, concordantes, divergencias: divergenciasAte(m, cap, m.divergencias, n - concordantes) };
  }
  function ativar(m, userId) {
    const cap = db.get('capacidades', m.capId); const sim = cap.sim || {};
    db.patch('capacidades', cap.id, { modo: 'cascata', modoDesde: now() });
    db.patch('migracoes', m.id, { status: 'ativa', ativadaEm: now(), casosAtiva: 0, ultimaAtualizacaoEm: now(), concordanciaAtiva: sim.concordanciaAtiva !== undefined ? sim.concordanciaAtiva : m.concordanciaAlvo,
      residuoPct: sim.residuoAtivo !== undefined ? sim.residuoAtivo : arred((1 - m.cobertura) * 100, 1) });
    ledger.append({ actor: userId && db.get('users', userId) ? A.user(userId) : A.sistema('Vigência'), acao: 'auditoria.regra_ativa', entidade: { kind: 'capacidade', id: cap.id }, resumo: `${cap.nome}: regra ${m.regra.id} v${m.regra.versao} em vigor (regra primeiro, LLM no resíduo)`, classe: cap.classe === 'R3' ? 'R3' : 'R2', detalhe: { migracao: m.id } });
  }
  /** relógio: faz a sombra e a produção crescerem, aplica vigências e libera pedidos expirados */
  AUD.avancar = function () {
    const t = now();
    db.where('migracoes', (m) => ['sombra', 'rejeitada', 'ativa'].includes(m.status)).forEach((m) => {
      const base = m.ultimaAtualizacaoEm || m.criadaEm; const dias = Math.floor((t - base) / DAY); if (dias < 1) return;
      const cap = db.get('capacidades', m.capId); if (!cap) return;
      db.patch('migracoes', m.id, Object.assign({ ultimaAtualizacaoEm: base + dias * DAY }, crescer(m, cap, dias) || {}));
    });
    db.where('migracoes', (m) => m.status === 'agendada' && m.vigenteEm <= t).forEach((m) => ativar(m, null));
    db.where('migracoes', (m) => m.status === 'pedido' && (db.get('aprovacoes', m.aprovacaoId) || {}).status === 'expirada').forEach((m) => db.patch('migracoes', m.id, { status: 'sombra', aprovacaoId: null }));
    db.where('migracoes', (m) => m.status === 'ativa' && m.devolucao && m.devolucao.status === 'pedido' && (db.get('aprovacoes', m.devolucao.aprovacaoId) || {}).status === 'expirada').forEach((m) => db.patch('migracoes', m.id, { devolucao: null }));
  };

  /* ------------------------------ pedido ------------------------------ */
  function abrirPedido(a) {
    const cap = a.cap; const m = a.mig; const devolver = a.estado === 'recomendar_devolucao'; const crit = a.criterio; const cfg = AUD.cfg();
    const r3 = !devolver && cap.classe === 'R3';
    const evidencia = devolver
      ? [m.concordanciaAtiva < crit.pct ? `Concordância em produção de ${num(m.concordanciaAtiva)}%, abaixo do critério de ${num(crit.pct)}%` : `Resíduo de ${num(m.residuoPct)}%, acima do limite de ${cfg.residuoMaxPct}%`, `${m.casosAtiva || 0} casos medidos desde ${fmt.date(m.ativadaEm)}`]
      : [`${m.n} casos em sombra com ${num(pctConc(m))}% de concordância (critério: ${crit.n} casos e ${num(crit.pct)}%)`, `${m.divergencias.length} divergência(s) listada(s) para revisão`, `Cobertura estimada: ${num(m.cobertura * 100, 0)}% das execuções; o resto segue no LLM`];
    const efeito = devolver ? 'O LLM volta a tratar tudo; a regra sai de vigor e fica registrada com a versão.' : `A regra passa a resolver ${num(m.cobertura * 100, 0)}% das execuções; economia estimada de ${brl(a.economia)} por mês [INFERÊNCIA].`;
    const motivo = `Evidência: ${evidencia.join('; ')}. Efeito esperado: ${efeito}`;
    const r = E.solicitarAprovacao({ tipo: r3 ? 'migracao_regra_r3' : 'migracao_regra',
      titulo: devolver ? `Devolver ao LLM: ${cap.nome}` : `Ligar regra em cascata: ${cap.nome}`,
      resumo: `Recomendação do agente de auditoria e determinismo. ${evidencia[0]}.`,
      payload: { migId: m.id, capId: cap.id, direcao: devolver ? 'para_llm' : 'para_regra', classe: cap.classe, regraId: m.regra.id, regraVersao: m.regra.versao, evidencia, efeito, amostra: m.n, concordancia: arred(devolver ? m.concordanciaAtiva : pctConc(m), 2), cobertura: m.cobertura, economiaMes: a.economia,
        divergencias: devolver ? [] : m.divergencias.map((d) => d.id), criterio: crit },
      antes: { 'Modo de execução': devolver ? 'Regra primeiro (LLM no resíduo)' : 'Só LLM' }, depois: { 'Modo de execução': devolver ? 'Só LLM' : 'Regra primeiro (LLM no resíduo)' },
      userId: AUD.AGENTE, motivo });
    if (!r.ok) return r;
    if (devolver) db.patch('migracoes', m.id, { devolucao: { status: 'pedido', aprovacaoId: r.aprovacao.id, pedidoEm: now() } });
    else db.patch('migracoes', m.id, { status: 'pedido', aprovacaoId: r.aprovacao.id, pedidoEm: now() });
    return { ok: true, aprovacao: r.aprovacao, mig: db.get('migracoes', m.id) };
  }
  AUD._abrirPedido = abrirPedido;

  /** ciclo semanal (simulado no relógio): inicia sombra dos candidatos (R0, sem efeito) e abre os pedidos elegíveis dentro do limite */
  AUD.executarCiclo = function () {
    const ana = AUD.analisar(); const iniciadas = []; const pedidos = []; const bloqueados = [];
    ana.forEach((a) => { if (a.estado === 'candidata') { const r = AUD.iniciarSombra(a.cap.id); if (r.ok) iniciadas.push(a.cap); } });
    ana.forEach((a) => { if (a.estado === 'recomendar_regra' || a.estado === 'recomendar_devolucao') { const r = abrirPedido(a); if (r.ok) pedidos.push({ cap: a.cap, devolucao: a.estado === 'recomendar_devolucao' }); } else if (a.estado === 'aguarda_cadencia') bloqueados.push(a); });
    salvarCfg({ ultimoCicloEm: now() });
    const resumo = `Ciclo semanal de auditoria: ${iniciadas.length} regra(s) em sombra iniciada(s), ${pedidos.length} pedido(s) aberto(s)${bloqueados.length ? `, ${bloqueados.length} aguardando o limite semanal` : ''}.`;
    ledger.append({ actor: A.agente(AUD.AGENTE), acao: 'auditoria.ciclo', entidade: { kind: 'agente', id: AUD.AGENTE }, resumo, classe: 'R1', detalhe: { sombras: iniciadas.map((c) => c.id), pedidos: pedidos.map((p) => p.cap.id), bloqueados: bloqueados.map((b) => b.id) } });
    db.where('users', (u) => u.perfil === 'superadmin' || (u.orgId === 'org-cedy' && u.perfil === 'admin')).forEach((u) => notify.send({ to: { userId: u.id }, tipo: 'info', titulo: 'Relatório semanal de auditoria e determinismo', corpo: resumo, link: '/super/determinismo' }));
    return { ok: true, iniciadas, pedidos, bloqueados };
  };

  /* ------------------------------ decisão: revisão, aplicação, reversão ------------------------------ */
  const ehSuper = (u) => !!u && u.perfil === 'superadmin';
  const ehLider = (u) => !!u && (u.perfil === 'superadmin' || (u.orgId === 'org-cedy' && u.perfil === 'admin'));
  const PARECERES = { regra_certa: 'A regra está certa', llm_certo: 'O LLM estava certo (ajustar a regra)', ambiguo: 'Caso ambíguo' };
  AUD.PARECERES = PARECERES;
  /** revisão por pessoa de uma divergência (R2 e R3 exigem todas revisadas antes da aprovação) */
  AUD.revisarDivergencia = function (migId, divId, userId, parecer) {
    const m = db.get('migracoes', migId); const u = db.get('users', userId); if (!m) return fail('Migração não encontrada.');
    if (!ehLider(u)) return fail('Só o líder da Mesa ou o Superadmin revisa divergências.', 'SEM_PERMISSAO');
    if (!PARECERES[parecer]) return fail('Escolha o parecer da revisão.');
    const i = m.divergencias.findIndex((d) => d.id === divId); if (i < 0) return fail('Divergência não encontrada.');
    const divs = m.divergencias.map((d, j) => (j === i ? Object.assign({}, d, { revisada: { userId, ts: now(), parecer } }) : d));
    db.patch('migracoes', migId, { divergencias: divs });
    ledger.append({ actor: A.user(userId), acao: 'auditoria.divergencia_revisada', entidade: { kind: 'capacidade', id: m.capId }, resumo: `Divergência ${divId} revisada: ${PARECERES[parecer]}`, classe: 'R1', detalhe: { migracao: migId } });
    return { ok: true };
  };
  /** portão da aprovação: R2 e R3 só com todas as divergências revisadas */
  AUD.preDecisao = function (a) {
    const p = a.payload || {}; if (p.direcao !== 'para_regra' || !AUD.exigeRevisao(p.classe)) return { ok: true };
    const m = db.get('migracoes', p.migId); if (!m) return fail('Migração não encontrada.');
    const pend = m.divergencias.filter((d) => !d.revisada);
    return pend.length ? fail(`Revise ${pend.length === 1 ? 'a divergência pendente' : 'as ' + pend.length + ' divergências pendentes'} antes de aprovar: em R2 e R3 toda divergência passa por uma pessoa.`, 'DIVERGENCIA_PENDENTE') : { ok: true };
  };
  /** efeito de uma aprovação (aplicador do motor) */
  AUD.aplicar = function (pl, ctx) {
    const m = db.get('migracoes', pl.migId); const cap = m && db.get('capacidades', m.capId); if (!m || !cap) return fail('Migração ou capacidade não encontrada.');
    const userId = ctx && ctx.userId; const ator = userId && db.get('users', userId) ? A.user(userId) : A.agente(AUD.AGENTE);
    if (pl.direcao === 'para_llm') {
      db.patch('capacidades', cap.id, { modo: 'llm', modoDesde: now() });
      db.patch('migracoes', m.id, { status: 'encerrada', encerradaEm: now(), devolucao: Object.assign({}, m.devolucao, { status: 'aprovada', decididaEm: now() }) });
      ledger.append({ actor: ator, acao: 'auditoria.devolvida_ao_llm', entidade: { kind: 'capacidade', id: cap.id }, resumo: `${cap.nome}: a regra ${m.regra.id} saiu de vigor; o LLM volta a tratar tudo`, classe: 'R2', detalhe: { migracao: m.id } });
      return;
    }
    if (pl.classe === 'R3') {
      const vig = cal.nextUtil(now(), 8, 0);
      db.patch('migracoes', m.id, { status: 'agendada', vigenteEm: vig });
      ledger.append({ actor: ator, acao: 'auditoria.regra_agendada', entidade: { kind: 'capacidade', id: cap.id }, resumo: `${cap.nome}: regra ${m.regra.id} agendada para ${fmt.date(vig)} (R3, dois Superadmins)`, classe: 'R3', detalhe: { migracao: m.id, vigenteEm: vig } });
      notify.send({ to: { role: 'ops' }, tipo: 'info', titulo: `Mudança em ${cap.nome} a partir de ${fmt.date(vig)}`, corpo: 'A regra passa a resolver primeiro; o LLM trata o resíduo. Reversão disponível ao Superadmin.', link: '/super/determinismo' });
      return;
    }
    ativar(m, userId);
  };
  /** a decisão alimenta a avaliação do agente (aceitas sobre decididas) */
  AUD.aposDecisao = function (a, decisao, motivo) {
    const p = a.payload || {}; const m = db.get('migracoes', p.migId);
    if (m && decisao === 'rejeitar') {
      if (p.direcao === 'para_llm') db.patch('migracoes', m.id, { devolucao: { status: 'rejeitada', nRecusa: m.casosAtiva || 0, recusadaEm: now(), motivoRecusa: motivo || null } });
      else db.patch('migracoes', m.id, { status: 'rejeitada', nRecusa: m.n, recusadaEm: now(), motivoRecusa: motivo || null, aprovacaoId: a.id });
    }
    const dec = db.where('aprovacoes', (x) => x.tipo.indexOf('migracao_regra') === 0 && x.solicitanteId === AUD.AGENTE && ['aprovada', 'rejeitada'].includes(x.status) && x.id !== a.id);
    const todas = dec.concat([Object.assign({}, a, { status: decisao === 'aprovar' ? 'aprovada' : 'rejeitada' })]); const aceitas = todas.filter((x) => x.status === 'aprovada').length;
    if (db.get('agentes', AUD.AGENTE)) db.patch('agentes', AUD.AGENTE, { metricas: Object.assign({}, db.get('agentes', AUD.AGENTE).metricas, { execucoes30d: pedidosNaSemana() + todas.length, aceitas: todas.length ? aceitas / todas.length : 0 }) });
  };
  /** reversão em um clique, na trilha */
  AUD.reverter = function (migId, userId) {
    const m = db.get('migracoes', migId); const u = db.get('users', userId); if (!m) return fail('Migração não encontrada.');
    if (!ehSuper(u)) return fail('Só o Superadmin reverte uma migração.', 'SEM_PERMISSAO');
    if (!['agendada', 'ativa'].includes(m.status)) return fail('Só uma regra agendada ou em vigor pode ser revertida.');
    const cap = db.get('capacidades', m.capId);
    db.patch('capacidades', cap.id, { modo: 'llm', modoDesde: now() });
    db.patch('migracoes', m.id, { status: 'revertida', revertidaEm: now(), revertidaPor: userId });
    ledger.append({ actor: A.user(userId), acao: 'auditoria.revertida', entidade: { kind: 'capacidade', id: cap.id }, resumo: `${cap.nome} revertida para só LLM${m.status === 'agendada' ? ' (antes de entrar em vigor)' : ''}`, classe: cap.classe === 'R3' ? 'R3' : 'R2', detalhe: { migracao: m.id } });
    return { ok: true };
  };
  /** reinicia a sombra de uma capacidade suspensa (revertida ou devolvida), por decisão de um Superadmin */
  AUD.reiniciar = function (capId, userId) {
    const u = db.get('users', userId); if (!ehSuper(u)) return fail('Só o Superadmin reinicia uma sombra.', 'SEM_PERMISSAO');
    return AUD.iniciarSombra(capId, userId);
  };

  /* ------------------------------ portão: registrar capacidade com LLM ------------------------------ */
  /** Capacidade nova só usa LLM com a justificativa registrada ("por que não é regra"). A classificação é determinística. */
  AUD.registrarCapacidade = function ({ userId, agenteId, nome, descricao, classe, perfil, justificativa }) {
    const u = db.get('users', userId); if (!ehSuper(u)) return fail('Só o Superadmin registra capacidades.', 'SEM_PERMISSAO');
    if (!db.get('agentes', agenteId)) return fail('Escolha o agente.');
    if (!nome || String(nome).trim().length < 5) return fail('Dê um nome à capacidade (mínimo de 5 caracteres).');
    if (!justificativa || String(justificativa).trim().length < 30) return fail('Explique por que não é regra (mínimo de 30 caracteres).');
    const cap = { id: 'cap-' + C.uid('x').slice(-6), agenteId, nome: String(nome).trim(), descricao: descricao || '', classe: classe || 'R1', perfil: Object.assign({ estruturada: false, linguagemNatural: false, visao: false }, perfil || {}), modo: 'llm', fracaoCusto: 0,
      justificativa: String(justificativa).trim(), registradaPor: userId, registradaEm: now(), sim: { historicoCasos: 30, concordanciaAlvo: 97, taxaDia: 6, cobertura: 0.7 } };
    const cls = AUD.classificar(cap); db.put('capacidades', cap);
    ledger.append({ actor: A.user(userId), acao: 'auditoria.capacidade_registrada', entidade: { kind: 'capacidade', id: cap.id }, resumo: `Capacidade com LLM registrada: ${cap.nome} (${AUD.NATUREZAS[cls.natureza]}). Justificativa: ${cap.justificativa}`, classe: 'R1', detalhe: { natureza: cls.natureza } });
    return { ok: true, cap, natureza: cls.natureza };
  };

  /* ------------------------------ relógio: sombra, vigências e ciclo semanal ------------------------------ */
  const tick0 = E.tick;
  E.tick = function () {
    tick0();
    const ag = db.get('agentes', AUD.AGENTE); AUD.avancar();
    const c = AUD.cfg();
    if (ag && ag.nivel !== 'inativo' && E.flag('agentes') && c.ultimoCicloEm && now() - c.ultimoCicloEm >= 7 * DAY) AUD.executarCiclo();
  };
})();
