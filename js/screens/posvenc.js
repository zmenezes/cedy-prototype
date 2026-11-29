/* Cedy, telas do pós-vencimento (D13): simulador "Se o sacado atrasar", restrição ao cedente, linha do tempo do atraso,
   apoio à cobrança (financiador e Mesa), fluxo de regresso e fila /ops/cobranca. Exposto em C.pvUI para as telas existentes.
   Todo valor de regra vem de E.par por E.pv (nunca fixo aqui). */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine;
  const PV = E.pv;
  const P = E.par;
  const F = C.flows;
  const now = () => C.clock.now();
  const nomeOrg = (id) => { const o = id && db.get('orgs', id); return o ? (o.fantasia || o.nome) : (id || ''); };
  const myUserId = () => (session.get() || {}).userId;
  const seguro = (fn, rotulo) => { try { return fn(); } catch (e) { console.error('pvUI ' + rotulo, e); return null; } };
  const combina = (a, b) => (a && b ? h('div.stack.tight', a, b) : a || b || null);
  const pvUI = (C.pvUI = {});

  const rotuloParam = (id, v) => P.fmtValor(P.defs[id], v);
  const QUEM_PAGA = { cedente: 'Só o cedente', sacado: 'Só o sacado (convênio, fora da Cedy)', dividido: 'Cedente e sacado' };

  /* ============================ simulador ============================ */
  /** Cartão "Se o sacado atrasar". op real ou hipotética ({produto, cedenteId, financiadorId, face, regresso}). */
  pvUI.simuladorCard = function ({ op, momento, finNome, produtoNome, variacoes }) {
    const face = op.face || 0;
    if (!op.regresso) {
      return ui.card({ title: 'Se o sacado atrasar', subtitle: 'Operação sem regresso' },
        ui.callout({ tone: 'info', title: 'Sem recompra pelo atraso', text: 'Sem regresso, o risco do sacado é do financiador: se o sacado atrasar, você não paga multa, mora nem recompra.' }));
    }
    const cen = PV.cenarios(op);
    const rows = cen.map((d) => Object.assign({ dias: d }, PV.simular(op, { diasAtraso: d, saldo: face })));
    const base = PV.encargos(op, { dias: 1, saldo: face });
    const quem = QUEM_PAGA[base.quemPaga] + (base.quemPaga === 'dividido' ? ` (parte do sacado: ${PV.pct(base.encargoSacadoPct)} dos encargos, informada e nunca cobrada pela Cedy)` : base.quemPaga === 'sacado' ? ' (a Cedy não cobra o sacado)' : '');
    const congela = momento === 'aceite'
      ? 'Valores do programa e do financiador desta oferta no momento do aceite. Eles ficam congelados nesta operação: mudanças futuras valem só para novas operações.'
      : `Valores do programa${produtoNome ? ' ' + produtoNome : ''} e da sua empresa, ${finNome ? 'do financiador do Balcão' : 'do financiador que vencer'}. No aceite você vê o simulador de novo com os valores do vencedor, e eles ficam congelados na operação.`;
    return ui.card({ title: 'Se o sacado atrasar', subtitle: `Simulação sobre ${fmt.brl(face)} em aberto, com regresso` },
      h('div.stack.tight.d13-sim',
        ui.table({ dense: true, rows, rowKey: (r) => r.dias, columns: [
          { key: 'dias', label: 'Atraso', mobile: 'primary', render: (r) => h('strong', `${r.dias} dias`) },
          { key: 'multa', label: 'Multa', align: 'right', render: (r) => h('span.num', fmt.brl(r.multa)) },
          { key: 'mora', label: 'Mora', align: 'right', render: (r) => h('span.num', fmt.brl(r.mora)) },
          { key: 'enc', label: 'Você paga', align: 'right', render: (r) => h('strong.num', fmt.brl(r.parteCedente)) },
          { key: 'tot', label: 'Recompra', align: 'right', mobile: 'hide', render: (r) => h('span.num', fmt.brl(r.total)) },
        ], empty: h('span') }),
        ui.kv([
          ['Quem paga os encargos', quem],
          ['Prazo de recompra', `${base.prazoRecompraDiasUteis} dias úteis depois de notificado`],
          ['Carência do regresso', base.carenciaDias > 0 ? `${base.carenciaDias} dias depois do vencimento` : 'Sem carência: o financiador pode acionar a partir de D+1'],
          ['Contagem da mora', rotuloParam('regresso.moraBase', base.moraBase)],
          ['Multa e mora', PV.marcaInferencia('regresso.multaPct', `${PV.pct(base.multaPct)} do saldo, uma vez, e ${PV.pct(base.moraPctAm)} a.m. (pro rata)`)],
        ], { cols: 2 }),
        variacoes && variacoes.length ? h('div.small.muted', 'Entre os financiadores ativos os valores variam: ' + variacoes.join('; ') + '. Os do vencedor valem para a operação.') : null,
        h('p.small.muted.d13-sim-note', icon('lock', 13), ' ', congela)));
  };

  /** Faixas de prazo, multa, mora e carência entre os financiadores ativos, sem nomeá-los (anonimato até o aceite). */
  function variacoesFinanciadores(opBase) {
    const es = db.where('orgs', (o) => o.kind === 'financiador' && o.status === 'ativo').map((f) => PV.encargos(Object.assign({}, opBase, { financiadorId: f.id }), { dias: 1, saldo: 1 }));
    const faixa = (rotulo, vals, fmtv, suf) => { const mn = Math.min(...vals), mx = Math.max(...vals); return mn === mx ? null : `${rotulo} de ${fmtv(mn)} a ${fmtv(mx)}${suf || ''}`; };
    return [faixa('prazo de recompra', es.map((e) => e.prazoRecompraDiasUteis), String, ' dias úteis'), faixa('multa', es.map((e) => e.multaPct), PV.pct), faixa('mora', es.map((e) => e.moraPctAm), PV.pct, ' a.m.'), faixa('carência', es.map((e) => e.carenciaDias), String, ' dias')].filter(Boolean);
  }

  /* ============================ restrição ============================ */
  /** Aviso de restrição para o cedente (viewer 'cedente'), o financiador credor ('financiador') ou a Mesa ('mesa'). */
  pvUI.avisoRestricao = function (cedenteId, viewer, opts) {
    opts = opts || {};
    const r = PV.restricao(cedenteId); if (!r.ativa) return null;
    const lista = r.operacoes.map((x) => `${x.opId} (${fmt.brl(x.saldo)}, ${x.dias} dias)`).join('; ');
    const marca = (t) => PV.marcaInferencia('posvenc.restricaoCedente.modo', t);
    const fim = 'A restrição acaba quando a operação for liquidada, recomprada ou repactuada, ou por exceção da Mesa.';
    const credores = r.credores.map(nomeOrg).join(', ');
    let tone, title, text;
    if (viewer === 'financiador') {
      const meus = r.operacoes.filter((x) => x.financiadorId === opts.finId);
      if (!meus.length) return null;
      tone = r.bloqueando ? 'warn' : 'info';
      title = `Restrição ao cedente ${nomeOrg(cedenteId)}`;
      text = marca(r.modo === 'bloqueia' ? `O cedente tem operação vencida com você e só pode publicar no seu Balcão até regularizar${r.liberadoAte ? ` (exceção da Mesa até ${fmt.datetime(r.liberadoAte)})` : ''}. ${fim}` : `O cedente tem operação vencida com você. Hoje a regra só avisa: ele continua publicando normalmente.`);
    } else if (viewer === 'mesa') {
      tone = r.bloqueando ? 'error' : 'warn';
      title = r.bloqueando ? 'Restrição por atraso: bloqueia novas publicações' : r.liberadoAte ? 'Restrição com exceção ativa' : 'Restrição por atraso: só avisa';
      text = marca(`${lista}. Credor${r.credores.length > 1 ? 'es' : ''}: ${credores}.${r.liberadoAte ? ` Exceção até ${fmt.datetime(r.liberadoAte)}.` : ''}`);
    } else {
      if (r.bloqueando) { tone = 'error'; title = 'Novas publicações restritas por atraso'; text = marca(`${lista} vencida e sem regularização. Enquanto durar, você só publica no Balcão de ${r.credoresBloqueio.map(nomeOrg).join(' ou ')}. ${fim}`); }
      else if (r.liberadoAte) { tone = 'info'; title = 'Exceção da Mesa em vigor'; text = marca(`Você pode publicar até ${fmt.datetime(r.liberadoAte)} apesar de ${lista} vencida. A restrição volta depois dessa data se a operação seguir sem regularização.`); }
      else { tone = 'warn'; title = 'Operação vencida: atenção'; text = marca(`${lista}. Hoje isto só gera aviso e não bloqueia novas publicações. ${fim}`); }
    }
    return ui.callout({ tone, icon: 'ban', title, text, class: 'd13-restr', actions: opts.actions || null });
  };

  /** Selo curto para a lista da carteira do financiador: a restrição por atraso que esta operação vencida provoca no cedente. */
  pvUI.restricaoSelo = function (op) {
    if (!['vencida', 'parcial'].includes(op.status)) return null;
    const r = PV.restricao(op.cedenteId); const x = r.operacoes.find((y) => y.opId === op.id); if (!x) return null;
    const [txt, tone] = r.liberadoAte ? ['Restrição: exceção', 'blue'] : x.modo === 'bloqueia' ? ['Restrição: bloqueia', 'red'] : ['Restrição: avisa', 'amber'];
    const b = ui.badge(txt, tone, { dot: true });
    b.title = PV.marcaInferencia('posvenc.restricaoCedente.modo', x.modo === 'bloqueia' ? `Enquanto esta operação estiver vencida, ${nomeOrg(op.cedenteId)} só publica no Balcão de quem a detém.` : 'A regra atual só avisa: o cedente continua publicando normalmente.');
    return b;
  };

  /** Bloco da Mesa na página da empresa cedente: aviso e ação de exceção. */
  pvUI.empresaRestricao = function (org) {
    if (org.kind !== 'cedente') return null;
    const r = PV.restricao(org.id); if (!r.ativa) return null;
    const pode = C.can('ops.suspender');
    const btn = r.modo === 'bloqueia' ? ui.btn('Liberar exceção', Object.assign({ variant: 'secondary', size: 'sm', icon: 'shield-check', onclick: () => pvUI.excecaoModal(org) }, pode ? {} : { disabled: true, title: C.cannotMsg('ops.suspender') })) : null;
    const ex = r.excecao ? h('div.small.muted', `Última exceção: até ${fmt.datetime(r.excecao.ate)}, por ${((db.get('users', r.excecao.por) || {}).nome) || 'Mesa'}: ${r.excecao.motivo}`) : null;
    return h('div.stack.tight', pvUI.avisoRestricao(org.id, 'mesa', { actions: btn }), ex);
  };

  pvUI.excecaoModal = async function (org) {
    if (!C.can('ops.suspender')) { ui.toast('Sem permissão', { type: 'warn', text: C.cannotMsg('ops.suspender') }); return; }
    const max = P.get('posvenc.restricaoCedente.excecaoMaxDias', { cedenteId: org.id });
    const motivo = ui.input({ type: 'textarea', placeholder: 'Ex.: recompra negociada com o financiador, sem risco de nova exposição' });
    const dias = ui.numeric({ value: Math.min(5, max), suffix: 'dias', decimals: 0, min: 1, max, aria: 'Dias de exceção' });
    const fm = ui.field({ label: 'Motivo', required: true, hint: 'Mínimo de 10 caracteres. Fica na trilha (R2) e o cedente e o financiador credor são avisados.' }, motivo);
    const fd = ui.field({ label: 'Duração da exceção', hint: `De 1 a ${max} dias corridos.` }, dias);
    const m = ui.modal({ title: 'Liberar exceção da restrição', subtitle: org.fantasia || org.nome, icon: 'shield-check', size: 'sm', body: h('div.stack.tight', fm, fd),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Liberar exceção', { variant: 'primary', onclick: () => {
        const r = PV.liberarExcecao({ cedenteId: org.id, userId: myUserId(), motivo: motivo.value, dias: dias.value });
        if (!r.ok) { fm.setError(/motivo/i.test(r.erro) ? r.erro : null); fd.setError(/dias/i.test(r.erro) ? r.erro : null); if (!/motivo|dias/i.test(r.erro)) ui.toast('Não foi possível liberar', { type: 'error', text: r.erro }); return; }
        ui.toast('Exceção liberada', { type: 'success', text: `${org.fantasia || org.nome} pode publicar até ${fmt.datetime(r.ate)}.` });
        api.close(true);
      } })] });
    await m.promise;
  };

  /* ========================== linha do tempo ========================= */
  pvUI.linhaTempoCard = function (op, perspectiva) {
    const { itens, proximo } = PV.linhaDoTempo(op, perspectiva);
    return ui.card({ title: 'Linha do tempo do atraso', subtitle: 'Vencimento, régua de cobrança, carência, regresso e apoio, com quem age em cada passo.' },
      h('div.stack.tight',
        proximo ? ui.callout({ tone: proximo.quem === 'cedente' ? 'warn' : 'info', icon: 'arrow-right', title: 'Quem age agora', text: proximo.texto }) : null,
        itens.length ? ui.timeline(itens.map((i) => ({ icon: i.icon, tone: i.tone, title: i.title, text: i.text, ts: i.ts, actor: i.actor, tag: i.futuro ? h('span.badge.badge-neutral.d13-prev', 'Previsto') : null }))) : ui.empty({ icon: 'history', title: 'Sem eventos ainda' })));
  };

  /* ===================== textos e quadro da recompra ===================== */
  /** Linhas do resumo da recompra devida (cedente e financiador). */
  pvUI.recompraKv = function (r) {
    if (r.multa == null) return [['Saldo', fmt.brl(r.saldo)], ['Encargos', fmt.brl(r.encargos)], ['Total', fmt.brl(r.valor)]];
    const rows = [['Saldo', fmt.brl(r.saldo)], [`Multa (${PV.pct(r.multaPct)})`, fmt.brl(r.multa)], [`Mora (${PV.pct(r.moraPctAm)} a.m., ${r.dias} dias)`, fmt.brl(r.mora)]];
    if (r.parteSacado > 0) rows.push(['Parte dos encargos do sacado (informada, não cobrada pela Cedy)', fmt.brl(r.parteSacado)]);
    rows.push(['Total da recompra', h('strong', fmt.brl(r.valor))]);
    if (r.prazoDiasUteis) rows.push(['Prazo', `${r.prazoDiasUteis} dias úteis depois da notificação`]);
    return rows;
  };

  /** Callout do cedente enquanto o regresso não foi acionado. */
  pvUI.regressoNaoAcionado = function (op) {
    if (op.repactuada) return ui.callout({ tone: 'info', title: 'Regresso suspenso pelo acordo', text: 'Há um acordo de pagamento vigente com o financiador. Enquanto você pagar as parcelas em dia, o regresso não é acionado.' });
    const car = PV.carencia(op);
    return ui.callout({ tone: 'info', title: 'Regresso ainda não acionado', text: `Enquanto o financiador não aciona o regresso, acompanhe a cobrança do sacado.${car.ativa ? ` Há carência: ele só pode acionar a partir de ${fmt.date(car.liberaEm)}.` : ''} Se acionar, você recompra o saldo com ${PV.regraTexto({ op })}; a recompra aparece aqui com valor e prazo.` });
  };

  /** Pedaços que a seção "vencida" do cedente acrescenta: restrição, contato da Cedy e linha do tempo. */
  pvUI.cedenteVencida = function (op) {
    const nodes = [];
    const rs = pvUI.avisoRestricao(op.cedenteId, 'cedente'); if (rs) nodes.push(rs);
    const acordo = C.repUI && C.repUI.cedenteCard(op); if (acordo) nodes.push(acordo);
    nodes.push(pvUI.linhaTempoCard(op, 'cedente'));
    return nodes;
  };

  /* ============================== regresso ============================= */
  /** Fluxo único de acionar regresso (carteira, atenção do início e detalhe): confirma com os valores do motor e chama E.acionarRegresso. */
  pvUI.acionarRegresso = function (opId) {
    const op = db.get('operacoes', opId); if (!op) return;
    if (!C.can('operar')) { ui.toast('Sem permissão', { type: 'warn', text: C.cannotMsg('operar') }); return; }
    if (!op.regresso) { ui.toast('Operação sem regresso', { type: 'info', text: 'Você assumiu o risco do sacado nesta operação: não há recompra a acionar. A cobrança segue com a Mesa.' }); return; }
    const car = PV.carencia(op);
    if (car.ativa) { ui.toast('Carência do regresso', { type: 'warn', text: `Só é possível acionar a partir de ${fmt.date(car.liberaEm)} (carência de ${car.dias} dias depois do vencimento).` }); return; }
    const enc = PV.encargos(op);
    ui.confirm({ title: 'Acionar regresso em ' + op.id, icon: 'rotate-ccw', tone: 'danger', confirmLabel: 'Acionar regresso',
      text: `O cedente será notificado e deverá recomprar os títulos em até ${enc.prazoRecompraDiasUteis} dias úteis.`,
      children: h('div.stack.tight',
        ui.kv([['Saldo em aberto', fmt.brl(enc.saldo)], [`Multa (${PV.pct(enc.multaPct)})`, fmt.brl(enc.multa)], [`Mora (${PV.pct(enc.moraPctAm)} a.m., ${enc.diasMora} dias)`, fmt.brl(enc.mora)],
          enc.parteSacado > 0 ? ['Parte do sacado (informada, a Cedy não cobra)', fmt.brl(enc.parteSacado)] : null,
          ['Total da recompra, pago pelo cedente', h('strong', fmt.brl(enc.total))], ['Prazo da recompra', `${fmt.date(enc.ate)} (${enc.prazoRecompraDiasUteis} dias úteis)`]]),
        h('p.small.muted', (enc.congelado ? 'Valores congelados no aceite desta operação. ' : '') + PV.marcaInferencia('regresso.multaPct', 'Multa, mora e prazo seguem o programa e o seu contrato.'))),
    }).then((okc) => {
      if (!okc) return;
      const r = E.acionarRegresso(opId, myUserId());
      if (!r.ok) { ui.toast(r.codigo === 'CARENCIA' ? 'Carência do regresso' : 'Não foi possível acionar', { type: 'error', text: r.erro }); return; }
      const rc = db.get('operacoes', opId).recompra;
      ui.toast('Regresso acionado', { type: 'success', text: `Recompra de ${fmt.brl(rc.valor)} devida até ${fmt.date(rc.ate)}.` });
    });
  };

  /* ========================= apoio à cobrança (financiador) ========================= */
  const STATUS_APOIO = { aberto: ['Aguardando a Mesa', 'amber'], em_andamento: ['Em andamento', 'blue'], encerrado: ['Encerrado', 'neutral'] };

  pvUI.apoioCard = function (op) {
    return ui.live(['apoiosCobranca', 'operacoes', 'aceitesContrato'], () => {
      const o = db.get('operacoes', op.id) || op;
      const contratado = !!(E.pac && E.pac.contratado(o.financiadorId, 'apoio-cobranca'));
      const ativo = PV.apoioAtivo(o.id); const hist = PV.apoiosDe(o.id).filter((a) => a.status === 'encerrado');
      const pode = C.can('operar');
      let corpo;
      if (!contratado) {
        corpo = h('div.stack.tight',
          h('p.small', 'Serviço opcional: a Cedy faz lembretes e contato amigável registrado com o cedente e, conforme o programa, com o sacado, em operação vencida. Não faz protesto, negativação nem medida judicial.'),
          ui.callout({ tone: 'info', text: 'O anexo de apoio à cobrança ainda não está contratado pela sua empresa.', actions: ui.link('Ver contratos e termos', '/financiador/contratos') }),
          h('div.row', ui.btn('Pedir apoio da Cedy', { variant: 'secondary', icon: 'handshake', disabled: true, title: 'Contrate o anexo de apoio à cobrança em Contratos e termos para pedir o apoio.' })));
      } else if (ativo) {
        const st = STATUS_APOIO[ativo.status];
        corpo = h('div.stack.tight',
          h('div.row', ui.badge(st[0], st[1], { dot: true }), ui.badge('Contato: ' + PV.CONTATO_ROTULO[ativo.contatoSacado].toLowerCase(), ativo.quebraSilencio ? 'amber' : 'neutral'), ativo.status === 'aberto' ? ui.countdown(ativo.slaAte, { prefix: 'a Mesa atende em', endLabel: 'prazo da Mesa vencido', icon: 'timer' }) : null),
          ui.kv([['Pedido em', fmt.datetime(ativo.solicitadoEm)], ['Ações permitidas', ativo.acoes.map((a) => ({ lembrete: 'lembrete', contato: 'contato amigável', acordo: 'proposta de acordo' }[a] || a)).join(', ')], ativo.observacao ? ['Sua observação', ativo.observacao] : null], { cols: 2 }),
          ativo.quebraSilencio ? ui.callout({ tone: 'warn', title: 'Silêncio do programa encerrado nesta cobrança', text: 'Você confirmou que a Cedy pode contatar o sacado. Isso foi registrado na trilha.' }) : null,
          ativo.contatos.length ? ui.timeline(ativo.contatos.map((c) => ({ icon: 'phone', tone: 'blue', title: `Contato com ${c.destino === 'cedente' ? 'o cedente' : 'o sacado'}`, text: c.texto, ts: c.ts, actor: 'Mesa Cedy' }))) : h('p.small.muted', 'Nenhum contato registrado ainda.'),
          h('div.row', ui.btn('Encerrar apoio', Object.assign({ variant: 'ghost', size: 'sm', onclick: () => encerrar(ativo) }, pode ? {} : { disabled: true, title: C.cannotMsg('operar') }))));
      } else {
        corpo = h('div.stack.tight',
          h('p.small', 'Peça à Cedy que lembre e contate o cedente (e, se você escolher, o sacado) sobre esta operação vencida. Cada contato fica na trilha.'),
          h('div.row', ui.btn('Pedir apoio da Cedy', Object.assign({ variant: 'primary', icon: 'handshake', onclick: () => pedirApoioModal(o) }, pode ? {} : { disabled: true, title: C.cannotMsg('operar') }))));
      }
      return ui.card({ title: 'Apoio da Cedy à cobrança', subtitle: contratado ? 'Contratado no anexo de apoio à cobrança' : 'Não contratado', class: 'd13-apoio' },
        h('div.stack.tight', corpo, hist.length ? h('div.small.muted', `${fmt.plural(hist.length, 'apoio anterior encerrado', 'apoios anteriores encerrados')}: ${hist.map((a) => fmt.date(a.solicitadoEm) + (a.resumoEncerramento ? ' (' + a.resumoEncerramento + ')' : '')).join('; ')}`) : null));
    });
  };

  async function encerrar(a) {
    const ok = await ui.confirm({ title: 'Encerrar o apoio?', text: 'A Cedy deixa de contatar o cedente e o sacado por este pedido. Você pode pedir de novo depois.', confirmLabel: 'Encerrar apoio' });
    if (!ok) return;
    const r = PV.encerrarApoio({ apoioId: a.id, userId: myUserId(), resumo: 'Encerrado pelo financiador.' });
    ui.toast(r.ok ? 'Apoio encerrado' : 'Não foi possível encerrar', { type: r.ok ? 'success' : 'error', text: r.ok ? null : r.erro });
  }

  async function pedirApoioModal(op) {
    const padrao = P.get('posvenc.apoio.contatoSacado', { op });
    const silenc = PV.silencioso(op);
    let modo = padrao;
    let reforco = false;
    const acoesPerm = (P.get('posvenc.apoio.acoesPermitidas', { op }) || []).map((x) => ({ lembrete: 'lembrete', contato: 'contato amigável registrado', acordo: 'proposta de acordo ou prorrogação' }[x.acao] || x.acao));
    const obs = ui.input({ type: 'textarea', placeholder: 'Ex.: o sacado costuma pagar com 5 dias de atraso; priorizar o contato com o financeiro' });
    const aviso = h('div');
    const chk = ui.checkbox({ label: 'Confirmo que quero contatar o sacado e encerrar o silêncio desta operação', hint: 'Fica registrado na trilha, com a versão do anexo de apoio à cobrança.', onChange: (v) => { reforco = v; } });
    const drawAviso = () => {
      C.clear(aviso);
      if (PV.exigeReforco(op, modo)) aviso.append(h('div.stack.tight',
        ui.callout({ tone: 'warn', title: silenc ? 'Contatar o sacado quebra o silêncio do programa' : 'Contato com o sacado exige confirmação reforçada', text: silenc ? 'O sacado deste programa não foi avisado da cessão. Um contato da Cedy a seu pedido revela que há um financiador envolvido. Isso não se desfaz.' : 'A Cedy entra em contato com o sacado em seu nome. Confirme para continuar.' }), chk));
    };
    const radio = ui.radio({ layout: 'cards', aria: 'Quem a Cedy pode contatar', value: modo, onChange: (v) => { modo = v; drawAviso(); }, options: [
      { value: 'soCedente', label: 'Só o cedente', hint: silenc ? 'Padrão em programa silencioso: o sacado não é contatado' : 'A Cedy fala só com o cedente', icon: 'user' },
      { value: 'cedenteESacado', label: 'Cedente e sacado', hint: 'A Cedy também lembra o sacado', icon: 'users' },
      { value: 'sacadoReforcado', label: 'Sacado, com confirmação reforçada', hint: 'Contato direto com o sacado, com confirmação explícita', icon: 'shield-alert' },
    ] });
    drawAviso();
    const m = ui.modal({ title: 'Pedir apoio da Cedy à cobrança', subtitle: op.id, icon: 'handshake', size: 'md',
      body: h('div.stack.tight',
        h('p.small', `A Cedy age em seu nome e registra cada contato na trilha. Ações permitidas pelo seu contrato: ${acoesPerm.join(', ') || 'nenhuma'}. Protesto, negativação e medida judicial ficam fora da plataforma.`),
        ui.field({ label: 'Quem a Cedy pode contatar', hint: `Padrão do seu contrato para este programa: ${P.fmtValor(P.defs['posvenc.apoio.contatoSacado'], padrao).toLowerCase()}.` }, radio),
        aviso,
        ui.field({ label: 'Observação para a Mesa', optional: true }, obs),
        h('p.small.muted', PV.marcaInferencia('posvenc.apoio.contatoSacado', 'Base contratual e legal do contato ao sacado em avaliação (P46).'))),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Pedir apoio', { variant: 'primary', icon: 'send', onclick: () => {
        const r = PV.pedirApoio({ opId: op.id, userId: myUserId(), contatoSacado: modo, confirmacaoReforcada: reforco, observacao: obs.value });
        if (!r.ok) { ui.toast(r.codigo === 'CONFIRMACAO_REFORCADA' ? 'Falta a confirmação reforçada' : 'Não foi possível pedir', { type: 'error', text: r.erro }); return; }
        ui.toast('Apoio pedido', { type: 'success', text: `A Mesa atende até ${fmt.datetime(r.apoio.slaAte)}.` });
        api.close(true);
      } })] });
    await m.promise;
  }

  /** Nós que o card de regresso do financiador acrescenta em operação vencida: restrição ao cedente e apoio da Cedy. */
  pvUI.financiadorVencida = function (op) {
    const nodes = [];
    const rs = pvUI.avisoRestricao(op.cedenteId, 'financiador', { finId: op.financiadorId }); if (rs) nodes.push(rs);
    const acordo = C.repUI && C.repUI.financiadorCard(op); if (acordo) nodes.push(acordo);
    nodes.push(pvUI.apoioCard(op));
    return nodes;
  };

  /* ========================= ganchos dos modais ========================= */
  const prevAceite = C.ext.aceiteExtras;
  C.ext.aceiteExtras = function (op, lance, met) {
    const antes = prevAceite ? prevAceite(op, lance, met) : null;
    const mine = seguro(() => pvUI.simuladorCard({ op: Object.assign({}, op, { financiadorId: lance.finId }), momento: 'aceite' }), 'aceite');
    return combina(antes, mine);
  };
  const prevPub = C.ext.publicacaoExtras;
  C.ext.publicacaoExtras = function (a) {
    const antes = prevPub ? prevPub(a) : null;
    const mine = seguro(() => {
      const balcao = a.st.canal === 'balcao' && a.st.finAlvo;
      const op = { produto: a.prodId, cedenteId: a.org.id, financiadorId: balcao ? a.st.finAlvo : null, face: a.face, regresso: a.st.regresso === 'com' };
      const rs = PV.bloqueioPublicacao(a.org.id, a.st.canal, a.st.finAlvo) ? pvUI.avisoRestricao(a.org.id, 'cedente') : null;
      const card = pvUI.simuladorCard({ op, momento: 'publicacao', finNome: balcao ? nomeOrg(a.st.finAlvo) : null, produtoNome: (db.get('produtos', a.prodId) || {}).nome, variacoes: balcao ? [] : variacoesFinanciadores(op) });
      return combina(rs, card);
    }, 'publicacao');
    return combina(antes, mine);
  };

  /* ========================= Mesa: /ops/cobranca ========================= */
  const need = () => { if (C.can('ops.agentes')) return true; ui.toast('Sem permissão', { type: 'warn', text: C.cannotMsg('ops.agentes') }); return false; };

  function atenderApoio(apoioId) {
    const box = h('div.stack');
    let destino = 'cedente';
    const m = ui.modal({ title: 'Atender apoio à cobrança', subtitle: (db.get('apoiosCobranca', apoioId) || {}).opId, icon: 'handshake', size: 'lg', body: box,
      footer: (api) => [ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close(true) })] });
    function draw() {
      const a = db.get('apoiosCobranca', apoioId); const op = a && db.get('operacoes', a.opId); if (!a || !op) { box.replaceChildren(ui.empty({ icon: 'search', title: 'Pedido não encontrado' })); return; }
      const encerrado = a.status === 'encerrado';
      if (destino === 'sacado' && a.contatoSacado === 'soCedente') destino = 'cedente';
      const modelos = PV.modelosContato(a, destino);
      const texto = ui.input({ type: 'textarea', rows: 4, placeholder: 'Escolha um modelo ou escreva o contato realizado' });
      const dest = ui.segmented({ value: destino, aria: 'Destino do contato', options: a.contatoSacado === 'soCedente' ? [{ value: 'cedente', label: 'Cedente' }] : [{ value: 'cedente', label: 'Cedente' }, { value: 'sacado', label: 'Sacado' }], onChange: (v) => { destino = v; draw(); } });
      const aviso = a.quebraSilencio ? ui.callout({ tone: 'warn', title: 'Quebra o silêncio do programa', text: 'O financiador confirmou de forma reforçada que o sacado pode ser contatado. Use o modelo sem citar taxa, deságio nem valores da cessão.' }) : a.contatoSacado === 'soCedente' ? ui.callout({ tone: 'info', text: 'Este pedido autoriza contato só com o cedente.' }) : null;
      let acaoSel = (modelos[0] || {}).acao || 'contato';
      const registrar = ui.btn('Registrar contato', { variant: 'primary', icon: 'phone', disabled: encerrado, onclick: () => {
        if (!need()) return;
        const r = PV.registrarContato({ apoioId, destino, texto: texto.value, userId: myUserId(), acao: acaoSel });
        if (!r.ok) { ui.toast('Não foi possível registrar', { type: 'error', text: r.erro }); return; }
        ui.toast('Contato registrado', { type: 'success', text: `${destino === 'cedente' ? 'Cedente' : 'Sacado'} avisado com o texto padrão.` }); draw();
      } });
      C.mount(box, [
        ui.kv([['Operação', h('a', { class: 'mono strong', href: '#/ops/empresas/' + op.cedenteId + '?op=' + op.id }, op.id)], ['Financiador', nomeOrg(a.finId)], ['Cedente', nomeOrg(op.cedenteId)], ['Sacado', nomeOrg(a.sacadoId)],
          ['Saldo em aberto', fmt.brl(E.saldoAberto(op))], ['Atraso', fmt.plural(PV.diasAtraso(op), 'dia', 'dias')], ['Regresso', op.regresso ? (op.regressoAcionado ? 'Acionado' : 'Disponível') : 'Operação sem regresso'], ['Contato autorizado', PV.CONTATO_ROTULO[a.contatoSacado]],
          ['Pedido', `${fmt.datetime(a.solicitadoEm)} por ${((db.get('users', a.solicitadoPor) || {}).nome) || 'financiador'}`], ['Prazo da Mesa', encerrado ? '—' : fmt.datetime(a.slaAte)], a.observacao ? ['Observação do financiador', a.observacao] : null], { cols: 2 }),
        aviso,
        encerrado ? ui.callout({ tone: 'info', title: 'Apoio encerrado', text: a.resumoEncerramento || '' }) : h('div.stack.tight',
          h('h4.d13-h', 'Registrar contato'),
          ui.field({ label: 'Destino' }, dest),
          h('div.d13-modelos', modelos.map((mo) => ui.btn(mo.label, { size: 'sm', variant: 'secondary', icon: 'file-text', onclick: () => { texto.value = mo.texto; acaoSel = mo.acao; } }))),
          ui.field({ label: 'Texto do contato', hint: `${destino === 'cedente' ? 'O cedente' : 'O sacado'} recebe um aviso padrão ("a pedido do financiador, a Cedy entrou em contato") e o texto abaixo fica na trilha.`, required: true }, texto),
          h('div.row', registrar, ui.btn('Encerrar apoio', { variant: 'ghost', onclick: async () => {
            if (!need()) return;
            const ok = await ui.confirm({ title: 'Encerrar o apoio?', text: 'O financiador é avisado e o pedido sai da fila.', confirmLabel: 'Encerrar' }); if (!ok) return;
            const r = PV.encerrarApoio({ apoioId, userId: myUserId(), resumo: 'Encerrado pela Mesa.' }); ui.toast(r.ok ? 'Apoio encerrado' : 'Não foi possível encerrar', { type: r.ok ? 'success' : 'error', text: r.ok ? null : r.erro }); draw();
          } }))),
        a.contatos.length ? h('div.stack.tight', h('h4.d13-h', 'Histórico de contatos'), ui.timeline(a.contatos.slice().reverse().map((c) => ({ icon: 'phone', tone: 'blue', title: `${c.acao === 'acordo' ? 'Proposta de acordo' : c.acao === 'lembrete' ? 'Lembrete' : 'Contato'} com ${c.destino === 'cedente' ? 'o cedente' : 'o sacado'}`, text: c.texto, ts: c.ts, actor: ((db.get('users', c.userId) || {}).nome) || 'Mesa' })))) : null]);
    }
    draw();
  }

  function pgCobranca(ctx) {
    let tab = ['apoio', 'regua', 'restricao', 'acordos'].includes(ctx.query.tab) ? ctx.query.tab : 'apoio';
    const abertos = () => db.where('apoiosCobranca', (a) => a.status !== 'encerrado');
    const pendRegua = () => db.where('cobrancas', (c) => c.status === 'aguarda_mesa');
    const restritos = () => db.where('orgs', (o) => o.kind === 'cedente').map((o) => ({ org: o, r: PV.restricao(o.id) })).filter((x) => x.r.ativa);
    const apoioTab = () => {
      const rows = db.all('apoiosCobranca').sort((a, b) => (a.status === 'encerrado') - (b.status === 'encerrado') || a.slaAte - b.slaAte);
      return ui.card({ title: 'Pedidos de apoio à cobrança', subtitle: 'Financiadores com o anexo contratado pedem o apoio caso a caso. A Mesa atende dentro do prazo e registra cada contato.' },
        ui.table({ rows, rowKey: (a) => a.id, onRowClick: (a) => atenderApoio(a.id), empty: ui.empty({ icon: 'handshake', title: 'Nenhum pedido de apoio', text: 'Quando um financiador pedir apoio em operação vencida, o pedido aparece aqui.' }),
          columns: [
            { key: 'op', label: 'Operação', mobile: 'primary', render: (a) => h('div', h('span.mono.strong', a.opId), h('div.small.muted', `${nomeOrg(a.cedenteId)} · sacado ${nomeOrg(a.sacadoId)}`)) },
            { key: 'fin', label: 'Financiador', mobile: 'hide', render: (a) => nomeOrg(a.finId) },
            { key: 'modo', label: 'Contato', render: (a) => h('div.row', ui.badge(PV.CONTATO_ROTULO[a.contatoSacado], a.quebraSilencio ? 'amber' : 'neutral'), a.quebraSilencio ? ui.badge('Quebra o silêncio', 'red') : null) },
            { key: 'sla', label: 'Prazo da Mesa', render: (a) => (a.status === 'encerrado' ? h('span.small.muted', 'encerrado em ' + fmt.date(a.encerradoEm)) : ui.countdown(a.slaAte, { endLabel: 'prazo vencido', icon: 'timer' })) },
            { key: 'st', label: 'Situação', render: (a) => ui.badge(STATUS_APOIO[a.status][0], STATUS_APOIO[a.status][1], { dot: true }) },
            { key: 'ct', label: 'Contatos', align: 'right', mobile: 'hide', render: (a) => h('span.num', a.contatos.length) },
            { key: 'go', label: '', align: 'right', render: (a) => ui.btn(a.status === 'encerrado' ? 'Ver' : 'Atender', { size: 'sm', variant: a.status === 'encerrado' ? 'ghost' : 'primary', onclick: () => atenderApoio(a.id) }) },
          ] }));
    };
    const reguaTab = () => {
      const rows = db.all('cobrancas').filter((c) => c.status === 'aguarda_mesa' || c.responsavel === 'mesa').sort((a, b) => (a.status !== 'aguarda_mesa') - (b.status !== 'aguarda_mesa') || b.previstoPara - a.previstoPara);
      return ui.card({ title: 'Tarefas da régua com responsável Mesa', subtitle: 'Marcos que a régua do financiador ou do programa deixou para a Mesa. Executar envia o aviso e registra na trilha (R1).' },
        ui.table({ rows, rowKey: (c) => c.id, empty: ui.empty({ icon: 'bell-ring', title: 'Nenhuma tarefa da régua', text: 'Os marcos da Mesa aparecem aqui quando chegam à data.' }),
          columns: [
            { key: 'marco', label: 'Marco', mobile: 'primary', render: (c) => h('div', h('strong', PV.rotuloDia(c.dia)), h('div.small.muted', PV.rotuloAcao(c.acao))) },
            { key: 'op', label: 'Operação', render: (c) => h('a', { class: 'mono strong', href: '#/ops/empresas/' + ((db.get('operacoes', c.opId) || {}).cedenteId) + '?op=' + c.opId }, c.opId) },
            { key: 'sac', label: 'Sacado', mobile: 'hide', render: (c) => nomeOrg(c.sacadoId) },
            { key: 'prev', label: 'Previsto', mobile: 'hide', render: (c) => h('span.num', fmt.datetime(c.previstoPara)) },
            { key: 'st', label: 'Situação', render: (c) => ui.badge({ aguarda_mesa: 'Aguardando a Mesa', enviado: 'Executado', cancelado: 'Cancelado' }[c.status] || c.status, c.status === 'aguarda_mesa' ? 'amber' : c.status === 'enviado' ? 'green' : 'neutral', { dot: true }) },
            { key: 'go', label: '', align: 'right', render: (c) => (c.status !== 'aguarda_mesa' ? null : h('div.row', ui.btn('Executar', { size: 'sm', variant: 'primary', onclick: () => { if (!need()) return; const r = PV.executarMarco(c.id, { userId: myUserId() }); ui.toast(r.ok ? 'Marco executado' : 'Não foi possível executar', { type: r.ok ? 'success' : 'error', text: r.ok ? 'Aviso enviado e registrado na trilha.' : r.erro }); } }),
              ui.btn('Dispensar', { size: 'sm', variant: 'ghost', onclick: async () => { if (!need()) return; if (!await ui.confirm({ title: 'Dispensar o marco?', text: 'O aviso não será enviado. A decisão fica na trilha.', confirmLabel: 'Dispensar' })) return; const r = PV.rejeitarMarco(c.id, { userId: myUserId(), motivo: 'Dispensado pela Mesa' }); ui.toast(r.ok ? 'Marco dispensado' : 'Não foi possível dispensar', { type: r.ok ? 'success' : 'error', text: r.ok ? null : r.erro }); } }))) },
          ] }));
    };
    const restricaoTab = () => {
      const rows = restritos();
      return ui.card({ title: 'Cedentes com restrição por atraso', subtitle: 'Regra de restrição conforme o parâmetro do cedente ou do programa: desligado, só avisa ou bloqueia.' },
        ui.table({ rows, rowKey: (x) => x.org.id, empty: ui.empty({ icon: 'circle-check', title: 'Nenhum cedente restrito', text: 'Sem operação vencida acima do gatilho configurado.' }),
          columns: [
            { key: 'ced', label: 'Cedente', mobile: 'primary', render: (x) => h('a', { href: '#/ops/empresas/' + x.org.id, class: 'strong' }, x.org.fantasia || x.org.nome) },
            { key: 'ops', label: 'Operações vencidas', render: (x) => h('div', x.r.operacoes.map((o) => h('div.small', `${o.opId} · ${fmt.brl(o.saldo)} · ${o.dias} dias`))) },
            { key: 'modo', label: 'Efeito', render: (x) => ui.badge(x.r.bloqueando ? 'Bloqueia' : x.r.liberadoAte ? 'Exceção ativa' : 'Só avisa', x.r.bloqueando ? 'red' : x.r.liberadoAte ? 'blue' : 'amber', { dot: true }) },
            { key: 'cred', label: 'Credor', mobile: 'hide', render: (x) => x.r.credores.map(nomeOrg).join(', ') },
            { key: 'go', label: '', align: 'right', render: (x) => (x.r.modo === 'bloqueia' ? ui.btn('Liberar exceção', { size: 'sm', variant: 'secondary', onclick: () => pvUI.excecaoModal(x.org) }) : null) },
          ] }));
    };
    const page = ui.live(['apoiosCobranca', 'cobrancas', 'operacoes', 'orgs', 'cobranca-aba', 'repactuacoes'], () => {
      const venc = db.where('operacoes', (o) => ['vencida', 'parcial'].includes(o.status));
      const sla = abertos().filter((a) => a.status === 'aberto' && a.slaAte < now()).length;
      const tabs = ui.tabs({ value: tab, items: [{ id: 'apoio', label: 'Apoio à cobrança', icon: 'handshake', count: abertos().length }, { id: 'regua', label: 'Régua', icon: 'bell-ring', count: pendRegua().length }, { id: 'restricao', label: 'Restrições', icon: 'ban', count: restritos().length }, { id: 'acordos', label: 'Acordos', icon: 'file-signature', count: C.repUI.mesaContagem() }], onChange: (v) => { tab = v; C.store.emit('cobranca-aba'); } });
      return h('div.stack',
        h('div.grid.g4.keep2',
          ui.kpi({ label: 'Pedidos de apoio abertos', display: String(abertos().length), icon: 'handshake', tone: 'blue', hint: sla ? fmt.plural(sla, 'com prazo vencido', 'com prazo vencido') : 'dentro do prazo' }),
          ui.kpi({ label: 'Tarefas da régua', display: String(pendRegua().length), icon: 'bell-ring', tone: pendRegua().length ? 'amber' : 'green', hint: 'aguardando a Mesa' }),
          ui.kpi({ label: 'Operações vencidas', display: String(venc.length), icon: 'triangle-alert', tone: venc.length ? 'red' : 'green', hint: fmt.brl(C.sum(venc, (o) => E.saldoAberto(o)), { round: true }) }),
          ui.kpi({ label: 'Cedentes restritos', display: String(restritos().length), icon: 'ban', tone: restritos().length ? 'amber' : 'green', hint: 'por operação vencida' })),
        tabs, tab === 'apoio' ? apoioTab() : tab === 'regua' ? reguaTab() : tab === 'acordos' ? C.repUI.mesaTab() : restricaoTab());
    });
    return h('div.stack.ops-page.d13-page',
      ui.pageHeader({ eyebrow: 'Mesa Cedy · pós-vencimento', title: 'Cobrança', subtitle: 'Apoio à cobrança contratado pelos financiadores, tarefas da régua e restrições a cedentes. Nada aqui move dinheiro.', actions: [ui.btn('Ver trilha', { variant: 'secondary', icon: 'scroll-text', route: '/ops/trilha' })] }),
      page);
  }

  C.router.register([{ path: '/ops/cobranca', roles: ['ops'], title: 'Cobrança', render: pgCobranca }]);
})();
