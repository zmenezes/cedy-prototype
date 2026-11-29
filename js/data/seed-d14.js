/* Cedy, dados de exemplo da fundação D14: pacote contratual (módulos, aceites do histórico, versão futura do anexo de preços) e
   alguns valores de parâmetros em níveis diferentes, para a tela única mostrar origem. Roda ao fim de seedCom, com o relógio em C.clock.start. */
(function () {
  const C = window.Cedy;
  (C.seedComExtras = C.seedComExtras || []).push(function (S) {
    const E = C.engine; const db = C.store.db; const T = C.cal.spTs;
    E.pac.semear(S);
    // exemplos de hierarquia (todos vigentes antes do presente, sem aprovação pendente)
    const put = (paramId, nivel, alvoId, valor, quando, motivo, por) => db.put('parametros', { id: 'PV-' + String(db.all('parametros').length + 1).padStart(4, '0'), paramId, nivel, alvoId, valor, vigenteDesde: quando, criadoEm: quando - 86400000, criadoPor: por || 'u-super-1', motivo, aprovacaoId: null, aplicadoEm: quando });
    // Banco Prisma exige regresso com prazo de recompra menor (valor da organização vence o programa)
    put('regresso.prazoRecompraDiasUteis', 'org', 'f-prisma', 3, T(2026, 9, 1, 0, 0), 'Política do Banco Prisma: recompra em 3 dias úteis.');
  });
})();
