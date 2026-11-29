/* =========================================================================
   Cedy, telas da decisão D12: "Como seu título é checado", rating por
   provedores, Mesa com autonomia por faixa e visibilidade ao cliente.
   Rotas: /super/checagem, /super/mesa-autonomia.
   Slots registrados: titulo.cedente, oportunidade.financiador, lote.ops, lote.cedente.
   API de tela (C.chk): checagemCard, checagemOpCard, checagemLoteCard, abrirComoChecados,
     ratingDrawer, classificacoesCard, minhaClassificacaoCard, mesaCliente, mesaFaixaCell.
   Textos em PT-BR. Etapas são regras (Princípio 5); adaptadores externos aparecem
   sempre com o rótulo "simulado" ou "real".
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine;
  const K = E.chk; const R = E.rating; const M = E.mesa;
  const F = C.flows;
  const CH = (C.chk = {});
  const now = () => C.clock.now();
  const me = () => session.user();
  const meId = () => (session.get() || {}).userId;
  const orgAtual = () => session.org();
  const ehSuper = (u) => !!u && u.perfil === 'superadmin';
  const perfilAtual = () => { const s = session.get(); return !s ? 'cedente' : s.role === 'financiador' ? 'financiador' : s.role === 'ops' ? 'ops' : s.role === 'sacado' ? 'sacado' : 'cedente'; };

  /* ------------------------------ etapas ------------------------------ */
  const RES = { ok: ['Passou', 'green', 'circle-check'], aviso: ['Aviso', 'amber', 'triangle-alert'], erro: ['Erro', 'red', 'circle-alert'], pendente: ['Pendente', 'blue', 'clock'], nao_aplicavel: ['Não se aplica', 'neutral', 'minus'] };
  const SEV = { bloqueia: ['Bloqueia', 'red'], avisa: ['Avisa', 'amber'], registra: ['Só registra', 'neutral'] };
  const CURTO = { sefaz: 'SEFAZ', registradora: 'Registradora', scr: 'SCR', restritivos: 'Restritivos', boleto: 'Boleto' };
  CH.RES = RES;

  function etapaItem(e) {
    const r = RES[e.resultado] || RES.pendente; const sv = SEV[e.severidade] || SEV.registra;
    const tag = e.tipo === 'adaptador' ? (e.real ? h('span.d12-tag-real', { title: 'Consulta feita de verdade' }, 'real') : h('span.d12-tag-sim', { title: 'Resultado simulado: nenhuma consulta externa foi feita' }, 'simulado'))
      : h('span.d12-tag-real', { title: 'Executado pela própria Cedy' }, 'real');
    const cont = e.n > 1 ? h('div.small.muted', `${fmt.plural(e.n, 'título', 'títulos')}: ` + ['erro', 'aviso', 'pendente', 'ok'].filter((k) => e.contagem[k]).map((k) => `${e.contagem[k]} ${RES[k][0].toLowerCase()}`).join(', ')) : null;
    return h('li.d12-et',
      h('span', { class: ['d12-et-ic', e.resultado], 'aria-hidden': 'true' }, icon(r[2], 15)),
      h('div.d12-et-main',
        h('div.d12-et-head', h('strong', e.rotulo), ui.badge(r[0], r[1]), tag, e.resultado !== 'nao_aplicavel' || e.severidade ? ui.badge(sv[0], sv[1], { title: 'Severidade no programa' }) : null),
        h('div.d12-et-resp', 'Responsável: ', e.responsavel, ' · ', K.TIPOS[e.tipo] || e.tipo),
        h('div.d12-et-msg', e.msg), cont));
  }
  const listaEtapas = (etapas) => h('ol.d12-etapas', etapas.map(etapaItem));
  function legendaSimulado(etapas) {
    const sims = etapas.filter((e) => e.tipo === 'adaptador' && !e.real && e.resultado !== 'nao_aplicavel');
    if (!sims.length) return null;
    return ui.callout({ tone: 'warn', icon: 'info', title: 'O que foi e o que não foi consultado de verdade', text: sims.map((e) => `${CURTO[e.id] || e.rotulo}: simulado, não consultado de verdade`).join('. ') + '. As regras, a pré-validação e a Mesa são executadas de fato pela Cedy.' });
  }
  const filtroPerfil = (etapas, perfil) => (perfil === 'cedente' ? etapas.filter((e) => e.id !== 'politica') : etapas);

  /* ------------------------------ cartões ------------------------------ */
  /** Slot titulo.cedente: etapas deste título, só as do cedente (sem a política de cada financiador). */
  CH.checagemCard = function (t, perfil) {
    perfil = perfil || perfilAtual();
    const etapas = filtroPerfil(K.etapasDe(t), perfil);
    const prog = (db.get('produtos', t.produto) || { nome: t.produto }).nome;
    return ui.card({ title: 'Como seu título é checado', subtitle: `Programa ${prog}${t.checagem ? ' · checagem de ' + fmt.datetime(t.checagem.ts) : ''}`, actions: [ui.btn('Ver o programa', { variant: 'ghost', size: 'sm', icon: 'list-checks', onclick: () => CH.abrirComoChecados(t.produto, perfil) })] },
      h('div.stack.tight', legendaSimulado(etapas), listaEtapas(etapas),
        perfil === 'cedente' ? h('p.small.muted', 'A decisão de crédito e a taxa são de cada financiador. A nota do sacado é informativa, não é garantia.') : null));
  };
  /** Slot oportunidade.financiador: agregado por operação e "O que fica com você". */
  CH.checagemOpCard = function (op, perfil) {
    perfil = perfil || 'financiador';
    const etapas = K.resumoOp(op).map((e) => {
      if (e.id !== 'politica' || e.resultado === 'nao_aplicavel') return e;
      const fid = (session.get() || {}).orgId; const p = E.checarPolitica(fid, op, null);
      if (p.sem_politica) return Object.assign({}, e, { resultado: 'pendente', msg: 'Você ainda não definiu a política de crédito.' });
      return Object.assign({}, e, { resultado: p.ok ? 'ok' : 'erro', msg: p.ok ? 'Dentro da sua política de crédito. A decisão de crédito continua exclusivamente sua.' : 'Fora da sua política: ' + p.motivos.join('; ') + '.' });
    });
    const vis = M.visaoDoCliente(op, (session.get() || {}).orgId);
    const fica = K.oQueFicaComVoce(op);
    return h('div.stack',
      ui.card({ title: 'Como os títulos desta operação foram checados', subtitle: `${fmt.plural(op.tituloIds.length, 'título', 'títulos')} · programa ${(db.get('produtos', op.produto) || { nome: op.produto }).nome}`, actions: [ui.btn('Ver o programa', { variant: 'ghost', size: 'sm', icon: 'list-checks', onclick: () => CH.abrirComoChecados(op.produto, perfil) })] },
        h('div.stack.tight', ui.callout({ tone: 'info', icon: 'scale', title: 'A decisão de crédito é exclusivamente sua', text: 'A Cedy confere elegibilidade, lastro e identidade do título. Nota do sacado e checagens são informativas, não são garantia.' }),
          legendaSimulado(etapas), listaEtapas(etapas), h('p.small.muted', 'Validação da Mesa: ', vis.linha))),
      ui.card({ title: 'O que fica com você', subtitle: 'O que a Cedy não verificou de verdade' },
        h('ul.d12-fica', fica.map((i) => h('li', icon('triangle-alert', 15), h('div', h('strong', i.titulo), h('small', i.texto)))))));
  };

  /* ---------------------- "Como os títulos são checados" ---------------------- */
  CH.abrirComoChecados = function (produtoId, perfil) {
    perfil = perfil || perfilAtual();
    const progs = db.all('produtos');
    const st = { prog: produtoId || (progs[0] && progs[0].id) };
    const corpo = ui.live(['parametros', 'config'], () => {
      const pipe = K.pipeline(st.prog).filter((e) => perfil !== 'cedente' || e.id !== 'politica');
      const p = db.get('produtos', st.prog) || {};
      const vp = E.par.resolve('checagem.pipeline', { produtoId: st.prog });
      return h('div.stack.tight',
        ui.callout({ tone: 'info', icon: 'list-checks', title: 'Gerado do pipeline do programa', text: `Pipeline ${vp.versao ? 'versão ' + vp.versao : 'padrão da plataforma'} (${vp.nivel === 'programa' ? 'definido para o programa' : 'valor da plataforma'}). Cada etapa tem responsável e severidade; nenhuma usa IA para decidir.` }),
        h('ol.d12-etapas', pipe.map((e) => {
          const adp = e.adaptador ? K.ADAPTADORES.find((a) => a.id === e.adaptador) : null;
          const sv = SEV[e.severidade] || SEV.registra;
          return h('li.d12-et', h('span', { class: ['d12-et-ic', e.ativo ? 'ok' : 'nao_aplicavel'], 'aria-hidden': 'true' }, icon(e.ativo ? 'shield-check' : 'minus', 15)),
            h('div.d12-et-main', h('div.d12-et-head', h('strong', e.rotulo), e.ativo ? ui.badge(sv[0], sv[1]) : ui.badge('Desligada', 'neutral'), adp ? (adp.real ? h('span.d12-tag-real', 'real') : h('span.d12-tag-sim', 'simulado')) : null),
              h('div.d12-et-resp', 'Responsável: ', e.responsavel, ' · ', K.TIPOS[e.tipo]), h('div.d12-et-msg', e.descricao + (adp ? ' ' + adp.fonte : ''))));
        })),
        h('p.small.muted', `Programa ${p.nome || st.prog}. Mudanças no pipeline valem para novos lotes e passam por aprovação.`));
    });
    const sel = ui.select({ aria: 'Programa', value: st.prog, options: progs.map((p) => ({ value: p.id, label: p.nome })), onChange: (v) => { st.prog = v; db.emit('parametros'); } });
    ui.drawer({ title: 'Como os títulos são checados', subtitle: 'Etapas, responsáveis e severidade por programa', icon: 'list-checks', size: 'md', body: h('div.stack', ui.field({ label: 'Programa' }, sel), corpo) });
  };

  /* ------------------------------ rating ------------------------------ */
  const TOM = R.COR;
  const PROV_ROT = (p) => (R.PROVEDORES[p] ? R.PROVEDORES[p].nome : p === 'consolidada' ? 'Consolidada' : p);
  CH.ratingTexto = (n) => (n.oculto ? 'não exibido' : n.nota ? 'Rating ' + n.nota + (n.expirada ? ' (expirada)' : '') : '—');
  CH.ratingBadge = function (sac, ctx) {
    ctx = ctx || {};
    if (typeof sac === 'string') sac = db.get('orgs', sac);
    if (!sac) return ui.badge('Rating —', 'neutral');
    const n = R.notaPara(sac.id, ctx);
    if (!n || n.oculto || !n.nota) return ui.badge('Rating —', 'neutral');
    const txt = 'Rating ' + n.nota + (n.expirada ? ' · expirada' : '');
    const b = ui.badge(txt, n.expirada ? 'amber' : (TOM[n.nota] || 'neutral'));
    return h('button', { type: 'button', class: ['d12-rating', n.expirada && 'd12-rating-exp'], title: 'Como é calculado: ' + (n.regra || ''), 'aria-label': `${txt} de ${sac.fantasia || sac.nome}. Abrir como é calculado.`,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); CH.ratingDrawer(sac, ctx); } }, b);
  };
  function tabelaFatores(fatores) {
    if (!fatores || !fatores.length) return h('p.small.muted', 'Sem fatores detalhados: método próprio do provedor.');
    return ui.table({ rows: fatores, rowKey: (f) => f.id, dense: true, columns: [
      { key: 'f', label: 'Fator', mobile: 'primary', render: (f) => h('div.cell-main', h('strong', f.rotulo), f.detalhe ? h('small', f.detalhe) : null) },
      { key: 'p', label: 'Peso', align: 'right', render: (f) => h('span.num', f.peso + '%') },
      { key: 'v', label: 'Valor', align: 'right', render: (f) => h('div', h('span.num', fmt.num(f.valor, 0)), h('div.d12-bar', h('span', { style: { width: Math.max(0, Math.min(100, f.valor)) + '%' } }))) },
      { key: 'c', label: 'Contribuição', align: 'right', mobile: 'hide', render: (f) => h('span.num', fmt.num(f.contribuicao, 1)) }] });
  }
  CH.ratingDrawer = function (sac, ctx) {
    ctx = ctx || {};
    const body = ui.live(['ratings', 'parametros'], () => {
      const n = R.notaPara(sac.id, ctx); const perfil = n.perfil;
      if (!n || n.oculto) return ui.callout({ tone: 'info', title: 'A nota não é exibida', text: 'O parâmetro de exibição desta organização não mostra a classificação. Você pode pedir a revisão humana pela tela Fornecedores.' });
      const lista = (n.notas || []).map((x) => ({ x }));
      const hist = R.historico(sac.id).filter((r) => r.provedorId === 'cedy' || r.ownerId === ctx.finId || r.ownerId === (session.get() || {}).orgId);
      return h('div.stack',
        h('div.d12-nota-grande', h('span', { class: ['d12-nota-letra', n.nota || 'x'] }, n.nota || '—'),
          h('div', h('strong', n.faixa ? 'Faixa: ' + n.faixa : `Rating ${n.nota}${n.score !== undefined && n.score !== null ? ' · ' + fmt.num(n.score, 1) + ' pontos' : ''}`), h('div.small.muted', sac.fantasia || sac.nome))),
        ui.callout({ tone: 'warn', icon: 'info', title: 'Informativo, não é garantia', text: 'A nota não é recomendação, garantia nem promessa de pagamento. A decisão de crédito é de cada financiador.' }),
        n.expirada ? ui.callout({ tone: 'warn', icon: 'hourglass', title: 'Nota expirada', text: n.reserva ? 'A nota do provedor preferido expirou: a regra de reserva foi usada.' : 'A nota passou da validade e deve ser renovada.' }) : null,
        ui.kv([['Provedor', PROV_ROT(n.provedor)], ['Fonte', n.fonte], ['Data', n.data ? fmt.date(n.data) : '—'], ['Válida até', n.validadeAte ? fmt.date(n.validadeAte) : '—'], n.versaoPesos ? ['Política (pesos e faixas)', 'versão ' + n.versaoPesos] : null, ['Regra de consolidação', (n.consolidacao || '—') + (n.regra ? '. ' + n.regra : '')]]),
        perfil === 'financiador' && lista.length ? h('div', h('h4', 'Notas consideradas'), ui.table({ rows: lista, rowKey: (r) => r.x.provedor, dense: true, columns: [
          { key: 'p', label: 'Provedor', mobile: 'primary', render: (r) => h('strong', PROV_ROT(r.x.provedor)) },
          { key: 'n', label: 'Nota', render: (r) => ui.badge(r.x.nota, TOM[r.x.nota] || 'neutral') },
          { key: 'd', label: 'Data', mobile: 'hide', render: (r) => fmt.date(r.x.data) },
          { key: 'v', label: 'Validade', render: (r) => (r.x.expirada ? ui.badge('expirada em ' + fmt.date(r.x.validadeAte), 'amber') : 'até ' + fmt.date(r.x.validadeAte)) }] })) : null,
        n.fatores && n.fatores.length ? h('div', h('h4', 'Fatores e pesos'), tabelaFatores(n.fatores)) : null,
        perfil !== 'sacado' && hist.length > 1 ? h('div', h('h4', 'Histórico de notas'), h('div.list', hist.slice(0, 6).map((r) => h('div.list-item', ui.badge(r.nota, TOM[r.nota] || 'neutral'), h('div.grow', h('strong.small', PROV_ROT(r.provedorId)), h('div.small.muted', fmt.date(r.data) + (r.validadeAte < now() ? ' · expirada' : ' · vigente'))), r.versaoPesos ? h('small.muted', 'política ' + r.versaoPesos) : null)))) : null);
    });
    const recalc = ctx.perfil === 'ops' && ehSuper(me());
    ui.drawer({ title: 'Rating de ' + (sac.fantasia || sac.nome), subtitle: 'Como é calculado', icon: 'star', size: 'md', body,
      footer: recalc ? (api) => [ui.btn('Recalcular a nota Cedy agora', { variant: 'secondary', icon: 'refresh-cw', onclick: () => { const r = R.emitirCedy(sac.id, { userId: meId(), motivo: 'Recálculo manual pelo Superadmin' }); if (!r.ok) ui.toast('Não foi possível recalcular', { type: 'error', text: r.erro }); else ui.toast('Nota recalculada', { type: 'success', text: `Rating ${r.nota.nota} com a política em vigor (${r.nota.versaoPesos}).` }); } }), ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() })] : null });
  };

  /* ---- Política de crédito do financiador: provedor, consolidação e classificações próprias ---- */
  CH.classificacoesCard = function () {
    const org = orgAtual(); const u = me();
    if (!org || org.kind !== 'financiador') return null;
    const admin = !!u && u.perfil === 'admin';
    const sacs = db.where('orgs', (o) => o.kind === 'sacado').sort((a, b) => String(a.fantasia).localeCompare(String(b.fantasia)));
    const setPar = (paramId, valor) => { const r = E.par.definirNaPropriaOrg({ paramId, valor, userId: u.id }); if (!r.ok) ui.toast('Não foi possível salvar', { type: 'error', text: r.erro }); else ui.toast('Escolha salva', { type: 'success', text: 'Vale para os próximos lances; os lances já dados mantêm a nota que usaram.' }); };
    const salvarNota = (sacId, nota) => {
      const r = nota ? R.definirNotaFinanciador({ finId: org.id, sacadoId: sacId, nota, userId: u.id }) : R.removerNotaFinanciador({ finId: org.id, sacadoId: sacId, userId: u.id });
      if (!r.ok) ui.toast('Não foi possível salvar', { type: 'error', text: r.erro }); else ui.toast(nota ? 'Classificação salva' : 'Classificação removida', { type: 'success' });
    };
    const csv = () => {
      const dz = ui.dropzone({ title: 'Arraste o CSV aqui', hint: 'Formato: CNPJ;nota (A a D), uma linha por sacado. Demonstração: lido no navegador.', accept: '.csv,.txt', multiple: false, onFiles: async (files) => {
        const txt = await files[0].text(); let okN = 0; const falhas = [];
        txt.split(/\r?\n/).forEach((ln, i) => { const p = ln.split(/[;,]/).map((x) => x.trim()); if (!p[0] || !/\d/.test(p[0])) return; const dig = p[0].replace(/\D/g, ''); const s = sacs.find((x) => x.cnpj.replace(/\D/g, '') === dig); if (!s) { falhas.push(`linha ${i + 1}: CNPJ não cadastrado`); return; } const r = R.definirNotaFinanciador({ finId: org.id, sacadoId: s.id, nota: String(p[1] || '').toUpperCase(), userId: u.id }); if (r.ok) okN++; else falhas.push(`linha ${i + 1}: ${r.erro}`); });
        ui.toast(`${okN} classificação(ões) carregada(s)`, { type: falhas.length ? 'warn' : 'success', text: falhas.slice(0, 2).join('; ') || undefined }); m.close(true);
      } });
      const m = ui.modal({ title: 'Carregar classificações (CSV)', icon: 'upload', size: 'md', body: h('div.stack', ui.callout({ tone: 'info', text: 'A classificação é sua: a Cedy guarda a fonte, a data e a validade, mas não valida o método.' }), dz) });
    };
    return ui.live(['ratings', 'parametros', 'orgs', 'titulos'], () => {
      const pf = E.par.get('rating.provedorFinanciador', { orgId: org.id }); const co = E.par.get('rating.consolidacao', { orgId: org.id });
      const dP = E.par.defs['rating.provedorFinanciador']; const dC = E.par.defs['rating.consolidacao'];
      const sP = ui.select({ aria: 'Provedor de rating da política', value: pf, disabled: !admin, options: dP.opcoes.map((o) => ({ value: o.value, label: o.label + (R.PROVEDORES[o.value] && !R.PROVEDORES[o.value].ligado ? ' (desligado)' : ''), disabled: !R.PROVEDORES[o.value].ligado })), onChange: (v) => setPar('rating.provedorFinanciador', v) });
      const sC = ui.select({ aria: 'Regra de consolidação', value: co, disabled: !admin, options: dC.opcoes, onChange: (v) => setPar('rating.consolidacao', v) });
      const NOTAS = [{ value: '', label: 'Sem classificação própria' }, ...['A', 'B', 'C', 'D'].map((x) => ({ value: x, label: 'Nota ' + x }))];
      const rows = sacs.map((s) => { const hp = R.historico(s.id, { provedorId: 'financiador', ownerId: org.id })[0] || null; return { id: s.id, s, hp, cedy: R.notaPara(s.id, { perfil: 'ops' }), efetiva: R.notaPara(s.id, { perfil: 'financiador', finId: org.id }) }; });
      return ui.card({ title: 'Rating dos sacados na sua política', subtitle: 'Escolha o provedor, a regra de consolidação e carregue as suas classificações. Informativo, não é garantia.', actions: [admin ? ui.btn('Carregar CSV', { size: 'sm', variant: 'secondary', icon: 'upload', onclick: csv }) : null] },
        h('div.stack',
          !admin ? ui.callout({ tone: 'info', text: 'Só o administrador da empresa muda o provedor, a consolidação e as classificações. Você pode ver tudo.' }) : null,
          ui.grid(2, ui.field({ label: 'Provedor da sua política', hint: 'Vale para os lances novos. O externo está declarado e desligado.' }, sP), ui.field({ label: 'Regra de consolidação', hint: 'Usada quando há notas de mais de um provedor.' }, sC)),
          ui.table({ rows, rowKey: (r) => r.id, empty: ui.empty({ icon: 'star', title: 'Sem sacados' }), columns: [
            { key: 's', label: 'Sacado', mobile: 'primary', render: (r) => F.orgCell(r.s, { size: 'sm', sub: r.s.setor }) },
            { key: 'c', label: 'Nota Cedy', render: (r) => CH.ratingBadge(r.s, { perfil: 'ops' }) },
            { key: 'p', label: 'Sua classificação', render: (r) => h('div.stack.tight', { style: 'gap:4px' }, ui.select({ aria: 'Classificação própria de ' + r.s.fantasia, value: r.hp ? r.hp.nota : '', disabled: !admin, options: NOTAS, onChange: (v) => salvarNota(r.s.id, v) }), r.hp ? h('small', { class: r.hp.validadeAte < now() ? 'tone-amber' : 'muted' }, r.hp.validadeAte < now() ? 'expirada em ' + fmt.date(r.hp.validadeAte) : 'válida até ' + fmt.date(r.hp.validadeAte)) : null) },
            { key: 'e', label: 'Vale na sua política', mobile: 'hide', render: (r) => h('div', CH.ratingBadge(r.s, { perfil: 'financiador', finId: org.id }), h('div.small.muted', r.efetiva.consolidacao === 'preferido' ? (r.efetiva.reserva ? 'reserva' : 'preferido') : r.efetiva.consolidacao)) }] })));
    });
  };

  /* ---- sacado: "Minha classificação" ---- */
  CH.minhaClassificacaoCard = function (org) {
    const pedir = () => {
      let txt = '';
      const f = ui.field({ label: 'O que você quer que seja revisto', required: true }, ui.input({ type: 'textarea', placeholder: 'Ex.: os atrasos de março foram por um erro de cadastro bancário já corrigido.', onInput: (v) => (txt = v) }));
      const m = ui.modal({ title: 'Pedir revisão da classificação', icon: 'message-circle', size: 'sm', body: h('div.stack.tight', ui.callout({ tone: 'info', text: 'Uma pessoa da Cedy revisa o pedido. A classificação não muda sozinha e é só informativa.' }), f),
        footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close() }), ui.btn('Enviar pedido', { variant: 'primary', onclick: () => {
          if (String(txt).trim().length < 10) { f.setError('Descreva o pedido (mínimo de 10 caracteres).'); return; }
          const r = E.com.abrirConversa({ userId: meId(), canal: 'cedy', tipo: 'chamado', categoria: 'operacoes', titulo: 'Revisão da classificação (rating) de ' + (org.fantasia || org.nome), texto: 'Peço a revisão humana da classificação da minha empresa.\n' + String(txt).trim(), semAgente: true, ancora: { kind: 'org', id: org.id, label: org.fantasia || org.nome } });
          if (!r.ok) { f.setError(r.erro); return; }
          api.close(); ui.toast('Pedido de revisão enviado', { type: 'success', text: 'Aberto como chamado, com revisão humana.', link: r.rota });
        } })] });
    };
    return ui.live(['ratings', 'parametros', 'orgs', 'titulos'], () => {
      const n = R.notaPara(org.id, { perfil: 'sacado' });
      const btn = ui.btn('Pedir revisão', { variant: 'secondary', size: 'sm', icon: 'message-circle', onclick: pedir });
      let corpo;
      if (n.oculto) corpo = h('div.stack.tight', h('p', 'A Cedy calcula uma classificação informativa dos sacados para apoiar os financiadores, mas, por padrão, não a exibe para você.'), h('p.small.muted', 'Se você acredita que algum dado usado nela está errado, peça a revisão: uma pessoa da Cedy responde pelo chamado.'));
      else if (n.exibicao === 'faixa') corpo = h('div.stack.tight', h('div.row', ui.badge(n.faixa === 'adequado' ? 'Faixa adequada' : 'Faixa de atenção', n.faixa === 'adequado' ? 'green' : 'amber', { dot: true })), h('p.small.muted', `Calculada em ${fmt.date(n.data)}, válida até ${fmt.date(n.validadeAte)}. Mostramos só a faixa.`));
      else corpo = h('div.stack.tight', h('div.d12-nota-grande', h('span', { class: ['d12-nota-letra', n.nota] }, n.nota), h('div', h('strong', `Rating ${n.nota} · ${fmt.num(n.score, 1)} pontos`), h('div.small.muted', `Calculado em ${fmt.date(n.data)}, válido até ${fmt.date(n.validadeAte)}`))), tabelaFatores(n.fatores));
      return ui.card({ title: 'Minha classificação', subtitle: 'Informativa, não é garantia', actions: [btn] }, h('div.stack.tight', corpo, ui.callout({ tone: 'warn', icon: 'info', text: 'Informativo, não é garantia nem decisão de crédito. A nota não limita o seu direito de pagar nem de contestar títulos.' })));
    });
  };

  /* ------------------------------ Mesa ------------------------------ */
  const MODO_TOM = { pessoa: 'neutral', sombra: 'blue', assistido: 'violet', autonomo: 'amber' };
  CH.faixaBadge = (f) => ui.badge((M.FAIXAS.find((x) => x.id === f) || { rotulo: f }).rotulo, f === 'rotina' ? 'neutral' : f === 'valor_alto' ? 'red' : 'amber');
  CH.mesaFaixaCell = function (lote) {
    const s = M.situacao(lote);
    return h('div.d12-faixa', CH.faixaBadge(s.faixa), ui.badge(M.MODOS_CURTO[s.modo], MODO_TOM[s.modo], { title: M.MODOS[s.modo] }), h('small.muted', s.decisorTipo === 'motor' ? 'decide: motor' : 'decide: pessoa'));
  };
  /** Texto de visibilidade da Mesa para o cliente (cedente, financiador). */
  CH.mesaCliente = function (alvo, viewerOrgId) {
    const v = M.visaoDoCliente(alvo, viewerOrgId || (session.get() || {}).orgId);
    return h('div.stack.tight', { style: 'gap:2px' }, h('span', v.linha), v.motivo ? h('span.small', 'Motivo: ', v.motivo) : null);
  };
  /** "A Mesa trabalha das 8h às 18h..." só quando a visibilidade permite (nível "mesa" mostra apenas "Mesa Cedy"). */
  CH.horarioMesa = function (orgId) { const v = M.visaoDoCliente(null, orgId); return v.horario ? `A Mesa trabalha das ${v.horario}. ` : ''; };
  /** Prévia da checagem na importação (cedente): as etapas que rodam ao enviar, agregadas pelas linhas válidas. */
  CH.previaImportacao = function (linhas, orgId) {
    const IMPORT = ['regras', 'sefaz', 'registradora', 'scr', 'restritivos', 'boleto', 'confirmacao_sacado'];
    const tits = linhas.map((l) => ({ id: 'previa', orgId, tipo: 'NF-e', numero: l.numero, valor: l.valor, produto: l.produto, vencimento: l.vencimento, chave: l.chave, sacadoId: l.sacadoId, lastro: l.lastro, flags: l.flags || [] }));
    const etapas = K.agregar(tits).filter((e) => IMPORT.includes(e.id));
    const bloqueia = etapas.filter((e) => e.tipo === 'adaptador' && e.severidade === 'bloqueia' && e.contagem.erro);
    return ui.card({ title: 'Como seus títulos serão checados', subtitle: 'Prévia do que roda ao enviar, pelo pipeline do programa', actions: [ui.btn('Ver o programa', { variant: 'ghost', size: 'sm', icon: 'list-checks', onclick: () => CH.abrirComoChecados(tits[0] ? tits[0].produto : null, 'cedente') })] },
      h('div.stack.tight', legendaSimulado(etapas),
        bloqueia.length ? ui.callout({ tone: 'error', title: 'Há título que será recusado na checagem', text: bloqueia.map((e) => `${CURTO[e.id] || e.rotulo}: ${e.contagem.erro} título(s)`).join('; ') + '. Revise antes de enviar.' }) : null,
        listaEtapas(etapas)));
  };
  function dialogoLigacao(t, onOk) {
    let resultado = 'confirmou'; let obs = '';
    const sel = ui.select({ aria: 'Resultado da ligação', value: resultado, options: Object.entries(K.RESULTADOS_LIGACAO).map(([v, l]) => ({ value: v, label: l })), onChange: (v) => (resultado = v) });
    const f = ui.field({ label: 'Observação da ligação', required: true, hint: 'Fica na trilha com a referência da gravação (simulada no protótipo).' }, ui.input({ type: 'textarea', placeholder: 'Com quem falou, o que foi confirmado.', onInput: (v) => (obs = v) }));
    ui.modal({ title: 'Registrar ligação ao sacado', subtitle: t.numero, icon: 'phone', size: 'sm',
      body: h('div.stack.tight', ui.callout({ tone: 'warn', icon: 'info', title: 'Ligação gravada: base legal em aberto', text: 'A gravação é simulada no protótipo e a base legal, o número oficial e a retenção dependem de parecer (P51). O sacado não vê nada no portal.' }), ui.field({ label: 'Resultado' }, sel), f),
      footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close() }), ui.btn('Registrar', { variant: 'primary', onclick: () => {
        const r = K.registrarLigacao({ tituloId: t.id, userId: meId(), resultado, observacao: obs });
        if (!r.ok) { f.setError(r.erro); return; }
        api.close(); ui.toast('Ligação registrada', { type: 'success', text: K.RESULTADOS_LIGACAO[resultado] }); if (onOk) onOk();
      } })] });
  }
  /** Slot lote.ops: checagem do lote, faixa, modo, quem decide e ligações pendentes. */
  CH.checagemLoteCard = function (lote) {
    return ui.live(['lotes', 'titulos', 'checagens', 'parametros', 'propostas'], () => {
      const l = db.get('lotes', lote.id) || lote;
      const tits = K.titulosDoLote(l);
      const etapas = K.agregar(tits.filter((t) => t.status !== 'recusado'));
      const s = M.situacao(l);
      const pode = C.can('ops.lote');
      const pend = tits.filter((t) => t.status === 'validando' && K.pendenciaConfirmacao(t) && K.pendenciaConfirmacao(t).modo === 'ligacao');
      const lim = M.limiares(l);
      return h('div.d12-mesa-grid',
        ui.card({ title: 'Faixa de risco e autonomia', subtitle: 'Parâmetros da Mesa por faixa (D12). Padrão do piloto: pessoa decide sempre.' },
          h('div.stack.tight',
            ui.kv([['Faixa', CH.faixaBadge(s.faixa)], ['O que define a faixa', (M.FAIXAS.find((x) => x.id === s.faixa) || {}).desc], ['Modo da Mesa', h('span.row', ui.badge(M.MODOS_CURTO[s.modo], MODO_TOM[s.modo]), h('small.muted', M.MODOS[s.modo]))], ['Quem decide', s.quemDecide], ['Decisão do motor', h('span', ui.badge(s.motor.decisao === 'aprovar' ? 'Aprovaria' : 'Encaminha para pessoa', s.motor.decisao === 'aprovar' ? 'green' : 'amber'), ' ', h('small.muted', s.motor.motivos[0]))], l.status === 'validando' && ['Prazo', ui.countdown(l.slaAte, { prefix: 'em', endLabel: 'meta estourada' })], ['Valor alto a partir de', fmt.brl(lim.valorAlto, { round: true })]]),
            s.modo === 'assistido' && l.status === 'validando' ? ui.callout({ tone: 'info', icon: 'sparkles', title: s.motor.decisao === 'aprovar' ? 'Proposta do motor: aprovar' : 'Proposta do motor: não aprovar sozinho', text: 'No modo assistido o motor propõe e a pessoa confirma. A decisão e a concordância ficam na trilha.',
              actions: s.motor.decisao === 'aprovar' ? [ui.btn('Confirmar proposta', { size: 'sm', variant: 'primary', icon: 'badge-check', disabled: !pode, title: pode ? '' : C.cannotMsg('ops.lote'), onclick: async () => { if (!await ui.confirm({ title: 'Confirmar a proposta do motor?', text: 'O lote será aprovado na íntegra, como a proposta do motor.', confirmLabel: 'Aprovar' })) return; const r = E.decidirLote(l.id, 'aprovar', { userId: meId() }); if (!r.ok) ui.toast('Não foi possível decidir', { type: 'error', text: r.erro }); else { ui.toast('Lote aprovado', { type: 'success' }); C.router.go('/ops/mesa/' + l.id); } } })] : null }) : null,
            s.modo === 'sombra' && l.status === 'validando' ? h('p.small.muted', 'Modo sombra: decida normalmente. O motor calcula a própria decisão ao lado e a concordância é registrada.') : null,
            s.modo === 'autonomo' && l.status === 'validando' ? h('p.small.muted', `Modo autônomo: se ninguém decidir até o prazo, o motor aprova o lote sem erros e ${lim.amostragemPct}% das aprovações do motor vão para revisão por pessoa.`) : null,
            db.cfg().mesaSimulada ? ui.callout({ tone: 'warn', icon: 'info', title: 'Mesa simulada ligada: somente demonstração', text: 'A chave "Mesa de Operações simulada" aprova lotes sem erro ao fim do prazo. Não representa operação real.' }) : null,
            l.amostraRevisao ? ui.badge('Aprovação do motor em amostra para revisão', 'amber', { dot: true }) : null)),
        ui.card({ title: 'Como os títulos do lote são checados', subtitle: `${fmt.plural(tits.length, 'título', 'títulos')} · pior resultado por etapa` },
          h('div.stack.tight', legendaSimulado(etapas), listaEtapas(etapas),
            pend.length ? h('div.stack.tight', h('h4', 'Confirmação por ligação gravada'), pend.map((t) => h('div.list-item', h('div.grow', h('strong.mono.small', t.numero), h('div.small.muted', (db.get('orgs', t.sacadoId) || {}).fantasia || 'sacado novo')), ui.btn('Registrar ligação', { size: 'sm', icon: 'phone', disabled: !pode, title: pode ? '' : C.cannotMsg('ops.lote'), onclick: () => dialogoLigacao(t) })))) : null)));
    });
  };

  /* ------------------------------ slots ------------------------------ */
  C.ext.add('titulo.cedente', (t) => CH.checagemCard(t, 'cedente'));
  C.ext.add('oportunidade.financiador', (op) => CH.checagemOpCard(op, 'financiador'));
  C.ext.add('lote.ops', (lote) => CH.checagemLoteCard(lote));
  C.ext.add('lote.cedente', (lote) => h('div.stack.tight', ui.btn('Como os títulos são checados', { size: 'sm', variant: 'ghost', icon: 'list-checks', onclick: () => { const t = db.get('titulos', lote.titulos[0]); CH.abrirComoChecados(t ? t.produto : null, 'cedente'); } })));

  /* ============================ /super/checagem ============================ */
  function pgChecagem() {
    const sup = ehSuper(me());
    return h('div.sh-page',
      ui.pageHeader({ eyebrow: 'Superadmin · Configuração', title: 'Checagem do título', subtitle: 'Adaptadores externos declarados (real ou simulado) e o pipeline efetivo de cada programa. Somente leitura: a edição passa por Parâmetros por nível.',
        actions: [ui.btn('Editar em Parâmetros', { variant: 'secondary', icon: 'sliders-horizontal', route: '/ops/parametros' })] }),
      ui.live(['titulos', 'parametros'], () => {
        const ads = K.ADAPTADORES;
        const progs = db.all('produtos');
        return h('div.stack',
          ui.callout({ tone: 'warn', icon: 'info', title: 'Nenhuma consulta externa é feita de verdade', text: 'No protótipo SEFAZ, registradora, SCR e restritivos são simulados de forma determinística (pelo hash da chave de acesso ou do CNPJ). Toda tela diz isso. O bureau externo de rating está declarado e desligado.' }),
          h('div.d12-kpis',
            ui.kpi({ icon: 'server', label: 'Adaptadores ligados', display: String(ads.filter((a) => a.ligado).length), hint: `${ads.filter((a) => a.ligado && !a.real).length} simulados, ${ads.filter((a) => a.ligado && a.real).length} reais` }),
            ui.kpi({ icon: 'ban', label: 'Desligados', display: String(ads.filter((a) => !a.ligado).length), hint: 'declarados, sem consulta' }),
            ui.kpi({ icon: 'file-check', label: 'Títulos checados', display: String(db.all('titulos').filter((t) => t.checagem).length), hint: 'com t.checagem gravada' }),
            ui.kpi({ icon: 'layers', label: 'Programas', display: String(progs.length), hint: 'cada um com seu pipeline' })),
          ui.card({ title: 'Adaptadores', subtitle: 'Estado, última consulta e fonte' },
            ui.table({ rows: ads, rowKey: (a) => a.id, columns: [
              { key: 'n', label: 'Adaptador', mobile: 'primary', render: (a) => h('div.cell-main', h('strong', a.nome), h('small', 'entrada: ' + a.entrada)) },
              { key: 's', label: 'Estado', render: (a) => h('div.row.nowrap', ui.badge(a.ligado ? 'Ligado' : 'Desligado', a.ligado ? 'green' : 'neutral', { dot: true }), a.ligado ? (a.real ? h('span.d12-tag-real', 'real') : h('span.d12-tag-sim', 'simulado')) : h('span.d12-tag-sim', { title: 'Declarado, sem nenhuma consulta' }, 'declarado')) },
              { key: 'u', label: 'Última consulta', mobile: 'hide', render: (a) => { const ts = K.ultimaConsulta(a.id); return ts ? fmt.datetime(ts) : h('small.muted', 'nunca'); } },
              { key: 'f', label: 'Fonte', mobile: 'hide', render: (a) => h('small', a.fonte + ' ' + a.efeito) }] })),
          ui.card({ title: 'Pipeline efetivo por programa', subtitle: 'Etapas ligadas, severidade e quem responde. Lido de "Pipeline de checagem do título".' },
            h('div.d12-grid-adp', progs.map((p) => { const vp = E.par.resolve('checagem.pipeline', { produtoId: p.id }); const pipe = K.pipeline(p.id);
              return h('div.card', { style: 'padding:var(--s-3)' }, h('div.d12-prog', h('div.row.between', h('strong', p.nome), h('small.muted', vp.nivel === 'programa' ? 'versão do programa' : vp.versao ? 'versão ' + vp.versao : 'padrão')),
                h('div.d12-prog-l', pipe.map((e) => ui.badge(e.rotulo.split(' (')[0].split(' do ')[0] + ': ' + (e.ativo ? SEV[e.severidade][0] : 'desligada'), e.ativo ? SEV[e.severidade][1] : 'neutral', { title: e.responsavel })))));
            }))));
      }));
  }

  /* ========================== /super/mesa-autonomia ========================== */
  function revisarAmostra(a) {
    let parecer = 'correta'; let obs = '';
    const sel = ui.select({ aria: 'Parecer', value: parecer, options: [{ value: 'correta', label: 'A aprovação do motor estava correta' }, { value: 'incorreta', label: 'A aprovação do motor estava incorreta' }], onChange: (v) => (parecer = v) });
    ui.modal({ title: 'Revisar amostra do lote ' + a.loteId, icon: 'scale', size: 'sm', body: h('div.stack.tight', ui.field({ label: 'Parecer' }, sel), ui.field({ label: 'Observação', optional: true }, ui.input({ type: 'textarea', onInput: (v) => (obs = v) }))),
      footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close() }), ui.btn('Registrar revisão', { variant: 'primary', onclick: () => { const r = M.revisarAmostra(a.id, { userId: meId(), parecer, observacao: obs }); if (!r.ok) { ui.toast('Não foi possível registrar', { type: 'error', text: r.erro }); return; } api.close(); ui.toast('Revisão registrada', { type: 'success' }); } })] });
  }
  function pgMesaAutonomia() {
    const sup = ehSuper(me());
    return h('div.sh-page',
      ui.pageHeader({ eyebrow: 'Superadmin · Configuração', title: 'Autonomia da Mesa', subtitle: 'Concordância da sombra, amostras para revisão e o modo vigente por faixa de risco. Mudar o modo passa por Parâmetros por nível (dois Superadmins).',
        actions: [ui.btn('Editar em Parâmetros', { variant: 'secondary', icon: 'sliders-horizontal', route: '/ops/parametros' })] }),
      ui.live(['checagens', 'lotes', 'parametros', 'config'], () => {
        const r = M.resumo();
        return h('div.stack',
          db.cfg().mesaSimulada ? ui.callout({ tone: 'warn', icon: 'info', title: 'Mesa simulada ligada: somente demonstração', text: 'A chave aprova lotes sem erro ao fim do prazo, fora da escada de autonomia. Desligue antes de medir concordância.' }) : ui.callout({ tone: 'info', icon: 'user', title: 'Padrão do piloto: pessoa decide sempre', text: 'A Mesa simulada é só demonstração e está desligada. Promover uma faixa exige solicitação com dois Superadmins.' }),
          h('div.d12-kpis',
            ui.kpi({ icon: 'scale', label: 'Concordância da sombra', display: r.sombra.pct === null ? '—' : r.sombra.pct + '%', hint: `${r.sombra.concordam} de ${r.sombra.n} decisões comparadas` }),
            ui.kpi({ icon: 'list-checks', label: 'Amostras para revisar', display: String(r.pendentes.length), hint: `${r.amostras.length} no total` }),
            ui.kpi({ icon: 'cpu', label: 'Lotes aprovados pelo motor', display: String(r.autonomos), hint: 'modo autônomo' }),
            ui.kpi({ icon: 'percent', label: 'Amostragem humana', display: r.limiares.amostragemPct + '%', hint: 'das aprovações do motor' })),
          ui.card({ title: 'Modo por faixa de risco', subtitle: `Precedência: valor alto, primeira operação, sacado novo, com avisos, rotina. Valor alto a partir de ${fmt.brl(r.limiares.valorAlto, { round: true })}.` },
            ui.table({ rows: r.faixas, rowKey: (f) => f.id, columns: [
              { key: 'f', label: 'Faixa', mobile: 'primary', render: (f) => h('div.cell-main', h('strong', f.rotulo), h('small', f.desc)) },
              { key: 'm', label: 'Modo vigente', render: (f) => h('div.stack.tight', { style: 'gap:2px' }, ui.badge(M.MODOS_CURTO[f.modo], MODO_TOM[f.modo]), f.porPrograma.length ? h('small.muted', f.porPrograma.map((p) => `${p.nome}: ${M.MODOS_CURTO[p.modo]}`).join(' · ')) : null) },
              { key: 'n', label: 'Comparadas', align: 'right', mobile: 'hide', render: (f) => h('span.num', String(f.n)) },
              { key: 'c', label: 'Concordância', align: 'right', render: (f) => (f.pct === null ? h('small.muted', 'sem amostra') : h('span.num', f.pct + '%')) }] })),
          ui.card({ title: 'Amostras para revisão humana', subtitle: 'Parte das aprovações do motor é revista por pessoa.' },
            ui.table({ rows: r.amostras, rowKey: (a) => a.id, pageSize: 8, empty: ui.empty({ icon: 'list-checks', title: 'Nenhuma amostra ainda', text: 'Aparecem quando o motor aprovar lotes em uma faixa com modo autônomo.' }), columns: [
              { key: 'l', label: 'Lote', mobile: 'primary', render: (a) => h('div.cell-main', ui.link(a.loteId, '/ops/mesa/' + a.loteId), h('small', fmt.datetime(a.ts))) },
              { key: 'f', label: 'Faixa', mobile: 'hide', render: (a) => CH.faixaBadge(a.faixa) },
              { key: 's', label: 'Situação', render: (a) => (a.status === 'pendente' ? ui.badge('Por revisar', 'amber', { dot: true }) : ui.badge('Revisada: ' + a.parecer, a.parecer === 'correta' ? 'green' : 'red', { dot: true })) },
              { key: 'x', label: '', render: (a) => (a.status === 'pendente' && C.can('ops.lote') ? ui.btn('Revisar', { size: 'sm', onclick: () => revisarAmostra(a) }) : null) }] })));
      }));
  }

  C.router.register([
    { path: '/super/checagem', roles: ['ops'], perfis: ['superadmin'], title: 'Checagem do título', render: pgChecagem },
    { path: '/super/mesa-autonomia', roles: ['ops'], perfis: ['superadmin'], title: 'Autonomia da Mesa', render: pgMesaAutonomia },
  ]);
})();
