/* Cedy: dados de exemplo do agente de auditoria e determinismo (E.ia.aud). Roda ao fim de seedCom e restaura o relógio.
   Linha do tempo (tudo passa pelo motor, então há trilha, aprovações e prazos reais):
   - 05/10 e 19/10: regras de preço e de cobrança entram em sombra; 26/10: a de crédito
   - 02/11 (ciclo semanal): cobrança e preço atingem o critério e viram pedidos; 03/11 as divergências do preço
     (R2) são revisadas; 04/11 o Superadmin aprova e as duas regras passam a valer em cascata
   - 16/11: a regra de preço, em produção, cai abaixo do critério; o agente pede devolver ao LLM; 17/11 o Superadmin recusa
   - 23/11 8h (ciclo): crédito atinge o critério (pedido aberto, divergências por revisar) e o preço volta com dado novo
   - 23/11 9h: três capacidades novas (triagem, resposta informativa, rateio R3) aparecem como candidatas */
(function () {
  const C = window.Cedy;
  (C.seedComExtras = C.seedComExtras || []).push(function () {
    const E = C.engine; const AUD = E.ia.aud; const db = C.store.db; const clock = C.clock; const NOW = clock.start;
    const quando = (m, d, h, mi) => clock.set(C.cal.spTs(2026, m, d, h, mi || 0));
    const criar = (def) => db.put('capacidades', Object.assign({ modo: 'llm', registradaEm: clock.now() }, def));
    const decidir = (capId, quem, decisao, motivo) => { const m = AUD.migDe(capId); const r = E.decidirAprovacao(m.aprovacaoId, decisao, quem, motivo); if (!r.ok) throw new Error('seed-aud: ' + r.erro); };

    /* ---- capacidades que não são candidatas: precisam de LLM (com justificativa) ou já nasceram regra primeiro ---- */
    quando(9, 1, 9);
    criar({ id: 'cap-docs', agenteId: 'ag-docs', nome: 'Leitura de contrato social, cartão CNPJ e certidões', descricao: 'Extrai dados e confere consistência dos documentos do cadastro.', classe: 'R1',
      perfil: { estruturada: false, linguagemNatural: true, visao: true, variacaoSaida: 0.6 }, fracaoCusto: 1,
      justificativa: 'Os documentos chegam como PDF e imagem escaneada, sem layout fixo: ler e extrair exige visão e linguagem natural. A conferência de CNPJ ativo e da validade das certidões já é regra no motor.' });
    criar({ id: 'cap-rascunho', agenteId: 'ag-atendimento', nome: 'Rascunho de resposta ao chamado', descricao: 'Redige a resposta que a Mesa revisa e envia.', classe: 'R0',
      perfil: { estruturada: false, linguagemNatural: true, visao: false, variacaoSaida: 0.8 }, fracaoCusto: 0.4,
      justificativa: 'O texto depende da dúvida que o cliente escreveu em texto livre; um modelo de texto fixo não cobre. A pessoa da Mesa revisa e envia (assistido).' });
    criar({ id: 'cap-contato', agenteId: 'ag-atendimento', nome: 'Detecção de contato externo (telefone, e-mail, URL, @usuário)', descricao: 'Expressão regular resolve o explícito; o LLM só classifica a escrita disfarçada.', classe: 'R0',
      perfil: { estruturada: true, linguagemNatural: true, visao: false, variacaoSaida: 0.02 }, fracaoCusto: 0, modo: 'cascata', modoDesde: clock.now(), nativa: true, sim: { cobertura: 0.97 },
      justificativa: 'O resíduo é a escrita disfarçada (por exemplo, "nove nove oito"), que a expressão regular não pega. Só sinaliza ao compliance; a pessoa decide.' });
    criar({ id: 'cap-med-cal', agenteId: 'ag-calibracao', nome: 'Medição e recomendação de parâmetros (percentis e limiares)', descricao: 'Consulta os indicadores e calcula a recomendação.', classe: 'R2',
      perfil: { estruturada: true, linguagemNatural: false, visao: false, variacaoSaida: 0 }, fracaoCusto: 0, modo: 'cascata', modoDesde: clock.now(), nativa: true, sim: { cobertura: 1 } });
    criar({ id: 'cap-med-aud', agenteId: 'ag-auditoria', nome: 'Medição de qualidade e custo e classificação das capacidades', descricao: 'Consulta o ledger e o uso de IA; classifica pelo perfil de cada capacidade.', classe: 'R2',
      perfil: { estruturada: true, linguagemNatural: false, visao: false, variacaoSaida: 0 }, fracaoCusto: 0, modo: 'cascata', modoDesde: clock.now(), nativa: true, sim: { cobertura: 1 } });
    criar({ id: 'cap-red-aud', agenteId: 'ag-auditoria', nome: 'Redação da proposta e do rascunho da regra', descricao: 'Texto explicativo do pedido e rascunho da regra a partir dos casos do histórico.', classe: 'R1',
      perfil: { estruturada: false, linguagemNatural: true, visao: false, variacaoSaida: 0.7 }, fracaoCusto: 1,
      justificativa: 'O texto explicativo e o rascunho em linguagem natural exigem um modelo; a medição que sustenta a proposta é consulta, não LLM.' });

    /* ---- 05/10: preço em sombra ---- */
    quando(10, 5, 9);
    criar({ id: 'cap-preco', agenteId: 'ag-preco', nome: 'Sugestão de taxa e teto de aceite', descricao: 'Sugere a taxa e o teto de aceite ao cedente a partir do histórico de leilões.', classe: 'R2',
      perfil: { estruturada: true, linguagemNatural: false, visao: false, variacaoSaida: 0.12 }, fracaoCusto: 1,
      rascunhoRegra: { tipo: 'codigo', dono: 'Mercado (esteira D5)', resumo: 'Mediana dos fechamentos do produto nos últimos 30 dias, com ajuste de prazo e piso de amostra.', condicoes: ['Mediana e quartis dos fechamentos do mesmo produto', 'Ajuste de +0,12 p.p. acima de 90 dias e de -0,05 p.p. abaixo de 30', 'Sem amostra mínima: usa o produto vizinho'] },
      sim: { historicoCasos: 90, concordanciaAlvo: 98.4, taxaDia: 5, cobertura: 0.93, concordanciaAtiva: 96.1, residuoAtivo: 9,
        divergencias: [
          { entrada: 'Programa Premium, prazo médio de 92 dias e só 8 operações no histórico', llm: 'Teto de 1,97% a.m.', regra: 'Teto de 1,85% a.m.', explicacao: 'Amostra pequena: o LLM compensou com produtos parecidos. A regra precisa de piso de amostra e de produto vizinho.' },
          { entrada: 'Semana de choque na Selic', llm: 'Teto de 1,92% a.m.', regra: 'Teto de 1,81% a.m.', explicacao: 'A mediana de 30 dias não reagiu à mudança; o LLM ponderou o contexto. A regra precisa de janela mais curta em semana de choque.' },
          { entrada: 'Sacado novo, sem histórico', llm: 'Teto de 1,95% a.m.', regra: 'Teto de 1,86% a.m.', explicacao: 'Sem histórico do sacado a regra usa a mediana do produto; o LLM aplicou prêmio de risco.' },
        ] } });
    AUD.iniciarSombra('cap-preco', 'u-super-1');

    /* ---- 19/10: cobrança em sombra ---- */
    quando(10, 19, 9);
    criar({ id: 'cap-cobranca', agenteId: 'ag-cobranca', nome: 'Régua de lembretes de vencimento', descricao: 'Escolhe etapa, canal e texto-padrão do lembrete a sacados e cedentes antes e depois do vencimento.', classe: 'R1',
      perfil: { estruturada: true, linguagemNatural: false, visao: false, variacaoSaida: 0.04 }, fracaoCusto: 0.85,
      rascunhoRegra: { tipo: 'politica', dono: 'Mesa de Operações', resumo: 'Calendário D-3, D-1, D0, D+1 e D+3 por tipo de sacado, canal pela preferência cadastrada e texto por modelo.', condicoes: ['Dias úteis conforme o calendário bancário', 'Canal = preferência da empresa; sem preferência, e-mail', 'Texto = modelo por etapa, sem personalização livre', 'Reforço após 3 atrasos em 90 dias'] },
      sim: { historicoCasos: 60, concordanciaAlvo: 99.2, taxaDia: 11, cobertura: 0.962, concordanciaAtiva: 99.2,
        divergencias: [
          { entrada: 'Título vencido há 6 dias, com 3 atrasos em 120 dias', llm: 'Lembrete reforçado, tom firme', regra: 'Lembrete padrão D+6', explicacao: 'A regra de reforço conta atrasos em 90 dias; o LLM leu 120. Ajustar a janela da regra.' },
          { entrada: 'Sacado com feriado municipal em D-1', llm: 'Antecipou o lembrete para D-2', regra: 'Enviou em D-1 (feriado local)', explicacao: 'A regra usa o calendário bancário nacional; incluir calendário por praça.' },
        ] } });
    AUD.iniciarSombra('cap-cobranca', 'u-super-1');

    /* ---- 26/10: crédito em sombra ---- */
    quando(10, 26, 9);
    criar({ id: 'cap-credito', agenteId: 'ag-credito', nome: 'Parecer de crédito: score e taxa sugerida', descricao: 'Avalia a oportunidade contra a política do financiador e sugere a taxa; o texto do racional fica com o LLM.', classe: 'R2',
      perfil: { estruturada: true, linguagemNatural: true, visao: false, variacaoSaida: 0.15 }, fracaoCusto: 0.8,
      rascunhoRegra: { tipo: 'codigo', dono: 'Risco e política (esteira D5)', resumo: 'Score por rating do sacado, prazo e regresso; taxa sugerida por faixa e piso do financiador; texto do racional só no resíduo.', condicoes: ['Rating do pior sacado pesa 14 pontos por degrau', 'Prazo acima de 60 dias desconta 0,15 ponto por dia', 'Sem regresso desconta 12 pontos', 'Cada motivo de política desconta 15 pontos'] },
      sim: { historicoCasos: 40, concordanciaAlvo: 98.6, taxaDia: 7, cobertura: 0.82, concordanciaAtiva: 98.6,
        divergencias: [
          { entrada: 'Sacado rating C, prazo de 75 dias, sem regresso', llm: 'Score 41 e taxa de 2,31% a.m.', regra: 'Score 46 e taxa de 2,26% a.m.', explicacao: 'O peso do prazo acima de 60 dias diverge em 5 pontos; confirmar o peso com o financiador.' },
          { entrada: 'Política do financiador com exceção por setor em texto livre', llm: 'Dentro da política', regra: 'Fora da política', explicacao: 'A exceção está em texto livre; compilar a exceção para regra (P5).' },
          { entrada: 'Concentração de 38% em um sacado', llm: 'Aviso de concentração', regra: 'Sem aviso', explicacao: 'O limite da regra é 40%; o LLM usou 35%, que consta no contrato do financiador.' },
        ] } });
    AUD.iniciarSombra('cap-credito', 'u-super-1');

    /* ---- 02/11: ciclo semanal abre os pedidos de cobrança e preço; 03/11 revisão; 04/11 aprovação ---- */
    quando(11, 2, 8); AUD.avancar(); AUD.executarCiclo();
    quando(11, 3, 10);
    const mp = AUD.migDe('cap-preco');
    mp.divergencias.forEach((d, i) => AUD.revisarDivergencia(mp.id, d.id, 'u-super-1', i === 1 ? 'llm_certo' : 'regra_certa'));
    quando(11, 4, 9);
    decidir('cap-cobranca', 'u-super-2', 'aprovar', 'A régua é calendário e modelo fixo; 99% de concordância cobre o uso.');
    decidir('cap-preco', 'u-super-2', 'aprovar', 'Divergências revisadas: a janela curta fica como melhoria da regra; seguimos em cascata.');

    /* ---- 09/11: checagens de título em sombra ---- */
    quando(11, 9, 9);
    criar({ id: 'cap-prevalidacao', agenteId: 'ag-prevalidacao', nome: 'Checagens do título: chave, duplicidade, lastro e elegibilidade', descricao: 'Confere o título e propõe aprovar o lote; o parecer em texto fica com o LLM.', classe: 'R2',
      perfil: { estruturada: true, linguagemNatural: true, visao: false, variacaoSaida: 0.09 }, fracaoCusto: 0.9,
      rascunhoRegra: { tipo: 'codigo', dono: 'Recebíveis (esteira D5)', resumo: 'Validação da chave da NF-e, duplicidade entre lotes e competências, sacado no cadastro, lastro e elegibilidade do programa.', condicoes: ['Chave de 44 dígitos com dígito verificador', 'Mesmo título em outro lote ou competência = pendência', 'Sacado com razão social igual à do cadastro', 'Elegibilidade conforme o programa versionado'] },
      sim: { historicoCasos: 50, concordanciaAlvo: 97.6, taxaDia: 3, cobertura: 0.88, concordanciaAtiva: 97.6,
        divergencias: [
          { entrada: 'NF-e com CFOP de remessa e o mesmo título em lote de outra competência', llm: 'Pendência: possível duplicidade', regra: 'Aprovada', explicacao: 'A regra só olha o lote atual; incluir a checagem entre competências.' },
          { entrada: 'Chave válida, mas razão social do sacado difere do cadastro', llm: 'Pendência de cadastro', regra: 'Aprovada', explicacao: 'A regra compara só o CNPJ; incluir a comparação de razão social.' },
        ] } });
    AUD.iniciarSombra('cap-prevalidacao', 'u-super-1');

    /* ---- 16/11: preço cai abaixo do critério em produção; 17/11 o Superadmin recusa devolver ---- */
    quando(11, 16, 8); AUD.avancar(); AUD.executarCiclo();
    quando(11, 17, 10);
    { const m = AUD.migDe('cap-preco'); const r = E.decidirAprovacao(m.devolucao.aprovacaoId, 'rejeitar', 'u-super-1', 'Aguardar mais dados: a queda coincide com a semana de choque na Selic.'); if (!r.ok) throw new Error('seed-aud: ' + r.erro); }

    /* ---- 23/11 8h: ciclo semanal ---- */
    quando(11, 23, 8); AUD.avancar(); AUD.executarCiclo();

    /* ---- 23/11 9h: capacidades novas, ainda candidatas ---- */
    quando(11, 23, 9);
    criar({ id: 'cap-triagem', agenteId: 'ag-atendimento', nome: 'Triagem do chamado: categoria e prioridade sugeridas', descricao: 'Sugere categoria, prioridade e resumo do chamado, visíveis só à Mesa.', classe: 'R0',
      perfil: { estruturada: true, linguagemNatural: true, visao: false, variacaoSaida: 0.18 }, fracaoCusto: 0.25,
      rascunhoRegra: { tipo: 'politica', dono: 'Mesa de Operações', resumo: 'Categoria pela escolha do cliente e por palavras-chave do glossário; prioridade crítica só pela regra que já existe (dinheiro e prazo).', condicoes: ['Categoria = a escolhida pelo cliente', 'Palavras-chave do glossário reforçam a categoria', 'Prioridade crítica só pela regra existente', 'Resumo = primeira frase da mensagem'] },
      sim: { historicoCasos: 120, concordanciaAlvo: 96.4, taxaDia: 8, cobertura: 0.78,
        divergencias: [{ entrada: 'Cliente escolheu "Dúvida geral" e escreveu "não recebi o repasse"', llm: 'Categoria: repasse', regra: 'Categoria: dúvida geral', explicacao: 'A palavra-chave "repasse" ainda não está no glossário da regra.' }] } });
    criar({ id: 'cap-resposta', agenteId: 'ag-atendimento', nome: 'Resposta informativa com fonte (glossário, regras, status)', descricao: 'Responde dúvida informativa citando a fonte, o dado do sistema e a hora.', classe: 'R0',
      perfil: { estruturada: true, linguagemNatural: true, visao: false, variacaoSaida: 0.22 }, fracaoCusto: 0.35,
      rascunhoRegra: { tipo: 'politica', dono: 'Mesa de Operações', resumo: 'Catálogo de perguntas frequentes ligado ao glossário e às regras publicadas; o dado do sistema entra por modelo de resposta.', condicoes: ['Intenção da pergunta por palavras-chave do catálogo', 'Resposta = modelo com o dado do sistema, a fonte e a hora', 'Sem correspondência no catálogo: vai ao LLM ou à Mesa'] },
      sim: { historicoCasos: 100, concordanciaAlvo: 95.8, taxaDia: 6, cobertura: 0.7,
        divergencias: [{ entrada: 'Pergunta sobre o corte das 14h30 em véspera de feriado', llm: 'Corte do próximo dia útil', regra: 'Corte de hoje', explicacao: 'O modelo de resposta não considera o calendário de feriados.' }] } });
    criar({ id: 'cap-conciliacao', agenteId: 'ag-conciliacao', nome: 'Rateio e prioridade em pagamento parcial', descricao: 'Sugere rateio e prioridade de operações vencidas em casos parciais e empates; a Mesa aprova.', classe: 'R3',
      perfil: { estruturada: true, linguagemNatural: false, visao: false, variacaoSaida: 0.09 }, fracaoCusto: 0.7,
      rascunhoRegra: { tipo: 'codigo', dono: 'Conciliação (esteira D5, testes de propriedade)', resumo: 'Rateio proporcional com prioridade por vencimento; empate pelo critério já definido para a conciliação. Toca dinheiro: critério R3.', condicoes: ['Operação vencida hoje tem prioridade', 'Saldo parcial rateado por valor devido', 'Empate pelo critério da conciliação (data de assinatura)'] },
      sim: { historicoCasos: 27, concordanciaAlvo: 99.6, taxaDia: 2, cobertura: 0.85,
        divergencias: [{ entrada: 'Pagamento parcial de 70% com duas operações vencendo no mesmo dia', llm: 'Rateio 60/40 por valor', regra: 'Rateio 50/50', explicacao: 'O histórico aceito desempata por valor; a regra desempata por data de assinatura.' }] } });
    { const m = AUD.migDe('cap-credito'); AUD.revisarDivergencia(m.id, m.divergencias[0].id, 'u-super-1', 'regra_certa'); }

    clock.set(NOW);
  });
})();
