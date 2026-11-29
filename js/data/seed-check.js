/* Cedy, dados de exemplo seed-check (D12). Roda ao fim de seedCom via C.seedComExtras, com o relógio em C.clock.start.
   Notas de rating: provedor Cedy calculado pelo motor para todos os sacados; classificações próprias da Vértice (algumas diferentes
   da Cedy, duas expiradas) e uma da Nordeste; uma nota Cedy antiga e expirada da Tempus para o histórico. */
(function () {
  const C = window.Cedy;
  (C.seedComExtras = C.seedComExtras || []).push(function (S) {
    const E = C.engine; const db = C.store.db; const R = E.rating;
    const NOW = C.clock.start; const DIA = 86400000;
    const sacados = db.all('orgs').filter((o) => o.kind === 'sacado').sort((a, b) => a.id.localeCompare(b.id));

    // 1) Nota Cedy vigente de cada sacado, calculada pelo motor com a política em vigor
    sacados.forEach((s) => R.emitirCedy(s.id, { data: NOW - 5 * DIA, motivo: 'Carga inicial do provedor Cedy' }));

    // 2) Nota Cedy antiga da Tempus (expirada), antes dos atrasos recentes: histórico para o drawer "Como é calculado"
    const tempus = db.get('orgs', 's-tempus');
    if (tempus) {
      const atual = R.calcularCedy(tempus.id);
      const fatores = atual.fatores.map((f) => (f.id === 'pontualidade' ? Object.assign({}, f, { valor: 76, contribuicao: C.round2(f.peso * 76 / 100), detalhe: 'atraso médio de 4 dia(s)' }) : f));
      const score = C.round2(fatores.reduce((a, f) => a + f.contribuicao, 0));
      const data = NOW - 150 * DIA;
      const n = Object.assign({}, atual, { id: 'RT-' + String(db.all('ratings').length + 1).padStart(4, '0'), fatores, score, nota: R.letraDeScore(score), data, validadeAte: data + R.validadeDias() * DIA, calculada: undefined, motivo: 'Nota anterior à piora de pontualidade' });
      delete n.calculada;
      db.put('ratings', n);
    }

    // 3) Classificações próprias da Vértice (algumas diferem da Cedy; Cimentar e Atacadão Fortaleza ilustram a consolidação)
    const vert = (sacadoId, nota, dias) => R.definirNotaFinanciador({ finId: 'f-vertice', sacadoId, nota, userId: 'u-vertice-1', data: NOW - dias * DIA, fonte: 'Carga da carteira da Vértice (comitê de crédito)' });
    vert('s-boacompra', 'A', 20); vert('s-montrel', 'A', 20); vert('s-solaris', 'A', 20); vert('s-nexo', 'A', 20); vert('s-ferrobras', 'A', 20); vert('s-metropol', 'B', 20);
    vert('s-cimentar', 'D', 12);   // Cedy: B
    vert('s-fortaleza', 'C', 12);  // Cedy: B
    vert('s-agrovia', 'C', 130);   // expirada (validade de 90 dias)
    vert('s-tempus', 'D', 150);    // expirada
    // Nordeste Fomento: uma classificação própria vigente
    R.definirNotaFinanciador({ finId: 'f-nordeste', sacadoId: 's-boacompra', nota: 'B', userId: 'u-nordeste-1', data: NOW - 15 * DIA, fonte: 'Carga da Nordeste Fomento' });
  });
})();
