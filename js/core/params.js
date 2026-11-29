/* =========================================================================
   Cedy, motor de parâmetros (D14, Princípio 6).
   Hierarquia: plataforma -> programa -> organização -> operação. O nível mais
   específico vence onde o parâmetro permite. Toda mudança tem vigência futura,
   vale para novas operações e é congelada na operação no aceite (snapshot).
   Parâmetros econômicos exigem dois Superadmins (aprovação em dois passos).

   API (Cedy.engine.par):
     def(id, spec)                 registra a definição (ver abaixo)
     get(id, ctx)                  valor efetivo
     resolve(id, ctx, opts)        { valor, nivel, alvoId, versao, vigenteDesde, congelado, def }
     propor({paramId, nivel, alvoId, valor, vigenteDesde, motivo, userId})
     congelar(opId)                chamado pelo aceite (E.aceitarLance)
     snapshotLegivel(opId)         { rótulo: valor } do que foi congelado
     historico(paramId, filtro)    versões gravadas (inclui agendadas)
   ctx: { op | opId, produtoId, cedenteId, financiadorId, sacadoId, orgId, ts }
   Definição: { id, rotulo, grupo, decisao, tipo, unidade, padrao | padrao(ctx),
     min, max, opcoes:[{value,label}], niveis:[...], orgKinds:[...], economico,
     congela, inferencia, descricao, cfgKey, item:[campos] (lista) | campos:[...] (objeto) }
   tipo: int, number, pct, brl, bool, enum, lista, objeto.
   Regra de ouro: telas e motor NUNCA leem valor fixo de regra de negócio; chamam get().
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const A = E.actors;
  const now = () => C.clock.now();
  const cfg = () => db.cfg();
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});

  /* Pontos de extensão de tela. C.ext.add('operacao.cedente', (op) => Node|null); as telas chamam C.ext.cards(slot, arg) e recebem os nós.
     Slots: titulo.cedente (t), titulo.sacado (t), operacao.cedente (op), operacao.financiador (op), oportunidade.financiador (op), lote.ops (lote), lote.cedente (lote).
     Ganchos de modal: C.ext.aceiteExtras(op, lance, met) e C.ext.publicacaoExtras({tits, prodId, st, org, face, pm}) devolvem um Node ou null. */
  C.ext = C.ext || {}; C.ext.slots = C.ext.slots || {};
  C.ext.add = (slot, fn) => { (C.ext.slots[slot] = C.ext.slots[slot] || []).push(fn); };
  C.ext.cards = (slot, arg) => (C.ext.slots[slot] || []).map((f) => { try { return f(arg); } catch (e) { console.error('slot ' + slot, e); return null; } }).filter(Boolean);
  const P = (E.par = {});
  const DEFS = (P.defs = {});
  P.NIVEIS = ['plataforma', 'programa', 'org', 'operacao'];
  P.NIVEL_ROTULO = { plataforma: 'Plataforma', programa: 'Programa', org: 'Organização', operacao: 'Operação' };

  P.def = (id, spec) => {
    DEFS[id] = Object.assign({ id, grupo: 'Geral', tipo: 'number', niveis: ['plataforma', 'programa'], economico: false, congela: false, inferencia: false, orgKinds: ['financiador', 'cedente', 'sacado'] }, spec);
    if (DEFS[id].niveis.indexOf('plataforma') < 0) DEFS[id].niveis.unshift('plataforma');
    return DEFS[id];
  };

  /* ------------------------------ resolução ------------------------------ */
  function normCtx(ctx) {
    ctx = ctx || {};
    const op = ctx.op || (ctx.opId ? db.get('operacoes', ctx.opId) : null);
    const c = { op, ts: ctx.ts || now(), produtoId: ctx.produtoId || (op && op.produto) || null, orgs: [] };
    const add = (id) => { const o = id && db.get('orgs', id); if (o && !c.orgs.some((x) => x.id === id)) c.orgs.push({ id, kind: o.kind }); };
    add(ctx.financiadorId || (op && op.financiadorId) || ctx.finId); add(ctx.cedenteId || (op && op.cedenteId)); add(ctx.sacadoId); add(ctx.orgId);
    c.cedenteId = (c.orgs.find((x) => x.kind === 'cedente') || {}).id || null;
    c.financiadorId = (c.orgs.find((x) => x.kind === 'financiador') || {}).id || null;
    c.sacadoId = (c.orgs.find((x) => x.kind === 'sacado') || {}).id || null;
    c.orgKind = ctx.orgId ? (db.get('orgs', ctx.orgId) || {}).kind || null : null;
    return c;
  }
  function vigente(paramId, nivel, alvoId, ts) {
    let best = null;
    db.all('parametros').forEach((r) => {
      if (r.paramId !== paramId || r.nivel !== nivel || (r.alvoId || null) !== (alvoId || null) || r.vigenteDesde > ts) return;
      if (!best || r.vigenteDesde > best.vigenteDesde || (r.vigenteDesde === best.vigenteDesde && r.criadoEm >= best.criadoEm)) best = r;
    });
    return best;
  }
  const getPath = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  function setCfgPath(path, valor) {
    const ks = path.split('.'); if (ks.length === 1) { db.setCfg({ [path]: valor }); return; }
    const top = JSON.parse(JSON.stringify(cfg()[ks[0]] || {})); let cur = top; for (let i = 1; i < ks.length - 1; i++) { cur[ks[i]] = cur[ks[i]] || {}; cur = cur[ks[i]]; }
    cur[ks[ks.length - 1]] = valor; db.setCfg({ [ks[0]]: top });
  }
  const dflt = (d, c) => (typeof d.padrao === 'function' ? d.padrao(c) : d.padrao);

  P.resolve = function (id, ctx, opts) {
    const d = DEFS[id]; if (!d) throw new Error('Parâmetro desconhecido: ' + id);
    opts = opts || {}; const c = normCtx(ctx); const ts = c.ts;
    if (d.congela && !opts.semCongelar && c.op && c.op.parametros && c.op.parametros[id]) {
      const f = c.op.parametros[id]; return { valor: f.valor, nivel: f.nivel, alvoId: f.alvoId || null, versao: f.versao || null, congelado: true, def: d };
    }
    const hit = (nivel, alvoId) => { const r = vigente(id, nivel, alvoId, ts); return r ? { valor: r.valor, nivel, alvoId: alvoId || null, versao: r.id, vigenteDesde: r.vigenteDesde, def: d } : null; };
    if (d.niveis.includes('operacao') && c.op) { const r = hit('operacao', c.op.id); if (r) return r; }
    if (d.niveis.includes('org')) for (const k of d.orgKinds) { const o = c.orgs.find((x) => x.kind === k); if (o) { const r = hit('org', o.id); if (r) return r; } }
    if (d.niveis.includes('programa') && c.produtoId) { const r = hit('programa', c.produtoId); if (r) return r; }
    const pl = d.cfgKey ? null : hit('plataforma', null); if (pl) return pl;
    if (d.cfgKey) { const v = getPath(cfg(), d.cfgKey); if (v !== undefined) return { valor: d.cfgScale ? v * d.cfgScale : v, nivel: 'plataforma', alvoId: null, versao: null, def: d }; }
    return { valor: dflt(d, c), nivel: 'plataforma', alvoId: null, versao: null, padrao: true, def: d };
  };
  P.get = (id, ctx) => P.resolve(id, ctx).valor;

  /* ------------------------------ validação ------------------------------ */
  P.validar = function (d, v) {
    const num = (x) => (typeof x === 'number' && !Number.isNaN(x) ? x : Number(x));
    if (['int', 'number', 'pct', 'brl'].includes(d.tipo)) {
      const x = num(v); if (v === '' || v === null || Number.isNaN(x)) return fail('Informe um número.');
      if (d.tipo === 'int' && !Number.isInteger(x)) return fail('Informe um número inteiro.');
      if (d.min !== undefined && x < d.min) return fail(`O mínimo é ${d.min}.`); if (d.max !== undefined && x > d.max) return fail(`O máximo é ${d.max}.`);
      return ok({ valor: x });
    }
    if (d.tipo === 'bool') return ok({ valor: !!v });
    if (d.tipo === 'enum') return (d.opcoes || []).some((o) => o.value === v) ? ok({ valor: v }) : fail('Escolha uma das opções.');
    if (d.tipo === 'lista') {
      if (!Array.isArray(v)) return fail('Lista inválida.');
      for (const row of v) for (const f of d.item || []) {
        const x = row[f.key];
        if (f.tipo === 'enum' && !(f.opcoes || []).some((o) => o.value === x)) return fail(`Valor inválido em "${f.label}".`);
        if (f.tipo === 'int' && !Number.isInteger(Number(x))) return fail(`"${f.label}" deve ser inteiro.`);
        if (f.tipo === 'number' && Number.isNaN(Number(x))) return fail(`"${f.label}" deve ser número.`);
      }
      if (d.validarLista) { const r = d.validarLista(v); if (r) return fail(r); }
      return ok({ valor: v.map((row) => { const o = Object.assign({}, row); (d.item || []).forEach((f) => { if (f.tipo === 'int' || f.tipo === 'number') o[f.key] = Number(o[f.key]); if (f.tipo === 'bool') o[f.key] = !!o[f.key]; }); return o; }) });
    }
    if (d.tipo === 'objeto') {
      if (!v || typeof v !== 'object') return fail('Valor inválido.');
      const out = {}; for (const f of d.campos || []) { const x = Number(v[f.key]); if (Number.isNaN(x)) return fail(`"${f.label}" deve ser número.`); if (f.min !== undefined && x < f.min) return fail(`"${f.label}": mínimo ${f.min}.`); if (f.max !== undefined && x > f.max) return fail(`"${f.label}": máximo ${f.max}.`); out[f.key] = x; }
      if (d.validarObjeto) { const r = d.validarObjeto(out); if (r) return fail(r); }
      return ok({ valor: out });
    }
    return ok({ valor: v });
  };

  /* ------------------------------ exibição ------------------------------- */
  P.fmtValor = function (d, v) {
    if (v === undefined || v === null) return '—';
    const un = d.unidade ? ' ' + d.unidade : '';
    if (d.tipo === 'bool') return v ? 'ligado' : 'desligado';
    if (d.tipo === 'enum') { const o = (d.opcoes || []).find((x) => x.value === v); return o ? o.label : String(v); }
    if (d.tipo === 'brl') return fmt.brl(v, { round: true });
    if (d.tipo === 'pct') return fmt.num(v, v % 1 ? 2 : 0) + ' %' + (d.unidade ? ' ' + d.unidade.replace(/^%\s*/, '') : '');
    if (d.tipo === 'lista') return fmt.plural((v || []).length, 'item', 'itens');
    if (d.tipo === 'objeto') return (d.campos || []).map((f) => `${f.label} ${v[f.key]}`).join(' · ');
    return fmt.num(v, Number.isInteger(v) ? 0 : 2) + un;
  };
  P.origemRotulo = function (r) {
    if (r.congelado) return 'congelado na operação';
    const alvo = r.alvoId ? (r.nivel === 'programa' ? ((db.get('produtos', r.alvoId) || {}).nome || r.alvoId) : r.nivel === 'org' ? ((db.get('orgs', r.alvoId) || {}).fantasia || r.alvoId) : r.alvoId) : '';
    return P.NIVEL_ROTULO[r.nivel] + (alvo ? ': ' + alvo : '') + (r.padrao ? ' (padrão)' : '');
  };

  /* ------------------------------ histórico ------------------------------ */
  P.historico = function (paramId, f) {
    f = f || {};
    return db.where('parametros', (r) => r.paramId === paramId && (!f.nivel || r.nivel === f.nivel) && (f.alvoId === undefined || (r.alvoId || null) === (f.alvoId || null))).sort((a, b) => b.vigenteDesde - a.vigenteDesde || b.criadoEm - a.criadoEm);
  };
  P.agendados = () => db.where('parametros', (r) => r.vigenteDesde > now()).sort((a, b) => a.vigenteDesde - b.vigenteDesde);

  /* ------------------------------ gravação ------------------------------- */
  /** Cria a versão do parâmetro (chamado pela aprovação ou pela aplicação direta). */
  P.aplicarRegistro = function (p) {
    const d = DEFS[p.paramId]; if (!d) return fail('Parâmetro desconhecido.');
    const v = P.validar(d, p.valor); if (!v.ok) return v;
    const rec = db.put('parametros', { id: 'PV-' + String(db.all('parametros').length + 1).padStart(4, '0'), paramId: p.paramId, nivel: p.nivel, alvoId: p.alvoId || null, valor: v.valor, vigenteDesde: p.vigenteDesde || now(), criadoEm: now(), criadoPor: p.por || null, motivo: p.motivo || null, aprovacaoId: p.aprovacaoId || null });
    const antes = p.antes === undefined ? null : p.antes;
    ledger.append({ actor: db.get('users', p.por) ? A.user(p.por) : A.sistema('Parâmetros'), acao: 'parametro.versao_criada', entidade: { kind: 'parametro', id: p.paramId }, classe: d.economico ? 'R3' : 'R2',
      resumo: `${d.rotulo}: ${P.fmtValor(d, v.valor)} em ${P.NIVEL_ROTULO[p.nivel]}${p.alvoId ? ' (' + p.alvoId + ')' : ''}, vigente desde ${fmt.datetime(rec.vigenteDesde)}${p.motivo ? ' · ' + p.motivo : ''}`,
      snapshot: { antes, depois: v.valor, nivel: p.nivel, alvoId: p.alvoId || null, vigenteDesde: rec.vigenteDesde } });
    if (p.nivel === 'operacao') {
      const op = db.get('operacoes', p.alvoId);
      if (op && op.parametros && op.parametros[p.paramId]) { const pr = Object.assign({}, op.parametros); pr[p.paramId] = { valor: v.valor, nivel: 'operacao', alvoId: op.id, versao: rec.id, sobrescritoEm: now() }; db.patch('operacoes', op.id, { parametros: pr }); }
    }
    P.tick();
    if (d.economico && p.nivel !== 'operacao' && rec.vigenteDesde > now()) {
      ['cedente', 'financiador'].forEach((role) => notify.send({ to: { role }, tipo: 'info', classe: 'informativa', titulo: `Mudança de parâmetro com vigência em ${fmt.date(rec.vigenteDesde)}`, corpo: `${d.rotulo}: ${P.fmtValor(d, v.valor)}. Vale só para novas operações; as já aceitas mantêm o valor do aceite.`, link: '/' + role + '/contratos' }));
    }
    return ok({ registro: rec });
  };
  /** Aplica no cfg as versões de plataforma que entraram em vigor (parâmetros legados lidos de config). */
  P.tick = function () {
    db.all('parametros').forEach((r) => {
      const d = DEFS[r.paramId]; if (!d || !d.cfgKey || r.nivel !== 'plataforma' || r.aplicadoEm || r.vigenteDesde > now()) return;
      const maisNova = P.historico(r.paramId, { nivel: 'plataforma', alvoId: null }).find((x) => x.vigenteDesde <= now());
      db.patch('parametros', r.id, { aplicadoEm: now() });
      if (maisNova && maisNova.id === r.id) setCfgPath(d.cfgKey, d.cfgScale ? r.valor / d.cfgScale : r.valor);
    });
  };

  P.snapshotTexto = function (opId) { return Object.entries(P.snapshotLegivel(opId)).map(([k, v]) => k + ': ' + v).join('; '); };
  /**
   * Parâmetros marcados `autoservico` (apresentação e política própria do financiador) podem ser definidos pelo administrador da própria
   * organização, no nível `org`, com vigência imediata e registro na trilha (R1). Os demais passam por propor().
   */
  P.definirNaPropriaOrg = function ({ paramId, valor, userId }) {
    const d = DEFS[paramId]; if (!d || !d.autoservico) return fail('Este parâmetro não é de autosserviço.');
    const u = db.get('users', userId); if (!u) return fail('Usuário inválido.');
    const org = db.get('orgs', u.orgId); if (!org || !d.orgKinds.includes(org.kind)) return fail('Este parâmetro não se aplica à sua empresa.');
    if (u.perfil !== 'admin') return fail('Só o administrador da empresa altera esta escolha.', 'SEM_PERMISSAO');
    const s = C.store.session.get(); if (s && s.impersonando) return fail('Modo "ver como": somente leitura.', 'SOMENTE_LEITURA');
    const v = P.validar(d, valor); if (!v.ok) return v;
    const antes = P.get(paramId, { orgId: org.id });
    const rec = db.put('parametros', { id: 'PV-' + String(db.all('parametros').length + 1).padStart(4, '0'), paramId, nivel: 'org', alvoId: org.id, valor: v.valor, vigenteDesde: now(), criadoEm: now(), criadoPor: userId, motivo: 'Escolha da própria empresa', aprovacaoId: null });
    ledger.append({ actor: A.user(userId), acao: 'parametro.autoservico', entidade: { kind: 'org', id: org.id }, classe: 'R1', resumo: `${org.fantasia || org.nome} definiu "${d.rotulo}": ${P.fmtValor(d, v.valor)}`, snapshot: { antes, depois: v.valor } });
    return ok({ registro: rec });
  };
  /**
   * Propõe a mudança. Não econômico + Superadmin: aplica direto (R2/R3 na trilha). Econômico ou outro perfil: abre aprovação em dois passos
   * (econômico: dois Superadmins distintos; se quem pede é Superadmin, o pedido conta como a primeira assinatura).
   */
  P.propor = function ({ paramId, nivel, alvoId, valor, vigenteDesde, motivo, userId }) {
    const d = DEFS[paramId]; if (!d) return fail('Parâmetro desconhecido.');
    if (!d.niveis.includes(nivel)) return fail(`Este parâmetro não admite valor no nível ${P.NIVEL_ROTULO[nivel] || nivel}.`, 'NIVEL');
    if (!motivo || String(motivo).trim().length < 10) return fail('Explique o motivo (mínimo de 10 caracteres).');
    const v = P.validar(d, valor); if (!v.ok) return v;
    const u = db.get('users', userId); const sup = u && u.perfil === 'superadmin';
    if (nivel === 'programa' && !db.get('produtos', alvoId)) return fail('Programa não encontrado.');
    if (nivel === 'org') { const o = db.get('orgs', alvoId); if (!o || !d.orgKinds.includes(o.kind)) return fail('Organização inválida para este parâmetro.'); }
    if (nivel === 'operacao') {
      const op = db.get('operacoes', alvoId); if (!op) return fail('Operação não encontrada.');
      if (!u || u.orgId !== 'org-cedy') return fail('Sobrescrita por operação é só da Mesa Cedy.', 'SEM_PERMISSAO');
      if (['liquidada', 'recomprada', 'cancelada', 'expirada'].includes(op.status)) return fail('A operação já foi encerrada.');
    }
    if (nivel === 'plataforma' || nivel === 'programa' || nivel === 'org') { if (!u || u.orgId !== 'org-cedy') return fail('Só a equipe da Cedy altera parâmetros de plataforma, programa e organização.', 'SEM_PERMISSAO'); }
    const quando = nivel === 'operacao' ? now() : Math.max(vigenteDesde || 0, cal.nextUtil(now(), 0, 0));
    const antes = P.get(paramId, nivel === 'operacao' ? { opId: alvoId } : nivel === 'programa' ? { produtoId: alvoId } : nivel === 'org' ? { orgId: alvoId } : {});
    const payload = { paramId, nivel, alvoId: alvoId || null, valor: v.valor, vigenteDesde: quando, motivo, por: userId, antes };
    const rotuloAlvo = nivel === 'plataforma' ? 'plataforma' : nivel === 'programa' ? (db.get('produtos', alvoId) || {}).nome : nivel === 'org' ? ((db.get('orgs', alvoId) || {}).fantasia || alvoId) : alvoId;
    if (!d.economico && sup) { const r = P.aplicarRegistro(payload); return r.ok ? ok({ aplicado: true, registro: r.registro }) : r; }
    const tipo = d.economico ? 'parametro_economico' : 'parametro';
    const r = E.solicitarAprovacao({ tipo, titulo: `${d.rotulo} (${rotuloAlvo})`, resumo: `${P.fmtValor(d, antes)} para ${P.fmtValor(d, v.valor)} em ${P.NIVEL_ROTULO[nivel]}${nivel === 'plataforma' ? '' : ': ' + rotuloAlvo}. Vigência a partir de ${fmt.datetime(quando)}; vale para novas operações.`,
      payload, antes: { [d.rotulo]: P.fmtValor(d, antes) }, depois: { [d.rotulo]: P.fmtValor(d, v.valor) }, userId, motivo });
    if (!r.ok) return r;
    if (d.economico && sup) db.patch('aprovacoes', r.aprovacao.id, { assinaturas: [{ userId, ts: now(), motivo, solicitante: true }] });
    return ok({ aprovacao: r.aprovacao });
  };

  /* ------------------------------ congelamento --------------------------- */
  P.congelar = function (opId) {
    const op = db.get('operacoes', opId); if (!op) return {};
    const snap = {};
    Object.values(DEFS).filter((d) => d.congela).forEach((d) => { const r = P.resolve(d.id, { op }, { semCongelar: true }); snap[d.id] = { valor: r.valor, nivel: r.nivel, alvoId: r.alvoId || null, versao: r.versao || null }; });
    db.patch('operacoes', opId, { parametros: snap });
    return snap;
  };
  P.snapshotLegivel = function (opId) {
    const op = db.get('operacoes', opId); const s = (op && op.parametros) || {}; const out = {};
    Object.keys(s).forEach((id) => { const d = DEFS[id]; if (d) out[d.rotulo] = P.fmtValor(d, s[id].valor) + ' (' + P.NIVEL_ROTULO[s[id].nivel].toLowerCase() + ')'; });
    return out;
  };

  /* ---------------------- aprovações: tipos e aplicadores ----------------- */
  E.APROVACAO_TIPOS.parametro = { label: 'Parâmetro (hierarquia)', classe: 'R2' };
  E.APROVACAO_TIPOS.parametro_economico = { label: 'Parâmetro econômico (hierarquia)', classe: 'R3', exigeMotivo: true, dupla: true };
  E.aplicadoresAprovacao.parametro = (p, ctx) => P.aplicarRegistro(Object.assign({}, p, { aprovacaoId: ctx && ctx.aprovacao ? ctx.aprovacao.id : null }));
  E.aplicadoresAprovacao.parametro_economico = E.aplicadoresAprovacao.parametro;

  const tick0 = E.tick;
  E.tick = function () { tick0(); P.tick(); };

  /* =====================================================================
     Registro dos parâmetros (D11 a D14). Valores `inferencia` seguem [INFERÊNCIA]
     até parecer ou minuta (P13, P40).
     ===================================================================== */
  const SIM_NAO = [{ value: true, label: 'Ligado' }, { value: false, label: 'Desligado' }];
  const silencioso = (c) => { const p = c.produtoId && db.get('produtos', c.produtoId); return !p || p.silencioso !== false; };

  /* ----- D13 pós-vencimento ----- */
  P.def('regresso.prazoRecompraDiasUteis', { rotulo: 'Prazo de recompra do cedente', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'dias úteis', padrao: 5, min: 1, max: 30, niveis: ['plataforma', 'programa', 'org', 'operacao'], orgKinds: ['financiador', 'cedente'], congela: true, inferencia: true,
    descricao: 'Dias úteis que o cedente tem, depois de notificado, para recomprar o título. Vale para novas operações e fica congelado no aceite. Conferir na minuta (P40).' });
  P.def('regresso.multaPct', { rotulo: 'Multa da recompra', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'pct', unidade: 'sobre o saldo', padrao: 2, min: 0, max: 20, niveis: ['plataforma', 'programa', 'org', 'operacao'], orgKinds: ['financiador', 'cedente'], economico: true, congela: true, inferencia: true, descricao: 'Percentual cobrado uma vez sobre o saldo em aberto na recompra.' });
  P.def('regresso.moraPctAm', { rotulo: 'Mora da recompra', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'pct', unidade: 'a.m., pro rata', padrao: 1, min: 0, max: 10, niveis: ['plataforma', 'programa', 'org', 'operacao'], orgKinds: ['financiador', 'cedente'], economico: true, congela: true, inferencia: true, descricao: 'Juros de mora proporcionais aos dias de atraso.' });
  P.def('regresso.moraBase', { rotulo: 'Início da contagem da mora', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'enum', padrao: 'vencimento', opcoes: [{ value: 'vencimento', label: 'Desde o dia seguinte ao vencimento (D+1)' }, { value: 'fimCarencia', label: 'Só depois da carência' }], niveis: ['plataforma', 'programa'], economico: true, congela: true, descricao: 'Padrão: os juros correm desde D+1.' });
  P.def('regresso.carenciaDias', { rotulo: 'Carência antes do regresso', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'dias', padrao: 0, min: 0, max: 90, niveis: ['plataforma', 'programa', 'org', 'operacao'], orgKinds: ['financiador', 'cedente'], congela: true, inferencia: true, descricao: 'Dias depois do vencimento em que o financiador ainda não pode acionar o regresso. Padrão 0: pode acionar a partir de D+1.' });
  P.def('regresso.quemPagaEncargos', { rotulo: 'Quem paga os encargos do atraso', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'enum', padrao: 'cedente', opcoes: [{ value: 'cedente', label: 'Só o cedente' }, { value: 'sacado', label: 'Só o sacado (convênio)' }, { value: 'dividido', label: 'Dividido entre cedente e sacado' }], niveis: ['plataforma', 'programa', 'org', 'operacao'], orgKinds: ['sacado'], economico: true, congela: true, descricao: 'Encargo ao sacado só com convênio; a Cedy não é parte, então o padrão é só o cedente.' });
  P.def('regresso.encargoSacadoPctDoCedente', { rotulo: 'Parcela do sacado quando dividido', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'pct', unidade: 'dos encargos', padrao: 50, min: 0, max: 100, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['sacado'], economico: true, congela: true, descricao: 'Usado só quando "quem paga" é dividido.' });
  P.def('posvenc.restricaoCedente.modo', { rotulo: 'Restrição ao cedente com operação vencida', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'enum', padrao: 'avisa', opcoes: [{ value: 'bloqueia', label: 'Bloqueia (só opera com o financiador credor)' }, { value: 'avisa', label: 'Só avisa' }, { value: 'desligado', label: 'Desligado' }], niveis: ['plataforma', 'programa', 'org'], orgKinds: ['cedente'], inferencia: true, descricao: 'Efeito sobre o cedente enquanto houver operação vencida e não regularizada. Bloqueio depende de cláusula contratual (P48).' });
  P.def('posvenc.restricaoCedente.gatilhoDias', { rotulo: 'Gatilho da restrição: dias em atraso', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'dias', padrao: 1, min: 1, max: 90, niveis: ['plataforma', 'programa'] });
  P.def('posvenc.restricaoCedente.valorMinimo', { rotulo: 'Gatilho da restrição: valor mínimo vencido', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'brl', padrao: 0, min: 0, niveis: ['plataforma', 'programa'], descricao: 'Abaixo deste saldo vencido a restrição não é acionada. 0 = qualquer valor.' });
  P.def('posvenc.regua.marcos', { rotulo: 'Régua de cobrança (marcos)', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'lista', niveis: ['plataforma', 'programa', 'org'], orgKinds: ['financiador'], inferencia: true,
    item: [{ key: 'dia', label: 'Dia (vs. vencimento)', tipo: 'int' }, { key: 'acao', label: 'Ação', tipo: 'enum', opcoes: [{ value: 'lembrete', label: 'Lembrete ao sacado' }, { value: 'aviso_cedente', label: 'Aviso ao cedente' }, { value: 'reforco', label: 'Lembrete reforçado (Mesa)' }, { value: 'contato', label: 'Contato amigável registrado' }, { value: 'alerta_financiador', label: 'Alerta ao financiador' }] }, { key: 'responsavel', label: 'Responsável', tipo: 'enum', opcoes: [{ value: 'agente', label: 'Agente (R1)' }, { value: 'mesa', label: 'Mesa' }, { value: 'financiador', label: 'Financiador' }] }],
    padrao: [{ dia: -3, acao: 'lembrete', responsavel: 'agente' }, { dia: -1, acao: 'lembrete', responsavel: 'agente' }, { dia: 0, acao: 'lembrete', responsavel: 'agente' }, { dia: 1, acao: 'lembrete', responsavel: 'agente' }, { dia: 1, acao: 'aviso_cedente', responsavel: 'agente' }, { dia: 5, acao: 'reforco', responsavel: 'mesa' }, { dia: 30, acao: 'alerta_financiador', responsavel: 'agente' }],
    descricao: 'Marcos da régua em dias contados do vencimento (negativo = antes). Lembretes simples são autônomos (R1); o reforço depende da Mesa.' });
  P.def('posvenc.apoio.contatoSacado', { rotulo: 'Apoio à cobrança: contato com o sacado', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'enum', opcoes: [{ value: 'soCedente', label: 'Só o cedente' }, { value: 'cedenteESacado', label: 'Cedente e sacado' }, { value: 'sacadoReforcado', label: 'Sacado com confirmação reforçada' }], niveis: ['plataforma', 'programa', 'org'], orgKinds: ['financiador'], inferencia: true,
    padrao: (c) => (silencioso(c) ? 'soCedente' : 'cedenteESacado'), descricao: 'Em programa silencioso o padrão é só o cedente: contatar o sacado quebra o silêncio. O financiador pode sobrescrever caso a caso.' });
  P.def('posvenc.apoio.acoesPermitidas', { rotulo: 'Apoio à cobrança: ações permitidas', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'lista', niveis: ['plataforma', 'org'], orgKinds: ['financiador'], inferencia: true,
    item: [{ key: 'acao', label: 'Ação', tipo: 'enum', opcoes: [{ value: 'lembrete', label: 'Lembrete' }, { value: 'contato', label: 'Contato amigável registrado' }, { value: 'acordo', label: 'Propor acordo ou prorrogação' }] }],
    padrao: [{ acao: 'lembrete' }, { acao: 'contato' }], descricao: 'Protesto, negativação e medida judicial ficam fora da plataforma.' });
  P.def('posvenc.apoio.slaHoras', { rotulo: 'Apoio à cobrança: prazo de atendimento da Mesa', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'horas úteis', padrao: 4, min: 1, max: 48, niveis: ['plataforma'], descricao: 'Prazo para a Mesa atender um pedido de apoio à cobrança (janela de dias úteis, 8h às 18h).' });
  P.def('posvenc.simulador.diasCenarios', { rotulo: 'Simulador "Se o sacado atrasar": dias de atraso', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'lista', niveis: ['plataforma'], item: [{ key: 'dias', label: 'Dias de atraso', tipo: 'int' }],
    padrao: [{ dias: 10 }, { dias: 30 }, { dias: 40 }], validarLista: (l) => (l.length < 1 || l.length > 5 ? 'Informe de 1 a 5 cenários.' : l.some((x) => Number(x.dias) < 1 || Number(x.dias) > 365) ? 'Cada cenário vale de 1 a 365 dias.' : null),
    descricao: 'Cenários mostrados ao cedente antes do aceite e da publicação: quanto pagaria de multa e mora se o sacado atrasasse esses dias.' });
  P.def('posvenc.restricaoCedente.excecaoMaxDias', { rotulo: 'Restrição ao cedente: prazo máximo da exceção da Mesa', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'dias', padrao: 15, min: 1, max: 90, niveis: ['plataforma'], descricao: 'A Mesa pode liberar uma exceção temporária da restrição, com motivo, até este limite.' });
  P.def('auditoria.regressoSemAcaoDiasUteis', { rotulo: 'Auditoria: dias úteis de operação vencida sem regresso nem acordo', grupo: 'Pós-vencimento', decisao: 'D13', tipo: 'int', unidade: 'dias úteis', padrao: 5, min: 1, max: 30, niveis: ['plataforma'], descricao: 'Limite da regra de qualidade de dados "Operações vencidas sem regresso": depois disto a operação vencida, com regresso disponível e sem acordo vigente, entra na lista de atenção do Superadmin.' });

  /* ----- RP: repactuação (acordo de pagamento do cedente com o financiador, sobre operação vencida) ----- */
  const RP = { grupo: 'Repactuação', decisao: 'RP', niveis: ['plataforma', 'programa', 'org'], orgKinds: ['financiador'] };
  P.def('repactuacao.habilitada', Object.assign({}, RP, { rotulo: 'Repactuação: permitida', tipo: 'bool', padrao: true, descricao: 'Desligada, o financiador não propõe nem o cedente solicita acordo sobre operação vencida.' }));
  P.def('repactuacao.parcelasMax', Object.assign({}, RP, { rotulo: 'Repactuação: máximo de parcelas', tipo: 'int', unidade: 'parcelas', padrao: 6, min: 1, max: 24, inferencia: true, descricao: '1 parcela é a prorrogação; de 2 em diante é parcelamento da recompra.' }));
  P.def('repactuacao.prazoTotalDiasMax', Object.assign({}, RP, { rotulo: 'Repactuação: prazo total máximo', tipo: 'int', unidade: 'dias corridos', padrao: 180, min: 15, max: 720, inferencia: true, descricao: 'Do acordo até a última parcela.' }));
  P.def('repactuacao.primeiraParcelaDiasMax', Object.assign({}, RP, { rotulo: 'Repactuação: prazo máximo da primeira parcela', tipo: 'int', unidade: 'dias corridos', padrao: 30, min: 1, max: 180, inferencia: true }));
  P.def('repactuacao.jurosPctAm', Object.assign({}, RP, { rotulo: 'Repactuação: juros do parcelamento', tipo: 'pct', unidade: 'a.m., sobre o saldo devedor', padrao: 1, min: 0, max: 10, economico: true, inferencia: true, descricao: 'Juros simples sobre o saldo devedor do acordo, pro rata dos dias. Valor do piloto, a validar com a minuta (P40).' }));
  P.def('repactuacao.descontoMaxPctEncargos', Object.assign({}, RP, { rotulo: 'Repactuação: desconto máximo sobre multa e mora', tipo: 'pct', unidade: 'dos encargos', padrao: 100, min: 0, max: 100, economico: true, inferencia: true, descricao: 'Só os encargos do atraso podem ser abatidos; o principal nunca. O financiador escolhe o desconto dentro deste teto.' }));
  P.def('repactuacao.validadePropostaDiasUteis', Object.assign({}, RP, { rotulo: 'Repactuação: validade da proposta', tipo: 'int', unidade: 'dias úteis', padrao: 3, min: 1, max: 15, descricao: 'Depois deste prazo sem aceite do cedente, a proposta expira.' }));
  P.def('repactuacao.toleranciaQuebraDiasUteis', Object.assign({}, RP, { rotulo: 'Repactuação: tolerância antes de quebrar o acordo', tipo: 'int', unidade: 'dias úteis', padrao: 2, min: 0, max: 15, inferencia: true, descricao: 'Parcela não paga depois deste prazo quebra o acordo: o regresso volta e a recompra do saldo restante passa a ser devida, com o prazo normal de recompra.' }));
  P.def('repactuacao.maxPorOperacao', Object.assign({}, RP, { rotulo: 'Repactuação: acordos por operação', tipo: 'int', padrao: 1, min: 1, max: 3, descricao: 'Quantas vezes a mesma operação pode ser repactuada. Acordo quebrado conta.' }));
  P.def('repactuacao.liberaRestricao', Object.assign({}, RP, { rotulo: 'Repactuação: libera a restrição ao cedente enquanto vigente', tipo: 'bool', padrao: true, descricao: 'Com acordo vigente a operação não conta para a restrição por atraso. Se o acordo quebrar, a restrição volta.' }));

  /* ----- D11 liquidação, titularidade, notificação ----- */
  P.def('liquidacao.modo', { rotulo: 'Modo de liquidação', grupo: 'Liquidação e título', decisao: 'D11', tipo: 'enum', padrao: 'A', congela: true, inferencia: true, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['cedente', 'sacado'],
    opcoes: [{ value: 'A', label: 'A: o cedente emite o boleto; a Cedy concilia' }, { value: 'B', label: 'B: conta escrow em nome do cedente, boleto do banco parceiro' }, { value: 'C', label: 'C: duplicata escritural (declarado, sem fluxo)' }], descricao: 'Define quem emite o documento de pagamento e como o dinheiro chega. O modo B depende de procuração ou anuência (P20, P41).' });
  P.def('liquidacao.documentoPagamento', { rotulo: 'Documento de pagamento', grupo: 'Liquidação e título', decisao: 'D11', tipo: 'enum', padrao: 'boleto', congela: true, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['cedente', 'sacado'],
    opcoes: [{ value: 'boleto', label: 'Boleto anexado pelo cedente' }, { value: 'pix', label: 'Pix com chave e referência' }, { value: 'conta', label: 'Dados da conta de liquidação' }], descricao: 'Boleto: a conciliação usa o nosso número; Pix e conta usam a referência da NF e os 3 fatores.' });
  P.def('titularidade.momento', { rotulo: 'Momento em que o crédito passa ao financiador', grupo: 'Liquidação e título', decisao: 'D11', tipo: 'enum', padrao: 'pagamento', congela: true, inferencia: true, niveis: ['plataforma', 'programa'], opcoes: [{ value: 'pagamento', label: 'No pagamento do financiador' }, { value: 'assinatura', label: 'Na assinatura da cessão pelas duas partes' }], descricao: 'Padrão: no pagamento. Na assinatura cria uma janela com credor que ainda não pagou.' });
  P.def('sacado.notificacao.modo', { rotulo: 'Notificação do sacado sobre a cessão', grupo: 'Liquidação e título', decisao: 'D11', tipo: 'enum', congela: true, inferencia: true, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['sacado'],
    opcoes: [{ value: 'silencioso', label: 'Silencioso: ninguém avisa' }, { value: 'cedy', label: 'A Cedy notifica' }, { value: 'financiador', label: 'O financiador notifica' }, { value: 'confirmacao', label: 'Notificação com confirmação de recebimento' }],
    padrao: (c) => { const p = c.produtoId && db.get('produtos', c.produtoId); return p && p.id === 'confia' ? 'confirmacao' : silencioso(c) ? 'silencioso' : 'cedy'; }, descricao: 'Programa silencioso não avisa o sacado. Efeito jurídico da notificação depende de parecer (P42).' });
  P.def('ui.vocabulario', { rotulo: 'Vocabulário da interface', grupo: 'Liquidação e título', decisao: 'D11', tipo: 'enum', niveis: ['plataforma', 'org'], orgKinds: ['financiador', 'cedente', 'sacado'], autoservico: true, opcoes: [{ value: 'marketplace', label: 'Marketplace (título, lote, cedente)' }, { value: 'bancario', label: 'Bancário (duplicata, borderô, sacador)' }],
    padrao: (c) => (c.orgKind === 'financiador' ? 'bancario' : 'marketplace'), descricao: 'Só apresentação: o termo canônico segue único no contrato e na trilha (R45). A própria empresa pode escolher (administrador).' });

  /* ----- D12 checagem, rating, Mesa ----- */
  P.def('sacado.confirmacao.modo', { rotulo: 'Confirmação do sacado sobre o título', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', congela: true, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['sacado'],
    opcoes: [{ value: 'silencioso', label: 'Silencioso (sem confirmação)' }, { value: 'portal', label: 'Confirmação no portal' }, { value: 'ligacao', label: 'Ligação gravada' }], padrao: (c) => (c.produtoId === 'confia' ? 'portal' : 'silencioso'), descricao: 'Ligação gravada depende de base legal (P51).' });
  P.def('sacado.confirmacao.acimaDe', { rotulo: 'Exigir confirmação acima de', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'brl', padrao: 0, min: 0, niveis: ['plataforma', 'programa', 'org'], orgKinds: ['sacado'], descricao: 'Em modo silencioso, títulos acima deste valor passam a exigir confirmação no portal. 0 = não usar a faixa.' });
  P.def('checagem.pipeline', { rotulo: 'Pipeline de checagem do título', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'lista', niveis: ['plataforma', 'programa'],
    item: [{ key: 'id', label: 'Etapa', tipo: 'texto', somenteLeitura: true }, { key: 'severidade', label: 'Severidade', tipo: 'enum', opcoes: [{ value: 'bloqueia', label: 'Bloqueia' }, { value: 'avisa', label: 'Avisa' }, { value: 'registra', label: 'Só registra' }] }, { key: 'ativo', label: 'Ativa', tipo: 'bool' }],
    padrao: [{ id: 'regras', severidade: 'bloqueia', ativo: true }, { id: 'sefaz', severidade: 'avisa', ativo: true }, { id: 'registradora', severidade: 'registra', ativo: true }, { id: 'scr', severidade: 'avisa', ativo: true }, { id: 'restritivos', severidade: 'avisa', ativo: true }, { id: 'boleto', severidade: 'avisa', ativo: true }, { id: 'agente', severidade: 'avisa', ativo: true }, { id: 'confirmacao_sacado', severidade: 'avisa', ativo: true }, { id: 'mesa', severidade: 'bloqueia', ativo: true }, { id: 'politica', severidade: 'bloqueia', ativo: true }],
    descricao: 'Etapas do catálogo da checagem (D12): responsável e tipo vêm do catálogo; aqui se liga, desliga e define a severidade por programa.' });
  P.def('rating.provedorPadrao', { rotulo: 'Provedor de rating exibido ao cedente', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', padrao: 'cedy', niveis: ['plataforma', 'programa'], opcoes: [{ value: 'cedy', label: 'Cedy (determinístico)' }, { value: 'financiador', label: 'Do financiador' }, { value: 'externo', label: 'Externo (declarado)' }], descricao: 'Nota padrão da plataforma, informativa, não é garantia.' });
  P.def('rating.provedorFinanciador', { rotulo: 'Provedor de rating da política do financiador', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', padrao: 'cedy', niveis: ['plataforma', 'org'], orgKinds: ['financiador'], autoservico: true, opcoes: [{ value: 'cedy', label: 'Cedy (determinístico)' }, { value: 'financiador', label: 'Do próprio financiador' }, { value: 'externo', label: 'Externo (declarado)' }], descricao: 'Escolha do próprio financiador (administrador): vale para os lances novos.' });
  P.def('rating.consolidacao', { rotulo: 'Regra de consolidação de notas', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', padrao: 'preferido', niveis: ['plataforma', 'org'], orgKinds: ['financiador'], autoservico: true, opcoes: [{ value: 'preferido', label: 'Provedor preferido, com reserva em outro' }, { value: 'pior', label: 'A pior nota' }, { value: 'media', label: 'Média ponderada' }], descricao: 'Escolha do próprio financiador (administrador).' });
  P.def('rating.validadeDias', { rotulo: 'Validade da nota de rating', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'int', unidade: 'dias', padrao: 90, min: 7, max: 365, niveis: ['plataforma'] });
  P.def('rating.exibirAoSacado', { rotulo: 'O que o sacado vê do próprio rating', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', padrao: 'nada', niveis: ['plataforma', 'org'], orgKinds: ['sacado'], opcoes: [{ value: 'nada', label: 'Nada' }, { value: 'faixa', label: 'Só a faixa (adequado, atenção)' }, { value: 'nota', label: 'Nota, fatores e data' }] });
  P.def('rating.cedy.pesos', { rotulo: 'Pesos do rating Cedy', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'objeto', niveis: ['plataforma'], economico: true, inferencia: true,
    campos: [{ key: 'pontualidade', label: 'Pontualidade', min: 0, max: 100 }, { key: 'restricoes', label: 'Restrições', min: 0, max: 100 }, { key: 'porte', label: 'Porte', min: 0, max: 100 }, { key: 'setor', label: 'Setor', min: 0, max: 100 }, { key: 'concentracao', label: 'Histórico na plataforma', min: 0, max: 100 }],
    padrao: { pontualidade: 40, restricoes: 25, porte: 15, setor: 10, concentracao: 10 }, validarObjeto: (o) => (Math.round(Object.values(o).reduce((a, b) => a + b, 0)) === 100 ? null : 'Os pesos devem somar 100.'),
    descricao: 'Política versionada, classe R3: dois Superadmins, vigência futura, nunca retroativa. Cada nota guarda a versão com que foi calculada.' });
  P.def('rating.cedy.faixas', { rotulo: 'Faixas do rating Cedy (nota mínima)', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'objeto', niveis: ['plataforma'], economico: true, inferencia: true,
    campos: [{ key: 'A', label: 'A a partir de', min: 0, max: 100 }, { key: 'B', label: 'B a partir de', min: 0, max: 100 }, { key: 'C', label: 'C a partir de', min: 0, max: 100 }], padrao: { A: 75, B: 60, C: 45 },
    validarObjeto: (o) => (o.A > o.B && o.B > o.C ? null : 'As faixas devem decrescer: A > B > C.') });
  P.def('mesa.autonomia.faixas', { rotulo: 'Autonomia da Mesa por faixa de risco', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'lista', niveis: ['plataforma', 'programa'], economico: true, inferencia: true,
    item: [{ key: 'id', label: 'Faixa', tipo: 'texto', somenteLeitura: true }, { key: 'modo', label: 'Quem decide', tipo: 'enum', opcoes: [{ value: 'pessoa', label: 'Pessoa decide sempre' }, { value: 'sombra', label: 'Sombra (pessoa decide, motor compara)' }, { value: 'assistido', label: 'Assistido (motor propõe, pessoa confirma)' }, { value: 'autonomo', label: 'Autônomo com amostragem humana' }] }],
    padrao: [{ id: 'valor_alto', modo: 'pessoa' }, { id: 'primeira_operacao', modo: 'pessoa' }, { id: 'sacado_novo', modo: 'pessoa' }, { id: 'com_avisos', modo: 'pessoa' }, { id: 'rotina', modo: 'pessoa' }],
    descricao: 'Padrão do piloto: pessoa decide sempre. Ligar autonomia exige dois Superadmins (D3, D5).' });
  P.def('mesa.autonomia.limiares', { rotulo: 'Limiares das faixas de risco', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'objeto', niveis: ['plataforma', 'programa'], economico: true, inferencia: true,
    campos: [{ key: 'valorAlto', label: 'Valor alto a partir de (R$)', min: 0 }, { key: 'amostragemPct', label: 'Amostragem humana no autônomo (%)', min: 0, max: 100 }], padrao: { valorAlto: 500000, amostragemPct: 20 } });
  P.def('mesa.visibilidade', { rotulo: 'Visibilidade da Mesa ao cliente', grupo: 'Checagem e risco', decisao: 'D12', tipo: 'enum', padrao: 'tipo', niveis: ['plataforma', 'org'], orgKinds: ['cedente', 'financiador'], opcoes: [{ value: 'mesa', label: 'Só "Mesa Cedy"' }, { value: 'tipo', label: 'Tipo de decisor, SLA, horário e motivo (nome só a quem enviou)' }, { value: 'nome', label: 'Nome e função do analista' }], descricao: 'Bancos e FIDCs podem exigir responsável nominal para auditoria.' });

  /* ----- D14 contratos e aceite ----- */
  P.def('contrato.reaceiteAoMudarVersao', { rotulo: 'Exigir novo aceite quando a versão muda', grupo: 'Contratos e aceite', decisao: 'D14', tipo: 'bool', padrao: true, niveis: ['plataforma'], descricao: 'Aceite único por versão; ao publicar versão nova o usuário aceita de novo antes de operar.' });

  /* ----- D15 ciclo de vida da cessão (prazo de assinatura, lembrete, desistência) ----- */
  P.def('cessao.assinaturaPrazoDiasUteis', { rotulo: 'Prazo para as duas partes assinarem a cessão', grupo: 'Cessão', decisao: 'D15', tipo: 'int', unidade: 'dias úteis', padrao: 1, min: 1, max: 10, niveis: ['plataforma', 'programa'], congela: true, inferencia: true,
    descricao: 'Contado do aceite, em dias úteis, até o horário do corte de pagamento (config.cutoffPagamento). Sem as duas assinaturas até lá, a cessão expira: os títulos e o limite voltam ao cedente e a ocorrência entra na reputação do financiador. Vale para novas operações e fica congelado no aceite. Valor ilustrativo do protótipo.' });
  P.def('cessao.lembreteHorasAntes', { rotulo: 'Lembrete de assinatura: horas antes do prazo', grupo: 'Cessão', decisao: 'D15', tipo: 'int', unidade: 'horas', padrao: 4, min: 1, max: 24, niveis: ['plataforma', 'programa'], inferencia: true,
    descricao: 'Quem ainda não assinou a cessão recebe um aviso, uma vez, esta quantidade de horas antes do fim do prazo de assinatura.' });
  P.def('cessao.desistenciaPermitida', { rotulo: 'Financiador pode desistir antes do prazo de assinatura', grupo: 'Cessão', decisao: 'D15', tipo: 'bool', padrao: true, niveis: ['plataforma', 'programa'], congela: true, inferencia: true,
    descricao: 'Desligado, o financiador vencedor não desiste da cessão: só a expiração ou a Mesa encerram. Desistir (ou deixar a cessão expirar sem assinar) entra na escada de tarifa: as primeiras ocorrências na janela são isentas e as seguintes pagam um percentual do líquido na fatura mensal.' });

  /* ----- Onda 3 (dinheiro): Pix exato, premiação, contestação, KYC e comprovante de entrega (decisões 6, 8 a 10 e 16 do grilling) ----- */
  P.def('conciliacao.pagoDiretoAutomatico', { rotulo: 'Pix exato de título não antecipado baixa o título sozinho', grupo: 'Conciliação', decisao: 'D16', tipo: 'bool', padrao: true, niveis: ['plataforma'], inferencia: true,
    descricao: 'Crédito do sacado com o valor exato de um único título disponível (não antecipado) do cedente da conta baixa o título como "pago pelo sacado, sem antecipação", sem repasse a financiador. Desligado, o crédito vai à Mesa Conciliadora. Ambiguidade ou valor diferente sempre vão à Mesa.' });
  P.def('conciliacao.pagoDiretoToleranciaBrl', { rotulo: 'Pix exato: tolerância de valor', grupo: 'Conciliação', decisao: 'D16', tipo: 'brl', padrao: 0.01, min: 0, max: 5, niveis: ['plataforma'], inferencia: true,
    descricao: 'Diferença máxima, em reais, entre o crédito e o valor do título (ou da soma do grupo de títulos do mesmo vencimento) para valer como valor exato na baixa direta.' });
  P.def('premiacao.apuracaoAutomatica', { rotulo: 'Apuração mensal automática da premiação', grupo: 'Premiação', decisao: 'D16', tipo: 'bool', padrao: true, niveis: ['plataforma'], inferencia: true,
    descricao: 'O relógio apura sozinho toda competência cujo mês já terminou e ainda não foi apurada (inclusive as puladas por um salto de relógio). Mês sem operação paga gera linha zerada por originador. Aprovação e pagamento seguem humanos, em dois passos.' });
  P.def('premiacao.contestacaoSlaDiasUteis', { rotulo: 'Prazo da Mesa para responder contestação de premiação', grupo: 'Premiação', decisao: 'D16', tipo: 'int', unidade: 'dias úteis', padrao: 5, min: 1, max: 30, niveis: ['plataforma'], inferencia: true,
    descricao: 'Contado da abertura da contestação pelo originador. Estourado o prazo, a Mesa recebe alerta em Atenção e o originador é avisado. Valor ilustrativo do protótipo.' });
  P.def('premiacao.retencaoKyc', { rotulo: 'Reter o pagamento de premiação de originador sem KYC aprovado', grupo: 'Premiação', decisao: 'D16', tipo: 'bool', padrao: true, niveis: ['plataforma'], inferencia: true,
    descricao: 'A premiação é apurada normalmente, mas o pagamento fica retido ("Retida até aprovação do cadastro") enquanto o cadastro (KYC) do originador não estiver aprovado.' });
  P.def('premiacao.retencaoKycDiasMax', { rotulo: 'Retenção por KYC: prazo para a Mesa decidir', grupo: 'Premiação', decisao: 'D18', tipo: 'int', unidade: 'dias', padrao: 90, min: 1, max: 365, niveis: ['plataforma'], inferencia: true,
    descricao: 'Contado do fim da competência. Passado o prazo sem KYC aprovado, a Mesa recebe alerta e a premiação segue retida até uma pessoa decidir (liberar, manter com motivo ou cancelar). KYC reprovado cancela a premiação sozinho, com trilha. Valor ilustrativo do protótipo.' });
  P.def('premiacao.relatorioDiaUtil', { rotulo: 'Relatório mensal: dia útil do mês seguinte', grupo: 'Premiação', decisao: 'D18', tipo: 'int', unidade: 'º dia útil', padrao: 5, min: 1, max: 15, niveis: ['plataforma'], inferencia: true,
    descricao: 'Dia útil do mês seguinte à competência em que o relatório de premiação sai para o originador. Vale para as competências apuradas depois da mudança.' });
  P.def('premiacao.contestacaoDias', { rotulo: 'Contestação da premiação: prazo do originador', grupo: 'Premiação', decisao: 'D18', tipo: 'int', unidade: 'dias', padrao: 10, min: 1, max: 60, niveis: ['plataforma'], inferencia: true,
    descricao: 'Dias corridos, contados da data do relatório, em que o originador pode contestar a linha. Depois disso o valor fecha para pagamento.' });
  P.def('premiacao.pagamentoDia', { rotulo: 'Pagamento da premiação: dia do mês seguinte', grupo: 'Premiação', decisao: 'D18', tipo: 'int', unidade: 'do mês', padrao: 20, min: 1, max: 28, niveis: ['plataforma'], inferencia: true,
    descricao: 'Dia do mês seguinte à competência em que a premiação aprovada é paga (se não for dia útil, vai para o próximo).' });
  P.def('lastro.comprovanteBloqueia', { rotulo: 'Comprovante de entrega exigido pelo programa bloqueia a publicação', grupo: 'Checagem e risco', decisao: 'D16', tipo: 'bool', padrao: true, niveis: ['plataforma', 'programa'], inferencia: true,
    descricao: 'Quando o programa exige comprovante de entrega ou aceite (lastro do programa), o título sem o documento é importado, mas fica em "pendência de documento" e não entra em operação até o cedente anexar. Desligado, a falta vira apenas aviso na validação.' });

  /* ----- Ondas 4 e 5: faixa do teto de aceite automático (CE-S10) e anonimato do financiador por programa (decisão 17 C, FI-16) ----- */
  P.def('leilao.tetoMinPctAm', { rotulo: 'Teto de aceite automático: mínimo', grupo: 'Leilão', decisao: 'D16', tipo: 'pct', unidade: 'a.m.', padrao: 1.2, min: 0.1, max: 10, niveis: ['plataforma', 'programa'], inferencia: true,
    descricao: 'Menor teto de aceite automático que o cedente pode definir, na publicação e na edição posterior (a mesma faixa nas duas telas). Valor ilustrativo do protótipo.' });
  P.def('leilao.tetoMaxPctAm', { rotulo: 'Teto de aceite automático: máximo', grupo: 'Leilão', decisao: 'D16', tipo: 'pct', unidade: 'a.m.', padrao: 3.5, min: 0.1, max: 10, niveis: ['plataforma', 'programa'], inferencia: true,
    descricao: 'Maior teto de aceite automático que o cedente pode definir, na publicação e na edição posterior. Elevar o teto acima do original da publicação pede confirmação. Valor ilustrativo do protótipo.' });
  P.def('esclarecimentos.financiadorAnonimoVitrine', { rotulo: 'Esclarecimentos: financiador anônimo na Vitrine', grupo: 'Leilão', decisao: 'D16', tipo: 'bool', padrao: true, niveis: ['plataforma', 'programa'], congela: true, inferencia: true,
    descricao: 'Ligado (padrão, decisão CC-02), o cedente e os outros financiadores veem "Financiador anônimo" nas respostas do canal de esclarecimentos de operações da Vitrine até o aceite. Desligado, o cedente vê o financiador identificado. Congelado na operação no aceite.' });
  P.def('esclarecimentos.financiadorAnonimoBalcao', { rotulo: 'Esclarecimentos: financiador anônimo no Balcão', grupo: 'Leilão', decisao: 'D16', tipo: 'bool', padrao: false, niveis: ['plataforma', 'programa'], congela: true, inferencia: true,
    descricao: 'No Balcão a oferta é bilateral e o cedente já escolheu o financiador: o padrão é identificado (decisão 17 do grilling). Ligado, o cedente vê "Financiador anônimo" também no Balcão. Congelado na operação no aceite. [INFERÊNCIA]' });

  /* ----- Onda 2 (números): selo "Bom pagador" calculado (decisão 15 A) e ciência do rateio com sobra grande (decisão 20 B) ----- */
  P.def('sacado.bomPagadorDiasAtrasoMax', { rotulo: 'Bom pagador: atraso máximo de título vencido em aberto', grupo: 'Checagem e risco', decisao: 'D16', tipo: 'int', unidade: 'dias', padrao: 5, min: 0, max: 60, niveis: ['plataforma'], inferencia: true,
    descricao: 'O selo "Bom pagador" do sacado só vale sem nenhum título vencido em aberto há mais de N dias (contados do vencimento). Calculado dos títulos, não do campo estático de pagamento médio. Valor ilustrativo do protótipo.' });
  P.def('sacado.bomPagadorDesvioMedioMax', { rotulo: 'Bom pagador: desvio médio de pagamento máximo', grupo: 'Checagem e risco', decisao: 'D16', tipo: 'number', unidade: 'dias', padrao: 1, min: -30, max: 30, niveis: ['plataforma'], inferencia: true,
    descricao: 'Média, em dias, entre o vencimento e o pagamento dos títulos já pagos pelo sacado (positivo = depois do vencimento). Acima deste limite, o selo "Bom pagador" não vale. Valor ilustrativo do protótipo.' });
  P.def('conciliacao.sobraCienciaPct', { rotulo: 'Rateio: sobra que exige ciência reforçada', grupo: 'Conciliação', decisao: 'D18', tipo: 'pct', padrao: 20, min: 1, max: 100, niveis: ['plataforma'], inferencia: true,
    descricao: 'Acima deste percentual do crédito virando Recurso Livre, a Mesa precisa marcar ciência na confirmação do rateio. Valor ilustrativo do protótipo.' });
  P.def('sacado.bomPagadorAmostraMinima', { rotulo: 'Bom pagador: mínimo de títulos pagos', grupo: 'Checagem e risco', decisao: 'D18', tipo: 'int', unidade: 'títulos pagos', padrao: 3, min: 1, max: 50, niveis: ['plataforma'], inferencia: true,
    descricao: 'O selo "Bom pagador" só vale com pelo menos N títulos pagos pelo sacado. Abaixo disso a tela mostra "histórico insuficiente". O rating não muda. Valor ilustrativo do protótipo.' });
  /* G26: escada de tarifa de desistência (desistir ou deixar a cessão expirar sem assinar) */
  P.def('cessao.desistenciaIsentas', { rotulo: 'Desistência: ocorrências sem tarifa na janela', grupo: 'Cessão', decisao: 'D18', tipo: 'int', unidade: 'ocorrências', padrao: 2, min: 0, max: 20, niveis: ['plataforma'], inferencia: true,
    descricao: 'As primeiras N ocorrências do financiador (desistir ou não assinar a cessão) dentro da janela móvel não pagam tarifa. A partir da seguinte, cobra a tarifa abaixo, uma vez por ocorrência. Valor ilustrativo do protótipo.' });
  P.def('cessao.desistenciaJanelaDias', { rotulo: 'Desistência: janela móvel da contagem', grupo: 'Cessão', decisao: 'D18', tipo: 'int', unidade: 'dias', padrao: 90, min: 1, max: 365, niveis: ['plataforma'], inferencia: true,
    descricao: 'Ocorrências mais antigas que a janela deixam de contar. Valor ilustrativo do protótipo.' });
  P.def('cessao.desistenciaTarifaPct', { rotulo: 'Desistência: tarifa a partir da ocorrência fora da isenção', grupo: 'Cessão', decisao: 'D18', tipo: 'pct', unidade: 'do líquido', padrao: 0.5, min: 0, max: 5, niveis: ['plataforma'], inferencia: true,
    descricao: 'Percentual do valor líquido da operação, cobrado uma vez e lançado como item na fatura mensal do financiador. Substitui a tarifa indicativa "% a.m." da configuração. Valor ilustrativo do protótipo.' });

  /* ----- parâmetros econômicos já existentes em config (mudam por vigência futura e dois Superadmins) ----- */
  const leg = (id, rotulo, cfgKey, extra) => P.def(id, Object.assign({ rotulo, grupo: 'Mercado e tarifas', decisao: 'D14', cfgKey, economico: true, niveis: ['plataforma'] }, extra));
  leg('cfg.selicAa', 'SELIC ao ano', 'selicAa', { tipo: 'pct', unidade: 'a.a.', min: 0, max: 60, inferencia: true, descricao: 'Muda o spread e a TS simulada das novas operações.' });
  leg('cfg.passoMinLance', 'Passo mínimo de lance', 'passoMinLance', { tipo: 'pct', unidade: 'a.m.', min: 0.01, max: 1 });
  leg('cfg.firmezaHoras', 'Firmeza da oferta', 'firmezaHoras', { tipo: 'int', unidade: 'horas', min: 0, max: 48 });
  leg('cfg.taxaAcessoMensal', 'Taxa de Acesso (por mês)', 'taxaAcessoMensal', { tipo: 'brl', min: 0 });
  leg('cfg.carenciaMeses', 'Carência da Taxa de Acesso', 'carenciaMeses', { tipo: 'int', unidade: 'meses', min: 0, max: 24 });
  leg('cfg.tsPiso', 'Piso de TS (valor)', 'tsPiso', { tipo: 'brl', min: 0 });
  leg('cfg.tsPisoPctAm', 'Piso de TS sobre o valor', 'tsPisoPctAm', { tipo: 'pct', unidade: 'a.m.', min: 0, max: 5 });
  leg('cfg.premiacaoIndicacao', 'Premiação de indicação', 'premiacaoIndicacao', { tipo: 'pct', unidade: 'da TS', cfgScale: 100, min: 0, max: 100 });
  leg('cfg.premiacaoGestao', 'Premiação de gestão', 'premiacaoGestao', { tipo: 'pct', unidade: 'da TS', cfgScale: 100, min: 0, max: 100 });
  leg('cfg.premiacaoJanelaMeses', 'Janela da premiação de indicação', 'premiacaoJanelaMeses', { tipo: 'int', unidade: 'meses', min: 1, max: 60 });
  leg('cfg.inatividadeDias', 'Inatividade do cedente', 'inatividadeDias', { tipo: 'int', unidade: 'dias', min: 1, max: 365 });
  leg('cfg.premiacaoMinima', 'Premiação mínima para pagamento', 'premiacaoMinima', { tipo: 'brl', min: 0 });

  E.protegerLeitura(P, ['propor']);
})();
