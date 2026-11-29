/* =========================================================================
   Cedy, "Contratos e termos" (D14): pacote contratual modular versionado.
   Rotas: /<perfil>/contratos (cedente, financiador, sacado, originador),
   /ops/contratos (matriz de aceites e publicação de versão, aprovação em dois passos).
   Também expõe C.contratosUI (linha de termos em vigor, drawer do módulo, faixa de aceite pendente).
   Prefixo CSS: d14-.
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine;
  const U = (C.contratosUI = {});
  const now = () => C.clock.now();
  const sessOrg = () => { const s = session.get(); return s ? db.get('orgs', s.orgId) : null; };
  const sessUser = () => { const s = session.get(); return s ? db.get('users', s.userId) : null; };
  const isAdmin = () => { const u = sessUser(); return !!u && u.perfil === 'admin'; };
  const nome = (id) => { const u = id && db.get('users', id); return u ? u.nome : '—'; };
  const rotaContratos = () => { const o = sessOrg(); if (!o) return '/'; return '/' + (o.kind === 'cedy' ? 'ops' : o.kind) + '/contratos'; };

  /* ----------------------------- linha de termos ---------------------------- */
  /** "Ao aceitar, valem: Contrato-mãe do cedente v1.0 · …" com link para ler cada módulo. textos: ["Título vX", ...] */
  U.termosEmVigor = function (textos, prefixo) {
    if (!textos || !textos.length) return null;
    const mods = E.pac.modulos();
    const itens = textos.map((t, i) => {
      const m = mods.find((x) => t.indexOf(x.titulo) === 0);
      const link = m ? h('a', { class: 'link', href: '#', onclick: (e) => { e.preventDefault(); U.verModulo(m.id); } }, t) : h('span', t);
      return h('span', i ? ' · ' : '', link);
    });
    return h('p.small.d14-termos', h('span.muted', (prefixo || 'Termos em vigor') + ': '), itens, ' ', h('span.muted', '(clique para ler)'));
  };

  /* ----------------------------- módulo (drawer) ---------------------------- */
  U.verModulo = function (moduloId, o) {
    o = o || {};
    const m = db.get('modulosContrato', moduloId); if (!m) return;
    const org = sessOrg();
    const v = o.versao ? m.versoes.find((x) => x.versao === o.versao) : E.pac.versaoVigente(moduloId);
    if (!v) return;
    const ctxPar = org ? { orgId: org.id } : {};
    const estado = org && org.kind !== 'cedy' ? E.pac.estado(org.id).find((e) => e.modulo.id === moduloId) : null;
    const aceitaveis = estado && (estado.status === 'pendente' || (estado.status === 'opcional' && m.adesao === 'opcional')) && v === E.pac.versaoVigente(moduloId);
    const corpo = h('div.stack',
      ui.callout({ tone: 'warn', title: 'Texto ilustrativo', text: m.aviso }),
      h('div.row', ui.badge('Versão ' + v.versao, 'blue'), ui.badge('Vigente desde ' + fmt.date(v.vigenteDesde), 'neutral'), v.vigenteDesde > now() ? ui.badge('Ainda não vigente', 'amber') : null, m.adesao === 'opcional' ? ui.badge('Opcional', 'teal') : ui.badge('Obrigatório', 'neutral')),
      ui.card({ title: 'Em resumo' }, h('ul.d14-resumo', E.pac.resumo(v, ctxPar).map((r) => h('li', r)))),
      ui.card({ title: 'Cláusulas', subtitle: 'Valores de preço e regra seguem os parâmetros vigentes.' }, h('div.stack.tight', E.pac.texto(v, ctxPar).map((c, i) => h('div.d14-clausula', h('strong', `${i + 1}. ${c.titulo}`), h('p.small', c.texto))))),
      estado && estado.aceite ? ui.card({ title: 'Seu aceite' }, ui.kv([['Versão aceita', 'v' + estado.aceite.versao], ['Aceito por', nome(estado.aceite.userId)], ['Em', fmt.datetime(estado.aceite.ts)], ['Código do aceite', h('span.mono.small', estado.aceite.hash)]])) : null,
      ui.card({ title: 'Histórico de versões' }, h('ul.d14-hist', (m.versoes || []).slice().sort((a, b) => b.vigenteDesde - a.vigenteDesde).map((x) => h('li', h('strong', 'v' + x.versao), ` · vigente desde ${fmt.date(x.vigenteDesde)}`, x.vigenteDesde > now() ? ' (agendada)' : '', x.publicadoPor ? ` · publicada por ${nome(x.publicadoPor)}` : '')))));
    ui.drawer({ title: m.titulo, subtitle: 'Versão ' + v.versao, icon: 'file-text', size: 'lg', body: corpo,
      footer: (api) => [ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() }),
        aceitaveis ? ui.btn(m.adesao === 'opcional' ? 'Contratar' : 'Aceitar versão ' + v.versao, Object.assign({ variant: 'primary', icon: 'circle-check' }, isAdmin() ? { onclick: () => { const r = E.pac.aceitar({ orgId: org.id, userId: sessUser().id }); if (!r.ok) { ui.toast('Não foi possível registrar', { type: 'error', text: r.erro }); return; } ui.toast(m.adesao === 'opcional' ? 'Serviço contratado' : 'Aceite registrado', { type: 'success', text: `${m.titulo} v${v.versao}` }); api.close(true); } } : { disabled: true, title: 'O aceite é do administrador da empresa.' })) : null] });
  };

  /* ----------------------------- faixa no shell ----------------------------- */
  U.faixas = function () {
    const org = sessOrg(); const out = [];
    if (!org || org.kind === 'cedy' || org.status !== 'ativo') return out;
    const pend = E.pac.pendentes(org.id);
    if (pend.length) out.push(h('div.banner.banner-warn', { role: 'status' }, icon('file-signature', 16), h('span.banner-t', h('strong', 'Termos para aceitar: '), pend.map((e) => `${e.modulo.titulo} v${e.versao.versao}`).join(', '), E.pac.bloqueios(org.id).length ? '. Enquanto não aceitar, publicar, ofertar e aceitar ficam bloqueados.' : '.'), h('a', { class: 'banner-link', href: '#' + rotaContratos() }, 'Abrir Contratos e termos')));
    else { const prox = E.pac.estado(org.id).filter((e) => e.proxima && e.status !== 'opcional'); if (prox.length) out.push(h('div.banner.banner-info', { role: 'status' }, icon('calendar-clock', 16), h('span.banner-t', h('strong', 'Nova versão em breve: '), prox.map((e) => `${e.modulo.titulo} v${e.proxima.versao} a partir de ${fmt.date(e.proxima.vigenteDesde)}`).join('; ')), h('a', { class: 'banner-link', href: '#' + rotaContratos() }, 'Ver'))); }
    return out;
  };

  /* ----------------------------- página do cliente -------------------------- */
  const SIT = { aceito: ['Aceito', 'green'], pendente: ['Aceite pendente', 'red'], opcional: ['Não contratado', 'neutral'], contratado: ['Contratado', 'teal'] };

  function renderCliente(ctx) {
    const org = sessOrg(); const admin = isAdmin();
    const root = h('div');
    const draw = () => C.mount(root, corpo());
    ctx.onCleanup(db.on(['aceitesContrato', 'modulosContrato', 'parametros', 'contratos', 'operacoes'], () => { if (root.isConnected) draw(); }));
    function corpo() {
      const est = E.pac.estado(org.id);
      const pend = est.filter((e) => e.status === 'pendente');
      const prox = est.filter((e) => e.proxima);
      const tabela = ui.table({ rows: est, rowKey: (e) => e.modulo.id,
        columns: [
          { key: 'm', label: 'Módulo', mobile: 'primary', render: (e) => h('div.cell-main', h('strong', e.modulo.titulo), h('small', e.modulo.adesao === 'opcional' ? 'Opcional' : 'Obrigatório')) },
          { key: 'v', label: 'Versão em vigor', render: (e) => h('span.num', e.versao ? `v${e.versao.versao} · desde ${fmt.date(e.versao.vigenteDesde)}` : '—') },
          { key: 's', label: 'Situação', render: (e) => { const s = SIT[e.status]; return h('div.cell-main', ui.badge(s[0], s[1], { dot: true }), e.aceite ? h('small', `${nome(e.aceite.userId)}, ${fmt.date(e.aceite.ts)}`) : e.status === 'contratado' && e.ultimo ? h('small', `${nome(e.ultimo.userId)}, ${fmt.date(e.ultimo.ts)}`) : null); } },
          { key: 'a', label: '', align: 'right', render: (e) => h('div.row.end.nowrap',
            ui.btn('Ler', { size: 'sm', variant: 'ghost', icon: 'file-text', onclick: () => U.verModulo(e.modulo.id) }),
            e.status === 'pendente' ? ui.btn('Aceitar', Object.assign({ size: 'sm', variant: 'primary', icon: 'circle-check' }, admin ? { onclick: () => U.verModulo(e.modulo.id) } : { disabled: true, title: 'O aceite é do administrador da empresa.' })) : null,
            e.status === 'opcional' ? ui.btn('Contratar', Object.assign({ size: 'sm', variant: 'secondary' }, admin ? { onclick: () => U.verModulo(e.modulo.id) } : { disabled: true, title: 'A contratação é do administrador da empresa.' })) : null,
            e.status === 'contratado' ? ui.btn('Encerrar', Object.assign({ size: 'sm', variant: 'ghost' }, admin ? { onclick: () => encerrar(e) } : { disabled: true, title: 'O encerramento é do administrador da empresa.' })) : null) },
        ] });
      return h('div.stack',
        pend.length ? ui.callout({ tone: 'warn', icon: 'file-signature', title: pend.length === 1 ? 'Há 1 termo para aceitar' : `Há ${pend.length} termos para aceitar`, text: E.pac.bloqueios(org.id).length ? 'Enquanto não aceitar, publicar operação, dar lance e aceitar oferta ficam bloqueados.' : 'Não bloqueia a operação, mas fica registrado como pendente.' }) : null,
        prox.length ? ui.callout({ tone: 'info', icon: 'calendar-clock', title: 'Versões agendadas', text: prox.map((e) => `${e.modulo.titulo} v${e.proxima.versao} vigora em ${fmt.date(e.proxima.vigenteDesde)}. Você poderá aceitar a partir daí; as operações já aceitas mantêm as regras do aceite.`).join(' ') }) : null,
        ui.card({ title: 'Contratos e termos da sua empresa', subtitle: 'Aceite único por versão: o aceite vale até a Cedy publicar uma versão nova. Textos ilustrativos até o parecer jurídico.' }, tabela),
        regrasCard(org),
        cessoesCard(org));
    }
    async function encerrar(e) {
      const okc = await ui.confirm({ title: 'Encerrar a contratação?', text: `${e.modulo.titulo}: vale para novos pedidos de apoio. Pedidos já em andamento seguem até o fim.`, tone: 'danger', confirmLabel: 'Encerrar' });
      if (!okc) return;
      const r = E.pac.descontratar({ orgId: org.id, userId: sessUser().id, moduloId: e.modulo.id, motivo: 'Encerrado pelo administrador' });
      ui.toast(r.ok ? 'Contratação encerrada' : 'Não foi possível encerrar', { type: r.ok ? 'success' : 'error', text: r.ok ? e.modulo.titulo : r.erro });
    }
    draw();
    return h('div.stack', ui.pageHeader({ eyebrow: `${org.fantasia || org.nome} · Gestão`, title: 'Contratos e termos', subtitle: 'O que a sua empresa aceitou, em que versão, e o que vale em cada programa.' }), root);
  }

  /** Regras efetivas dos programas para a empresa: tudo vem do motor de parâmetros. */
  function regrasCard(org) {
    if (!['cedente', 'financiador'].includes(org.kind)) return null;
    const prods = db.all('produtos');
    const linhas = [['regresso.prazoRecompraDiasUteis', 'Prazo de recompra'], ['regresso.multaPct', 'Multa'], ['regresso.moraPctAm', 'Mora'], ['regresso.carenciaDias', 'Carência do regresso'], ['liquidacao.modo', 'Modo de liquidação'], ['sacado.notificacao.modo', 'Notificação do sacado']].filter(([id]) => E.par.defs[id]);
    return ui.card({ title: 'Regras dos programas para a sua empresa', subtitle: 'Vigentes hoje. Valem para novas operações; cada operação guarda os valores do seu aceite.' },
      ui.table({ rows: prods, rowKey: (p) => p.id, dense: true,
        columns: [{ key: 'p', label: 'Programa', mobile: 'primary', render: (p) => h('div.cell-main', h('strong', p.nome), h('small', `v${p.versao} · ${p.silencioso ? 'silencioso' : 'com notificação'}`)) }].concat(linhas.map(([id, rot]) => ({ key: id, label: rot, mobile: 'hide', render: (p) => { const d = E.par.defs[id]; const r = E.par.resolve(id, { produtoId: p.id, orgId: org.id }); return h('div.cell-main', h('span', E.par.fmtValor(d, r.valor)), r.nivel !== 'plataforma' ? h('small', E.par.origemRotulo(r)) : null); } }))) }));
  }

  function cessoesCard(org) {
    if (!['cedente', 'financiador'].includes(org.kind)) return null;
    const ops = db.where('operacoes', (o) => o.contratoId && (org.kind === 'cedente' ? o.cedenteId === org.id : o.financiadorId === org.id)).sort((a, b) => b.aceitaEm - a.aceitaEm);
    return ui.card({ title: 'Contratos de cessão por operação', subtitle: 'Gerados no aceite, assinados com ICP-Brasil pelas duas partes.' },
      ops.length ? ui.table({ rows: ops, rowKey: (o) => o.id, dense: true,
        columns: [
          { key: 'op', label: 'Operação', mobile: 'primary', render: (o) => h('a', { class: 'mono strong', href: '#/' + org.kind + '/operacoes/' + o.id }, o.id) },
          { key: 'ct', label: 'Contrato', render: (o) => { const ct = db.get('contratos', o.contratoId); return ct ? h('div.cell-main', h('strong.mono.small', ct.id), h('small', ct.versao)) : '—'; } },
          { key: 'st', label: 'Assinaturas', render: (o) => { const ct = db.get('contratos', o.contratoId); return ct ? ui.status('contrato', ct.status) : '—'; } },
          { key: 'v', label: '', align: 'right', render: (o) => { const ct = db.get('contratos', o.contratoId); return ct ? ui.btn('Ver', { size: 'sm', variant: 'ghost', icon: 'file-text', onclick: () => C.flows.verContrato(ct) }) : null; } },
        ] }) : ui.empty({ icon: 'file-text', title: 'Nenhum contrato de cessão ainda', text: 'O contrato nasce quando uma oferta é aceita.' }));
  }

  /* ----------------------------- visão da Mesa ------------------------------ */
  function renderOps(ctx) {
    const root = h('div');
    const draw = () => C.mount(root, corpoOps());
    ctx.onCleanup(db.on(['aceitesContrato', 'modulosContrato', 'orgs'], () => { if (root.isConnected) draw(); }));
    function corpoOps() {
      const mods = E.pac.modulos();
      const rows = mods.map((m) => {
        const v = E.pac.versaoVigente(m.id); const prox = E.pac.proximaVersao(m.id);
        const orgs = db.all('orgs').filter((o) => ['ativo', 'suspenso'].includes(o.status) && (m.escopo || []).includes(o.kind));
        const aceitos = orgs.filter((o) => { const a = E.pac.aceiteDe(o.id, m.id, v.versao); return m.adesao === 'opcional' ? E.pac.contratado(o.id, m.id) : !!a; });
        return { m, v, prox, orgs, aceitos };
      });
      return h('div.stack',
        ui.table({ rows, rowKey: (r) => r.m.id,
          columns: [
            { key: 'm', label: 'Módulo', mobile: 'primary', render: (r) => h('div.cell-main', h('strong', r.m.titulo), h('small', (r.m.escopo || []).join(', ') + (r.m.adesao === 'opcional' ? ' · opcional' : ''))) },
            { key: 'v', label: 'Em vigor', render: (r) => h('span.num', `v${r.v.versao} · ${fmt.date(r.v.vigenteDesde)}`) },
            { key: 'p', label: 'Agendada', mobile: 'hide', render: (r) => (r.prox ? ui.badge(`v${r.prox.versao} em ${fmt.date(r.prox.vigenteDesde)}`, 'amber') : h('span.muted', '—')) },
            { key: 'a', label: r0Label(), render: (r) => h('div.cell-main', h('strong.num', `${r.aceitos.length} de ${r.orgs.length}`), r.m.adesao === 'opcional' ? h('small', 'contrataram') : h('small', r.orgs.length - r.aceitos.length ? `${r.orgs.length - r.aceitos.length} pendente(s)` : 'todos aceitaram')) },
            { key: 'x', label: '', align: 'right', render: (r) => h('div.row.end.nowrap', ui.btn('Ler', { size: 'sm', variant: 'ghost', icon: 'file-text', onclick: () => U.verModulo(r.m.id) }), C.can('ops.config.solicitar') ? ui.btn('Nova versão', { size: 'sm', variant: 'secondary', icon: 'plus', onclick: () => novaVersao(r.m) }) : null) },
          ] }),
        ui.callout({ tone: 'info', title: 'Quatro olhos', text: 'Nova versão passa pela fila de aprovações (R3, dois Superadmins), tem vigência futura e exige novo aceite do administrador de cada empresa.' }));
    }
    const r0Label = () => 'Aceites na versão em vigor';
    function novaVersao(m) {
      const vAtual = E.pac.versaoVigente(m.id);
      const verIn = ui.input({ value: String((Number(vAtual.versao) + 0.1).toFixed(1)), maxlength: 8, aria: 'Número da versão' });
      const resIn = ui.input({ type: 'textarea', value: (vAtual.resumo || []).join('\n'), aria: 'Resumo, um item por linha' });
      const motIn = ui.input({ type: 'textarea', placeholder: 'Por que publicar esta versão (mínimo de 10 caracteres)', aria: 'Motivo' });
      const quando = ui.date({ aria: 'Vigência a partir de' });
      const f = (label, c, hint) => ui.field({ label, hint, required: true }, c);
      const m2 = ui.modal({ title: 'Nova versão: ' + m.titulo, subtitle: 'Cláusulas copiadas da versão em vigor; o texto jurídico definitivo depende do parecer.', icon: 'file-plus', size: 'md',
        body: h('div.stack.tight', f('Versão', verIn), f('Resumo (um item por linha)', resIn), f('Vigência a partir de', quando, 'No mínimo o próximo dia útil.'), f('Motivo', motIn)),
        footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn('Enviar para aprovação', { variant: 'primary', icon: 'send', onclick: () => {
          const r = E.pac.publicarVersao({ moduloId: m.id, versao: String(verIn.value).trim(), resumo: String(resIn.value).split('\n').map((x) => x.trim()).filter(Boolean), clausulas: vAtual.clausulas, vigenteDesde: quando.value ? new Date(quando.value).getTime() : 0, motivo: String(motIn.value).trim(), userId: session.get().userId });
          if (!r.ok) { ui.toast('Não foi possível enviar', { type: 'error', text: r.erro }); return; }
          ui.toast('Solicitação enviada', { type: 'success', text: 'Acompanhe em Minhas solicitações. Pedido ' + r.aprovacao.id });
          api.close(true);
        } })] });
      return m2;
    }
    draw();
    return h('div.stack.ops-page', ui.pageHeader({ eyebrow: 'Mesa Cedy · contratos', title: 'Contratos e termos', subtitle: 'Módulos do pacote contratual, versões e aceites por empresa.' }), root);
  }

  C.router.register([
    { path: '/cedente/contratos', roles: ['cedente'], title: 'Contratos e termos', render: renderCliente },
    { path: '/financiador/contratos', roles: ['financiador'], title: 'Contratos e termos', render: renderCliente },
    { path: '/sacado/contratos', roles: ['sacado'], title: 'Contratos e termos', render: renderCliente },
    { path: '/originador/contratos', roles: ['originador'], title: 'Contratos e termos', render: renderCliente },
    { path: '/ops/contratos', roles: ['ops'], title: 'Contratos e termos', render: renderOps },
  ]);
})();
