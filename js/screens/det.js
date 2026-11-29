/* =========================================================================
   Cedy: tela do agente de auditoria e determinismo (E.ia.aud).
   - /super/determinismo: custo de IA, capacidades classificadas (Regra, Híbrida,
     Precisa de LLM), regras em sombra e em cascata, divergências para revisão,
     pedidos, critérios por classe de risco, registro de capacidade com LLM e as
     áreas protegidas. Só o Superadmin age.
   - aba "Determinismo" em /ops/comunicacao: o mesmo relatório, só leitura, para o líder.
   Violeta e selo "IA" só para o que consome LLM; regra usa o selo "Regra". Prefixo CSS: det-.
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine; const K = E.com; const AUD = E.ia.aud; const UI = C.comUI;
  const me = () => session.user();
  const ehSuper = (u) => !!u && u.perfil === 'superadmin';
  const ehLider = (u) => !!u && (u.perfil === 'superadmin' || (u.orgId === 'org-cedy' && u.perfil === 'admin'));
  const nomeUser = (id) => { const u = db.get('users', id); return u ? u.nome : id; };
  const agCurto = (id) => String((db.get('agentes', id) || { nome: id }).nome).replace(/^Agente de /, '');
  const num = (v, d = 1) => String(Math.round(v * 10 ** d) / 10 ** d).replace('.', ',');
  const brl = (v) => fmt.brl(v, { round: true });

  const ESTADO = {
    precisa_llm: ['Precisa de LLM', 'violet', 'Exige linguagem natural ou visão. A justificativa está registrada e o agente a reavalia a cada ciclo.'],
    nativa: ['Já é regra primeiro', 'teal', 'Nasceu com regra primeiro; o LLM só trata o resíduo.'],
    candidata: ['Candidata a regra', 'amber', 'Dá para ser regra. No próximo ciclo o agente inicia a regra em sombra, sem mudar nada.'],
    sombra_coletando: ['Sombra em andamento', 'blue', 'A regra roda ao lado do LLM e mede a concordância. Ainda sem amostra mínima.'],
    sombra_abaixo: ['Sombra abaixo do critério', 'red', 'A amostra mínima foi atingida, mas a concordância ficou abaixo do critério da classe. O agente não abre pedido.'],
    recomendar_regra: ['Pronta para pedido', 'blue', 'Critério atingido. Vira pedido de aprovação no próximo ciclo semanal.'],
    recomendar_devolucao: ['Vigilância: devolver ao LLM', 'red', 'A regra em produção ficou abaixo do critério ou o resíduo passou do limite. Vira pedido de devolução no próximo ciclo.'],
    aguarda_cadencia: ['Aguarda o limite semanal', 'amber', 'O limite de pedidos novos por semana foi atingido.'],
    em_pedido: ['Pedido aberto', 'blue', 'Aguarda decisão em Aprovações.'],
    ativa_ok: ['Regra em vigor', 'green', 'Em produção, dentro do critério.'],
    recusado_sem_dado_novo: ['Recusado, aguarda dado novo', 'neutral', 'Um pedido igual foi recusado. Só volta com dado novo (amostra 20% maior).'],
    suspensa: ['Suspensa por pessoa', 'neutral', 'A regra foi revertida ou devolvida ao LLM. Só um Superadmin reinicia a sombra.'],
  };
  const MIG = { sombra: ['Em sombra', 'blue'], pedido: ['Aguardando aprovação', 'blue'], agendada: ['Agendada', 'amber'], ativa: ['Em vigor', 'green'], rejeitada: ['Recusada', 'red'], revertida: ['Revertida', 'neutral'], encerrada: ['Devolvida ao LLM', 'neutral'] };
  const NAT_TOM = { regra: 'teal', hibrida: 'blue', llm: 'violet' };
  const regraTag = (t) => h('span.det-regra', icon('list-checks', 12), t || 'Regra');
  const estBadge = (s) => { const m = ESTADO[s] || [s, 'neutral']; return m[1] === 'violet' && s === 'precisa_llm' ? ui.ai('Precisa de LLM') : ui.badge(m[0], m[1], { dot: true }); };
  const modoBadge = (a) => (a.modo === 'cascata' ? regraTag('Regra primeiro') : a.modo === 'sombra' ? ui.badge('Regra em sombra', 'blue', { dot: true }) : ui.ai('Só LLM'));
  const natBadge = (n) => ui.badge(AUD.NATUREZAS[n], NAT_TOM[n]);
  const classeBadge = (c) => ui.badge(c, c === 'R3' ? 'red' : c === 'R2' ? 'amber' : 'green');

  /* ------------------------------ divergências ------------------------------ */
  async function revisar(mig, d) {
    const sel = ui.select({ value: 'regra_certa', options: Object.entries(AUD.PARECERES).map(([v, l]) => ({ value: v, label: l })) });
    const ok = await ui.confirm({ title: 'Revisar a divergência', icon: 'scale', confirmLabel: 'Registrar revisão',
      text: `${d.entrada}. LLM: ${d.llm}. Regra: ${d.regra}.`, children: ui.field({ label: 'Parecer' }, sel) });
    if (!ok) return;
    const r = AUD.revisarDivergencia(mig.id, d.id, me().id, sel.value);
    if (!r.ok) ui.toast('Não foi possível registrar', { type: 'error', text: r.erro }); else ui.toast('Revisão registrada', { type: 'success', text: AUD.PARECERES[sel.value] });
  }
  function tabelaDiv(mig, podeAgir) {
    if (!mig.divergencias.length) return h('p.small.muted', 'Nenhuma divergência até agora.');
    return h('div.det-divs', mig.divergencias.map((d) => h('div.det-div',
      h('div.det-div-t', h('strong', d.entrada), d.revisada ? ui.badge('Revisada', 'green', { dot: true }) : ui.badge('Por revisar', 'amber', { dot: true })),
      h('div.det-div-c', h('span', h('small.muted', 'LLM '), d.llm), h('span', h('small.muted', 'Regra '), d.regra)),
      h('p.small.muted', d.explicacao),
      d.revisada ? h('p.small', `${nomeUser(d.revisada.userId)} em ${fmt.date(d.revisada.ts)}: ${AUD.PARECERES[d.revisada.parecer]}`) : (podeAgir ? ui.btn('Revisar', { size: 'sm', variant: 'secondary', icon: 'scale', onclick: () => revisar(mig, d) }) : null))));
  }

  /* ------------------------------ detalhe ------------------------------ */
  function detalhe(a, podeAgir) {
    const cap = a.cap; const mig = a.mig || AUD.migDe(cap.id); const ap = mig && mig.aprovacaoId && db.get('aprovacoes', mig.aprovacaoId);
    const apDev = mig && mig.devolucao && mig.devolucao.aprovacaoId && db.get('aprovacoes', mig.devolucao.aprovacaoId);
    const rg = mig && mig.regra || cap.rascunhoRegra;
    const crit = a.criterio; const cfg = AUD.cfg();
    const corpo = h('div.stack',
      ui.kv([['Agente', agCurto(cap.agenteId)], ['Classe de risco', classeBadge(cap.classe)], ['Natureza', natBadge(a.natureza)], ['Execução hoje', modoBadge(a)],
        ['Custo em 30 dias', a.cap.fracaoCusto ? brl(a.custo30d) : '—'], ['Execuções em 30 dias', a.cap.fracaoCusto ? String(a.exec30d) : '—'],
        ['Cobertura estimada da regra', a.natureza === 'llm' ? '—' : num(a.cobertura * 100, 0) + '%'], ['Economia estimada por mês', a.natureza === 'llm' || !a.cap.fracaoCusto ? '—' : brl(a.economia) + ' [inferência]']]),
      ui.callout({ tone: 'info', text: (ESTADO[a.estado] || [])[2] }),
      ui.card({ title: 'Por que esta classificação' }, h('ul.det-ev', [...a.evidenciaClasse, cap.descricao].filter(Boolean).map((x) => h('li', x)))),
      cap.justificativa ? ui.card({ title: 'Por que não é regra (justificativa registrada)' }, h('p', cap.justificativa)) : null,
      rg ? ui.card({ title: 'Regra proposta', subtitle: mig ? `${mig.regra.id} v${mig.regra.versao}` : 'Rascunho do agente' },
        ui.kv([['Onde vive', rg.tipo === 'politica' ? 'Política versionada (sem deploy)' : 'Código pela esteira D5, com os casos do histórico como testes'], ['Dono', rg.dono]]),
        h('p', rg.resumo), h('ul.det-ev', (rg.condicoes || []).map((x) => h('li', x)))) : null,
      mig && ['sombra', 'rejeitada', 'pedido'].includes(mig.status) ? ui.card({ title: 'Sombra: regra contra o LLM', subtitle: `Critério da classe ${cap.classe}: ${crit.n} casos e ${num(crit.pct)}% de concordância` },
        ui.progress(Math.min(100, (mig.n / crit.n) * 100), { thin: true, tone: mig.n >= crit.n ? 'green' : undefined }),
        h('p.small', `${mig.n} de ${crit.n} casos (${mig.historicoCasos} do histórico). Concordância de ${num(a.pct)}% ${a.pct >= crit.pct ? 'dentro' : 'abaixo'} do critério. ${mig.divergencias.length} divergência(s).`),
        AUD.exigeRevisao(cap.classe) ? h('p.small.muted', `Na classe ${cap.classe}, toda divergência passa por uma pessoa antes da aprovação.`) : null,
        tabelaDiv(mig, ehLider(me()))) : null,
      mig && mig.status === 'ativa' ? ui.card({ title: 'Em produção', subtitle: `Desde ${fmt.date(mig.ativadaEm)}` },
        ui.kv([['Casos medidos', String(mig.casosAtiva || 0)], ['Concordância em produção', num(mig.concordanciaAtiva) + '% (critério ' + num(crit.pct) + '%)'], ['Resíduo para o LLM', num(mig.residuoPct) + '% (limite ' + cfg.residuoMaxPct + '%)']]),
        a.estado === 'recomendar_devolucao' || a.estado === 'aguarda_cadencia' ? ui.callout({ tone: 'warn', title: 'Vigilância', text: 'A regra está fora do critério. O agente propõe devolver o caso ao LLM; quem decide é o Superadmin.' }) : null) : null,
      mig && mig.status === 'agendada' ? ui.callout({ tone: 'info', title: 'Agendada', text: `Entra em vigor em ${fmt.date(mig.vigenteEm)}, a partir do próximo dia útil, depois da assinatura de dois Superadmins.` }) : null,
      mig && mig.status === 'rejeitada' ? ui.callout({ tone: 'warn', title: 'Pedido recusado', text: (mig.motivoRecusa || '') + ' A sombra continua e o pedido só volta com amostra 20% maior.' }) : null,
      ap || apDev ? ui.card({ title: 'Solicitação ' + (apDev || ap).id }, ui.kv([['Situação', { pendente: 'Pendente de aprovação', aprovada: 'Aprovada', rejeitada: 'Rejeitada', expirada: 'Expirada' }[(apDev || ap).status] || (apDev || ap).status],
        ['Assinaturas', String(((apDev || ap).assinaturas || []).length) + (E.APROVACAO_TIPOS[(apDev || ap).tipo].dupla ? ' de 2' : ' de 1')]]), ui.link('Abrir em Aprovações →', '/super/aprovacoes')) : null);
    const podeReverter = podeAgir && mig && ['ativa', 'agendada'].includes(mig.status);
    ui.drawer({ title: cap.nome, subtitle: agCurto(cap.agenteId), icon: 'list-checks', size: 'lg', body: corpo,
      footer: (api) => [
        podeReverter ? ui.btn('Reverter para só LLM', { variant: 'danger', icon: 'rotate-ccw', onclick: () => reverter(mig, api) }) : null,
        podeAgir && a.estado === 'candidata' ? ui.btn('Iniciar sombra agora', { variant: 'secondary', icon: 'play', onclick: () => { const r = AUD.iniciarSombra(cap.id, me().id); if (r.ok) { ui.toast('Regra em sombra', { type: 'success', text: 'Nada muda no comportamento: a regra só observa.' }); api.close(); } else ui.toast('Não foi possível', { type: 'error', text: r.erro }); } }) : null,
        podeAgir && a.estado === 'suspensa' ? ui.btn('Reiniciar sombra', { variant: 'secondary', icon: 'play', onclick: () => { const r = AUD.reiniciar(cap.id, me().id); if (r.ok) { ui.toast('Regra em sombra', { type: 'success', text: cap.nome }); api.close(); } else ui.toast('Não foi possível', { type: 'error', text: r.erro }); } }) : null,
        ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() })] });
  }
  async function reverter(mig, api) {
    const cap = db.get('capacidades', mig.capId);
    const ok = await ui.confirm({ title: 'Reverter esta regra?', tone: 'danger', icon: 'rotate-ccw', confirmLabel: 'Reverter', text: `${cap.nome} volta a rodar só no LLM. ${mig.status === 'agendada' ? 'A regra ainda não entrou em vigor; o agendamento é cancelado.' : 'O que a regra já resolveu fica na trilha.'}` });
    if (!ok) return;
    const r = AUD.reverter(mig.id, me().id);
    if (!r.ok) { ui.toast('Não foi possível reverter', { type: 'error', text: r.erro }); return; }
    ui.toast('Regra revertida', { type: 'success', text: cap.nome }); if (api) api.close();
  }

  /* ------------------------------ registrar capacidade com LLM (portão) ------------------------------ */
  function registrar() {
    const ags = db.all('agentes').sort((a, b) => a.nome.localeCompare(b.nome));
    const selAg = ui.select({ value: ags[0].id, options: ags.map((a) => ({ value: a.id, label: agCurto(a.id) })) });
    const selCl = ui.select({ value: 'R1', options: ['R0', 'R1', 'R2', 'R3'].map((c) => ({ value: c, label: c })) });
    const fNome = ui.input({ placeholder: 'Ex.: Resumo diário da carteira do cedente' }); const fDesc = ui.input({ placeholder: 'O que a capacidade faz' });
    const cE = ui.checkbox({ label: 'A entrada é estruturada (campos, números, datas)' }); const cL = ui.checkbox({ label: 'Exige entender ou escrever texto livre' }); const cV = ui.checkbox({ label: 'Exige ler imagem ou PDF escaneado' });
    const fJ = ui.input({ type: 'textarea', rows: 4, placeholder: 'Por que uma regra não resolve? (mínimo de 30 caracteres)' });
    const wN = ui.field({ label: 'Capacidade', required: true }, fNome); const wJ = ui.field({ label: 'Por que não é regra', required: true, hint: 'Fica na trilha. A classificação continua sendo feita pelo perfil acima, não pela justificativa.' }, fJ);
    ui.modal({ title: 'Registrar capacidade com LLM', icon: 'sparkles', size: 'md',
      body: h('div.stack.tight', ui.callout({ tone: 'info', text: 'Capacidade nova só usa LLM com a justificativa registrada. O agente classifica pelo perfil e, se couber regra, passa a propor a migração.' }),
        ui.field({ label: 'Agente' }, selAg), wN, ui.field({ label: 'Descrição', optional: true }, fDesc), ui.field({ label: 'Classe de risco' }, selCl), h('div.stack.tight', cE, cL, cV), wJ),
      footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Registrar', { variant: 'primary', icon: 'check', onclick: () => {
        const r = AUD.registrarCapacidade({ userId: me().id, agenteId: selAg.value, nome: fNome.value, descricao: fDesc.value, classe: selCl.value, perfil: { estruturada: cE.value, linguagemNatural: cL.value, visao: cV.value }, justificativa: fJ.value });
        if (!r.ok) { if (/nome/i.test(r.erro)) wN.setError(r.erro); else wJ.setError(r.erro); return; }
        ui.toast('Capacidade registrada', { type: 'success', text: `Classificada como ${AUD.NATUREZAS[r.natureza]}.${r.natureza === 'llm' ? '' : ' Entra como candidata a regra.'}` }); api.close(true);
      } })] });
  }

  /* ------------------------------ critérios (valores de referência, dois passos) ------------------------------ */
  function propor() {
    const cfg = AUD.cfg(); const campos = {};
    const linhas = ['R1', 'R2', 'R3'].map((c) => { campos[c] = { n: ui.numeric({ value: cfg.criterios[c].n, aria: 'Casos em ' + c }), pct: ui.numeric({ value: cfg.criterios[c].pct, aria: 'Concordância em ' + c }) }; return h('div.det-crit-l', h('strong', c === 'R1' ? 'R0 e R1' : c), ui.field({ label: 'Casos' }, campos[c].n), ui.field({ label: 'Concordância (%)' }, campos[c].pct)); });
    const fMot = ui.input({ type: 'textarea', rows: 3, placeholder: 'Por que mudar? (mínimo de 10 caracteres)' }); const wMot = ui.field({ label: 'Motivo', required: true }, fMot);
    ui.modal({ title: 'Propor novos critérios', icon: 'sliders-horizontal', size: 'md',
      body: h('div.stack.tight', ui.callout({ tone: 'info', text: 'Valores de referência [inferência], recalibráveis com dados do piloto. A mudança vai para aprovação de outro Superadmin e não retroage a pedidos abertos.' }), ...linhas, wMot),
      footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Enviar para aprovação', { variant: 'primary', icon: 'send', onclick: () => {
        const lido = (x) => Number(x.value);
        const crit = {}; let erro = '';
        ['R1', 'R2', 'R3'].forEach((c) => { const n = lido(campos[c].n), p = lido(campos[c].pct); if (!(n >= 20 && n <= 5000) || !(p >= 80 && p <= 100)) erro = 'Use de 20 a 5.000 casos e de 80% a 100% de concordância.'; crit[c] = { n, pct: p }; });
        crit.R0 = crit.R1; if (!erro && !(crit.R3.pct >= crit.R2.pct && crit.R2.pct >= crit.R1.pct)) erro = 'O rigor não pode cair com o risco: R3 ≥ R2 ≥ R1.';
        if (erro) { wMot.setError(erro); return; } wMot.setError(fMot.value.trim().length < 10 ? 'Explique o motivo (mínimo de 10 caracteres).' : ''); if (fMot.value.trim().length < 10) return;
        const raw = db.cfg().auditoria || {}; const antes = {}, depois = {};
        ['R1', 'R2', 'R3'].forEach((c) => { antes['Critério ' + c] = `${cfg.criterios[c].n} casos e ${num(cfg.criterios[c].pct)}%`; depois['Critério ' + c] = `${crit[c].n} casos e ${num(crit[c].pct)}%`; });
        const r = E.solicitarAprovacao({ tipo: 'config', titulo: 'Critérios de migração para regra', resumo: fMot.value.trim(), payload: { patch: { auditoria: Object.assign({}, raw, { criterios: crit }) } }, antes, depois, userId: me().id, motivo: fMot.value.trim() });
        if (!r.ok) { wMot.setError(r.erro); return; }
        ui.toast('Enviado para aprovação', { type: 'success', text: 'Outro Superadmin decide em Aprovações.' }); api.close(true);
      } })] });
  }

  /* ------------------------------ painel ------------------------------ */
  function painel(podeAgir) {
    let nat = new Set();
    const host = h('div.stack');
    const draw = () => {
      const ana = AUD.analisar(); const res = AUD.resumo(); const cfg = AUD.cfg(); const migs = db.all('migracoes').sort((a, b) => b.criadaEm - a.criadaEm);
      const ORD = ['recomendar_devolucao', 'recomendar_regra', 'em_pedido', 'aguarda_cadencia', 'sombra_abaixo', 'candidata', 'sombra_coletando', 'recusado_sem_dado_novo', 'ativa_ok', 'suspensa', 'nativa', 'precisa_llm'];
      const rows = ana.filter((a) => !nat.size || nat.has(a.natureza)).sort((a, b) => ORD.indexOf(a.estado) - ORD.indexOf(b.estado) || b.custo30d - a.custo30d);
      const chips = ui.chips({ aria: 'Natureza', value: [...nat], options: Object.entries(AUD.NATUREZAS).map(([v, l]) => ({ value: v, label: l })), onChange: (v) => { nat = new Set(v); draw(); } });
      const pend = migs.filter((m) => m.status === 'pedido' || (m.devolucao && m.devolucao.status === 'pedido')).length;
      C.mount(host,
        ui.callout({ tone: 'info', icon: 'list-checks', title: 'Determinístico primeiro: regra resolve, LLM trata o resíduo', text: 'O agente de auditoria mede por consulta (sem LLM), classifica cada capacidade e propõe trocar por regra o que não precisa de modelo. A regra roda em sombra antes de valer, e só pessoas aprovam. Valores de referência [inferência].' }),
        h('div.det-kpis',
          ui.kpi({ icon: 'coins', label: 'Custo de IA em 30 dias', display: brl(res.custoTotal), hint: 'somado do uso por agente' }),
          ui.kpi({ icon: 'piggy-bank', label: 'Economia estimada com regras', display: brl(res.realizada), hint: 'por mês, regras em vigor [inferência]' }),
          ui.kpi({ icon: 'lightbulb', label: 'Economia potencial', display: brl(res.potencial), hint: 'por mês, se os candidatos virarem regra [inferência]' }),
          ui.kpi({ icon: 'list-checks', label: 'Execuções resolvidas por regra', display: num(res.pctExecRegra, 0) + '%', hint: `${res.precisaLLM} de ${res.total} capacidades precisam de LLM` })),
        ui.card({ title: 'Capacidades', subtitle: 'Cada linha é uma capacidade de um agente. Clique para ver a regra, a sombra e as divergências.' }, chips,
          ui.table({ rows, rowKey: (a) => a.id, onRowClick: (a) => detalhe(a, podeAgir), pageSize: 15, empty: ui.empty({ icon: 'list-checks', title: 'Nenhuma capacidade nesta natureza' }),
            columns: [
              { key: 'c', label: 'Capacidade', mobile: 'primary', render: (a) => h('div.cell-main', h('strong', a.cap.nome), h('small', agCurto(a.cap.agenteId), ' · ', a.cap.classe)) },
              { key: 'n', label: 'Natureza', mobile: 'hide', render: (a) => natBadge(a.natureza) },
              { key: 'm', label: 'Execução hoje', mobile: 'hide', render: (a) => modoBadge(a) },
              { key: 'k', label: 'Custo 30 d', align: 'right', mobile: 'hide', render: (a) => h('span.num', a.cap.fracaoCusto ? brl(a.custo30d) : '—') },
              { key: 'p', label: 'Sombra', align: 'right', mobile: 'hide', render: (a) => (a.mig && ['sombra', 'rejeitada', 'pedido'].includes(a.mig.status) ? h('span.num', `${a.mig.n}/${a.criterio.n} · ${num(a.pct)}%`) : h('span.muted', '—')) },
              { key: 'e', label: 'Situação', render: (a) => estBadge(a.estado) },
            ] })),
        ui.card({ title: 'Histórico de migrações', subtitle: 'Mais recentes primeiro. O pedido fica em Aprovações' + (pend ? `: ${pend} aguardando decisão.` : '.') },
          ui.table({ rows: migs, rowKey: (m) => m.id, pageSize: 8, empty: ui.empty({ icon: 'history', title: 'Nenhuma migração ainda', text: 'O primeiro ciclo semanal inicia a sombra dos candidatos.' }),
            columns: [
              { key: 'p', label: 'Capacidade', mobile: 'primary', render: (m) => { const cap = db.get('capacidades', m.capId) || {}; return h('div.cell-main', h('strong', cap.nome || m.capId), h('small', `${m.regra.id} v${m.regra.versao} · ${m.id} · ${fmt.date(m.criadaEm)}`)); } },
              { key: 's', label: 'Situação', render: (m) => ui.badge(MIG[m.status][0], MIG[m.status][1], { dot: true }) },
              { key: 'c', label: 'Concordância', align: 'right', mobile: 'hide', render: (m) => h('span.num', m.status === 'ativa' ? num(m.concordanciaAtiva) + '% em produção' : num(AUD.pctConc(m)) + '% · ' + m.n + ' casos') },
              { key: 'x', label: '', render: (m) => (podeAgir && ['agendada', 'ativa'].includes(m.status) ? ui.btn('Reverter', { size: 'sm', variant: 'ghost', icon: 'rotate-ccw', onclick: (e) => { e.stopPropagation(); reverter(m); } }) : null) },
            ] })),
        ui.card({ title: 'Critérios de aprovação por classe de risco', subtitle: 'Valores de referência [inferência], editáveis com aprovação de outro Superadmin.', actions: podeAgir ? [ui.btn('Propor alteração', { size: 'sm', variant: 'secondary', icon: 'sliders-horizontal', onclick: propor })] : null },
          ui.table({ rows: [['R0 e R1', 'R1', '1 Superadmin', 'No ato'], ['R2', 'R2', '1 Superadmin, com todas as divergências revisadas', 'No ato'], ['R3 (dinheiro, taxa, cessão, conta)', 'R3', '2 Superadmins distintos, com todas as divergências revisadas', 'Próximo dia útil']].map((r) => ({ id: r[1], rot: r[0], aprova: r[2], vigencia: r[3] })), rowKey: (r) => r.id,
            columns: [{ key: 'r', label: 'Classe', mobile: 'primary', render: (r) => h('strong', r.rot) },
              { key: 'n', label: 'Amostra em sombra', align: 'right', render: (r) => h('span.num', cfg.criterios[r.id].n + ' casos') },
              { key: 'p', label: 'Concordância', align: 'right', render: (r) => h('span.num', num(cfg.criterios[r.id].pct) + '%') },
              { key: 'a', label: 'Quem aprova', mobile: 'hide', render: (r) => h('small', r.aprova) }, { key: 'v', label: 'Vigência', mobile: 'hide', render: (r) => h('small', r.vigencia) }] }),
          h('p.small.muted', `No máximo ${cfg.maxPedidosSemana} pedidos novos por semana e 1 aberto por capacidade. Recusado só volta com dado novo. Resíduo acima de ${cfg.residuoMaxPct}% ou concordância abaixo do critério em produção gera proposta de devolução.`)),
        ui.card({ title: 'Sem agente: só pessoas decidem', subtitle: 'Estas áreas protegem a plataforma e os clientes. O agente não monitora nem recomenda mudança nelas.' },
          h('div.det-prot', AUD.PROTEGIDAS.map((p) => h('div.det-prot-i', icon('lock', 16), h('div', h('strong', p.rotulo), h('small', p.itens)))))));
    };
    return ui.live(['capacidades', 'migracoes', 'aprovacoes', 'config', 'usoIA', 'agentes'], () => { draw(); return host; });
  }

  function simularCiclo() {
    if (!ehSuper(me())) return;
    const r = AUD.executarCiclo();
    ui.toast('Ciclo semanal executado', { type: 'success', text: `${r.iniciadas.length} sombra(s) iniciada(s), ${r.pedidos.length} pedido(s) aberto(s)${r.bloqueados.length ? `, ${r.bloqueados.length} aguardando o limite semanal` : ''}.` });
  }

  function pgDeterminismo() {
    const agir = ehSuper(me()); const ag = db.get('agentes', AUD.AGENTE) || {};
    return h('div.sh-page.det-page',
      ui.pageHeader({ eyebrow: 'Superadmin · Plataforma', title: 'Determinismo e custo de IA', subtitle: 'O agente de auditoria avalia o trabalho dos outros agentes e propõe trocar por regra o que não precisa de LLM. Aprovação em Aprovações.',
        actions: agir ? [ui.btn('Registrar capacidade com LLM', { variant: 'ghost', icon: 'plus', onclick: registrar }), ui.btn('Executar o ciclo semanal', { variant: 'secondary', icon: 'refresh-cw', onclick: simularCiclo, title: 'Demonstração: o ciclo roda sozinho a cada 7 dias de relógio' }), ui.btn('Aprovações', { variant: 'ghost', icon: 'stamp', route: '/super/aprovacoes' })] : [ui.btn('Aprovações', { variant: 'ghost', icon: 'stamp', route: '/super/aprovacoes' })] }),
      ag.nivel === 'inativo' ? ui.callout({ tone: 'warn', title: 'Agentes pausados', text: 'O interruptor geral de agentes está desligado: não há ciclo nem pedido novo até a retomada.' }) : null,
      painel(agir));
  }
  C.router.register({ path: '/super/determinismo', roles: ['ops'], perfis: ['superadmin'], title: 'Determinismo e custo de IA', render: pgDeterminismo });

  /* aba na central da Mesa: só leitura, para o líder */
  const veAba = (x) => !!x && K.isCedy(x) && (x.perfil === 'admin' || x.perfil === 'superadmin');
  UI.opsTabs.push({ id: 'determinismo', label: 'Determinismo', icon: 'list-checks', ordem: 46, visivel: veAba, contagem: () => db.where('migracoes', (m) => m.status === 'pedido' || (m.devolucao && m.devolucao.status === 'pedido')).length || undefined,
    render: () => h('div.stack', ui.callout({ tone: 'info', text: 'Relatório do agente de auditoria e determinismo. Quem aprova é o Superadmin; aqui você acompanha e, como líder, revisa as divergências.' }), painel(false)) });
})();
