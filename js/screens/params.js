/* =========================================================================
   Cedy, tela única de parâmetros (D14).
   Rota: /ops/parametros (Mesa e Superadmin). Mostra, por grupo, cada parâmetro com
   o valor efetivo, a ORIGEM do valor (plataforma, programa, organização ou operação),
   o histórico de versões (inclui agendadas) e a proposta de nova versão.
   Regras comuns: vigência futura, vale para novas operações, congelado no aceite,
   sobrescrita por operação só pela Mesa com motivo, econômicos com dois Superadmins.
   Prefixo CSS: d14-.
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { h, icon, fmt } = C;
  const ui = C.ui;
  const { db, session } = C.store;
  const E = C.engine;
  const P = E.par;
  const now = () => C.clock.now();
  const nome = (id) => { const u = id && db.get('users', id); return u ? u.nome : id || '—'; };
  const podePropor = () => C.can('ops.config.solicitar') || C.can('ops.config.aplicar');

  /* ----------------------------- editor de valor ---------------------------- */
  /** Devolve { node, get() } para editar o valor do tipo da definição. */
  function editor(d, valor) {
    if (d.tipo === 'bool') { const c = ui.switch({ checked: !!valor, label: valor ? 'Ligado' : 'Desligado', onChange: (v) => { c.querySelector('.switch-label') && (c.querySelector('.switch-label').firstChild.textContent = v ? 'Ligado' : 'Desligado'); } }); return { node: c, get: () => c.value }; }
    if (d.tipo === 'enum') { const c = ui.select({ options: d.opcoes, value: valor, aria: d.rotulo }); return { node: c, get: () => c.value }; }
    if (d.tipo === 'brl') { const c = ui.currency({ value: valor, aria: d.rotulo }); return { node: c, get: () => c.value }; }
    if (['int', 'number', 'pct'].includes(d.tipo)) { const c = ui.numeric({ value: valor, suffix: d.unidade || (d.tipo === 'pct' ? '%' : ''), decimals: d.tipo === 'int' ? 0 : 2, min: d.min, max: d.max, aria: d.rotulo }); return { node: c, get: () => c.value }; }
    if (d.tipo === 'objeto') {
      const ctl = {}; const node = h('div.d14-objeto', d.campos.map((f) => { ctl[f.key] = ui.numeric({ value: valor && valor[f.key], decimals: 0, min: f.min, max: f.max, aria: f.label }); return ui.field({ label: f.label }, ctl[f.key]); }));
      return { node, get: () => Object.fromEntries(d.campos.map((f) => [f.key, ctl[f.key].value])) };
    }
    if (d.tipo === 'lista') {
      let rows = (valor || []).map((r) => Object.assign({}, r)); const box = h('div.d14-lista');
      const ro = (d.item || []).some((f) => f.somenteLeitura);
      const draw = () => C.mount(box, h('div.stack.tight',
        rows.map((row, i) => h('div.d14-lista-row',
          (d.item || []).map((f) => {
            let c;
            if (f.somenteLeitura) c = h('strong.d14-lista-id', labelEtapa(d, row[f.key]));
            else if (f.tipo === 'enum') c = ui.select({ options: f.opcoes, value: row[f.key], aria: f.label, onChange: (v) => { row[f.key] = v; } });
            else if (f.tipo === 'bool') c = ui.switch({ checked: !!row[f.key], aria: f.label, label: f.label, onChange: (v) => { row[f.key] = v; } });
            else if (f.tipo === 'int' || f.tipo === 'number') { c = ui.numeric({ value: row[f.key], decimals: 0, aria: f.label, onChange: (v) => { row[f.key] = v; } }); }
            else { c = ui.input({ value: row[f.key] || '', aria: f.label, onInput: (v) => { row[f.key] = v; } }); }
            return h('div.d14-lista-cell', f.tipo === 'bool' || f.somenteLeitura ? c : ui.field({ label: f.label }, c));
          }),
          ro ? null : ui.iconBtn('trash-2', { label: 'Remover a linha ' + (i + 1), size: 'sm', onclick: () => { rows.splice(i, 1); draw(); } }))),
        ro ? null : ui.btn('Adicionar linha', { size: 'sm', variant: 'secondary', icon: 'plus', onclick: () => { rows.push(Object.fromEntries((d.item || []).map((f) => [f.key, f.tipo === 'enum' ? f.opcoes[0].value : f.tipo === 'bool' ? true : 0]))); draw(); } })));
      draw(); return { node: box, get: () => rows };
    }
    const c = ui.input({ value: valor == null ? '' : String(valor), aria: d.rotulo }); return { node: c, get: () => c.value };
  }
  function labelEtapa(d, id) { const cat = C.engine.chk && C.engine.chk.CATALOGO; const e = Array.isArray(cat) ? cat.find((x) => x.id === id) : cat && cat[id]; return (e && e.rotulo) || id; }

  /* ----------------------------- alvos por nível ---------------------------- */
  function alvosDoNivel(d, nivel) {
    if (nivel === 'plataforma') return [];
    if (nivel === 'programa') return db.all('produtos').map((p) => ({ value: p.id, label: p.nome }));
    if (nivel === 'org') return db.all('orgs').filter((o) => d.orgKinds.includes(o.kind) && o.status !== 'kyc').sort((a, b) => (a.fantasia || a.nome).localeCompare(b.fantasia || b.nome)).map((o) => ({ value: o.id, label: `${o.fantasia || o.nome} (${o.kind})` }));
    if (nivel === 'operacao') return db.all('operacoes').filter((o) => !['liquidada', 'recomprada', 'cancelada', 'expirada'].includes(o.status)).sort((a, b) => b.criadaEm - a.criadaEm).map((o) => ({ value: o.id, label: `${o.id} · ${((db.get('orgs', o.cedenteId) || {}).fantasia) || ''} · ${ui.statusLabel('operacao', o.status)}` }));
    return [];
  }
  const ctxPara = (nivel, alvo) => (nivel === 'programa' ? { produtoId: alvo } : nivel === 'org' ? { orgId: alvo } : nivel === 'operacao' ? { opId: alvo } : {});

  /* ----------------------------- drawer do parâmetro ------------------------ */
  function abrirParametro(d) {
    const pode = podePropor();
    const corpo = ui.live(['parametros', 'aprovacoes', 'operacoes'], () => {
      const efetivo = P.resolve(d.id, {});
      const hist = P.historico(d.id);
      const nivelOpts = d.niveis.map((n) => ({ value: n, label: P.NIVEL_ROTULO[n] }));
      /* simulador de origem */
      let sNivel = d.niveis.includes('org') ? 'org' : d.niveis.includes('programa') ? 'programa' : 'plataforma'; let sAlvo = null; const simOut = h('div');
      const sNivelSel = ui.select({ options: nivelOpts.filter((o) => o.value !== 'plataforma'), value: sNivel === 'plataforma' ? null : sNivel, placeholder: 'Nível', aria: 'Nível da consulta', onChange: (v) => { sNivel = v; drawAlvo(); } });
      const alvoBox = h('div');
      function drawAlvo() { const sel = ui.select({ options: alvosDoNivel(d, sNivel), value: null, searchable: true, placeholder: 'Escolha', aria: 'Alvo da consulta', onChange: (v) => { sAlvo = v; drawSim(); } }); C.mount(alvoBox, sel); sAlvo = null; drawSim(); }
      function drawSim() {
        if (!sAlvo) { C.mount(simOut, h('p.small.muted', 'Escolha um programa, uma organização ou uma operação para ver o valor efetivo e de onde ele vem.')); return; }
        const r = P.resolve(d.id, ctxPara(sNivel, sAlvo));
        C.mount(simOut, ui.callout({ tone: 'info', icon: 'target', title: 'Valor efetivo: ' + P.fmtValor(d, r.valor), text: 'Origem: ' + P.origemRotulo(r) + (r.vigenteDesde ? ` · vigente desde ${fmt.date(r.vigenteDesde)}` : '') + '.' }));
      }
      /* nova versão */
      let nNivel = d.niveis[0]; let nAlvo = null; let ed = editor(d, efetivo.valor); let nQuando = null; let nMotivo = '';
      const edBox = h('div', ed.node); const alvoNovoBox = h('div');
      const nNivelSel = ui.select({ options: nivelOpts, value: nNivel, aria: 'Nível da nova versão', onChange: (v) => { nNivel = v; nAlvo = null; drawAlvoNovo(); refreshEd(); } });
      function drawAlvoNovo() { if (nNivel === 'plataforma') { C.mount(alvoNovoBox, h('span')); return; } C.mount(alvoNovoBox, ui.field({ label: nNivel === 'programa' ? 'Programa' : nNivel === 'org' ? 'Organização' : 'Operação', required: true }, ui.select({ options: alvosDoNivel(d, nNivel), value: null, searchable: true, placeholder: 'Escolha', aria: 'Alvo', onChange: (v) => { nAlvo = v; refreshEd(); } }))); }
      function refreshEd() { const base = P.get(d.id, nNivel === 'plataforma' ? {} : ctxPara(nNivel, nAlvo)); ed = editor(d, base); C.mount(edBox, ed.node); }
      const quandoCtl = ui.date({ aria: 'Vigência a partir de', min: C.cal.nextUtil(now(), 0, 0), onChange: (v) => { nQuando = v; } });
      const motivoCtl = ui.input({ type: 'textarea', placeholder: 'Por que mudar (mínimo de 10 caracteres)', aria: 'Motivo', onInput: (v) => { nMotivo = v; } });
      drawAlvoNovo(); drawAlvo();
      const ehEcon = d.economico;
      const propor = () => {
        const r = P.propor({ paramId: d.id, nivel: nNivel, alvoId: nNivel === 'plataforma' ? null : nAlvo, valor: ed.get(), vigenteDesde: nNivel === 'operacao' ? now() : nQuando || 0, motivo: String(motivoCtl.value || nMotivo).trim(), userId: session.get().userId });
        if (!r.ok) { ui.toast('Não foi possível propor', { type: 'error', text: r.erro }); return; }
        if (r.aplicado) ui.toast('Versão criada', { type: 'success', text: `${d.rotulo}: vigente a partir de ${fmt.datetime(r.registro.vigenteDesde)}.` });
        else ui.toast('Solicitação enviada', { type: 'success', text: `Pedido ${r.aprovacao.id}: ${ehEcon ? 'precisa de dois Superadmins' : 'aguarda o Superadmin'}.`, link: '/ops/solicitacoes' });
      };
      return h('div.stack',
        h('div.row', ui.badge(d.grupo, 'neutral'), ui.badge('Decisão ' + d.decisao, 'blue'), ehEcon ? ui.badge('Econômico · R3 · dois Superadmins', 'red') : ui.badge('R2', 'amber'), d.congela ? ui.badge('Congelado no aceite', 'teal') : null, d.inferencia ? ui.badge('[INFERÊNCIA]', 'amber', { title: 'Valor ainda sem base contratual ou parecer' }) : null),
        d.descricao ? h('p.small', d.descricao) : null,
        ui.card({ title: 'Valor efetivo hoje (plataforma)' }, ui.kv([['Valor', h('strong', P.fmtValor(d, efetivo.valor))], ['Origem', P.origemRotulo(efetivo)], ['Níveis que admitem valor', d.niveis.map((n) => P.NIVEL_ROTULO[n]).join(' › ')], d.orgKinds && d.niveis.includes('org') ? ['Organizações', d.orgKinds.join(', ')] : null])),
        ui.card({ title: 'De onde vem o valor para...', subtitle: 'O nível mais específico vence, só onde o parâmetro permite.' }, h('div.stack.tight', h('div.grid.g2', ui.field({ label: 'Nível' }, nNivelSel2()), ui.field({ label: 'Alvo' }, alvoBox)), simOut)),
        ui.card({ title: 'Versões', subtitle: 'Inclui as agendadas. A mais recente vigente em cada nível e alvo é a que vale.' }, hist.length ? ui.table({ rows: hist, rowKey: (r) => r.id, dense: true,
          columns: [
            { key: 'n', label: 'Nível', render: (r) => h('div.cell-main', h('strong', P.NIVEL_ROTULO[r.nivel]), r.alvoId ? h('small', alvoRotulo(r)) : null) },
            { key: 'v', label: 'Valor', render: (r) => h('strong.num', P.fmtValor(d, r.valor)) },
            { key: 'q', label: 'Vigente desde', render: (r) => h('div.cell-main', h('span.num', fmt.datetime(r.vigenteDesde)), r.vigenteDesde > now() ? ui.badge('Agendada', 'amber') : null) },
            { key: 'p', label: 'Por', mobile: 'hide', render: (r) => h('div.cell-main', h('span.small', nome(r.criadoPor)), r.aprovacaoId ? h('small', r.aprovacaoId) : null) },
            { key: 'm', label: 'Motivo', mobile: 'hide', render: (r) => h('span.small', r.motivo || '—') },
          ] }) : h('p.small.muted', 'Nenhuma versão gravada: vale o padrão ou o valor de configuração.')),
        pode ? ui.card({ title: 'Nova versão', subtitle: ehEcon ? 'Econômico: aprovação de dois Superadmins distintos. Vale a partir do próximo dia útil e só para novas operações.' : 'Vale a partir do próximo dia útil e só para novas operações.' },
          h('div.stack.tight',
            ui.field({ label: 'Nível', required: true }, nNivelSel), alvoNovoBox,
            ui.field({ label: 'Valor', required: true }, edBox),
            nNivel === 'operacao' ? ui.callout({ tone: 'warn', title: 'Sobrescrita por operação', text: 'Só a Mesa faz, com motivo. Vale já para esta operação; se ela já foi aceita, o valor congelado é substituído e isso fica na trilha.' }) : ui.field({ label: 'Vigência a partir de', hint: 'No mínimo o próximo dia útil.' }, quandoCtl),
            ui.field({ label: 'Motivo', required: true }, motivoCtl),
            h('div.row.end', ui.btn(ehEcon ? 'Solicitar aprovação' : (C.can('ops.config.aplicar') ? 'Aplicar versão' : 'Solicitar alteração'), { variant: 'primary', icon: 'send', onclick: propor })))) : ui.callout({ tone: 'info', title: 'Somente leitura', text: 'O seu papel vê os parâmetros. Quem solicita a mudança é a Mesa (analistas e líder); quem decide é o Superadmin.' }));
      function nNivelSel2() { return sNivelSel; }
    });
    ui.drawer({ title: d.rotulo, subtitle: d.id, icon: 'sliders-horizontal', size: 'lg', body: corpo, footer: (api) => ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() }) });
  }
  const alvoRotulo = (r) => (r.nivel === 'programa' ? ((db.get('produtos', r.alvoId) || {}).nome || r.alvoId) : r.nivel === 'org' ? ((db.get('orgs', r.alvoId) || {}).fantasia || r.alvoId) : r.alvoId);

  /* ----------------------------- página ------------------------------------- */
  function pgParametros(ctx) {
    const st = { q: '', grupo: 'todos', soEcon: false };
    const corpo = h('div');
    const draw = () => C.mount(corpo, lista());
    ctx.onCleanup(db.on(['parametros', 'config', 'produtos'], () => { if (corpo.isConnected) draw(); }));
    const grupos = [...new Set(Object.values(P.defs).map((d) => d.grupo))];
    const qCtl = ui.search({ placeholder: 'Buscar parâmetro ou decisão (D11, D13...)', onInput: (v) => { st.q = String(v || '').toLowerCase(); draw(); } });
    const gCtl = ui.select({ options: [{ value: 'todos', label: 'Todos os grupos' }].concat(grupos.map((g) => ({ value: g, label: g }))), value: 'todos', aria: 'Grupo', onChange: (v) => { st.grupo = v; draw(); } });
    const eCtl = ui.switch({ label: 'Só econômicos', checked: false, onChange: (v) => { st.soEcon = v; draw(); } });
    function lista() {
      const defs = Object.values(P.defs).filter((d) => (st.grupo === 'todos' || d.grupo === st.grupo) && (!st.soEcon || d.economico) && (!st.q || (d.rotulo + ' ' + d.id + ' ' + d.decisao + ' ' + (d.descricao || '')).toLowerCase().includes(st.q)));
      const agend = P.agendados();
      const pendentes = db.where('aprovacoes', (a) => a.status === 'pendente' && /^parametro/.test(a.tipo));
      const porGrupo = {}; defs.forEach((d) => { (porGrupo[d.grupo] = porGrupo[d.grupo] || []).push(d); });
      return h('div.stack',
        (agend.length || pendentes.length) ? ui.card({ title: 'Em andamento', subtitle: 'O que ainda não vale ou aguarda decisão' },
          h('div.stack.tight',
            agend.map((r) => { const d = P.defs[r.paramId]; return d ? h('div.list-item', icon('calendar-clock', 16), h('div.grow', h('strong', d.rotulo), h('div.small.muted', `${P.fmtValor(d, r.valor)} em ${P.NIVEL_ROTULO[r.nivel]}${r.alvoId ? ' · ' + alvoRotulo(r) : ''} · vigora em ${fmt.datetime(r.vigenteDesde)}`)), ui.btn('Ver', { size: 'sm', variant: 'ghost', onclick: () => abrirParametro(d) })) : null; }),
            pendentes.map((a) => h('div.list-item', icon('stamp', 16), h('div.grow', h('strong', a.titulo), h('div.small.muted', `${a.id} · aguardando ${a.assinaturas && a.assinaturas.length ? 'a segunda assinatura' : 'o Superadmin'}`)), ui.btn('Aprovações', { size: 'sm', variant: 'ghost', route: C.can('ops.config.aplicar') ? '/super/aprovacoes' : '/ops/solicitacoes' }))))) : null,
        defs.length ? Object.keys(porGrupo).map((g) => ui.card({ title: g, subtitle: fmt.plural(porGrupo[g].length, 'parâmetro', 'parâmetros') },
          ui.table({ rows: porGrupo[g], rowKey: (d) => d.id, dense: true, onRowClick: (d) => abrirParametro(d),
            columns: [
              { key: 'r', label: 'Parâmetro', mobile: 'primary', render: (d) => h('div.cell-main', h('strong', d.rotulo), h('small', [d.decisao, d.id].join(' · '))) },
              { key: 'v', label: 'Valor na plataforma', render: (d) => { const r = P.resolve(d.id, {}); return h('div.cell-main', h('strong.num', P.fmtValor(d, r.valor)), r.padrao ? h('small', 'padrão') : null); } },
              { key: 'n', label: 'Níveis', mobile: 'hide', render: (d) => h('div.d14-niveis', d.niveis.map((n) => h('span', { class: ['d14-nv', 'd14-nv-' + n], title: P.NIVEL_ROTULO[n] }, { plataforma: 'PL', programa: 'PG', org: 'OR', operacao: 'OP' }[n]))) },
              { key: 'o', label: 'Sobrescritas', align: 'right', mobile: 'hide', render: (d) => { const n = P.historico(d.id).filter((r) => r.nivel !== 'plataforma').length; return h('span.num', n || '—'); } },
              { key: 'b', label: '', mobile: 'hide', render: (d) => h('div.row', { style: { gap: '4px', flexWrap: 'wrap' } }, d.economico ? ui.badge('Econômico', 'red') : null, d.inferencia ? ui.badge('[INFERÊNCIA]', 'amber') : null, d.congela ? ui.badge('Congela', 'teal') : null) },
            ] }))) : ui.empty({ icon: 'search', title: 'Nenhum parâmetro encontrado', text: 'Ajuste a busca ou o filtro.' }));
    }
    draw();
    return h('div.stack.ops-page',
      ui.pageHeader({ eyebrow: 'Mesa Cedy · configuração', title: 'Parâmetros por nível', subtitle: 'Plataforma, programa, organização e operação. O nível mais específico vence onde o parâmetro permite; toda mudança vale para novas operações e fica congelada no aceite.' }),
      ui.callout({ tone: 'info', icon: 'sliders-horizontal', title: 'Como lê esta tela', text: 'Cada linha mostra o valor na plataforma. Abra um parâmetro para ver as sobrescritas por programa, organização e operação, as versões agendadas e de onde vem o valor para quem você escolher. Econômicos exigem dois Superadmins e têm vigência futura.' }),
      h('div.toolbar', qCtl, gCtl, eCtl), corpo);
  }

  C.paramsUI = { abrirParametro };
  C.router.register([{ path: '/ops/parametros', roles: ['ops'], title: 'Parâmetros por nível', render: pgParametros }]);
})();
