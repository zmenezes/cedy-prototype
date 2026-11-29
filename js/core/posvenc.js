/* =========================================================================
   Cedy, pós-vencimento (D13): regresso, encargos, restrição ao cedente,
   régua de cobrança e apoio à cobrança contratado pelo financiador.

   Regra de ouro (Princípio 6): multa, mora, base da mora, carência, prazo de
   recompra e "quem paga" vêm SÓ de E.par (parâmetros), nunca de valor fixo.
   Operação já aceita usa o valor congelado no aceite (op.parametros).
   Textos de multa/mora/prazo são montados por E.pv.regraTexto, que acrescenta
   [INFERÊNCIA] quando a definição do parâmetro está marcada com inferencia.

   API (Cedy.engine.pv):
     encargos(op, {dias, saldo, ts})      custo do atraso para uma operação (real ou hipotética)
     carencia(op, ts)                     {dias, liberaEm, ativa}
     simular(op, {diasAtraso})            encargos de um cenário; cenarios(op) lista os dias (parâmetro)
     restricao(cedenteId)                 {modo, ativa, bloqueando, operacoes, credores, liberadoAte}
     bloqueioPublicacao(...)              mensagem de recusa ou null (usada por E.criarOperacao)
     liberarExcecao({cedenteId,userId,motivo,dias})
     marcos(op) / reguaTick() / sincronizar() / executarMarco / rejeitarMarco
     pedirApoio / registrarContato / encerrarApoio / apoiosDe / apoioAtivo
     linhaDoTempo(op, perspectiva)        {itens, proximo}
     regraTexto(ctx) / marcaInferencia(paramId, texto)
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const A = E.actors;
  const P = E.par;
  const now = () => C.clock.now();
  const r2 = C.round2;
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});
  const DIA = 86400000;
  const ABERTAS = ['paga', 'vencida', 'parcial'];
  const VENCIDAS = ['vencida', 'parcial'];
  const QUITADO = ['liquidado', 'recomprado'];

  const PV = (E.pv = {});

  /* ------------------------------ auxiliares ----------------------------- */
  const tits = (op) => (op.tituloIds || []).map((id) => db.get('titulos', id)).filter(Boolean);
  const abertos = (op) => tits(op).filter((t) => !QUITADO.includes(t.status));
  const nomeOrg = (id) => { const o = id && db.get('orgs', id); return o ? (o.fantasia || o.nome) : (id || ''); };
  const isCedy = (u) => !!u && u.orgId === 'org-cedy';
  const fdia = (dia) => 'D' + (dia > 0 ? '+' : '') + dia;

  PV.vencimento = function (op) {
    const a = abertos(op); const l = a.length ? a : tits(op);
    return l.length ? Math.min(...l.map((t) => t.vencimento)) : null;
  };
  PV.diasAtraso = function (op, ts) { const v = PV.vencimento(op); return v == null ? 0 : Math.max(0, cal.daysBetween(v, ts || now())); };
  PV.sacadoDe = function (op) { const t = abertos(op)[0] || tits(op)[0]; return t ? t.sacadoId : null; };
  /** Programa silencioso: o sacado não é notificado da cessão. */
  PV.silencioso = function (op) { const p = db.get('produtos', op.produto); return !p || p.silencioso !== false; };

  /** Acrescenta [INFERÊNCIA] ao texto quando a definição do parâmetro está marcada como inferência. */
  PV.marcaInferencia = function (paramId, texto) {
    const d = P.defs[paramId];
    return d && d.inferencia ? texto + ' [INFERÊNCIA]' : texto;
  };
  /** Valor do parâmetro formatado, com a marca quando for o caso. */
  PV.valorTexto = function (paramId, ctx) {
    const d = P.defs[paramId]; return PV.marcaInferencia(paramId, P.fmtValor(d, P.get(paramId, ctx)));
  };

  /* ------------------------------- encargos ------------------------------ */
  /**
   * Custo do atraso. `op` pode ser uma operação real (parâmetros congelados no aceite) ou hipotética
   * ({produto, cedenteId, financiadorId, face}): então vale o parâmetro vigente. dias = dias de atraso;
   * saldo = valor em aberto. total = valor da recompra paga pelo cedente (saldo + parteCedente).
   * A parte do sacado é só informada: a Cedy nunca a cobra.
   */
  PV.encargos = function (op, o) {
    o = o || {};
    const ts = o.ts || now();
    const sacadoId = o.sacadoId || PV.sacadoDe(op);
    const g = (id) => P.get(id, { op, sacadoId });
    const saldo = o.saldo != null ? o.saldo : (op.tituloIds ? E.saldoAberto(op) : (op.face || 0));
    const venc = op.tituloIds ? PV.vencimento(op) : null;
    const dias = o.dias != null ? o.dias : Math.max(1, venc == null ? 1 : cal.daysBetween(venc, ts));
    const multaPct = g('regresso.multaPct'); const moraPctAm = g('regresso.moraPctAm');
    const moraBase = g('regresso.moraBase'); const carenciaDias = g('regresso.carenciaDias');
    const prazo = g('regresso.prazoRecompraDiasUteis');
    const quemPaga = g('regresso.quemPagaEncargos'); const pctSac = g('regresso.encargoSacadoPctDoCedente');
    const diasMora = moraBase === 'fimCarencia' ? Math.max(0, dias - carenciaDias) : dias;
    const multa = r2(saldo * multaPct / 100);
    const mora = r2(saldo * (moraPctAm / 100) * diasMora / 30);
    const encargos = r2(multa + mora);
    const parteSacado = quemPaga === 'sacado' ? encargos : quemPaga === 'dividido' ? r2(encargos * pctSac / 100) : 0;
    const parteCedente = r2(encargos - parteSacado);
    const congelado = !!(op.parametros && op.parametros['regresso.multaPct']);
    return { saldo, dias, diasMora, multaPct, moraPctAm, multa, mora, encargos, parteCedente, parteSacado, total: r2(saldo + parteCedente),
      quemPaga, encargoSacadoPct: pctSac, prazoRecompraDiasUteis: prazo, ate: cal.addUteis(ts, prazo), moraBase, carenciaDias, congelado,
      params: { multaPct, moraPctAm, moraBase, carenciaDias, prazoRecompraDiasUteis: prazo, quemPaga, encargoSacadoPct: pctSac } };
  };

  /** Carência: dias depois do vencimento em que o financiador ainda não pode acionar o regresso. */
  PV.carencia = function (op, ts) {
    ts = ts || now();
    const dias = P.get('regresso.carenciaDias', { op });
    const v = PV.vencimento(op);
    const liberaEm = v == null ? null : cal.addDays(cal.startOfDay(v), dias + 1);
    return { dias, liberaEm, ativa: dias > 0 && liberaEm != null && ts < liberaEm };
  };

  /** Dias de atraso dos cenários do simulador (parâmetro da plataforma). */
  PV.cenarios = function (op) {
    return (P.get('posvenc.simulador.diasCenarios', { op }) || []).map((x) => Number(x.dias)).filter((n) => n > 0).sort((a, b) => a - b);
  };
  PV.simular = function (op, o) { o = o || {}; return PV.encargos(op, { dias: o.diasAtraso, saldo: o.saldo }); };

  /** Percentual compacto: "2%" ou "1,5%". */
  PV.pct = (v) => fmt.num(v, Number.isInteger(v) ? 0 : 2) + '%';
  /** Texto da regra de regresso para telas e FAQ, sempre lido dos parâmetros (ctx: {op}|{produtoId, cedenteId, financiadorId}). */
  PV.regraTexto = function (ctx) {
    const g = (id) => P.get(id, ctx);
    const car = g('regresso.carenciaDias');
    const inf = P.defs['regresso.multaPct'].inferencia || P.defs['regresso.moraPctAm'].inferencia || P.defs['regresso.prazoRecompraDiasUteis'].inferencia;
    return `multa de ${PV.pct(g('regresso.multaPct'))} sobre o saldo e mora de ${PV.pct(g('regresso.moraPctAm'))} a.m. (pro rata), em até ${g('regresso.prazoRecompraDiasUteis')} dias úteis depois de notificado` + (car > 0 ? `, com carência de ${car} dias após o vencimento` : '') + (inf ? ' [INFERÊNCIA]' : '');
  };

  /* ----------------------------- restrição ao cedente -------------------- */
  PV.restricao = function (cedenteId) {
    const ts = now(); const org = db.get('orgs', cedenteId);
    const operacoes = [];
    db.where('operacoes', (o) => o.cedenteId === cedenteId && VENCIDAS.includes(o.status)).forEach((o) => {
      const ctx = { op: o, cedenteId, produtoId: o.produto, financiadorId: o.financiadorId };
      if (o.repactuada && E.rep && E.rep.liberaRestricao(o)) return;
      const modo = P.get('posvenc.restricaoCedente.modo', ctx);
      if (modo === 'desligado') return;
      const dias = PV.diasAtraso(o, ts); if (dias < 1) return;
      const saldo = E.saldoAberto(o);
      if (dias < P.get('posvenc.restricaoCedente.gatilhoDias', ctx) || saldo < P.get('posvenc.restricaoCedente.valorMinimo', ctx)) return;
      operacoes.push({ opId: o.id, saldo, dias, financiadorId: o.financiadorId, modo });
    });
    const bloqueiam = operacoes.filter((x) => x.modo === 'bloqueia');
    const modo = bloqueiam.length ? 'bloqueia' : operacoes.length ? 'avisa' : P.get('posvenc.restricaoCedente.modo', { cedenteId });
    const ex = org && org.excecaoRestricao;
    const liberadoAte = ex && ex.ate > ts ? ex.ate : null;
    const credores = [...new Set((bloqueiam.length ? bloqueiam : operacoes).map((x) => x.financiadorId).filter(Boolean))];
    return { modo, ativa: operacoes.length > 0, bloqueando: bloqueiam.length > 0 && !liberadoAte, operacoes, credores, credoresBloqueio: [...new Set(bloqueiam.map((x) => x.financiadorId))], liberadoAte, excecao: ex || null };
  };
  /** Mensagem de recusa da publicação, ou null. Balcão dirigido a um financiador credor continua permitido. */
  PV.bloqueioPublicacao = function (cedenteId, canal, financiadorAlvoId) {
    const r = PV.restricao(cedenteId); if (!r.bloqueando) return null;
    if (canal === 'balcao' && r.credoresBloqueio.includes(financiadorAlvoId)) return null;
    const ops = r.operacoes.filter((x) => x.modo === 'bloqueia');
    return PV.marcaInferencia('posvenc.restricaoCedente.modo', `Restrição por atraso: ${ops.map((x) => x.opId).join(', ')} vencida${ops.length > 1 ? 's' : ''} e sem regularização. Enquanto durar, novas operações só no Balcão de ${r.credoresBloqueio.map(nomeOrg).join(' ou ')}. A restrição acaba com a liquidação, a recompra ou a repactuação, ou por exceção da Mesa.`);
  };
  PV.liberarExcecao = function ({ cedenteId, userId, motivo, dias }) {
    const u = db.get('users', userId); const org = db.get('orgs', cedenteId);
    if (!isCedy(u)) return fail('Só a Mesa Cedy libera exceção.', 'SEM_PERMISSAO');
    if (!org || org.kind !== 'cedente') return fail('Cedente não encontrado.');
    if (!motivo || String(motivo).trim().length < 10) return fail('Explique o motivo (mínimo de 10 caracteres).');
    const max = P.get('posvenc.restricaoCedente.excecaoMaxDias', { cedenteId });
    dias = Number(dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > max) return fail(`A exceção vale de 1 a ${max} dias.`);
    const r = PV.restricao(cedenteId);
    if (!r.ativa || r.modo !== 'bloqueia') return fail('Não há restrição de bloqueio ativa para este cedente.');
    const ate = now() + dias * DIA;
    db.patch('orgs', cedenteId, { excecaoRestricao: { ate, motivo: String(motivo).trim(), por: userId, em: now() } });
    ledger.append({ actor: A.user(userId), acao: 'restricao.excecao', entidade: { kind: 'org', id: cedenteId }, classe: 'R2',
      resumo: `Mesa liberou exceção da restrição por atraso de ${nomeOrg(cedenteId)} por ${dias} dia(s), até ${fmt.datetime(ate)}: ${String(motivo).trim()}`,
      detalhe: { operacoes: r.operacoes.map((x) => x.opId), ate } });
    notify.send({ to: { orgId: cedenteId }, tipo: 'info', titulo: 'Exceção da restrição por atraso', corpo: `A Mesa liberou novas publicações até ${fmt.datetime(ate)}. A recompra ou a liquidação segue devida.`, link: '/cedente/nova-operacao' });
    r.credores.forEach((f) => notify.send({ to: { orgId: f }, tipo: 'info', titulo: `Exceção da restrição: ${nomeOrg(cedenteId)}`, corpo: `A Mesa liberou o cedente a publicar até ${fmt.datetime(ate)} apesar da operação vencida em sua carteira.`, link: '/financiador/carteira' }));
    return ok({ ate });
  };

  /* --------------------------------- régua ------------------------------- */
  const ACOES = () => { const o = {}; P.defs['posvenc.regua.marcos'].item[1].opcoes.forEach((x) => { o[x.value] = x.label; }); return o; };
  PV.rotuloAcao = (a) => ACOES()[a] || a;
  /** Rótulo sem o responsável entre parênteses, para frases: "Lembrete reforçado". */
  PV.rotuloAcaoCurto = (a) => PV.rotuloAcao(a).replace(/\s*\([^)]*\)\s*$/, '');
  PV.rotuloDia = fdia;

  /** Nota do sacado para a Mesa (E.rating, D12); sem nota disponível, diz isso em vez de inventar. */
  const notaSacado = (id) => { try { const n = E.rating && E.rating.notaPara ? E.rating.notaPara(id, { perfil: 'ops' }) : null; return n && n.nota ? 'nota ' + n.nota : 'nota ainda não disponível'; } catch (e) { return 'nota ainda não disponível'; } };
  /** Marcos efetivos da operação (nível do financiador ou do programa). */
  PV.marcos = function (op) {
    return (P.get('posvenc.regua.marcos', { op }) || []).map((m, i) => ({ idx: i, dia: Number(m.dia), acao: m.acao, responsavel: m.responsavel }));
  };
  function previsto(v, m) {
    const b = cal.sp(cal.addDays(cal.startOfDay(v), m.dia)); const ts = cal.spTs(b.y, b.m, b.d, 9, 0, 0);
    return m.responsavel === 'mesa' ? cal.toUtil(ts) : ts;
  }
  const destinoDe = (op, m) => (m.responsavel === 'financiador' ? 'financiador' : m.acao === 'lembrete' || m.acao === 'reforco' ? 'sacado' : m.acao === 'aviso_cedente' ? 'cedente' : m.acao === 'alerta_financiador' ? 'financiador' : (PV.silencioso(op) ? 'cedente' : 'sacado'));
  const nextCbId = () => 'CB-' + String(db.all('cobrancas').length + 1).padStart(4, '0');
  const brl = (v) => fmt.brl(v);

  /** Mensagem do marco para o destinatário certo. O sacado só recebe lembrete de vencimento: nada sobre cessão em programa silencioso. */
  function mensagem(op, c) {
    const destino = destinoDe(op, c); const silenc = PV.silencioso(op);
    const dia = c.dia; const ab = abertos(op);
    const doSac = ab.filter((t) => t.sacadoId === c.sacadoId); const lista = (doSac.length ? doSac : ab);
    const nums = lista.map((t) => t.numero).join(', '); const valor = r2(C.sum(lista, (t) => t.valor));
    const venc = lista.length ? Math.min(...lista.map((t) => t.vencimento)) : PV.vencimento(op);
    const quando = dia < 0 ? `vence em ${fmt.date(venc)}` : dia === 0 ? 'vence hoje' : `venceu em ${fmt.date(venc)}`;
    const dias = PV.diasAtraso(op, c.previstoPara);
    if (c.responsavel === 'financiador') return { to: { orgId: op.financiadorId }, tipo: 'info', classe: 'operacional', titulo: `Régua: ${fdia(dia)} é com você em ${op.id}`, corpo: `${PV.rotuloAcao(c.acao)}. Saldo em aberto ${brl(E.saldoAberto(op))}.`, link: '/financiador/operacoes/' + op.id,
      resumo: `Régua ${fdia(dia)}: tarefa do financiador ${nomeOrg(op.financiadorId)} avisada (${PV.rotuloAcaoCurto(c.acao).toLowerCase()})` };
    if (destino === 'sacado') {
      const reforco = c.acao === 'reforco' || c.acao === 'contato';
      const rodape = silenc ? '' : ' O título foi cedido: o pagamento segue as instruções que você já recebeu.';
      return { to: { orgId: c.sacadoId }, tipo: reforco ? 'alerta' : 'info', classe: 'operacional', link: '/sacado/pagamentos',
        titulo: reforco ? `Lembrete reforçado: ${fmt.plural(lista.length, 'título vencido', 'títulos vencidos')}` : `Lembrete de vencimento: ${nums}`,
        corpo: reforco ? `${brl(valor)} em aberto desde ${fmt.date(venc)}. Regularize o pagamento. Se já pagou, desconsidere este aviso.${rodape}` : `${nums} (${brl(valor)}) ${quando}. Se o pagamento já foi feito, desconsidere este lembrete.${rodape}`,
        resumo: c.acao === 'reforco' ? `Mesa executou o lembrete reforçado ao sacado ${nomeOrg(c.sacadoId)} (${fdia(dia)})` : c.acao === 'contato' ? `Mesa registrou contato amigável com o sacado ${nomeOrg(c.sacadoId)} (${fdia(dia)})` : `Agente enviou o lembrete de vencimento ao sacado ${nomeOrg(c.sacadoId)} (${fdia(dia)})` };
    }
    if (destino === 'cedente') {
      const enc = PV.encargos(op, { dias: Math.max(1, dias) });
      const base = c.acao === 'contato' ? `Contato amigável da Mesa sobre ${op.id}.` : `${op.id} venceu e o sacado ainda não pagou. Saldo em aberto ${brl(enc.saldo)}.`;
      const regra = op.regresso ? ` Se o financiador acionar o regresso, você recompra o saldo com multa de ${PV.pct(enc.multaPct)} e mora de ${PV.pct(enc.moraPctAm)} a.m., em ${enc.prazoRecompraDiasUteis} dias úteis depois de notificado (valores do aceite${enc.carenciaDias > 0 ? `; o financiador só aciona após ${enc.carenciaDias} dia(s) de carência` : ''}).` : ' A operação é sem regresso: o risco é do financiador.';
      return { to: { orgId: op.cedenteId }, tipo: 'alerta', classe: 'obrigatoria', titulo: c.acao === 'contato' ? `Contato da Mesa: ${op.id}` : `${op.id} vencida: acompanhe o pagamento`, corpo: base + regra, link: '/cedente/operacoes/' + op.id,
        resumo: c.acao === 'contato' ? `Mesa registrou contato amigável com o cedente ${nomeOrg(op.cedenteId)} (${fdia(dia)})` : `Agente avisou o cedente ${nomeOrg(op.cedenteId)} sobre o atraso de ${op.id} (${fdia(dia)})` };
    }
    const car = PV.carencia(op, c.previstoPara);
    const apoio = E.pac && E.pac.contratado(op.financiadorId, 'apoio-cobranca');
    return { to: { orgId: op.financiadorId }, tipo: 'alerta', classe: 'operacional', titulo: `${op.id} vencida há ${dias} dias`, link: '/financiador/operacoes/' + op.id,
      corpo: `Saldo em aberto ${brl(E.saldoAberto(op))}. ${!op.regresso ? 'Operação sem regresso.' : car.ativa ? `O regresso fica disponível a partir de ${fmt.date(car.liberaEm)}.` : 'Você pode acionar o regresso.'}${apoio ? ' O apoio da Cedy à cobrança está contratado.' : ''}`,
      resumo: `Agente alertou o financiador ${nomeOrg(op.financiadorId)} sobre o atraso de ${op.id} (${fdia(dia)})` };
  }

  /** Executa o efeito do marco (notificação + trilha R1) e fecha o registro. */
  function executar(c, actor, ts) {
    const op = db.get('operacoes', c.opId); const msg = mensagem(op, c);
    const e = ledger.append({ ts, actor, acao: 'cobranca.regua_enviada', entidade: { kind: 'operacao', id: op.id }, classe: 'R1', resumo: msg.resumo,
      detalhe: { cobrancaId: c.id, marco: fdia(c.dia), acao: c.acao, responsavel: c.responsavel, destino: msg.to.orgId, sacadoId: c.sacadoId } });
    notify.send({ to: msg.to, tipo: msg.tipo, classe: msg.classe, titulo: msg.titulo, corpo: msg.corpo, link: msg.link, ts });
    db.patch('cobrancas', c.id, { status: 'enviado', ts, ledgerId: e.id, destinoOrgId: msg.to.orgId });
  }

  function criarMarco(op, m, prev) {
    const c = db.put('cobrancas', { id: nextCbId(), opId: op.id, sacadoId: PV.sacadoDe(op), marcoIdx: m.idx, dia: m.dia, acao: m.acao, responsavel: m.responsavel, previstoPara: prev, status: 'enviado', ts: prev, ledgerId: null });
    if (m.responsavel === 'mesa') {
      const ag = db.get('agentes', 'ag-cobranca'); const s = db.get('orgs', c.sacadoId) || {}; const dias = PV.diasAtraso(op, prev);
      const p = db.put('propostas', { id: C.uid('pp'), agenteId: 'ag-cobranca', tipo: 'regua', entidade: { kind: 'org', id: c.sacadoId },
        resumo: `${PV.rotuloAcaoCurto(m.acao)} a ${s.fantasia || s.nome || 'sacado'}: ${op.id} vencida há ${dias} dia(s) (${fdia(m.dia)})`,
        evidencias: [`Vencimento em ${fmt.date(PV.vencimento(op))}`, `Saldo em aberto ${brl(E.saldoAberto(op))}`, `Marco ${fdia(m.dia)} da régua, com responsável Mesa`, `Sacado com ${notaSacado(s.id)} e pagamento médio de ${s.pagamentoMedioDias != null ? s.pagamentoMedioDias : '—'} dias`],
        confianca: 0.9, classe: 'R1', status: 'pendente', ts: prev, nivelAgente: ag ? ag.nivel : 'autonomo', cobrancaId: c.id, opId: op.id });
      db.patch('cobrancas', c.id, { status: 'aguarda_mesa', propostaId: p.id });
    } else executar(c, A.agente('ag-cobranca'), prev);
    return c;
  }

  /** Idempotente: cria os marcos vencidos que ainda não existem. */
  PV.reguaTick = function (opts) {
    opts = opts || {};
    if (C.seeding && !opts.seed) return 0;
    const t = now(); let n = 0;
    db.where('operacoes', (o) => ABERTAS.includes(o.status) && o.financiadorId && !o.repactuada).forEach((op) => {
      const v = PV.vencimento(op); if (v == null) return;
      PV.marcos(op).forEach((m) => {
        if (m.dia <= 0 && op.status !== 'paga') return;
        const prev = previsto(v, m);
        if (prev > t || prev < (op.pagoEm || 0)) return;
        if (db.where('cobrancas', (c) => c.opId === op.id && c.dia === m.dia && c.acao === m.acao)[0]) return;
        criarMarco(op, m, prev); n++;
      });
    });
    return n;
  };

  /** Executa um marco da Mesa (a Mesa aprovou). */
  PV.executarMarco = function (cobrancaId, { userId } = {}) {
    const c = db.get('cobrancas', cobrancaId); const u = db.get('users', userId);
    if (!c || c.status !== 'aguarda_mesa') return fail('Este marco não está aguardando a Mesa.');
    if (!isCedy(u)) return fail('Só a Mesa Cedy executa o marco.', 'SEM_PERMISSAO');
    const op = db.get('operacoes', c.opId); if (!op || !ABERTAS.includes(op.status)) { PV.sincronizar(); return fail('A operação já foi encerrada: o marco foi cancelado.'); }
    db.batch(() => {
      executar(c, A.user(userId), now());
      const p = c.propostaId && db.get('propostas', c.propostaId);
      if (p && p.status === 'pendente') db.patch('propostas', p.id, { status: 'aprovada', decididoPor: (A.user(userId)).nome, decididoEm: now() });
    });
    return ok();
  };
  PV.rejeitarMarco = function (cobrancaId, { userId, motivo } = {}) {
    const c = db.get('cobrancas', cobrancaId); const u = db.get('users', userId);
    if (!c || c.status !== 'aguarda_mesa') return fail('Este marco não está aguardando a Mesa.');
    if (!isCedy(u)) return fail('Só a Mesa Cedy decide o marco.', 'SEM_PERMISSAO');
    db.batch(() => {
      db.patch('cobrancas', c.id, { status: 'cancelado', canceladoEm: now(), canceladoMotivo: motivo || 'Rejeitado pela Mesa' });
      const p = c.propostaId && db.get('propostas', c.propostaId);
      if (p && p.status === 'pendente') db.patch('propostas', p.id, { status: 'rejeitada', decididoPor: A.user(userId).nome, decididoEm: now(), motivo: motivo || null });
      ledger.append({ actor: A.user(userId), acao: 'cobranca.regua_cancelada', entidade: { kind: 'operacao', id: c.opId }, classe: 'R1', resumo: `Mesa dispensou o marco ${fdia(c.dia)} da régua em ${c.opId}${motivo ? ': ' + motivo : ''}` });
    });
    return ok();
  };

  /** Cancela marcos pendentes e apoios de operações que deixaram de estar vencidas (liquidação, recompra). */
  PV.sincronizar = function () {
    const t = now();
    db.batch(() => {
      const porOp = {};
      db.where('cobrancas', (c) => c.status === 'aguarda_mesa').forEach((c) => {
        const op = db.get('operacoes', c.opId);
        if (op && ABERTAS.includes(op.status) && !op.repactuada) return;
        const motivo = op && op.repactuada ? 'Acordo de repactuação vigente' : 'Operação encerrada';
        db.patch('cobrancas', c.id, { status: 'cancelado', canceladoEm: t, canceladoMotivo: motivo });
        const p = c.propostaId && db.get('propostas', c.propostaId); if (p && p.status === 'pendente') db.patch('propostas', p.id, { status: 'expirada', decididoPor: 'Sistema', decididoEm: t, motivo });
        (porOp[c.opId] = porOp[c.opId] || []).push(fdia(c.dia));
      });
      Object.keys(porOp).forEach((opId) => ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'cobranca.regua_cancelada', entidade: { kind: 'operacao', id: opId }, classe: 'R1', resumo: `Régua encerrada em ${opId}: marco(s) ${porOp[opId].join(', ')} cancelado(s) porque a operação foi encerrada ou entrou em acordo de repactuação` }));
      db.where('apoiosCobranca', (a) => a.status !== 'encerrado').forEach((a) => {
        const op = db.get('operacoes', a.opId); if (op && VENCIDAS.includes(op.status)) return;
        db.patch('apoiosCobranca', a.id, { status: 'encerrado', encerradoEm: t, encerradoPor: null, resumoEncerramento: 'Operação regularizada: apoio encerrado automaticamente.' });
        ledger.append({ ts: t, actor: A.sistema('Relógio'), acao: 'cobranca.apoio_encerrado', entidade: { kind: 'operacao', id: a.opId }, classe: 'R1', resumo: `Apoio à cobrança de ${a.opId} encerrado: operação regularizada` });
      });
    });
  };

  /* ------------------------------ apoio à cobrança ----------------------- */
  const nextApoioId = () => 'CA-' + String(db.all('apoiosCobranca').length + 1).padStart(4, '0');
  PV.apoiosDe = (opId) => db.where('apoiosCobranca', (a) => a.opId === opId).sort((a, b) => b.solicitadoEm - a.solicitadoEm);
  PV.apoioAtivo = (opId) => PV.apoiosDe(opId).find((a) => a.status !== 'encerrado') || null;
  PV.CONTATO_ROTULO = { soCedente: 'Só o cedente', cedenteESacado: 'Cedente e sacado', sacadoReforcado: 'Sacado, com confirmação reforçada' };

  /** O contato ao sacado exige confirmação reforçada em programa silencioso ou no modo reforçado. */
  PV.exigeReforco = function (op, modo) { return modo !== 'soCedente' && (PV.silencioso(op) || modo === 'sacadoReforcado'); };

  PV.pedirApoio = function ({ opId, userId, contatoSacado, confirmacaoReforcada, observacao, acoes }) {
    const op = db.get('operacoes', opId); const u = db.get('users', userId);
    if (!op || !u) return fail('Dados inválidos.');
    if (u.orgId !== op.financiadorId) return fail('Só o financiador da operação pede o apoio à cobrança.', 'SEM_PERMISSAO');
    if (!E.pac || !E.pac.contratado(op.financiadorId, 'apoio-cobranca')) return fail('Seu contrato não inclui o apoio da Cedy à cobrança. Contrate o anexo em Contratos e termos.', 'APOIO_NAO_CONTRATADO');
    if (!VENCIDAS.includes(op.status) || PV.diasAtraso(op) < 1) return fail('O apoio à cobrança vale só para operação vencida.', 'NAO_VENCIDA');
    if (PV.apoioAtivo(opId)) return fail('Já existe um pedido de apoio em andamento para esta operação.', 'APOIO_ABERTO');
    const ctx = { op };
    const modo = contatoSacado || P.get('posvenc.apoio.contatoSacado', ctx);
    if (!PV.CONTATO_ROTULO[modo]) return fail('Escolha quem a Cedy pode contatar.');
    if (PV.exigeReforco(op, modo) && !confirmacaoReforcada) return fail('Contatar o sacado encerra o silêncio do programa. Confirme de forma reforçada para continuar.', 'CONFIRMACAO_REFORCADA');
    const permitidas = (P.get('posvenc.apoio.acoesPermitidas', ctx) || []).map((x) => x.acao);
    const sel = Array.isArray(acoes) && acoes.length ? acoes.filter((a) => permitidas.includes(a)) : permitidas;
    if (!sel.length) return fail('Nenhuma ação de apoio está permitida para esta operação.');
    const sla = P.get('posvenc.apoio.slaHoras', ctx);
    const quebra = modo !== 'soCedente' && PV.silencioso(op);
    let a;
    db.batch(() => {
      a = db.put('apoiosCobranca', { id: nextApoioId(), opId, finId: op.financiadorId, cedenteId: op.cedenteId, sacadoId: PV.sacadoDe(op), solicitadoPor: userId, solicitadoEm: now(), contatoSacado: modo, confirmacaoReforcada: !!confirmacaoReforcada,
        silencioso: PV.silencioso(op), quebraSilencio: quebra, acoes: sel, observacao: String(observacao || '').trim(), status: 'aberto', slaAte: E.slaAte(now(), sla), contatos: [], diasAtrasoPedido: PV.diasAtraso(op), saldoPedido: E.saldoAberto(op) });
      ledger.append({ actor: A.user(userId), acao: 'cobranca.apoio_pedido', entidade: { kind: 'operacao', id: opId }, classe: 'R2',
        resumo: `${nomeOrg(op.financiadorId)} pediu o apoio da Cedy à cobrança de ${opId} (contato: ${PV.CONTATO_ROTULO[modo].toLowerCase()}${quebra ? '; quebra o silêncio do programa' : ''})`,
        snapshot: { tela: 'Pedido de apoio à cobrança', contatoSacado: PV.CONTATO_ROTULO[modo], confirmacaoReforcada: !!confirmacaoReforcada, avisoExibido: quebra ? 'Contatar o sacado encerra o silêncio do programa.' : null, acoes: sel.join(', '), observacao: String(observacao || '').trim() || null, termos: E.pac.versoesResumo([op.financiadorId]).join(' · ') } });
      notify.send({ to: { role: 'ops' }, tipo: 'alerta', classe: 'operacional', titulo: `Apoio à cobrança pedido: ${opId}`, corpo: `${nomeOrg(op.financiadorId)} pediu apoio. Atender até ${fmt.datetime(a.slaAte)}.`, link: '/ops/cobranca' });
    });
    return ok({ apoio: a });
  };

  /** Modelos de texto do contato (determinísticos; o destino só vê o que lhe cabe). */
  PV.modelosContato = function (apoio, destino) {
    const op = db.get('operacoes', apoio.opId); if (!op) return [];
    const ab = abertos(op); const num = ab.map((t) => t.numero).join(', ');
    const venc = fmt.date(PV.vencimento(op)); const saldo = brl(E.saldoAberto(op)); const dias = PV.diasAtraso(op);
    if (destino === 'sacado') {
      const l = [{ id: 'lembrete', acao: 'lembrete', label: 'Lembrete cordial', texto: `Identificamos em aberto o(s) título(s) ${num}, com vencimento em ${venc}. Se o pagamento já foi feito, envie o comprovante; se não, pedimos que regularize.` }];
      if (apoio.acoes.includes('contato')) l.push({ id: 'contato', acao: 'contato', label: 'Contato para entender o atraso', texto: `Gostaríamos de entender o motivo do atraso do(s) título(s) ${num}, vencido(s) em ${venc}, e combinar uma data de pagamento.` });
      return l;
    }
    const l = [{ id: 'aviso', acao: 'lembrete', label: 'Aviso ao cedente', texto: `${op.id} está vencida há ${dias} dia(s), com saldo em aberto de ${saldo}. Pedimos que acompanhe o pagamento com o sacado e nos informe uma data prevista.` }];
    if (apoio.acoes.includes('contato')) l.push({ id: 'contato', acao: 'contato', label: 'Contato para alinhar o pagamento', texto: `Entramos em contato para alinhar o pagamento de ${op.id}, vencida em ${venc}. Há alguma dificuldade que possamos ajudar a resolver?` });
    if (apoio.acoes.includes('acordo')) l.push({ id: 'acordo', acao: 'acordo', label: 'Propor prorrogação ou acordo', texto: `O financiador aceita avaliar uma prorrogação ou acordo para ${op.id}. Informe uma proposta de data e forma de pagamento.` });
    return l;
  };

  PV.registrarContato = function ({ apoioId, destino, texto, userId, acao }) {
    const a = db.get('apoiosCobranca', apoioId); const u = db.get('users', userId);
    if (!a || a.status === 'encerrado') return fail('Pedido de apoio não encontrado ou já encerrado.');
    if (!isCedy(u)) return fail('Só a Mesa Cedy registra o contato.', 'SEM_PERMISSAO');
    if (!['cedente', 'sacado'].includes(destino)) return fail('Escolha o destino do contato.');
    if (destino === 'sacado' && a.contatoSacado === 'soCedente') return fail('Este pedido autoriza contato só com o cedente.', 'DESTINO_NAO_PERMITIDO');
    const acaoReg = acao || 'contato';
    if (!a.acoes.includes(acaoReg)) return fail('Esta ação não está permitida para este pedido.', 'ACAO_NAO_PERMITIDA');
    if (!texto || String(texto).trim().length < 10) return fail('Descreva o contato (mínimo de 10 caracteres).');
    const op = db.get('operacoes', a.opId); if (!op) return fail('Operação não encontrada.');
    const orgDest = destino === 'cedente' ? op.cedenteId : a.sacadoId; const ts = now();
    db.batch(() => {
      const e = ledger.append({ actor: A.user(userId), acao: 'cobranca.apoio_contato', entidade: { kind: 'operacao', id: a.opId }, classe: 'R1',
        resumo: `Mesa registrou contato (${acaoReg}) com ${destino === 'cedente' ? 'o cedente' : 'o sacado'} ${nomeOrg(orgDest)}, a pedido do financiador ${nomeOrg(a.finId)}`, detalhe: { apoioId, destino, acao: acaoReg, texto: String(texto).trim() } });
      db.patch('apoiosCobranca', a.id, (x) => ({ status: 'em_andamento', contatos: x.contatos.concat([{ id: 'ct-' + (x.contatos.length + 1), ts, destino, acao: acaoReg, texto: String(texto).trim(), userId, ledgerId: e.id }]) }));
      if (destino === 'cedente') notify.send({ to: { orgId: orgDest }, tipo: 'alerta', classe: 'obrigatoria', titulo: `A Cedy entrou em contato sobre ${a.opId}`, corpo: `A pedido do financiador, a Cedy entrou em contato sobre a operação ${a.opId}, vencida e sem liquidação. ${String(texto).trim()}`, link: '/cedente/operacoes/' + a.opId });
      else { const ab = abertos(op).filter((t) => t.sacadoId === orgDest); notify.send({ to: { orgId: orgDest }, tipo: 'alerta', classe: 'operacional', titulo: 'Contato da Cedy sobre título vencido', corpo: `A pedido do financiador do título, a Cedy entrou em contato sobre ${ab.map((t) => t.numero).join(', ') || 'título vencido'}, vencido em ${fmt.date(PV.vencimento(op))}. Se o pagamento já foi feito, desconsidere.`, link: '/sacado/pagamentos' }); }
      notify.send({ to: { orgId: a.finId }, tipo: 'info', classe: 'operacional', titulo: `Apoio à cobrança: contato registrado em ${a.opId}`, corpo: `A Cedy registrou contato com ${destino === 'cedente' ? 'o cedente' : 'o sacado'}.`, link: '/financiador/operacoes/' + a.opId });
    });
    return ok();
  };

  PV.encerrarApoio = function ({ apoioId, userId, resumo }) {
    const a = db.get('apoiosCobranca', apoioId); const u = db.get('users', userId);
    if (!a || a.status === 'encerrado') return fail('Pedido de apoio não encontrado ou já encerrado.');
    if (!u || !(isCedy(u) || u.orgId === a.finId)) return fail('Sem permissão para encerrar este apoio.', 'SEM_PERMISSAO');
    db.batch(() => {
      db.patch('apoiosCobranca', a.id, { status: 'encerrado', encerradoEm: now(), encerradoPor: userId, resumoEncerramento: String(resumo || '').trim() || 'Encerrado.' });
      ledger.append({ actor: A.user(userId), acao: 'cobranca.apoio_encerrado', entidade: { kind: 'operacao', id: a.opId }, classe: 'R1', resumo: `Apoio à cobrança de ${a.opId} encerrado${resumo ? ': ' + String(resumo).trim() : ''}` });
      if (u.orgId !== a.finId) notify.send({ to: { orgId: a.finId }, tipo: 'info', classe: 'operacional', titulo: `Apoio à cobrança encerrado: ${a.opId}`, corpo: String(resumo || 'A Mesa encerrou o apoio.'), link: '/financiador/operacoes/' + a.opId });
    });
    return ok();
  };

  /* ----------------------------- linha do tempo -------------------------- */
  /**
   * Dados da linha do tempo do atraso (sem DOM). perspectiva: 'cedente' | 'financiador' | 'mesa'.
   * itens: [{ts, icon, tone, title, text, actor, futuro}] por data; proximo: quem age agora.
   */
  PV.linhaDoTempo = function (op, perspectiva) {
    const t = now(); const itens = []; const v = PV.vencimento(op); const ver = perspectiva || 'cedente';
    const quem = (c) => (c.status === 'cancelado' ? 'Cancelado' : c.responsavel === 'mesa' ? (c.status === 'aguarda_mesa' ? 'Aguardando a Mesa' : 'Executado pela Mesa') : c.responsavel === 'financiador' ? 'Tarefa do financiador' : 'Enviado pelo agente de cobrança');
    if (v != null) itens.push({ ts: v, icon: 'calendar', tone: 'amber', title: `Vencimento em ${fmt.date(v)}`, text: `Saldo em aberto ${brl(E.saldoAberto(op))}`, futuro: v > t });
    const cobs = db.where('cobrancas', (c) => c.opId === op.id && !(ver === 'cedente' && c.acao === 'alerta_financiador'));
    cobs.forEach((c) => itens.push({ ts: c.status === 'aguarda_mesa' ? c.previstoPara : c.ts, icon: c.status === 'cancelado' ? 'x' : c.status === 'aguarda_mesa' ? 'hourglass' : 'send', tone: c.status === 'enviado' ? 'green' : c.status === 'aguarda_mesa' ? 'amber' : 'neutral', title: `${fdia(c.dia)}: ${PV.rotuloAcaoCurto(c.acao)}`, text: quem(c), actor: c.responsavel === 'agente' ? 'Agente de cobrança' : c.responsavel === 'mesa' ? 'Mesa Cedy' : 'Financiador' }));
    if (ABERTAS.includes(op.status) && v != null) PV.marcos(op).forEach((m) => {
      if (m.dia <= 0 || (ver === 'cedente' && m.acao === 'alerta_financiador')) return;
      if (cobs.some((c) => c.dia === m.dia && c.acao === m.acao) || db.where('cobrancas', (c) => c.opId === op.id && c.dia === m.dia && c.acao === m.acao)[0]) return;
      const prev = previsto(v, m); if (prev <= t) return;
      itens.push({ ts: prev, icon: 'clock', tone: 'neutral', title: `${fdia(m.dia)}: ${PV.rotuloAcaoCurto(m.acao)}`, text: `Previsto, responsável: ${m.responsavel === 'agente' ? 'agente de cobrança' : m.responsavel === 'mesa' ? 'Mesa' : 'financiador'}`, futuro: true });
    });
    const car = PV.carencia(op);
    if (car.dias > 0 && car.liberaEm) itens.push({ ts: car.liberaEm, icon: 'lock', tone: 'neutral', title: `Fim da carência de ${car.dias} dia(s)`, text: 'A partir daqui o financiador pode acionar o regresso.', futuro: car.liberaEm > t });
    const r = op.recompra;
    if (op.regressoAcionado && r) {
      itens.push({ ts: r.acionadoEm || r.ts || t, icon: 'rotate-ccw', tone: 'red', title: r.origem === 'quebra_acordo' ? 'Regresso voltou: o acordo foi quebrado' : 'Regresso acionado pelo financiador', text: `Recompra de ${brl(r.valor)}${r.multaPct != null ? ' (saldo, multa e mora)' : r.origem === 'quebra_acordo' ? ' (saldo restante do acordo e juros vencidos)' : ''}` });
      if (r.status !== 'repactuada') itens.push({ ts: r.ate, icon: 'flag', tone: r.status === 'paga' ? 'green' : 'red', title: r.status === 'paga' ? `Recompra paga em ${fmt.date(r.pagaEm)}` : `Prazo da recompra: ${fmt.date(r.ate)}`, text: r.status === 'paga' ? null : `${r.prazoDiasUteis ? r.prazoDiasUteis + ' dias úteis depois da notificação' : 'Prazo do aceite'}`, futuro: r.status !== 'paga' && r.ate > t });
    }
    PV.apoiosDe(op.id).forEach((a) => {
      if (ver !== 'cedente') itens.push({ ts: a.solicitadoEm, icon: 'handshake', tone: 'blue', title: 'Apoio à cobrança pedido', text: `Contato: ${PV.CONTATO_ROTULO[a.contatoSacado].toLowerCase()}${ver === 'mesa' && a.observacao ? ' · ' + a.observacao : ''}`, actor: nomeOrg(a.finId) });
      a.contatos.forEach((c) => {
        if (ver === 'cedente') itens.push({ ts: c.ts, icon: 'phone', tone: 'blue', title: `A pedido do financiador, a Cedy entrou em contato em ${fmt.date(c.ts)}`, text: c.destino === 'cedente' ? 'Contato com você.' : 'Contato com o sacado.', actor: 'Mesa Cedy' });
        else itens.push({ ts: c.ts, icon: 'phone', tone: 'blue', title: `Contato registrado com ${c.destino === 'cedente' ? 'o cedente' : 'o sacado'}`, text: ver === 'mesa' ? c.texto : null, actor: 'Mesa Cedy' });
      });
      if (a.status === 'encerrado' && ver !== 'cedente') itens.push({ ts: a.encerradoEm, icon: 'circle-check', tone: 'neutral', title: 'Apoio encerrado', text: a.resumoEncerramento });
    });
    itens.sort((x, y) => x.ts - y.ts);
    return { itens, proximo: PV.proximo(op) };
  };

  /** Quem age agora. */
  PV.proximo = function (op) {
    const r = op.recompra;
    if (r && r.status === 'devida') return { quem: 'cedente', texto: `Cedente: pagar a recompra de ${brl(r.valor)} até ${fmt.date(r.ate)}`, ate: r.ate };
    if (r && r.status === 'paga') return null;
    const apoio = PV.apoioAtivo(op.id);
    if (apoio && !apoio.contatos.length) return { quem: 'mesa', texto: `Mesa: atender o pedido de apoio à cobrança até ${fmt.datetime(apoio.slaAte)}`, ate: apoio.slaAte };
    const pend = db.where('cobrancas', (c) => c.opId === op.id && c.status === 'aguarda_mesa')[0];
    if (pend) return { quem: 'mesa', texto: `Mesa: ${PV.rotuloAcaoCurto(pend.acao).toLowerCase()} (${fdia(pend.dia)} da régua)`, ate: null };
    if (!op.regresso) return { quem: 'mesa', texto: 'Mesa: operação sem regresso, a cobrança segue com a Mesa e o financiador', ate: null };
    const car = PV.carencia(op);
    if (car.ativa) return { quem: 'financiador', texto: `Financiador: o regresso fica disponível a partir de ${fmt.date(car.liberaEm)}`, ate: car.liberaEm };
    return { quem: 'financiador', texto: 'Financiador: decidir se aciona o regresso ou aguarda o sacado', ate: null };
  };

  /* -------------------------------- tempo -------------------------------- */
  PV.tick = function () { db.batch(() => { PV.reguaTick(); PV.sincronizar(); }); };
  const tick0 = E.tick;
  E.tick = function () { tick0(); try { PV.tick(); } catch (e) { console.error('posvenc.tick', e); } };
  const resolver0 = E.resolverCaso;
  E.resolverCaso = function (...args) { const r = resolver0.apply(E, args); try { PV.sincronizar(); } catch (e) { console.error(e); } return r; };

  E.protegerLeitura(PV, ['liberarExcecao', 'pedirApoio', 'registrarContato', 'encerrarApoio', 'executarMarco', 'rejeitarMarco']);
})();
