/* Cedy, dados de exemplo seed-liquid (D11). Roda ao fim de seedCom via C.seedComExtras, com o relógio em C.clock.start.
   1) completa a titularidade das operações já existentes; 2) uma operação Confia (aviso ao sacado com confirmação de recebimento);
   3) boletos (simulados, com dígitos verificadores reais) nos títulos das operações pagas, com alguns ausentes e um divergente para o cedente corrigir. */
(function () {
  const C = window.Cedy;
  (C.seedComExtras = C.seedComExtras || []).push(function () {
    const E = C.engine; const L = E.liq; const db = C.store.db; const T = C.cal.spTs; const clock = C.clock;
    const inicio = clock.now();
    const admin = (orgId) => (db.where('users', (u) => u.orgId === orgId && u.perfil === 'admin')[0] || {}).id;
    const passo = (min) => clock.set(clock.now() + min * 60e3);
    try {
      L.backfill();

      /* ---------- operação Confia: sacado Boa Compra recebe aviso e deve confirmar ---------- */
      try {
        const ced = db.get('orgs', 'c-tecnoparts'); const uCed = 'u-tecno-1'; const uFin = 'u-nordeste-1'; const uOps = 'u-ops-1';
        clock.set(T(2026, 11, 19, 9, 0));
        const mk = (num, valor) => ({ sacadoId: 's-boacompra', tipo: 'NF-e', numero: 'NF ' + num + '/001', chave: E.gerarChave({ uf: 35, aamm: '2611', cnpj: ced.cnpj, numero: num }), cnpjEmitente: ced.cnpj, valor, emissao: T(2026, 11, 17, 10, 0), vencimento: T(2027, 1, 15, 12, 0), produto: 'confia', lastro: { xml: true, pdf: true, comprovante: true, aceiteSacado: 'aceito' } });
        const imp = E.importarTitulos({ cedenteId: ced.id, userId: uCed, itens: [mk(48300, 125000.4), mk(48301, 98000)], nomeArquivo: 'NFe_confia_liquidacao.zip' });
        if (!imp.ok) throw new Error('importação: ' + imp.erro);
        passo(95); E.decidirLote(imp.loteId, 'aprovar', { userId: uOps });
        passo(40);
        const ids = imp.titulos.filter((t) => !t.temErro).map((t) => t.id);
        const cr = E.criarOperacao({ cedenteId: ced.id, userId: uCed, tituloIds: ids, canal: 'vitrine', regresso: true, validadeH: 48 });
        if (!cr.ok) throw new Error('operação: ' + cr.erro);
        passo(25); const lr = E.darLance(cr.op.id, 'f-nordeste', 1.9, { userId: uFin }); if (!lr.ok) throw new Error('lance: ' + lr.erro);
        passo(60); const m = E.melhorLance(cr.op.id); const ar = E.aceitarLance(cr.op.id, m.id, { userId: uCed }); if (!ar.ok) throw new Error('aceite: ' + ar.erro);
        passo(12); let r = E.assinarContrato(db.get('operacoes', cr.op.id).contratoId, 'cedente', uCed); if (!r.ok) throw new Error('assinatura: ' + r.erro);
        passo(12); r = E.assinarContrato(db.get('operacoes', cr.op.id).contratoId, 'financiador', uFin); if (!r.ok) throw new Error('assinatura: ' + r.erro);
        passo(30); r = E.registrarPagamento(cr.op.id, uFin); if (!r.ok) throw new Error('pagamento: ' + r.erro);
      } catch (e) { console.warn('seed-liquid (Confia):', e && e.message ? e.message : e); }

      /* ---------- boletos ---------- */
      // exceções por operação: ausentes (índices) e divergentes (índices); 'tudo' = nenhum anexado
      const REGRAS = {
        'OP-26-0445': { ausentes: [0] }, // Aurora: um título ainda sem boleto, vence em 07/12
        'OP-26-0448': { divergentes: [1] }, // Aurora: boleto com valor diferente do título
        'OP-26-0451': { ausentes: 'tudo' }, // Aurora: nada anexado ainda, vence em fevereiro
        'OP-26-0460': { ausentes: [1, 2] }, // TecnoParts: só o primeiro anexado
        'OP-26-0461': { ausentes: 'tudo' }, // Aurora: aguardando pagamento, para o teste de anexar
        'OP-26-0462': { ausentes: 'tudo' }, 'OP-26-0463': { ausentes: 'tudo' },
      };
      db.where('operacoes', (o) => ['cessao', 'aguardando_pagamento', 'paga', 'vencida', 'parcial'].includes(o.status)).forEach((o) => {
        const cfg = L.config(o); if (cfg.comportamento !== 'A' || cfg.documento !== 'boleto') return;
        const reg = REGRAS[o.id] || {}; if (reg.ausentes === 'tudo') return;
        const uid = admin(o.cedenteId); if (!uid) return;
        clock.set(Math.min(Math.max((o.pagoEm || o.aceitaEm || inicio) + 3600e3, 0), inicio));
        o.tituloIds.forEach((tid, i) => {
          if ((reg.ausentes || []).includes(i) || ['liquidado', 'recomprado'].includes(db.get('titulos', tid).status)) return;
          const t = db.get('titulos', tid); const errado = (reg.divergentes || []).includes(i);
          const d = L.emitirDemo(tid, errado ? { valor: Math.round(t.valor * 0.97 * 100) / 100 } : {});
          const r = L.anexarBoleto({ tituloId: tid, userId: uid, linhaDigitavel: d.linhaDigitavel, nossoNumero: d.nossoNumero, valor: d.valor, vencimento: d.vencimento });
          if (!r.ok) console.warn('seed-liquid (boleto ' + tid + '):', r.erro);
          clock.set(clock.now() + 60e3);
        });
      });
    } finally { clock.set(inicio); }
  });
})();
