/* =========================================================================
   Cedy, telas de liquidação (D11): cadeia do título, documentos de pagamento (cedente), "Pague com este boleto" (sacado),
   visualizador de boleto simulado, aviso de cessão ao sacado e escolha do vocabulário. Helpers em Cedy.liq (UI);
   a regra vive em Cedy.engine.liq. Tudo SIMULADO: nenhum boleto é real e nada aqui declara efeito jurídico.
   ========================================================================= */
(function () {
  const C = window.Cedy; const { h, icon, fmt } = C; const ui = C.ui; const { db, session } = C.store; const E = C.engine; const L = E.liq; const cal = C.cal;
  const now = () => C.clock.now();
  const X = (C.liq = {});
  const nomeOrg = (id) => { const o = db.get('orgs', id); return o ? (o.fantasia || o.nome) : '—'; };
  const meOrg = () => session.get() && session.get().orgId;
  const POS = ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial'];
  const sp = (s) => s;

  X.copiar = function (texto, msg) {
    const done = () => ui.toast('Copiado', { type: 'success', text: msg || texto });
    const fallback = () => {
      const ta = h('textarea', { style: 'position:fixed;opacity:0', value: texto }); document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { ui.toast('Não foi possível copiar', { type: 'error', text: 'Selecione e copie manualmente: ' + texto }); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(texto).then(done).catch(fallback); else fallback();
  };
  X.avisoModoC = () => ui.callout({ tone: 'warn', icon: 'file-text', class: 'd11-modoc', title: L.AVISO_C, text: 'O modo C está só declarado: a tela segue o comportamento do modo A (boleto ou documento do cedente) e nada é registrado em registradora.' });

  /* ------------------------------ desenhos simulados ---------------------- */
  const SVGNS = 'http://www.w3.org/2000/svg';
  const ITF = ['00110', '10001', '01001', '11000', '00101', '10100', '01100', '00011', '10010', '01010'];
  /** código de barras 2 de 5 intercalado (o do boleto), a partir dos 44 dígitos. */
  function barras(codigo) {
    const d = String(codigo || '').replace(/\D/g, ''); const seq = [[1], [1], [1], [1]]; // início: barra, espaço, barra, espaço (estreitos)
    const larg = [1, 1, 1, 1];
    for (let i = 0; i + 1 < d.length; i += 2) { const a = ITF[Number(d[i])]; const b = ITF[Number(d[i + 1])]; for (let k = 0; k < 5; k++) { larg.push(a[k] === '1' ? 3 : 1); larg.push(b[k] === '1' ? 3 : 1); } }
    larg.push(3, 1, 1); // fim
    let x = 0; const svg = document.createElementNS(SVGNS, 'svg'); const total = larg.reduce((s, v) => s + v, 0);
    larg.forEach((w, i) => { if (i % 2 === 0) { const r = document.createElementNS(SVGNS, 'rect'); r.setAttribute('x', x); r.setAttribute('y', 0); r.setAttribute('width', w); r.setAttribute('height', 56); r.setAttribute('fill', 'currentColor'); svg.appendChild(r); } x += w; });
    svg.setAttribute('viewBox', `0 0 ${total} 56`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'd11-barras'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Código de barras simulado'); void seq;
    return svg;
  }
  /** QR simulado: três marcas de canto e células derivadas do texto. Não é um QR legível. */
  function qr(texto) {
    const n = 25; const svg = document.createElementNS(SVGNS, 'svg'); svg.setAttribute('viewBox', `0 0 ${n} ${n}`); svg.setAttribute('class', 'd11-qr'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'QR Code do Pix (simulado)');
    const cell = (x, y) => { const r = document.createElementNS(SVGNS, 'rect'); r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', 1); r.setAttribute('height', 1); r.setAttribute('fill', 'currentColor'); svg.appendChild(r); };
    const finder = (ox, oy) => { for (let i = 0; i < 7; i++) for (let j = 0; j < 7; j++) { const edge = i === 0 || j === 0 || i === 6 || j === 6; const core = i >= 2 && i <= 4 && j >= 2 && j <= 4; if (edge || core) cell(ox + i, oy + j); } };
    finder(0, 0); finder(n - 7, 0); finder(0, n - 7);
    const hs = C.store.hash(String(texto)) + C.store.hash('x' + texto) + C.store.hash('y' + texto) + C.store.hash('z' + texto); let k = 0;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { if ((x < 8 && y < 8) || (x > n - 9 && y < 8) || (x < 8 && y > n - 9)) continue; const v = parseInt(hs[k++ % hs.length], 16); if (v > 7) cell(x, y); }
    return svg;
  }

  /* ------------------------------ visualizador ---------------------------- */
  /** PDF simulado do boleto, no formato clássico. */
  X.verBoleto = function (doc, t) {
    const sac = db.get('orgs', t.sacadoId) || {}; const dvb = L.mod11(doc.banco || '000') % 10;
    const campo = (k, v, o) => h('div', { class: ['d11-bf', o && o.cls] }, h('small', k), h('div', { class: o && o.mono ? 'mono' : null }, v));
    ui.drawer({ title: 'Boleto ' + (doc.origem === 'banco_parceiro' ? 'do banco parceiro' : 'do cedente'), subtitle: `${t.numero} · nosso número ${doc.nossoNumero} · visualização simulada`, icon: 'file-text', size: 'lg',
      body: h('div.stack.tight',
        doc.status === 'divergente' ? ui.callout({ tone: 'warn', title: 'Boleto divergente', text: (doc.motivos || []).join(' ') }) : null,
        h('div.d11-boleto', { 'data-marca': 'SIMULADO' },
          h('div.d11-bh', h('div.d11-banco', h('strong', `${doc.banco || '000'}-${dvb}`), h('small', doc.bancoNome || 'Banco')), h('div.d11-linha.mono', L.formatarLinha(doc.linhaDigitavel))),
          h('div.d11-bgrid',
            campo('Local de pagamento', 'Pagável em qualquer banco até o vencimento', { cls: 'w2' }), campo('Vencimento', fmt.date(doc.vencimento), { mono: true }),
            campo('Beneficiário', `${doc.beneficiario}${doc.beneficiarioCnpj ? ' · CNPJ ' + fmt.cnpj(doc.beneficiarioCnpj) : ''}`, { cls: 'w2' }), campo('Nosso número', doc.nossoNumero, { mono: true }),
            campo('Nº do documento', t.numero, { mono: true }), campo('Espécie', 'DM (duplicata mercantil)'), campo('Valor do documento', fmt.brl(doc.valor), { mono: true }),
            campo('Pagador', `${sac.nome || '—'}${sac.cnpj ? ' · CNPJ ' + fmt.cnpj(sac.cnpj) : ''}`, { cls: 'w3' }),
            campo('Instruções', doc.origem === 'banco_parceiro' ? 'Conta de liquidação em nome do cedente, banco parceiro (modo B, simulado).' : 'Boleto emitido pelo cedente no banco dele (modo A, simulado).', { cls: 'w3' })),
          h('div.d11-bar', barras(doc.codigoBarras)),
          h('div.d11-bfoot.small.muted', `Versão ${doc.versao} · anexado em ${fmt.datetime(doc.anexadoEm)} · arquivo ${doc.arquivo}`))),
      footer: (api) => [ui.btn('Copiar linha digitável', { variant: 'secondary', icon: 'copy', onclick: () => X.copiar(L.formatarLinha(doc.linhaDigitavel), 'Linha digitável copiada.') }), ui.btn('Baixar PDF', { variant: 'ghost', icon: 'download', onclick: () => ui.toast('PDF simulado', { type: 'info', text: 'O protótipo não gera arquivo real.' }) }), ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() })] });
  };
  X.verQr = function (t, ins) {
    const txt = `pix|${ins.pix.chave}|${ins.pix.referencia}|${t.valor}`;
    ui.drawer({ title: 'Pagar com Pix', subtitle: `${t.numero} · ${fmt.brl(t.valor)} · simulado`, icon: 'qr-code', size: 'sm',
      body: h('div.stack.tight', h('div.d11-qrbox', qr(txt)), ui.kv([['Chave Pix', ins.pix.chave], ['Tipo da chave', ins.pix.tipoChave], ['Referência única', h('span.mono', ins.pix.referencia)], ['Valor', fmt.brl(t.valor)], ['Beneficiário', ins.beneficiario]]),
        h('p.small.muted', 'QR simulado: o protótipo não gera um código de pagamento real. A referência única identifica o título na conciliação.')),
      footer: (api) => [ui.btn('Copiar chave', { variant: 'secondary', icon: 'copy', onclick: () => X.copiar(ins.pix.chave, 'Chave Pix copiada.') }), ui.btn('Copiar referência', { variant: 'ghost', icon: 'copy', onclick: () => X.copiar(ins.pix.referencia, 'Referência copiada.') }), ui.btn('Fechar', { variant: 'ghost', onclick: () => api.close() })] });
  };

  /* ---------------------- sacado: "Pague com este boleto" ----------------- */
  const termoTit = (o) => C.t('titulo', o);
  function linhaCopia(rotulo, valor, msg, mono) { return h('div.d11-copy', h('div', h('small.muted', rotulo), h(mono ? 'div.mono.d11-val' : 'div.d11-val', valor)), ui.iconBtn('copy', { label: 'Copiar ' + rotulo.toLowerCase(), size: 'sm', onclick: () => X.copiar(msg ? msg : valor, rotulo + ' copiado.') })); }
  function blocoTitulo(t, ins, o) {
    const cab = h('div.d11-tit-h', h('strong.mono.small', t.numero), h('span.small.muted', `${fmt.brl(t.valor)} · vence em ${fmt.date(t.vencimento)}`));
    if (ins.tipo === 'boleto') {
      if (ins.pendente) return h('div.d11-tit', cab, h('div.small', ui.badge('Boleto ainda não anexado', 'amber', { dot: true })), h('div.small.muted', `${ins.origem === 'banco_parceiro' ? 'O banco parceiro emite' : 'O fornecedor precisa anexar'} o boleto deste ${termoTit()} até o vencimento. Até lá, pague pelos dados da conta abaixo.`));
      if (ins.divergente) return h('div.d11-tit', cab, h('div.small', ui.badge('Boleto em verificação', 'red', { dot: true })), h('div.small.muted', 'O boleto anexado pelo fornecedor está divergente do título. Não pague por ele: peça ao fornecedor para corrigir. A conta abaixo continua valendo.'));
      const d = ins.doc;
      return h('div.d11-tit', cab,
        linhaCopia('Linha digitável', L.formatarLinha(d.linhaDigitavel), L.formatarLinha(d.linhaDigitavel), true),
        ui.kv([['Valor', fmt.brl(d.valor)], ['Vencimento', fmt.date(d.vencimento)], ['Beneficiário', d.beneficiario], ['Nosso número', h('span.mono', d.nossoNumero)]], { cols: 2, class: 'd11-kv' }),
        h('div.row.wrap', ui.btn('Ver boleto', { size: 'sm', variant: 'secondary', icon: 'file-text', onclick: () => X.verBoleto(d, t) }), ui.btn('Copiar linha digitável', { size: 'sm', variant: 'ghost', icon: 'copy', onclick: () => X.copiar(L.formatarLinha(d.linhaDigitavel), 'Linha digitável copiada.') }), o.onPagar ? ui.btn('Pagar este boleto', Object.assign({ size: 'sm', variant: 'primary', icon: 'banknote' }, o.podePagar === false ? { disabled: true, title: C.cannotMsg('operar') } : { onclick: () => o.onPagar(t, d) })) : null),
        d.origem === 'banco_parceiro' ? h('div.small.muted', 'Boleto do banco parceiro (conta de liquidação em nome do cedente), simulado.') : h('div.small.muted', `Emitido pelo fornecedor${d.bancoNome ? ' no ' + d.bancoNome : ''}, anexado em ${fmt.date(d.anexadoEm)}.`));
    }
    return h('div.d11-tit', cab,
      linhaCopia('Chave Pix', ins.pix.chave, ins.pix.chave), linhaCopia('Referência única', ins.pix.referencia || '', ins.pix.referencia, true),
      h('div.row.wrap', ui.btn('Ver QR Code', { size: 'sm', variant: 'secondary', icon: 'qr-code', onclick: () => X.verQr(t, ins) }), o.onPagar ? ui.btn('Pagar por Pix', Object.assign({ size: 'sm', variant: 'primary', icon: 'banknote' }, o.podePagar === false ? { disabled: true, title: C.cannotMsg('operar') } : { onclick: () => o.onPagar(t, null) })) : null));
  }
  /** Seção "Pague com este boleto" para um grupo de títulos (ou um só, no drawer). Devolve null quando não há documento a mostrar. */
  X.pagueGrupo = function (ts, o) {
    o = o || {};
    const lista = ts.filter((t) => { const op = t.operacaoId && db.get('operacoes', t.operacaoId); return op && POS.includes(op.status); });
    if (!lista.length) return null;
    const infos = lista.map((t) => [t, L.instrucao(t)]).filter(([, i]) => i.tipo === 'boleto' || i.tipo === 'pix');
    const declarado = lista.some((t) => L.config(t).declarado);
    if (!infos.length && !declarado) return null;
    const pix = infos.length && infos[0][1].tipo === 'pix';
    const prontos = infos.filter(([, i]) => i.tipo === 'boleto' && !i.pendente && !i.divergente).length;
    const titulo = pix ? 'Pague com Pix' : infos.length > 1 ? 'Pague com estes boletos' : 'Pague com este boleto';
    return h('div.d11-pague', { 'data-pronto': prontos ? '1' : '0' },
      h('div.d11-pague-h', h('span.d11-pague-ic', icon(pix ? 'qr-code' : 'receipt-text', 18)), h('div', h('strong', titulo), h('div.small.muted', pix ? 'Chave Pix e referência única por ' + termoTit() + ': a conciliação usa a referência.' : 'Um boleto por ' + termoTit() + '. A conciliação usa o nosso número do boleto.'))),
      declarado ? X.avisoModoC() : null,
      infos.length ? h('div.d11-tits', infos.map(([t, i]) => blocoTitulo(t, i, o))) : null);
  };
  X.pagueComEste = (t, o) => X.pagueGrupo([t], o);

  /* ---------------------- sacado: aviso de cessão ------------------------ */
  /** Registro do aviso que o sacado pode ver (nao_aplicavel e revogada não aparecem). */
  X.avisoVisivel = function (t, sacadoId) {
    if (!t.operacaoId) return null; const n = L.notificacaoDe(t.operacaoId, sacadoId || t.sacadoId);
    return n && ['enviada', 'confirmada'].includes(n.status) ? n : null;
  };
  X.avisoCessaoCard = function (t) {
    const n = X.avisoVisivel(t); if (!n) return null;
    const fin = db.get('orgs', n.credorId);
    const pend = n.status === 'enviada' && n.modo === 'confirmacao';
    const confirmar = () => {
      if (!C.can('operar')) { ui.toast('Sem permissão', { type: 'warn', text: C.cannotMsg('operar') }); return; }
      const r = L.confirmarRecebimentoNotificacao(n.id, session.get().userId);
      if (r.ok) ui.toast('Recebimento confirmado', { type: 'success', text: 'O financiador e o fornecedor veem a confirmação.' }); else ui.toast('Não foi possível confirmar', { type: 'error', text: r.erro });
    };
    return ui.card({ title: 'Cessão notificada', subtitle: n.modo === 'confirmacao' ? 'Aviso com confirmação de recebimento.' : 'Aviso de que o crédito foi cedido.', actions: [n.status === 'confirmada' ? ui.badge('Recebimento confirmado', 'green', { dot: true }) : pend ? ui.badge('Aguarda sua confirmação', 'amber', { dot: true }) : ui.badge('Aviso recebido', 'teal', { dot: true })] },
      h('div.stack.tight', F_org(fin),
        h('p.small', n.texto),
        n.status === 'confirmada' ? h('div.small.muted', `Confirmado em ${fmt.datetime(n.confirmadaEm)}.`) : h('div.small.muted', `Enviado em ${fmt.datetime(n.enviadaEm)}${n.remetente === 'financiador' ? ' pelo financiador' : ' pela Cedy'}.`),
        pend ? h('div.row', ui.btn('Confirmar recebimento do aviso', Object.assign({ variant: 'primary', icon: 'check' }, C.can('operar') ? { onclick: confirmar } : { disabled: true, title: C.cannotMsg('operar') }))) : null));
  };
  const F_org = (o) => (C.flows && C.flows.orgCell ? C.flows.orgCell(o) : h('strong', o ? (o.fantasia || o.nome) : '—'));

  /* ------------------------------ cadeia do título ------------------------ */
  function docRotulo(cfg, ins, perfil) {
    if (cfg.documento === 'boleto') {
      if (cfg.comportamento === 'B') return 'Boleto do banco parceiro (conta de liquidação em nome do cedente)';
      const d = ins && ins.doc; return d ? `Boleto emitido pelo cedente${d.bancoNome ? ' (' + d.bancoNome + ')' : ''}, nosso número ${d.nossoNumero}` : perfil === 'sacado' ? 'Boleto do fornecedor ainda não anexado' : 'Boleto do cedente ainda não anexado';
    }
    if (cfg.documento === 'pix') return 'Pix: chave e referência única por ' + termoTit();
    return 'Conta de liquidação, com a referência da NF';
  }
  function statusAviso(n) {
    if (!n) return ['Ainda sem registro: gerado quando o crédito passar ao financiador', 'neutral'];
    if (n.status === 'nao_aplicavel') return ['Silencioso: nada enviado ao sacado', 'neutral'];
    if (n.status === 'confirmada') return ['Recebimento confirmado em ' + fmt.date(n.confirmadaEm), 'green'];
    if (n.status === 'revogada') return ['Aviso sem efeito (crédito voltou ao cedente)', 'neutral'];
    return [n.modo === 'confirmacao' ? 'Enviado, aguardando a confirmação do sacado' : 'Aviso enviado em ' + fmt.date(n.enviadaEm), n.modo === 'confirmacao' ? 'amber' : 'teal'];
  }
  function no(rotulo, nome, sub, o) { o = o || {}; return h('div', { class: ['d11-no', o.atual && 'is-atual', o.oculto && 'is-oculto'] }, h('small.d11-no-r', rotulo), h('strong.d11-no-n', nome), sub ? h('div.small.muted', sub) : null, o.extra || null); }
  const seta = () => h('span.d11-seta', { 'aria-hidden': 'true' }, icon('arrow-right', 18));

  function cadeiaConteudo(x, perfil) {
    const op = x && x.tituloIds ? db.get('operacoes', x.id) : (x && x.operacaoId ? db.get('operacoes', x.operacaoId) : null);
    const t = x && !x.tituloIds ? db.get('titulos', x.id) : null;
    const tits = op ? op.tituloIds.map((id) => db.get('titulos', id)).filter(Boolean) : (t ? [t] : []);
    if (!tits.length) return null;
    const cfg = L.config(op || t); const cred = L.credorAtual(op || t); const vizSacado = perfil === 'sacado';
    const cedId = op ? op.cedenteId : t.orgId; const ced = db.get('orgs', cedId);
    const sacIds = [...new Set(tits.map((q) => q.sacadoId))];
    const aceita = !!op && POS.concat(['liquidada', 'recomprada']).includes(op.status);
    const fin = op && op.financiadorId && aceita ? db.get('orgs', op.financiadorId) : null;
    const notifs = op ? sacIds.map((s) => L.notificacaoDe(op.id, s)) : [];
    const meuAviso = vizSacado && op ? X.avisoVisivel(tits.find((q) => q.sacadoId === meOrg()) || tits[0], meOrg()) : null;
    const credorEFin = !!fin && cred.orgId === fin.id;
    const anonimo = perfil === 'financiador' && op && op.status === 'aberta' && op.canal === 'vitrine';
    const bancario = C.t.vocab() === 'bancario';
    const ins = t ? L.instrucao(t) : (tits[0] ? L.instrucao(tits[0]) : null);
    // 1) emitente / sacador
    const n1 = no(bancario ? 'Sacador (emitente da duplicata)' : 'Emitente (cedente)', anonimo ? 'Cedente identificado no aceite' : nomeOrg(cedId), anonimo ? 'Setor e UF na Vitrine' : (ced && ced.cnpj ? 'CNPJ ' + fmt.cnpj(ced.cnpj) : null), { oculto: anonimo });
    // 2) devedor
    const sacNomes = sacIds.map(nomeOrg);
    const n2 = no('Devedor (sacado)', sacNomes.length > 2 ? `${sacNomes[0]} e mais ${sacNomes.length - 1}` : sacNomes.join(' e '), sacNomes.length > 2 ? sacNomes.join(', ') : (vizSacado ? 'Você' : 'Quem paga no vencimento'));
    // 3) credor atual (respeita o anonimato: o sacado só vê o financiador se foi notificado)
    let credNome, credSub;
    if (credorEFin && (!vizSacado || meuAviso)) { credNome = nomeOrg(fin.id); credSub = vizSacado ? 'Cessionário, informado no aviso de cessão' : 'Cessionário desde ' + fmt.datetime(cred.desde); }
    else if (credorEFin && vizSacado) { credNome = nomeOrg(cedId); credSub = 'Pague conforme o documento indicado'; }
    else { credNome = anonimo ? 'Cedente (identificado no aceite)' : nomeOrg(cedId); credSub = cred.desde && cred.regra !== 'inicial' ? 'Desde ' + fmt.datetime(cred.desde) : 'Ainda com o emitente'; }
    const regraTxt = L.regraTexto(cred.regra, cfg.titularidade);
    const n3 = no('Credor atual', credNome, credSub, { atual: true, extra: vizSacado ? null : h('div.small.d11-regra', icon('scale', 12), ' ', regraTxt) });
    // 4) pagar a
    const n4 = no('Pagar a', anonimo ? 'Conta do cedente' : nomeOrg(cedId), aceita ? docRotulo(cfg, ins && ins.tipo === 'boleto' ? ins : null, perfil) : (vizSacado ? 'Conforme combinado com o fornecedor' : 'Documento depois do aceite: ' + L.DOC_ROTULO[cfg.documento].toLowerCase()));
    const linhas = [
      vizSacado ? null : ['Regra de titularidade', cfg.titularidade === 'assinatura' ? 'O crédito passa ao financiador quando as duas partes assinam a cessão.' : 'O crédito passa ao financiador quando ele paga o cedente.'],
      ['Liquidação', 'Modo ' + L.MODO_ROTULO[cfg.modo] + (cfg.declarado ? '' : '') + '; documento: ' + L.DOC_ROTULO[cfg.documento].toLowerCase() + '.'],
    ].filter(Boolean);
    const avisoNodes = vizSacado ? null : (op && aceita ? h('div.d11-avisos', h('strong.small', 'Aviso ao sacado: ' + L.NOTIF_ROTULO[cfg.notificacao].toLowerCase()), sacIds.map((s, i) => { const [txt, tone] = statusAviso(notifs[i]); return h('div.d11-aviso', h('span.small', nomeOrg(s)), ui.badge(txt, tone, { dot: true })); })) : (op ? h('div.small.muted', 'Aviso ao sacado: ' + L.NOTIF_ROTULO[cfg.notificacao].toLowerCase() + ' (definido no aceite).') : null));
    return h('div.stack.tight',
      cfg.declarado ? X.avisoModoC() : null,
      h('div.d11-cadeia', n1, seta(), n2, seta(), n3, seta(), n4),
      ui.kv(linhas, { cols: 1, class: 'd11-kv' }), avisoNodes,
      h('p.small.muted', 'Texto ilustrativo do protótipo; o efeito jurídico da cessão e do aviso depende de parecer (P13, P42).'));
  }
  X.cadeiaCard = function (x, perfil) {
    if (!x) return null; const id = x.id; const ehOp = !!x.tituloIds;
    const corpo = cadeiaConteudo(x, perfil); if (!corpo) return null;
    return ui.card({ title: C.t('cadeia', { cap: true }), subtitle: 'Emitente, devedor, credor atual e a quem pagar.', class: 'd11-cadeia-card' },
      ui.live(['operacoes', 'notificacoesSacado', 'docsPagamento', 'titulos', 'parametros', 'contratos'], () => cadeiaConteudo(ehOp ? db.get('operacoes', id) : db.get('titulos', id), perfil) || h('span')));
  };

  /* ---------------------- cedente: documentos de pagamento --------------- */
  const prazoAnexar = (t) => cal.startOfDay(t.vencimento) - 2 * 86400000; // recomendação [INFERÊNCIA]: até 2 dias antes do vencimento
  function stBadge(doc) {
    if (!doc) return ui.badge('Pendente', 'amber', { dot: true });
    return doc.status === 'valido' ? ui.badge('Válido', 'green', { dot: true }) : doc.status === 'divergente' ? ui.badge('Divergente', 'red', { dot: true }) : ui.badge('Substituído', 'neutral');
  }
  X.anexarModal = function (t, op) {
    const doc0 = L.documentoDoTitulo(t.id);
    const fLinha = ui.input({ placeholder: '00000.00000 00000.000000 00000.000000 0 00000000000000', maxlength: 60, class: 'mono' });
    const fNn = ui.input({ placeholder: 'Ex.: 00048164001', maxlength: 20 });
    const fVal = ui.currency({ value: t.valor, aria: 'Valor do boleto' });
    let venc = t.vencimento; const fVenc = ui.date({ value: venc, aria: 'Vencimento do boleto', onChange: (v) => { venc = v; } });
    let arquivo = null; const dz = ui.dropzone({ title: 'Arraste o PDF do boleto ou clique', hint: 'Simulado: só o nome do arquivo é guardado.', icon: 'paperclip', accept: '.pdf', onFiles: (fs) => { arquivo = fs[0].name; dz.querySelector('.dz-t').textContent = arquivo; } });
    const wLinha = ui.field({ label: 'Linha digitável', required: true, hint: 'Os 47 dígitos do boleto. Ao colar uma linha válida, o valor e o vencimento são lidos dela.' }, fLinha);
    const wNn = ui.field({ label: 'Nosso número', required: true, hint: 'Chave da conciliação: cada ' + termoTit() + ' tem o seu, sem repetir.' }, fNn);
    const wVal = ui.field({ label: 'Valor do boleto', required: true }, fVal);
    fLinha.input.addEventListener('input', () => { const r = L.lerLinha(fLinha.value); if (r.motivos && r.motivos.length && String(fLinha.value).replace(/\D/g, '').length !== 47) return; if (r.valor) { fVal.value = r.valor; } if (r.vencimento) { venc = r.vencimento; fVenc.value = r.vencimento; } if (r.nossoNumero && !String(fNn.value).trim()) fNn.value = r.nossoNumero; });
    const preencher = (valorErrado) => { const d = L.emitirDemo(t.id, valorErrado ? { valor: Math.round(t.valor * 0.97 * 100) / 100 } : {}); fLinha.value = L.formatarLinha(d.linhaDigitavel); fNn.value = d.nossoNumero; fVal.value = d.valor; venc = d.vencimento; fVenc.value = d.vencimento; arquivo = `boleto-${d.nossoNumero}.pdf`; dz.querySelector('.dz-t').textContent = arquivo; };
    const m = ui.modal({ title: (doc0 ? 'Substituir boleto de ' : 'Anexar boleto a ') + t.numero, subtitle: `${op.id} · valor do ${termoTit()} ${fmt.brl(t.valor)} · vence em ${fmt.date(t.vencimento)}`, icon: 'receipt-text', size: 'md',
      body: h('div.stack.tight',
        doc0 ? ui.callout({ tone: 'warn', title: 'Cria uma nova versão', text: `O boleto atual (versão ${doc0.versao}, nosso número ${doc0.nossoNumero}) passa a "substituído" e fica na trilha.` }) : null,
        ui.callout({ tone: 'info', title: 'Conferência automática', text: 'O motor confere dígitos verificadores, valor, vencimento e duplicidade de nosso número. Divergência não bloqueia o anexo, mas o boleto fica marcado e a checagem avisa.' }),
        h('div.row.wrap', ui.btn('Preencher com boleto correto (demonstração)', { size: 'sm', variant: 'ghost', icon: 'wand-sparkles', onclick: () => preencher(false) }), ui.btn('Preencher com valor diferente (demonstração)', { size: 'sm', variant: 'ghost', icon: 'wand-sparkles', onclick: () => preencher(true) })),
        wLinha, ui.grid(2, wNn, wVal), ui.field({ label: 'Vencimento do boleto', required: true }, fVenc), ui.field({ label: 'Arquivo', optional: true }, dz)),
      footer: (api) => [ui.btn('Cancelar', { variant: 'ghost', onclick: () => api.close(false) }), ui.btn(doc0 ? 'Substituir boleto' : 'Anexar boleto', { variant: 'primary', icon: 'paperclip', onclick: () => {
        wLinha.setError(String(fLinha.value).replace(/\D/g, '') ? '' : 'Informe a linha digitável.'); wNn.setError(String(fNn.value).replace(/\D/g, '') ? '' : 'Informe o nosso número.'); wVal.setError(fVal.value > 0 ? '' : 'Informe o valor.');
        if (!String(fLinha.value).replace(/\D/g, '') || !String(fNn.value).replace(/\D/g, '') || !(fVal.value > 0)) return;
        const r = L.anexarBoleto({ tituloId: t.id, userId: session.get().userId, linhaDigitavel: fLinha.value, nossoNumero: fNn.value, valor: fVal.value, vencimento: venc, arquivo });
        if (!r.ok) { ui.toast('Não foi possível anexar', { type: 'error', text: r.erro }); return; }
        if (r.status === 'valido') ui.toast('Boleto válido', { type: 'success', text: `${t.numero}: o sacado já vê o boleto e a conciliação usa o nosso número.` });
        else ui.toast('Boleto divergente', { type: 'warn', text: r.motivos[0] + (r.motivos.length > 1 ? ` (+${r.motivos.length - 1})` : '') });
        api.close(true);
      } })] });
    return m.promise;
  };
  function docsConteudo(opId) {
    const op = db.get('operacoes', opId); if (!op || !POS.includes(op.status)) return null;
    const cfg = L.config(op); const tits = op.tituloIds.map((id) => db.get('titulos', id)).filter(Boolean);
    const podeAnexar = C.can('operar');
    const abertos = tits.filter((t) => !['liquidado', 'recomprado'].includes(t.status));
    if (cfg.documento === 'boleto') {
      const pend = abertos.filter((t) => !L.documentoDoTitulo(t.id)).length; const div = abertos.filter((t) => { const d = L.documentoDoTitulo(t.id); return d && d.status === 'divergente'; }).length;
      const atrasados = abertos.filter((t) => !L.documentoDoTitulo(t.id) && prazoAnexar(t) <= now() + 3 * 86400000);
      const tabela = ui.table({ rows: tits, rowKey: (t) => t.id, columns: [
        { key: 'nf', label: 'NF', mobile: 'primary', render: (t) => h('div', h('strong.mono.small', t.numero), h('div.small.muted', nomeOrg(t.sacadoId))) },
        { key: 'v', label: 'Valor', align: 'right', mobile: 'secondary', render: (t) => h('span.num', fmt.brl(t.valor)) },
        { key: 'venc', label: 'Vencimento', render: (t) => h('span.num', fmt.date(t.vencimento)) },
        { key: 'st', label: 'Boleto', render: (t) => { const d = L.documentoDoTitulo(t.id); const enc = ['liquidado', 'recomprado'].includes(t.status); const lim = prazoAnexar(t); return h('div', enc ? ui.badge('Título encerrado', 'neutral') : stBadge(d), !d && !enc ? h('div.small', { class: lim <= now() ? 'tone-red' : 'muted' }, lim <= now() ? 'Prazo de anexar vencido' : 'Anexar até ' + fmt.date(lim)) : null, d && d.status === 'divergente' ? h('ul.d11-motivos', (d.motivos || []).map((mm) => h('li.small', mm))) : null); } },
        { key: 'nn', label: 'Nosso número', mobile: 'hide', render: (t) => { const d = L.documentoDoTitulo(t.id); return d ? h('div', h('span.mono.small', d.nossoNumero), h('div.small.muted', 'versão ' + d.versao + (d.origem === 'banco_parceiro' ? ' · banco parceiro' : ''))) : h('span.muted', '—'); } },
        { key: 'ac', label: '', align: 'right', render: (t) => { const d = L.documentoDoTitulo(t.id); const enc = ['liquidado', 'recomprado'].includes(t.status); return h('div.row.end.wrap', d ? ui.btn('Ver', { size: 'sm', variant: 'ghost', icon: 'file-text', onclick: (e) => { e.stopPropagation(); X.verBoleto(d, t); } }) : null,
          cfg.comportamento === 'A' && !enc ? ui.btn(d ? 'Substituir' : 'Anexar', Object.assign({ size: 'sm', variant: d ? 'secondary' : 'primary', icon: 'paperclip' }, podeAnexar ? { onclick: (e) => { e.stopPropagation(); X.anexarModal(t, op); } } : { disabled: true, title: C.cannotMsg('operar') })) : null); } },
      ] });
      return h('div.stack.tight',
        cfg.declarado ? X.avisoModoC() : null,
        cfg.comportamento === 'B' ? ui.callout({ tone: 'info', icon: 'landmark', title: 'O banco parceiro emite os documentos', text: 'Modo B: a conta de liquidação em seu nome fica no banco parceiro, que gera o boleto de cada ' + termoTit() + ' (simulado). Você não precisa anexar nada.' }) : null,
        cfg.comportamento === 'A' && (pend || div) ? ui.callout({ tone: atrasados.length || div ? 'warn' : 'info', icon: 'receipt-text', title: [pend ? `${pend} sem boleto` : null, div ? `${div} divergente${div > 1 ? 's' : ''}` : null].filter(Boolean).join(' · '),
          text: atrasados.length ? `Anexe o boleto até 2 dias antes do vencimento (recomendação, [INFERÊNCIA]): ${atrasados.length === 1 ? 'um ' + termoTit() + ' está' : atrasados.length + ' ' + termoTit({ plural: true }) + ' estão'} no prazo crítico. Sem boleto, o sacado paga pela conta e a conciliação usa os 3 fatores.` : 'O sacado vê o boleto assim que você anexa. Sem boleto, ele paga pela conta de liquidação e a conciliação usa os 3 fatores.' }) : null,
        tabela);
    }
    if (cfg.documento === 'pix') {
      return h('div.stack.tight', cfg.declarado ? X.avisoModoC() : null, ui.callout({ tone: 'info', icon: 'qr-code', title: 'Pix com referência única', text: 'O programa usa Pix: o sacado paga na chave abaixo com a referência única de cada ' + termoTit() + ' (a conciliação usa a referência).' }),
        ui.table({ rows: tits, rowKey: (t) => t.id, columns: [{ key: 'nf', label: 'NF', mobile: 'primary', render: (t) => h('strong.mono.small', t.numero) }, { key: 'v', label: 'Valor', align: 'right', render: (t) => h('span.num', fmt.brl(t.valor)) }, { key: 'ref', label: 'Referência única', mobile: 'secondary', render: (t) => h('span.mono.small', L.instrucao(t).pix.referencia) }] }));
    }
    const c = (db.get('orgs', op.cedenteId) || {}).contaLiquidacao || {};
    return h('div.stack.tight', cfg.declarado ? X.avisoModoC() : null, ui.callout({ tone: 'info', icon: 'landmark', title: 'Dados da conta de liquidação', text: 'O programa usa os dados da conta: o sacado paga em ' + (c.banco || 'banco parceiro') + ', ag. ' + (c.agencia || '—') + ' c/c ' + (c.conta || '—') + ', com a referência da NF.' }));
  }
  X.docsCard = function (op) {
    if (!op || !POS.includes(op.status)) return null; const id = op.id;
    const resumo = () => { const o = db.get('operacoes', id); const cfg = L.config(o); if (cfg.documento !== 'boleto' || cfg.comportamento !== 'A') return ui.badge(L.DOC_ROTULO[cfg.documento], 'neutral'); const ab = o.tituloIds.map((i) => db.get('titulos', i)).filter((t) => t && !['liquidado', 'recomprado'].includes(t.status)); const p = ab.filter((t) => !L.documentoDoTitulo(t.id)).length; return p ? ui.badge(`${p} pendente${p > 1 ? 's' : ''}`, 'amber', { dot: true }) : ui.badge('Todos anexados', 'green', { dot: true }); };
    return ui.card({ title: 'Documentos de pagamento', subtitle: 'Como o sacado paga cada ' + termoTit() + ' desta operação.', actions: [ui.live(['docsPagamento', 'titulos'], () => resumo())] },
      ui.live(['docsPagamento', 'titulos', 'operacoes', 'parametros'], () => docsConteudo(id) || h('span')));
  };
  /** Cartão da tela Conta e recebimentos: pendências de boleto por operação, com atalho para o detalhe. */
  X.resumoDocsCedente = function (orgId) {
    return ui.live(['docsPagamento', 'titulos', 'operacoes'], () => {
      const ops = db.where('operacoes', (o) => o.cedenteId === orgId && POS.includes(o.status));
      const linhas = ops.map((o) => { const cfg = L.config(o); if (cfg.documento !== 'boleto' || cfg.comportamento !== 'A') return null; const ab = o.tituloIds.map((i) => db.get('titulos', i)).filter((t) => t && !['liquidado', 'recomprado'].includes(t.status)); const pend = ab.filter((t) => !L.documentoDoTitulo(t.id)).length; const div = ab.filter((t) => { const d = L.documentoDoTitulo(t.id); return d && d.status === 'divergente'; }).length; return pend || div ? { o, pend, div } : null; }).filter(Boolean);
      const totalPend = linhas.reduce((s, l) => s + l.pend, 0); const totalDiv = linhas.reduce((s, l) => s + l.div, 0);
      return ui.card({ title: 'Documentos de pagamento', subtitle: 'O boleto de cada ' + termoTit() + ' é o que o sacado paga e a chave da conciliação.', actions: [totalPend || totalDiv ? ui.badge(`${totalPend} sem boleto · ${totalDiv} divergente${totalDiv === 1 ? '' : 's'}`, 'amber', { dot: true }) : ui.badge('Em dia', 'green', { dot: true })] },
        linhas.length ? h('div.list', linhas.map(({ o, pend, div }) => h('a', { class: 'list-item clickable', href: '#/cedente/operacoes/' + o.id }, h('div.grow', h('strong.mono', o.id), h('div.small.muted', `${pend ? pend + ' sem boleto' : ''}${pend && div ? ' · ' : ''}${div ? div + ' divergente' + (div > 1 ? 's' : '') : ''}`)), icon('chevron-right', 16)))) : h('p.small.muted', 'Nenhuma pendência: todos os boletos do que está em aberto foram anexados (ou o programa não usa boleto).'));
    });
  };

  /* ------------------------ regra de conciliação (Mesa e extrato) --------- */
  X.regraNode = function (linha) {
    if (linha && linha.tipo === 'debito') return h('span.small.muted', 'Saída da conta, sem conciliação');
    if (linha && linha.regra === 'direto') return h('span.d11-regra-conc', ui.badge('Valor exato', 'green', { dot: true }), h('span.small.muted', ' CNPJ do sacado, valor e número do título; título não antecipado'));
    const chave = linha && linha.regra === 'nossoNumero';
    return h('span.d11-regra-conc', ui.badge(chave ? (linha.chaveDoc && linha.chaveDoc.tipo === 'referencia' ? 'Referência única' : 'Nosso número') : '3 fatores', chave ? 'green' : 'neutral', { dot: true }),
      chave && linha.chaveDoc ? h('span.small.muted', ` ${linha.chaveDoc.valor} · título ${linha.chaveDoc.numero}`) : (linha && linha.chaveSemCorrespondencia ? h('span.small.muted', ' a chave do documento não correspondeu a nenhum título; valeram os 3 fatores') : null));
  };

  /* ------------------------------ vocabulário ------------------------------ */
  X.vocabCard = function () {
    const org = session.org(); const u = session.user(); if (!org || !u || !['cedente', 'financiador', 'sacado'].includes(org.kind)) return null;
    const def = E.par.defs['ui.vocabulario'];
    const origem = () => E.par.origemRotulo(E.par.resolve('ui.vocabulario', { orgId: org.id }));
    const adm = u.perfil === 'admin';
    const info = h('div.small.muted', 'Valor atual: ' + origem());
    const seg = ui.segmented({ aria: 'Vocabulário da interface', value: E.par.get('ui.vocabulario', { orgId: org.id }), options: def.opcoes.map((o) => ({ value: o.value, label: o.value === 'bancario' ? 'Bancário' : 'Marketplace' })),
      onChange: (v) => {
        if (!adm) { ui.toast('Só administrador', { type: 'warn', text: 'Peça ao administrador da empresa para mudar o vocabulário.' }); seg.value = E.par.get('ui.vocabulario', { orgId: org.id }); return; }
        const r = E.par.definirNaPropriaOrg({ paramId: 'ui.vocabulario', valor: v, userId: u.id });
        if (!r.ok) { ui.toast('Não foi possível alterar', { type: 'error', text: r.erro }); seg.value = E.par.get('ui.vocabulario', { orgId: org.id }); return; }
        ui.toast('Vocabulário alterado', { type: 'success', text: v === 'bancario' ? 'Agora a tela fala duplicata, borderô e sacador.' : 'Agora a tela fala título, lote e cedente.' });
        info.textContent = 'Valor atual: ' + origem(); C.store.emit('session'); C.router.resolve();
      } });
    return ui.card({ title: 'Vocabulário da interface', subtitle: 'Só apresentação da sua empresa: o contrato e a trilha mantêm o termo canônico.' },
      h('div.sh-pref', h('div.sh-pref-t', h('strong', 'Como a tela chama o ' + 'título'), h('small', `Marketplace: ${C.t('titulo', { org: org.id })}, lote, cedente. Bancário: duplicata, borderô, sacador.`)), h('div.sh-pref-c', seg)),
      info, adm ? null : h('div.small.muted', 'Somente o administrador da empresa altera.'));
  };

  /* --------------------- textos de apoio das telas do cedente ------------- */
  /** Texto por papel: cedente ("Ainda com você"), financiador ("Ainda com o cedente") e os demais (terceira pessoa). `papel` é opcional: o padrão é o papel da sessão. */
  X.titularidadeTexto = function (op, papel) {
    papel = papel || C.store.session.role();
    const cfg = L.config(op); const c = L.credorAtual(op);
    const ced = (db.get('orgs', op.cedenteId) || {}).fantasia || 'o cedente';
    const regra = cfg.titularidade === 'assinatura' ? 'passa ao financiador quando as duas partes assinam a cessão' : 'passa ao financiador quando ele paga o cedente';
    if (c.orgId === op.cedenteId) return papel === 'cedente' ? 'Ainda com você: ' + regra : papel === 'financiador' ? `Ainda com ${ced}: ${regra.replace('quando ele paga o cedente', 'quando você paga o cedente')}` : `Ainda com ${ced}: ${regra}`;
    const fin = (db.get('orgs', c.orgId) || {}).fantasia || 'o financiador';
    const meu = papel === 'financiador' && c.orgId === op.financiadorId; // o financiador logado é o credor: "você"
    const regraTxt = L.regraTexto(c.regra, cfg.titularidade).toLowerCase();
    return `${meu ? 'Com você' : 'Com ' + (papel === 'financiador' ? fin : 'o financiador')} desde ${fmt.datetime(c.desde)} (${meu ? regraTxt.replace('quando ele pagou o cedente', 'quando você pagou o cedente') : regraTxt})`;
  };
  /** Passos 3 em diante de "O que acontece agora" (cessão), conforme modo, documento e titularidade do programa. */
  X.passosPagamento = function (op) {
    const cfg = L.config(op); const out = [h('div.small', '3. A Cedy só lê o extrato: ela não custodia nem movimenta o dinheiro.')];
    if (cfg.documento === 'boleto' && cfg.comportamento === 'A') out.push(h('div.small', `4. Você anexa o boleto de cada ${termoTit()} (cartão "Documentos de pagamento" acima). O sacado paga o boleto e a conciliação usa o nosso número.`));
    else if (cfg.comportamento === 'B') out.push(h('div.small', '4. O banco parceiro emite o boleto de cada ' + termoTit() + ' na conta de liquidação em seu nome (modo B, simulado). Você não anexa nada.'));
    else if (cfg.documento === 'pix') out.push(h('div.small', '4. O sacado paga por Pix, com chave e referência única por ' + termoTit() + '.'));
    else out.push(h('div.small', '4. O sacado paga na conta de liquidação, com a referência da NF.'));
    out.push(h('div.small', '5. ' + (cfg.titularidade === 'assinatura' ? 'O crédito já passou ao financiador na assinatura da cessão pelas duas partes.' : 'O crédito passa ao financiador quando ele paga você.') + ' Aviso ao sacado: ' + L.NOTIF_ROTULO[cfg.notificacao].toLowerCase() + '.'));
    if (cfg.declarado) out.push(X.avisoModoC());
    return out;
  };
  X.docPlano = function (p) {
    const ts = (p.tituloIds || []).map((id) => db.get('titulos', id)).filter(Boolean); if (!ts.length) return h('span.muted', '—');
    const cfg = L.config(ts[0]);
    if (cfg.documento !== 'boleto') return ui.badge(cfg.documento === 'pix' ? 'Pix' : 'Conta', 'neutral');
    const com = ts.filter((t) => { const d = L.documentoDoTitulo(t.id); return d && d.status === 'valido'; }).length;
    return com === ts.length ? ui.badge(cfg.comportamento === 'B' ? 'Banco parceiro' : 'Boleto anexado', 'green', { dot: true }) : com ? ui.badge(`${com} de ${ts.length} boletos`, 'amber', { dot: true }) : ui.badge('Sem boleto', 'amber', { dot: true });
  };
  X.comoSacadoPaga = function (op) {
    const cfg = L.config(op);
    const txt = cfg.documento === 'boleto' ? (cfg.comportamento === 'B' ? 'O sacado paga o boleto emitido pelo banco parceiro, um por ' + termoTit() + ' (simulado).' : 'O sacado paga o boleto que você anexou, um por ' + termoTit() + '. Sem boleto anexado, ele paga pela conta abaixo e a conciliação usa os 3 fatores.')
      : cfg.documento === 'pix' ? 'O sacado paga por Pix com a referência única de cada ' + termoTit() + '.' : 'O sacado paga direto na conta abaixo, com a referência da NF.';
    return h('div.stack.tight', cfg.declarado ? X.avisoModoC() : null, h('div.small', txt));
  };

  /* ------------------------------ slots de tela ---------------------------- */
  C.ext.add('titulo.cedente', (t) => X.cadeiaCard(t, 'cedente'));
  C.ext.add('titulo.sacado', (t) => X.cadeiaCard(t, 'sacado'));
  C.ext.add('operacao.cedente', (op) => X.cadeiaCard(op, 'cedente'));
  C.ext.add('operacao.cedente', (op) => X.docsCard(op));
  C.ext.add('operacao.financiador', (op) => X.cadeiaCard(op, 'financiador'));
  C.ext.add('oportunidade.financiador', (op) => X.cadeiaCard(op, 'financiador'));
  void sp;
})();
