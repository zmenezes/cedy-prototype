/* Cedy, dados de exemplo de D13 (pós-vencimento). Roda ao fim de seedCom via C.seedComExtras, com o relógio em C.clock.start.
   Não grava nada à mão: executa a régua parametrizada sobre as operações em aberto, como o relógio faria. Para OP-26-0454 (Aurora,
   Vértice, sacado Tempus, vencida há 6 dias) o resultado é D+1 enviado (lembrete à Tempus e aviso ao cedente, em 18/11) e D+5
   aguardando a Mesa (proposta do agente de cobrança); o marco D+30 ainda não chegou. Durante o histórico do seed a régua fica
   desligada (C.seeding), para não gerar lembretes de operações antigas já encerradas. */
(function () {
  const C = window.Cedy;
  (C.seedComExtras = C.seedComExtras || []).push(function () {
    C.engine.pv.reguaTick({ seed: true });
  });
})();
