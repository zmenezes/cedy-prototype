/* Cedy, telas da repactuação (RP): cartão do cedente (pedir, aceitar, pagar parcela), cartão do financiador (propor, retirar),
   aba "Acordos" da Mesa em /ops/cobranca. Todo valor de regra vem de E.rep / E.par (nunca fixo aqui).
   Exposto em C.repUI. Decisões: docs/arquitetura-cedy/07-repactuacao.md */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine;
  const REP = E.rep;
  const PV = E.pv;
  const now = () => C.clock.now();
  const brl = (v) => fmt.brl(v);
  const myUserId = () => (session.get() || {}).userId;
  const nomeOrg = (id) => { const o = id && db.get('orgs', id); return o ? (o.fantasia || o.nome) : (id || ''); };
  const ATIVOS = ['solicitada', 'proposta', 'vigente'];
  const repUI = (C.repUI = {});
  const gate = (perm, props) => Object.assign({}, props, C.can(perm) ? {} : { disabled: true, title: C.cannotMsg(perm) });

  const selo = (r) => { const s = REP.STATUS[r.status] || [r.status, 'neutral']; return ui.badge(s[0], s[1], { dot: true }); };
  const formato = (t) => (t.tipo === 'prorrogacao' ? 'Prorrogação em 1 parcela' : `Parcelamento em ${t.n} parcelas`);

  /* ------------------------------ peças comuns ----------------------------- */
  function parcelasTable(r) {
    const t = r.termos; const vig = r.status === 'vigente';
    return ui.table({ dense: true, pageSize: 0, rows: t.parcelas, rowKey: (p) => p.n, columns: [
      { key: 'n', label: 'Parcela', mobile: 'primary', render: (p) => h('strong', `${p.n} de ${t.n}`) },
      { key: 'vence', label: 'Vencimento', render: (p) => h('span.num', fmt.date(p.vence)) },
      { key: 'amort', label: 'Principal', align: 'right', mobile: 'hide', render: (p) => h('span.num', brl(p.amort)) },
      { key: 'juros', label: 'Juros', align: 'right', mobile: 'hide', render: (p) => h('span.num', brl(p.juros)) },
      { key: 'valor', label: 'Valor', align: 'right', render: (p) => h('strong.num', brl(p.valor)) },
      { key: 'st', label: 'Situação', render: (p) => (p.status === 'paga' ? ui.badge('Paga em ' + fmt.date(p.pagaEm), 'green', { dot: true }) : p.status === 'abatida' ? ui.badge('Abatida: o sacado pagou', 'neutral', { dot: true }) : vig ? (p.vence < now() ? ui.badge('Em atraso', 'red', { dot: true }) : ui.badge('A pagar', 'blue', { dot: true })) : ui.badge('Prevista', 'neutral')) },
    ], empty: h('span') });
  }
  repUI.parcelasTable = parcelasTable;

  function termosKv(t) {
    const b = t.base; const m = (v) => h('span.nowrap', brl(v));
    return ui.kv([
      ['Formato', formato(t)],
      [b.origem === 'recompra' ? 'Recompra devida (saldo)' : 'Saldo em aberto', m(b.saldo)],
      ['Multa e mora do atraso, pagas pelo cedente', m(b.encargos)],
      t.descontoValor > 0 ? ['Desconto do financiador sobre multa e mora', h('span.nowrap', `−${brl(t.descontoValor)} (${PV.pct(t.descontoPct)})`)] : null,
      ['Valor parcelado', m(t.valorParcelado)],
      ['Juros do acordo', PV.marcaInferencia('repactuacao.jurosPctAm', `${PV.pct(t.jurosPctAm)} a.m. sobre o saldo devedor`) + ` · ${brl(t.jurosTotal)} no total`],
      ['Total a pagar', h('strong.nowrap', brl(t.totalAtual != null ? t.totalAtual : t.total))],
      t.totalAtual != null && t.totalAtual < t.total ? ['Total aceito', h('span.nowrap', brl(t.total))] : null,
      ['Primeira parcela', fmt.date(t.primeira)],
      ['Última parcela', `${fmt.date(t.ultima)} (${fmt.plural(t.prazoDias, 'dia', 'dias')} a partir de hoje)`],
    ], { class: 'rep-termos' });
  }

  /** O que muda e o que não muda com o acordo. par: limites vigentes ou o snapshot da proposta. */
  function efeitos(par) {
    const tol = par.toleranciaQuebraDiasUteis;
    return h('div.stack.tight.rep-efeitos', h('div.small.strong', 'O que o acordo muda'),
      h('ul', [
        'O título, o sacado e a cessão não mudam. O financiador continua titular do crédito até a última parcela.',
        'Se o sacado pagar o título, o acordo se extingue e a Mesa reembolsa ao cedente o principal que ele já tiver pago em parcelas.',
        'Com o acordo vigente o regresso fica suspenso e a régua de cobrança para' + (par.liberaRestricao ? '; a restrição por atraso do cedente é liberada.' : '; a restrição por atraso do cedente continua.'),
        `Parcela não paga até ${fmt.plural(tol, 'dia útil', 'dias úteis')} depois do vencimento quebra o acordo: o regresso volta, a recompra do saldo restante passa a ser devida e a restrição por atraso volta.`,
      ].map((x) => h('li.small', x))),
      h('p.small.muted', PV.marcaInferencia('repactuacao.jurosPctAm', 'Regras do piloto, parametrizadas por programa e financiador; a base contratual depende da minuta (P40) e de parecer.')));
  }

  function historico(op) {
    const hist = REP.de(op.id).filter((r) => !ATIVOS.includes(r.status));
    if (!hist.length) return null;
    return ui.card({ title: 'Acordos anteriores', subtitle: 'Desta operação', class: 'rep-hist' }, h('div.list', hist.map((r) => h('div.list-item', selo(r),
      h('div.grow', h('strong', r.termos ? formato(r.termos) : 'Pedido de acordo'), h('div.small.muted', r.id + ' · ' + resumoEncerramento(r))), h('span.small.muted', fmt.date(r.encerradaEm || r.criadaEm))))));
  }
  function resumoEncerramento(r) {
    if (r.status === 'quebrada') return `parcela ${r.quebra.parcela} não paga; recompra de ${brl(r.quebra.valor)} voltou`;
    if (r.status === 'quitada') return `${brl(r.termos.totalAtual != null ? r.termos.totalAtual : r.termos.total)} pagos`;
    if (r.status === 'extinta') return r.reembolso ? `sacado pagou; reembolso de ${brl(r.reembolso.valor)} ${r.reembolso.status === 'pendente' ? 'pendente na Mesa' : 'devolvido'}` : 'sacado pagou o título';
    if (r.status === 'recusada') return `recusado pelo ${r.recusa.quem}: ${r.recusa.motivo}`;
    if (r.status === 'expirada') return 'proposta sem aceite no prazo';
    return 'retirado';
  }

  /* ------------------------------- modais comuns --------------------------- */
  async function recusarModal(r, quem) {
    const motivo = ui.input({ type: 'textarea', placeholder: quem === 'cedente' ? 'Ex.: prefiro pagar à vista na data da recompra' : 'Ex.: o cedente tem histórico de atraso e não aceito parcelar' });
    const fm = ui.field({ label: 'Motivo', required: true, hint: 'A outra parte é avisada e o motivo fica na trilha.' }, motivo);
    const m = ui.modal({ title: quem === 'cedente' ? 'Recusar a proposta de acordo' : 'Recusar o pedido de acordo', subtitle: r.opId, icon: 'x', size: 'sm', body: fm,
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Recusar', { variant: 'danger', onclick: () => {
        const x = REP.recusar({ repId: r.id, userId: myUserId(), motivo: motivo.value });
        if (!x.ok) { fm.setError(x.erro); return; }
        ui.toast(quem === 'cedente' ? 'Proposta recusada' : 'Pedido recusado', { type: 'success' }); api.close(true);
      } })] });
    await m.promise;
  }

  async function retirar(r, rotulo) {
    if (!await ui.confirm({ title: `Retirar ${rotulo}?`, text: 'A outra parte é avisada. Você pode enviar outro depois.', confirmLabel: 'Retirar' })) return;
    const x = REP.cancelar({ repId: r.id, userId: myUserId() });
    ui.toast(x.ok ? 'Retirado' : 'Não foi possível retirar', { type: x.ok ? 'success' : 'error', text: x.ok ? null : x.erro });
  }

  /* =============================== cedente ================================ */
  async function pedirModal(op) {
    const L = REP.limites(op);
    const n = ui.numeric({ value: Math.min(2, L.parcelasMax), decimals: 0, min: 1, max: L.parcelasMax, suffix: 'parcelas', aria: 'Parcelas desejadas' });
    const motivo = ui.input({ type: 'textarea', placeholder: 'Ex.: o sacado atrasou por problema de caixa e vai pagar em 30 dias; peço parcelar o que devo.' });
    const fn = ui.field({ label: 'Parcelas que você gostaria', hint: `De 1 a ${L.parcelasMax}. Com 1 parcela é uma prorrogação.` }, n);
    const fm = ui.field({ label: 'Motivo', required: true, hint: 'Mínimo de 10 caracteres. O financiador lê o motivo antes de decidir.' }, motivo);
    const m = ui.modal({ title: 'Pedir acordo ao financiador', subtitle: `${op.id} · ${nomeOrg(op.financiadorId)}`, icon: 'handshake', size: 'md',
      body: h('div.stack.tight',
        ui.callout({ tone: 'info', title: 'Quem decide é o financiador', text: 'Você só faz o pedido. Ele responde com valores e prazos, ou recusa. Até lá a recompra e a restrição por atraso seguem como estão.' }),
        fn, fm, h('p.small.muted', `Limites do seu financiador: até ${L.parcelasMax} parcelas, primeira em até ${L.primeiraParcelaDiasMax} dias e prazo total de até ${L.prazoTotalDiasMax} dias.`)),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Enviar pedido', { variant: 'primary', icon: 'send', onclick: () => {
        const x = REP.solicitar({ opId: op.id, userId: myUserId(), parcelas: n.value || 1, motivo: motivo.value });
        if (!x.ok) { if (/motivo/i.test(x.erro)) fm.setError(x.erro); else if (/parcelas/i.test(x.erro)) fn.setError(x.erro); else ui.toast('Não foi possível pedir', { type: 'error', text: x.erro }); return; }
        ui.toast('Pedido enviado', { type: 'success', text: `${nomeOrg(op.financiadorId)} foi avisado.` }); api.close(true);
      } })] });
    await m.promise;
  }

  async function aceitarModal(r) {
    const m = ui.modal({ title: 'Aceitar o acordo', subtitle: `${r.opId} · ${r.id}`, icon: 'handshake', size: 'lg',
      body: h('div.stack.tight', termosKv(r.termos), parcelasTable(r), efeitos(r.parametros),
        h('p.small.muted', 'Ao aceitar, o aceite fica na trilha com os termos que você viu aqui. Texto do termo ilustrativo; o modelo definitivo depende de parecer (P13).')),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Aceitar acordo', { variant: 'primary', icon: 'check', onclick: () => {
        const x = REP.aceitar({ repId: r.id, userId: myUserId() });
        if (!x.ok) { ui.toast('Não foi possível aceitar', { type: 'error', text: x.erro }); return; }
        ui.toast('Acordo aceito', { type: 'success', text: `Primeira parcela em ${fmt.date(r.termos.primeira)}.` }); api.close(true);
      } })] });
    await m.promise;
  }

  async function pagarParcela(r) {
    const p = REP.proximaParcela(r); if (!p) return;
    const ok = await ui.confirm({ title: `Pagar a parcela ${p.n} de ${r.termos.n}?`, icon: 'banknote', confirmLabel: 'Pagar parcela',
      text: p.n === r.termos.n ? 'É a última parcela: os títulos voltam para você e a operação fica recomprada.' : 'O repasse ao financiador é agendado em 1 dia útil.',
      children: ui.kv([['Principal', brl(p.amort)], ['Juros', brl(p.juros)], ['Total da parcela', h('strong', brl(p.valor))], ['Vencimento', fmt.date(p.vence)]]) });
    if (!ok) return;
    const x = REP.pagarParcela({ repId: r.id, userId: myUserId() });
    ui.toast(x.ok ? (x.quitado ? 'Acordo quitado' : 'Parcela paga') : 'Não foi possível pagar', { type: x.ok ? 'success' : 'error', text: x.ok ? null : x.erro });
  }

  repUI.cedenteCard = function (op0) {
    if (!(['vencida', 'parcial'].includes(op0.status) || REP.de(op0.id).length)) return null;
    return ui.live(['repactuacoes', 'operacoes', 'parametros'], () => {
      const op = db.get('operacoes', op0.id) || op0; const r = REP.ativa(op.id); const fin = nomeOrg(op.financiadorId);
      const hist = historico(op); const out = [];
      if (r && r.status === 'proposta') {
        out.push(ui.card({ title: 'Proposta de acordo do financiador', subtitle: `${r.id} · ${fin}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight',
            ui.callout({ tone: 'warn', icon: 'handshake', title: formato(r.termos), text: `${fin} propôs pagar ${brl(r.termos.total)} em ${r.termos.n === 1 ? 'uma parcela' : r.termos.n + ' parcelas'}. Responda até ${fmt.date(r.proposta.validadeAte)}; depois a proposta expira.`, actions: ui.countdown(r.proposta.validadeAte, { prefix: 'expira em', endLabel: 'expirada', icon: 'timer', warnMs: 86400000 }) }),
            r.proposta.obs ? h('p.small', h('strong', 'Observação do financiador: '), r.proposta.obs) : null,
            termosKv(r.termos), parcelasTable(r), efeitos(r.parametros),
            h('div.row', ui.btn('Aceitar acordo', gate('aceitar', { variant: 'primary', icon: 'check', onclick: () => aceitarModal(r) })), ui.btn('Recusar', gate('aceitar', { variant: 'ghost', onclick: () => recusarModal(r, 'cedente') }))))));
      } else if (r && r.status === 'solicitada') {
        out.push(ui.card({ title: 'Pedido de acordo enviado', subtitle: `${r.id} · ${fin}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight', ui.callout({ tone: 'info', title: 'Aguardando o financiador', text: `Você pediu ${r.solicitacao.parcelas === 1 ? 'uma prorrogação' : r.solicitacao.parcelas + ' parcelas'} em ${fmt.datetime(r.solicitacao.em)}. Ele responde com uma proposta de valores e prazos, ou recusa.` }),
            h('p.small', h('strong', 'Seu motivo: '), r.solicitacao.motivo), h('div.row', ui.btn('Retirar pedido', gate('operar', { variant: 'ghost', size: 'sm', onclick: () => retirar(r, 'o pedido') }))))));
      } else if (r && r.status === 'vigente') {
        const p = REP.proximaParcela(r); const atraso = p && p.vence < now();
        out.push(ui.card({ title: 'Acordo de pagamento vigente', subtitle: `${r.id} · ${formato(r.termos)} com ${fin}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight',
            p ? ui.callout({ tone: atraso ? 'error' : 'info', icon: 'calendar-days', title: `Próxima parcela: ${p.n} de ${r.termos.n}, ${brl(p.valor)}`, text: atraso ? `Venceu em ${fmt.date(p.vence)}. O acordo quebra se não for paga até ${fmt.date(C.cal.addUteis(p.vence, r.parametros.toleranciaQuebraDiasUteis))}.` : `Vence em ${fmt.date(p.vence)}. Você pode pagar antes, sem desconto de juros.` }) : null,
            parcelasTable(r), termosKv(r.termos), efeitos(r.parametros),
            p ? h('div.row', ui.btn(`Pagar parcela ${p.n}`, gate('pagar', { variant: 'primary', icon: 'banknote', onclick: () => pagarParcela(r) }))) : null)));
      } else if (['vencida', 'parcial'].includes(op.status)) {
        const el = REP.elegibilidade(op);
        if (el.ok) out.push(ui.card({ title: 'Acordo de pagamento', subtitle: 'Prorrogação ou parcelamento da recompra', class: 'rep-card' },
          h('div.stack.tight', h('p.small', `Se você não consegue pagar no prazo, peça a ${fin} um acordo: uma prorrogação ou um parcelamento. Quem decide é o financiador, que responde com os valores. O título e o sacado não mudam.`),
            h('p.small.muted', `Até ${el.limites.parcelasMax} parcelas, primeira em até ${el.limites.primeiraParcelaDiasMax} dias e prazo total de até ${el.limites.prazoTotalDiasMax} dias.`),
            h('div.row', ui.btn('Pedir acordo ao financiador', gate('operar', { variant: 'secondary', icon: 'handshake', onclick: () => pedirModal(op) }))))));
        else if (el.codigo === 'LIMITE') out.push(ui.callout({ tone: 'info', title: 'Sem novo acordo', text: el.erro }));
      }
      if (hist) out.push(hist);
      return out;
    }, { class: 'rep-live' });
  };

  /* ============================== financiador ============================= */
  async function proporModal(op, pedido) {
    const L = REP.limites(op);
    const hoje = C.cal.startOfDay(now());
    const st = { n: pedido ? pedido.solicitacao.parcelas : Math.min(2, L.parcelasMax), primeira: C.cal.toUtil(C.cal.addDays(hoje, Math.min(10, L.primeiraParcelaDiasMax))), desc: 0 };
    const box = h('div.stack.tight');
    const draw = () => {
      const sim = REP.simular(op, { n: st.n, primeira: st.primeira, descontoPct: st.desc });
      if (!sim.ok) { C.mount(box, ui.callout({ tone: 'warn', title: 'Ajuste os termos', text: sim.erros.join(' ') })); return; }
      C.mount(box, h('div.stack.tight', termosKv(sim), parcelasTable({ termos: sim, status: 'proposta' }), efeitos(L)));
    };
    const nIn = ui.numeric({ value: st.n, decimals: 0, min: 1, max: L.parcelasMax, suffix: 'parcelas', aria: 'Parcelas', onInput: (v) => { st.n = v; draw(); } });
    const pIn = ui.date({ value: st.primeira, min: C.cal.addDays(hoje, 1), max: C.cal.addDays(hoje, L.primeiraParcelaDiasMax), onlyUtil: true, aria: 'Primeira parcela', onChange: (v) => { st.primeira = v; draw(); } });
    const dIn = ui.numeric({ value: 0, decimals: 0, min: 0, max: L.descontoMaxPctEncargos, suffix: '% da multa e mora', aria: 'Desconto', onInput: (v) => { st.desc = v || 0; draw(); } });
    const obs = ui.input({ type: 'textarea', placeholder: 'Opcional. Ex.: condição válida só com a primeira parcela em dia.' });
    const fo = ui.field({ label: 'Observação para o cedente', optional: true }, obs);
    draw();
    const m = ui.modal({ title: pedido ? 'Responder ao pedido com uma proposta' : 'Propor acordo ao cedente', subtitle: `${op.id} · ${nomeOrg(op.cedenteId)}`, icon: 'handshake', size: 'lg',
      body: h('div.stack.tight',
        pedido ? ui.callout({ tone: 'info', title: `O cedente pediu ${pedido.solicitacao.parcelas === 1 ? 'uma prorrogação' : pedido.solicitacao.parcelas + ' parcelas'}`, text: pedido.solicitacao.motivo }) : null,
        h('div.grid.g3', ui.field({ label: 'Parcelas', hint: `1 a ${L.parcelasMax}` }, nIn), ui.field({ label: 'Primeira parcela', hint: `Até ${L.primeiraParcelaDiasMax} dias` }, pIn), ui.field({ label: 'Desconto', hint: `Só sobre multa e mora, até ${L.descontoMaxPctEncargos}%` }, dIn)),
        box, fo),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Enviar proposta', { variant: 'primary', icon: 'send', onclick: () => {
        const x = REP.propor({ opId: op.id, userId: myUserId(), n: st.n, primeira: st.primeira, descontoPct: st.desc, obs: obs.value });
        if (!x.ok) { ui.toast('Não foi possível propor', { type: 'error', text: x.erro }); return; }
        ui.toast('Proposta enviada', { type: 'success', text: `${nomeOrg(op.cedenteId)} tem até ${fmt.date(x.repactuacao.proposta.validadeAte)} para responder.` }); api.close(true);
      } })] });
    await m.promise;
  }

  repUI.financiadorCard = function (op0) {
    if (!(['vencida', 'parcial'].includes(op0.status) || REP.de(op0.id).length)) return null;
    return ui.live(['repactuacoes', 'operacoes', 'parametros'], () => {
      const op = db.get('operacoes', op0.id) || op0; const r = REP.ativa(op.id); const ced = nomeOrg(op.cedenteId);
      const hist = historico(op); const out = [];
      if (r && r.status === 'solicitada') {
        out.push(ui.card({ title: 'Pedido de acordo do cedente', subtitle: `${r.id} · ${ced}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight', ui.callout({ tone: 'warn', icon: 'handshake', title: `${ced} pediu ${r.solicitacao.parcelas === 1 ? 'uma prorrogação' : r.solicitacao.parcelas + ' parcelas'}`, text: r.solicitacao.motivo }),
            h('p.small.muted', `Pedido em ${fmt.datetime(r.solicitacao.em)}. Você decide: envie uma proposta com os valores ou recuse.`),
            h('div.row', ui.btn('Propor acordo', gate('operar', { variant: 'primary', icon: 'handshake', onclick: () => proporModal(op, r) })), ui.btn('Recusar pedido', gate('operar', { variant: 'ghost', onclick: () => recusarModal(r, 'financiador') }))))));
      } else if (r && r.status === 'proposta') {
        out.push(ui.card({ title: 'Proposta de acordo enviada', subtitle: `${r.id} · ${ced}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight', ui.callout({ tone: 'info', title: 'Aguardando o cedente', text: `${formato(r.termos)}, total de ${brl(r.termos.total)}. Validade até ${fmt.date(r.proposta.validadeAte)}.`, actions: ui.countdown(r.proposta.validadeAte, { prefix: 'expira em', endLabel: 'expirada', icon: 'timer', warnMs: 86400000 }) }),
            termosKv(r.termos), parcelasTable(r), h('div.row', ui.btn('Retirar proposta', gate('operar', { variant: 'ghost', size: 'sm', onclick: () => retirar(r, 'a proposta') }))))));
      } else if (r && r.status === 'vigente') {
        const p = REP.proximaParcela(r);
        out.push(ui.card({ title: 'Acordo de pagamento vigente', subtitle: `${r.id} · ${formato(r.termos)} com ${ced}`, class: 'rep-card', actions: [selo(r)] },
          h('div.stack.tight', ui.callout({ tone: 'info', icon: 'rotate-ccw', title: 'Regresso suspenso', text: 'Enquanto o acordo vigorar você não aciona o regresso e a régua de cobrança fica parada. Se uma parcela não for paga na tolerância, o regresso volta com a recompra do saldo restante.' }),
            p ? h('p.small', `Próxima parcela: ${p.n} de ${r.termos.n}, ${brl(p.valor)}, em ${fmt.date(p.vence)}.`) : null,
            parcelasTable(r), termosKv(r.termos))));
      } else if (['vencida', 'parcial'].includes(op.status)) {
        const el = REP.elegibilidade(op);
        if (el.ok) out.push(ui.card({ title: 'Acordo de pagamento (repactuação)', subtitle: 'Prorrogação ou parcelamento', class: 'rep-card' },
          h('div.stack.tight', h('p.small', 'Se o cedente não consegue pagar no prazo, você pode propor uma prorrogação ou um parcelamento. O título e o sacado não mudam; o regresso fica suspenso enquanto o acordo vigorar e volta se uma parcela falhar.'),
            h('p.small.muted', `Até ${el.limites.parcelasMax} parcelas, primeira em até ${el.limites.primeiraParcelaDiasMax} dias, prazo total de até ${el.limites.prazoTotalDiasMax} dias e desconto de até ${PV.pct(el.limites.descontoMaxPctEncargos)} sobre multa e mora (nunca sobre o principal).`),
            h('div.row', ui.btn('Propor acordo', gate('operar', { variant: 'secondary', icon: 'handshake', onclick: () => proporModal(op, null) }))))));
        else if (el.codigo === 'LIMITE') out.push(ui.callout({ tone: 'info', title: 'Sem novo acordo', text: el.erro }));
      }
      if (hist) out.push(hist);
      return out;
    }, { class: 'rep-live' });
  };

  /* ================================== Mesa ================================ */
  async function reembolsoModal(r) {
    const obs = ui.input({ type: 'textarea', placeholder: 'Ex.: Pix de devolução enviado em 12/01 pelo financiador, comprovante anexado ao chamado.' });
    const m = ui.modal({ title: 'Registrar reembolso ao cedente', subtitle: `${r.opId} · ${nomeOrg(r.cedenteId)}`, icon: 'rotate-ccw', size: 'sm',
      body: h('div.stack.tight', ui.callout({ tone: 'info', text: `O sacado pagou o título depois de o cedente pagar parcelas. Devolver ${brl(r.reembolso.valor)} de principal ao cedente. Juros e encargos pagos ficam com o financiador.` }), ui.field({ label: 'Como foi devolvido', optional: true }, obs)),
      footer: (api) => [ui.btn('Voltar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Registrar reembolso', { variant: 'primary', onclick: () => {
        if (!C.can('ops.conciliar')) { ui.toast('Sem permissão', { type: 'warn', text: C.cannotMsg('ops.conciliar') }); return; }
        const x = REP.registrarReembolso({ repId: r.id, userId: myUserId(), observacao: obs.value });
        ui.toast(x.ok ? 'Reembolso registrado' : 'Não foi possível registrar', { type: x.ok ? 'success' : 'error', text: x.ok ? 'Cedente e financiador foram avisados.' : x.erro }); if (x.ok) api.close(true);
      } })] });
    await m.promise;
  }

  function detalheMesa(id) {
    const r = db.get('repactuacoes', id); if (!r) return;
    const op = db.get('operacoes', r.opId);
    ui.drawer({ title: `Acordo ${r.id}`, subtitle: `${r.opId} · ${nomeOrg(r.cedenteId)} com ${nomeOrg(r.finId)}`, icon: 'handshake', size: 'lg',
      body: h('div.stack', h('div.row', selo(r), r.origem === 'cedente' ? ui.badge('Pedido do cedente', 'neutral') : ui.badge('Iniciativa do financiador', 'neutral')),
        r.solicitacao ? h('p.small', h('strong', 'Pedido do cedente: '), `${r.solicitacao.parcelas} parcela(s). ${r.solicitacao.motivo}`) : null,
        r.termos ? h('div.stack.tight', termosKv(r.termos), parcelasTable(r), efeitos(r.parametros)) : h('p.small.muted', 'Ainda sem proposta do financiador.'),
        r.reembolso ? ui.callout({ tone: r.reembolso.status === 'pendente' ? 'warn' : 'success', title: r.reembolso.status === 'pendente' ? 'Reembolso pendente' : 'Reembolso devolvido', text: `${brl(r.reembolso.valor)} de principal pago em duplicidade pelo cedente.` + (r.reembolso.observacao ? ' ' + r.reembolso.observacao : '') }) : null,
        op ? ui.card({ title: 'Linha do tempo do atraso', subtitle: 'Mesa vê tudo; a Mesa não decide o acordo' }, ui.timeline(PV.linhaDoTempo(op, 'mesa').itens.map((i) => ({ icon: i.icon, tone: i.tone, title: i.title, text: i.text, ts: i.ts })))) : null) });
  }

  repUI.mesaTab = function () {
    const rows = db.all('repactuacoes').sort((a, b) => (ATIVOS.includes(b.status) - ATIVOS.includes(a.status)) || b.criadaEm - a.criadaEm);
    return ui.card({ title: 'Acordos de repactuação', subtitle: 'Pedidos, propostas e acordos entre cedentes e financiadores. A Mesa acompanha e registra reembolsos; quem decide é o financiador.' },
      ui.table({ rows, rowKey: (r) => r.id, onRowClick: (r) => detalheMesa(r.id), empty: ui.empty({ icon: 'handshake', title: 'Nenhum acordo', text: 'Quando um cedente pedir ou um financiador propor acordo sobre operação vencida, ele aparece aqui.' }),
        columns: [
          { key: 'op', label: 'Operação', mobile: 'primary', render: (r) => h('div', h('span.mono.strong', r.opId), h('div.small.muted', `${nomeOrg(r.cedenteId)} com ${nomeOrg(r.finId)}`)) },
          { key: 'fmt', label: 'Formato', mobile: 'hide', render: (r) => (r.termos ? formato(r.termos) : `Pedido: ${r.solicitacao.parcelas} parcela(s)`) },
          { key: 'tot', label: 'Total', align: 'right', mobile: 'hide', render: (r) => (r.termos ? h('span.num', brl(r.termos.total)) : '—') },
          { key: 'prox', label: 'Próxima parcela', mobile: 'hide', render: (r) => { const p = r.status === 'vigente' ? REP.proximaParcela(r) : null; return p ? h('span.num', `${p.n}/${r.termos.n} em ${fmt.date(p.vence)}`) : '—'; } },
          { key: 'st', label: 'Situação', render: (r) => h('div.row', selo(r), r.reembolso && r.reembolso.status === 'pendente' ? ui.badge('Reembolso pendente', 'amber') : null) },
          { key: 'go', label: '', align: 'right', render: (r) => (r.reembolso && r.reembolso.status === 'pendente' ? ui.btn('Registrar reembolso', { size: 'sm', variant: 'primary', onclick: () => reembolsoModal(r) }) : ui.btn('Ver', { size: 'sm', variant: 'ghost', onclick: () => detalheMesa(r.id) })) },
        ] }));
  };

  repUI.mesaContagem = () => db.where('repactuacoes', (r) => ATIVOS.includes(r.status) || (r.reembolso && r.reembolso.status === 'pendente')).length;

  /** Selo curto para listas (carteira do financiador): situação do acordo ativo da operação. */
  repUI.seloCarteira = function (op) {
    const r = REP.ativa(op.id); if (!r) return null;
    const [txt, tone] = r.status === 'vigente' ? ['Acordo vigente', 'green'] : r.status === 'proposta' ? ['Acordo proposto', 'blue'] : ['Acordo pedido', 'amber'];
    return ui.badge(txt, tone, { dot: true });
  };

  /* Em operação vencida os cartões entram nas seções de atraso (C.pvUI.cedenteVencida / financiadorVencida); aqui só o histórico de operações já encerradas. */
  const encerrada = (op) => !['vencida', 'parcial'].includes(op.status);
  C.ext.add('operacao.cedente', (op) => (encerrada(op) ? repUI.cedenteCard(op) : null));
  C.ext.add('operacao.financiador', (op) => (encerrada(op) ? repUI.financiadorCard(op) : null));
})();
