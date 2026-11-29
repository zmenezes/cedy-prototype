/* =========================================================================
   Cedy, pacote contratual modular versionado (D14).
   Contrato-mãe + anexos, cada módulo com versão, vigência, quem aceitou e quando.
   Aceite único por versão (sem checkbox na publicação nem no aceite da oferta):
   o botão confirma, com resumo, versão dos termos em vigor e snapshot na trilha.
   TEXTOS ILUSTRATIVOS: o conteúdo jurídico definitivo depende do parecer (P13, P21, P49).

   API (Cedy.engine.pac):
     modulos()                          módulos com a versão vigente
     versaoVigente(moduloId, ts)        { versao, vigenteDesde, clausulas, ... }
     escopoDe(org)                      módulos que se aplicam à organização
     estado(orgId)                      [{modulo, versao, aceite|null, status:'aceito'|'pendente'|'futura'|'opcional'|'contratado'}]
     pendentes(orgId)                   módulos obrigatórios com versão vigente não aceita
     bloqueios(orgId)                   pendentes que bloqueiam operar
     aceitar({orgId,userId,moduloId})   registra o aceite da versão vigente
     contratar / descontratar           módulos opcionais (apoio à cobrança)
     publicarVersao({...})              nova versão com vigência futura (aprovação dupla)
     versoesResumo(orgIds)              texto "Termos de uso v1.0 · ..." para snapshots
     texto(versao) / resumo(versao)     cláusulas e resumo com {{p:parametro}} e {{r:chave}} (prazos da premiação) resolvidos
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const { db, ledger, notify } = C.store;
  const { fmt, cal } = C;
  const E = C.engine;
  const A = E.actors;
  const now = () => C.clock.now();
  const fail = (erro, codigo) => ({ ok: false, erro, codigo });
  const ok = (extra) => Object.assign({ ok: true }, extra || {});

  const K = (E.pac = {});
  const AVISO = 'Texto ilustrativo do protótipo. O modelo definitivo depende de parecer jurídico (P13, P21, P49).';

  /** Catálogo (semente). Cada módulo nasce na versão 1.0, vigente desde 01/08/2026. */
  K.CATALOGO = [
    { id: 'termos-uso', titulo: 'Termos de uso e privacidade', escopo: ['cedente', 'financiador', 'sacado', 'originador'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['Conta pessoal e intransferível, com 2FA obrigatório.', 'De 1 a 3 administradores por empresa.', 'Dados tratados só para KYC, crédito, conciliação e cobrança, com o mínimo compartilhado com cada contraparte.', 'Registros guardados como evidência pelo prazo de retenção; o produto não declara efeito contratual do registro.'],
      clausulas: [['Uso da conta', 'A conta é pessoal. A empresa responde pelos usuários que cadastra e deve revogar acessos em até 1 dia útil.'], ['Privacidade', 'Tratamos dados de empresa, sócios e usuários para identificação, análise de crédito, conciliação e cobrança. Pedidos de acesso, correção ou exclusão seguem pelo canal Falar com a Mesa.'], ['Registro e evidência', 'Mensagens, aceites e decisões ficam registrados e guardados pelo prazo de retenção. O registro é evidência auditável; seu efeito jurídico depende do contrato e de parecer.']] },
    { id: 'contrato-mae-cedente', titulo: 'Contrato-mãe do cedente', escopo: ['cedente'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['A Cedy é marketplace: conecta cedente e financiador, não custodia dinheiro e não é parte da cessão.', 'A modalidade (com ou sem regresso) é a que aparece na tela antes do aceite; na omissão vale com regresso.', 'Prazo de recompra, multa e mora são os do programa, vigentes na data do aceite e congelados nessa operação.', 'O financiador pode contratar o apoio da Cedy à cobrança; a Cedy pode então contatar o cedente e, conforme o programa, o sacado.', 'Fechar operação por fora da plataforma com contraparte conhecida nela é vedado.'],
      clausulas: [['Natureza do serviço', 'A Cedy intermedia a antecipação de recebíveis. Cessão e pagamento ocorrem entre cedente e financiador; a Cedy não recebe nem retém valores.'], ['Regresso e recompra', 'Com regresso, se o sacado não pagar, o cedente recompra o saldo em {{p:regresso.prazoRecompraDiasUteis}} dias úteis depois de notificado, com multa de {{p:regresso.multaPct}} e mora de {{p:regresso.moraPctAm}} (valores do programa vigente no aceite; juros desde o dia seguinte ao vencimento).'], ['Apoio à cobrança', 'O financiador pode contratar o apoio da Cedy à cobrança, acionado caso a caso. O cedente é apenas informado de que a Cedy pode contatá-lo e, conforme o programa, o sacado.'], ['Lastro', 'O cedente declara que os títulos são lícitos, existem, decorrem de venda efetiva e não estão cedidos a terceiros.'], ['Operações por fora', 'É vedado fechar fora da plataforma operação com contraparte conhecida nela, nos termos do anexo de preços.']] },
    { id: 'modelo-cessao', titulo: 'Modelo de cessão de créditos', escopo: ['cedente', 'financiador'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['Instrumento bilateral entre cedente e financiador, assinado com ICP-Brasil.', 'A titularidade passa no momento definido pelo programa (padrão: no pagamento).', 'Pagamento direto na conta de liquidação do cedente.'],
      clausulas: [['Partes e objeto', 'Cedente e cessionário (financiador). Objeto: os títulos listados na operação, pelo preço líquido aceito.'], ['Titularidade', 'O crédito passa ao cessionário {{p:titularidade.momento}}.'], ['Assinatura', 'Assinatura qualificada ICP-Brasil das duas partes, sem rebaixamento do nível.']] },
    { id: 'contrato-mae-financiador', titulo: 'Contrato-mãe do financiador', escopo: ['financiador'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['A decisão de crédito é exclusivamente do financiador; notas e classificações da Cedy são informativas, não são garantia.', 'A Cedy não é parte da cessão nem garante o pagamento.', 'Cobrança do sacado é do financiador; a Cedy apoia somente se o anexo de apoio à cobrança estiver contratado.'],
      clausulas: [['Decisão de crédito', 'O financiador decide por sua conta e risco. Dossiê, notas e classificações da Cedy, inclusive o rating, são informativos.'], ['Pagamento', 'O financiador paga direto ao cedente, na conta de liquidação, até o limite do corte (aceite até 14h30 paga até 17h do mesmo dia útil).'], ['Cobrança', 'A cobrança do sacado é do financiador. O apoio da Cedy depende do anexo opcional.']] },
    { id: 'precos-financiador', titulo: 'Anexo de preços do financiador', escopo: ['financiador'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['Taxa de serviço (TS) sobre o spread da SELIC, com piso, faturada por boleto mensal.', 'Taxa de acesso com carência e isenção no mês com operação paga.', 'Mudanças valem só para novas operações, com vigência futura.'],
      clausulas: [['Taxa de serviço', 'A TS é um percentual do spread sobre a SELIC (SELIC vigente {{p:cfg.selicAa}}), com piso de {{p:cfg.tsPiso}} ou {{p:cfg.tsPisoPctAm}} do valor, o que for maior.'], ['Taxa de acesso', 'Taxa de acesso de {{p:cfg.taxaAcessoMensal}} por mês, com carência de {{p:cfg.carenciaMeses}} meses e isenção no mês com ao menos uma operação paga.'], ['Alterações', 'Alterações de preço só por nova versão deste anexo, com vigência futura e aviso prévio.']] },
    { id: 'apoio-cobranca', titulo: 'Anexo de apoio à cobrança (opcional)', escopo: ['financiador'], obrigatorio: false, bloqueia: false, adesao: 'opcional',
      resumo: ['Serviço contratado pelo financiador, desativado por padrão.', 'Acionado caso a caso em operação vencida; a Cedy age em nome do financiador.', 'Ações: lembretes e contato amigável registrado com o cedente e, conforme o programa, com o sacado.', 'Protesto, negativação e medida judicial ficam fora da plataforma.'],
      clausulas: [['Serviço', 'Mediante pedido do financiador em operação vencida, a Cedy tenta contato com o cedente e, conforme o programa, com o sacado, e registra cada contato na trilha.'], ['Limites', 'A Cedy não propõe acordo sem pedido do financiador e não realiza protesto, negativação ou medida judicial.'], ['Programas silenciosos', 'Em programa silencioso o padrão é contatar só o cedente; contatar o sacado quebra o silêncio e exige confirmação reforçada do financiador.']] },
    { id: 'consulta-scr', titulo: 'Autorização de consulta ao SCR', escopo: ['cedente'], obrigatorio: true, bloqueia: false, adesao: 'obrigatoria',
      resumo: ['Autoriza a consulta ao Sistema de Informações de Crédito do Banco Central por parceiro autorizado.', 'Usada para análise de limite e rating, com o mínimo de dados.'],
      clausulas: [['Autorização', 'O cedente autoriza a consulta ao SCR por parceiro autorizado, para análise de limite e crédito, pelo prazo do contrato.']] },
    { id: 'contrato-originador', titulo: 'Contrato do originador', escopo: ['originador'], obrigatorio: true, bloqueia: true, adesao: 'obrigatoria',
      resumo: ['Premiação de indicação e de gestão sobre a TS das empresas indicadas.', 'Relatório no {{r:relatorioTxt}}, contestação em {{r:contestacaoTxt}}, pagamento no {{r:pagamentoTxt}} do mês seguinte.', 'Um nível de subparceiros, com split congelado por competência.'],
      clausulas: [['Premiação', 'Indicação de {{p:cfg.premiacaoIndicacao}} da TS por {{p:cfg.premiacaoJanelaMeses}} meses desde a primeira operação paga, mais gestão de {{p:cfg.premiacaoGestao}} enquanto o indicado estiver ativo.'], ['Prazos', 'Relatório no {{r:relatorioTxt}}, contestação em até {{r:contestacaoTxt}} e pagamento no {{r:pagamentoTxt}} do mês seguinte, com mínimo de {{p:cfg.premiacaoMinima}}.']] },
  ];

  const mod = (id) => db.get('modulosContrato', id);
  K.modulos = () => db.all('modulosContrato');
  K.versaoVigente = function (moduloId, ts) {
    const m = mod(moduloId); if (!m) return null; ts = ts || now();
    return (m.versoes || []).filter((v) => v.vigenteDesde <= ts).sort((a, b) => b.vigenteDesde - a.vigenteDesde)[0] || null;
  };
  K.proximaVersao = function (moduloId, ts) {
    const m = mod(moduloId); if (!m) return null; ts = ts || now();
    return (m.versoes || []).filter((v) => v.vigenteDesde > ts).sort((a, b) => a.vigenteDesde - b.vigenteDesde)[0] || null;
  };
  K.escopoDe = (org) => K.modulos().filter((m) => org && (m.escopo || []).includes(org.kind === 'originador' ? 'originador' : org.kind));
  K.aceiteDe = (orgId, moduloId, versao) => db.where('aceitesContrato', (a) => a.orgId === orgId && a.moduloId === moduloId && (!versao || a.versao === versao)).sort((a, b) => b.ts - a.ts)[0] || null;

  /** Estado de cada módulo para a organização. */
  K.estado = function (orgId) {
    const org = db.get('orgs', orgId); if (!org) return [];
    return K.escopoDe(org).map((m) => {
      const v = K.versaoVigente(m.id); const prox = K.proximaVersao(m.id);
      const ac = v ? K.aceiteDe(orgId, m.id, v.versao) : null; const ultimo = K.aceiteDe(orgId, m.id);
      let status;
      if (m.adesao === 'opcional') status = ultimo && !ultimo.revogadoEm ? 'contratado' : 'opcional';
      else status = ac ? 'aceito' : 'pendente';
      return { modulo: m, versao: v, proxima: prox, aceite: ac, ultimo, status };
    });
  };
  K.pendentes = (orgId) => K.estado(orgId).filter((e) => e.status === 'pendente');
  K.bloqueios = function (orgId) {
    const org = db.get('orgs', orgId); if (!org || org.status !== 'ativo') return [];
    if (!E.par.get('contrato.reaceiteAoMudarVersao')) return [];
    return K.pendentes(orgId).filter((e) => e.modulo.bloqueia);
  };
  /** Mensagem padrão de bloqueio, ou null. */
  K.bloqueioMsg = function (orgId) {
    const b = K.bloqueios(orgId); if (!b.length) return null;
    return `Há termos para aceitar em Contratos e termos antes de operar: ${b.map((e) => e.modulo.titulo + ' v' + e.versao.versao).join(', ')}.`;
  };

  K.aceitar = function ({ orgId, userId, moduloId, snapshotTela }) {
    const org = db.get('orgs', orgId); const u = db.get('users', userId); const m = mod(moduloId);
    if (!org || !u || !m) return fail('Dados inválidos.');
    if (u.orgId !== orgId) return fail('O usuário não pertence a esta organização.');
    if (u.perfil !== 'admin') return fail('O aceite de contrato é do administrador da empresa.', 'SEM_PERMISSAO');
    if (!(m.escopo || []).includes(org.kind)) return fail('Este módulo não se aplica à organização.');
    const v = K.versaoVigente(moduloId); if (!v) return fail('Sem versão vigente.');
    if (K.aceiteDe(orgId, moduloId, v.versao) && m.adesao !== 'opcional') return fail('Esta versão já foi aceita.');
    const ac = db.put('aceitesContrato', { id: 'AC-' + String(db.all('aceitesContrato').length + 1).padStart(5, '0'), orgId, userId, moduloId, versao: v.versao, ts: now(), hash: C.store.hash(moduloId + v.versao + orgId + now()).toUpperCase(), tipo: m.adesao === 'opcional' ? 'contratacao' : 'aceite' });
    ledger.append({ actor: A.user(userId), acao: m.adesao === 'opcional' ? 'contrato.contratado' : 'contrato.aceito', entidade: { kind: 'org', id: orgId }, classe: 'R3',
      resumo: `${org.fantasia || org.nome} ${m.adesao === 'opcional' ? 'contratou' : 'aceitou'} ${m.titulo} v${v.versao}`,
      snapshot: Object.assign({ tela: 'Contratos e termos', modulo: m.titulo, versao: v.versao, vigenteDesde: fmt.date(v.vigenteDesde), hashAceite: ac.hash, aviso: AVISO }, snapshotTela || {}) });
    return ok({ aceite: ac });
  };
  K.descontratar = function ({ orgId, userId, moduloId, motivo }) {
    const m = mod(moduloId); const u = db.get('users', userId); const org = db.get('orgs', orgId);
    if (!m || m.adesao !== 'opcional') return fail('Módulo não é opcional.');
    if (!u || u.orgId !== orgId || u.perfil !== 'admin') return fail('Só o administrador da empresa encerra a contratação.', 'SEM_PERMISSAO');
    const ac = K.aceiteDe(orgId, moduloId); if (!ac || ac.revogadoEm) return fail('Módulo não está contratado.');
    db.patch('aceitesContrato', ac.id, { revogadoEm: now(), revogadoPor: userId, revogacaoMotivo: motivo || null });
    ledger.append({ actor: A.user(userId), acao: 'contrato.descontratado', entidade: { kind: 'org', id: orgId }, classe: 'R3', resumo: `${org.fantasia || org.nome} encerrou a contratação de ${m.titulo}${motivo ? ': ' + motivo : ''}. Vale para novos pedidos; apoios em andamento seguem até o fim.` });
    return ok();
  };
  K.contratado = function (orgId, moduloId) {
    const ac = K.aceiteDe(orgId, moduloId);
    return !!(ac && !ac.revogadoEm);
  };

  /** Resumo textual das versões em vigor que se aplicam às partes: vai para snapshots do aceite. */
  K.versoesResumo = function (orgIds) {
    const vistos = new Set(); const out = [];
    (orgIds || []).forEach((id) => { const org = db.get('orgs', id); K.escopoDe(org).filter((m) => m.adesao !== 'opcional').forEach((m) => { if (vistos.has(m.id)) return; vistos.add(m.id); const v = K.versaoVigente(m.id); if (v) out.push(`${m.titulo} v${v.versao}`); }); });
    return out;
  };
  /** Resolve {{p:parametro}} (valor vigente formatado) e {{r:chave}} (texto de prazo de E.met.regrasPremiacao). */
  const sub = (s, ctx) => String(s)
    .replace(/\{\{p:([\w.]+)\}\}/g, (_, id) => { const d = E.par.defs[id]; if (!d) return '[?]'; const v = E.par.get(id, ctx); return E.par.fmtValor(d, v); })
    .replace(/\{\{r:(\w+)\}\}/g, (_, k) => { const v = E.met.regrasPremiacao()[k]; return v === undefined ? '[?]' : v; });
  K.texto = function (versao, ctx) {
    return (versao.clausulas || []).map((cl) => ({ titulo: cl[0], texto: sub(cl[1], ctx) }));
  };
  /** Itens do resumo da versão, com os mesmos placeholders resolvidos. */
  K.resumo = function (versao, ctx) { return (versao.resumo || []).map((r) => sub(r, ctx)); };

  /** Nova versão de módulo com vigência futura: aprovação em dois passos (R3, dois Superadmins). */
  K.publicarVersao = function ({ moduloId, versao, resumo, clausulas, vigenteDesde, motivo, userId }) {
    const m = mod(moduloId); if (!m) return fail('Módulo não encontrado.');
    if (!versao || (m.versoes || []).some((v) => v.versao === versao)) return fail('Informe uma versão nova (ainda não usada).');
    const quando = Math.max(vigenteDesde || 0, cal.nextUtil(now(), 0, 0));
    const payload = { moduloId, versao, resumo: resumo || [], clausulas: clausulas || [], vigenteDesde: quando, por: userId, motivo };
    const u = db.get('users', userId);
    const r = E.solicitarAprovacao({ tipo: 'modulo_contrato', titulo: `${m.titulo}: versão ${versao}`, resumo: `Nova versão ${versao} de ${m.titulo}, vigente a partir de ${fmt.datetime(quando)}. Todos os que já aceitaram a versão anterior precisam aceitar de novo.`, payload,
      antes: { Versão: K.versaoVigente(moduloId).versao }, depois: { Versão: versao, Vigência: fmt.date(quando) }, userId, motivo });
    if (!r.ok) return r;
    if (u && u.perfil === 'superadmin') db.patch('aprovacoes', r.aprovacao.id, { assinaturas: [{ userId, ts: now(), motivo, solicitante: true }] });
    return ok({ aprovacao: r.aprovacao });
  };
  E.APROVACAO_TIPOS.modulo_contrato = { label: 'Nova versão de módulo contratual', classe: 'R3', exigeMotivo: true, dupla: true };
  E.aplicadoresAprovacao.modulo_contrato = (p) => {
    const m = mod(p.moduloId); if (!m) return;
    db.patch('modulosContrato', p.moduloId, { versoes: (m.versoes || []).concat([{ versao: p.versao, vigenteDesde: p.vigenteDesde, publicadoEm: now(), publicadoPor: p.por, resumo: p.resumo, clausulas: p.clausulas }]) });
    ledger.append({ actor: db.get('users', p.por) ? A.user(p.por) : A.sistema('Contratos'), acao: 'contrato.versao_publicada', entidade: { kind: 'modulo', id: p.moduloId }, classe: 'R3', resumo: `${m.titulo} v${p.versao} publicada, vigente desde ${fmt.datetime(p.vigenteDesde)}` });
    ['cedente', 'financiador', 'sacado', 'originador'].filter((k) => (m.escopo || []).includes(k)).forEach((k) => notify.send({ to: { role: k }, tipo: 'alerta', classe: 'obrigatoria', titulo: `Nova versão de ${m.titulo}`, corpo: `Versão ${p.versao} vigente a partir de ${fmt.date(p.vigenteDesde)}. O administrador deve aceitar em Contratos e termos.`, link: '/' + k + '/contratos' }));
  };

  /** Semente: módulos v1.0, aceites do histórico, uma versão futura do anexo de preços e o apoio à cobrança contratado por um financiador. */
  K.semear = function (S) {
    const T = cal.spTs;
    K.CATALOGO.forEach((m) => db.put('modulosContrato', { id: m.id, titulo: m.titulo, escopo: m.escopo, obrigatorio: m.obrigatorio, bloqueia: m.bloqueia, adesao: m.adesao, aviso: AVISO,
      versoes: [{ versao: '1.0', vigenteDesde: T(2026, 8, 1, 0, 0), publicadoEm: T(2026, 7, 20, 10, 0), resumo: m.resumo, clausulas: m.clausulas }] }));
    const admins = {}; db.all('users').forEach((u) => { if (u.perfil === 'admin' && !admins[u.orgId]) admins[u.orgId] = u; });
    db.all('orgs').filter((o) => o.kind !== 'cedy' && ['ativo', 'suspenso'].includes(o.status)).forEach((o) => {
      const adm = admins[o.id]; if (!adm) return;
      const base = Math.max(o.ativoDesde || 0, T(2026, 8, 1, 9, 0));
      K.escopoDe(o).filter((m) => m.adesao !== 'opcional').forEach((m, i) => {
        const v = K.versaoVigente(m.id, base + 1); if (!v) return;
        db.put('aceitesContrato', { id: 'AC-' + String(db.all('aceitesContrato').length + 1).padStart(5, '0'), orgId: o.id, userId: adm.id, moduloId: m.id, versao: v.versao, ts: base + i * 60000, hash: C.store.hash(m.id + v.versao + o.id).toUpperCase(), tipo: 'aceite' });
      });
    });
    // financiador que contratou o apoio à cobrança: Nordeste Fomento (Vértice não, o padrão é desativado)
    const nord = admins['f-nordeste'];
    if (nord) db.put('aceitesContrato', { id: 'AC-' + String(db.all('aceitesContrato').length + 1).padStart(5, '0'), orgId: 'f-nordeste', userId: nord.id, moduloId: 'apoio-cobranca', versao: '1.0', ts: T(2026, 9, 14, 11, 0), hash: C.store.hash('apoio-f-nordeste').toUpperCase(), tipo: 'contratacao' });
    // versão futura do anexo de preços: aparece como aviso até 07/12 e vira aceite pendente depois
    const pr = mod('precos-financiador');
    db.patch('modulosContrato', 'precos-financiador', { versoes: pr.versoes.concat([{ versao: '1.1', vigenteDesde: T(2026, 12, 7, 0, 0), publicadoEm: T(2026, 11, 20, 15, 0), publicadoPor: 'u-super-1', resumo: pr.versoes[0].resumo.concat(['Piso de TS descrito por operação, sem mudar o valor.']), clausulas: pr.versoes[0].clausulas }]) });
  };

  E.protegerLeitura(K, ['aceitar', 'descontratar', 'publicarVersao']);
})();
