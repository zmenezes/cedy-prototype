/* =========================================================================
   Cedy, dicionário de termos (D11). Só apresentação: a empresa escolhe o vocabulário (parâmetro ui.vocabulario,
   autosserviço do administrador); contrato, trilha e motor mantêm o termo canônico (R45).
   As chaves são por PAPEL na cadeia do título, não substituições cegas: no vocabulário bancário quem emite
   a NF é o "sacador", mas a empresa continua "cedente" na cessão.

   API:
     C.t(chave, {plural, cap, org})   termo no vocabulário da organização da sessão (ou `org`)
     C.t.vocab(orgId?)                'marketplace' | 'bancario'
     C.t.det(chave, {plural, indef, cap})  com artigo: "o título", "a duplicata", "uma duplicata"
     C.t.canonico(chave, {plural, cap})    termo canônico (contrato e trilha)
     C.t.glossario()                  [[termos lado a lado, descrição]] para a Ajuda
   ========================================================================= */
(function () {
  const C = window.Cedy;
  const E = C.engine;

  /** [singular, plural, gênero] por vocabulário; `canon` é o termo que fica no contrato e na trilha. */
  const D = {
    titulo: { mk: ['título', 'títulos', 'm'], bc: ['duplicata', 'duplicatas', 'f'], canon: 'título', desc: 'Crédito mercantil a receber, lastreado em NF-e. No vocabulário bancário chama-se duplicata.' },
    lote: { mk: ['lote', 'lotes', 'm'], bc: ['borderô', 'borderôs', 'm'], canon: 'lote', desc: 'Conjunto de títulos enviado de uma vez para validação. No vocabulário bancário, borderô.' },
    emitente: { mk: ['cedente', 'cedentes', 'm'], bc: ['sacador', 'sacadores', 'm'], canon: 'cedente', desc: 'Quem emite a NF e o título. Na cessão a mesma empresa é o cedente.' },
    cedente: { mk: ['cedente', 'cedentes', 'm'], bc: ['cedente', 'cedentes', 'm'], canon: 'cedente', desc: 'Quem cede o crédito ao financiador, na operação.' },
    devedor: { mk: ['sacado', 'sacados', 'm'], bc: ['sacado', 'sacados', 'm'], canon: 'sacado', desc: 'Quem deve pagar o título no vencimento.' },
    cessionario: { mk: ['financiador', 'financiadores', 'm'], bc: ['cessionário', 'cessionários', 'm'], canon: 'cessionário', desc: 'Quem compra o crédito e passa a ser o credor quando a regra do programa determina.' },
    credorAtual: { mk: ['credor atual', 'credores atuais', 'm'], bc: ['credor atual', 'credores atuais', 'm'], canon: 'credor atual', desc: 'Titular do crédito neste momento. Antes do pagamento é o cedente; depois, o cessionário (regra do programa).' },
    cadeia: { mk: ['cadeia do título', 'cadeias dos títulos', 'f'], bc: ['cadeia da duplicata', 'cadeias das duplicatas', 'f'], canon: 'cadeia do título', desc: 'Emitente, devedor, credor atual e a quem pagar.' },
    nossoNumero: { mk: ['nosso número', 'nossos números', 'm'], bc: ['nosso número', 'nossos números', 'm'], canon: 'nosso número', desc: 'Identificador do boleto no banco emissor; é a chave da conciliação.' },
    domicilio: { mk: ['domicílio de pagamento', 'domicílios de pagamento', 'm'], bc: ['domicílio de pagamento', 'domicílios de pagamento', 'm'], canon: 'domicílio de pagamento', desc: 'Conta ou instituição onde o sacado paga e o dinheiro entra.' },
    docPagamento: { mk: ['documento de pagamento', 'documentos de pagamento', 'm'], bc: ['documento de cobrança', 'documentos de cobrança', 'm'], canon: 'documento de pagamento', desc: 'Boleto, Pix ou dados de conta pelos quais o sacado paga.' },
    meusTitulos: { mk: ['Meus títulos', 'Meus títulos', 'm'], bc: ['Minhas duplicatas', 'Minhas duplicatas', 'f'], canon: 'Meus títulos', desc: '' },
    titulosAPagar: { mk: ['Títulos a pagar', 'Títulos a pagar', 'm'], bc: ['Duplicatas a pagar', 'Duplicatas a pagar', 'f'], canon: 'Títulos a pagar', desc: '' },
  };
  const cap1 = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

  function vocab(orgId) {
    try {
      const id = orgId || (C.store.session.get() || {}).orgId || null;
      if (!id || !E.par || !E.par.defs['ui.vocabulario']) return 'marketplace';
      return E.par.get('ui.vocabulario', { orgId: id });
    } catch (e) { return 'marketplace'; }
  }
  const pick = (chave, voc, o) => {
    const d = D[chave]; if (!d) return chave;
    const v = voc === 'bancario' ? d.bc : d.mk;
    const s = o.plural ? v[1] : v[0];
    return o.cap ? cap1(s) : s;
  };
  /** Termo da chave no vocabulário da organização da sessão. */
  const t = (chave, o) => { o = o || {}; return pick(chave, vocab(o.org), o); };
  t.vocab = vocab;
  t.canonico = (chave, o) => { o = o || {}; const d = D[chave]; if (!d) return chave; const s = o.plural ? (d.mk[1] === d.canon + 's' || d.mk[0] === d.canon ? d.mk[1] : d.canon + 's') : d.canon; return o.cap ? cap1(s) : s; };
  t.det = (chave, o) => {
    o = o || {}; const d = D[chave]; if (!d) return chave;
    const voc = vocab(o.org); const v = voc === 'bancario' ? d.bc : d.mk; const g = v[2];
    const art = o.indef ? (o.plural ? (g === 'f' ? 'umas' : 'uns') : (g === 'f' ? 'uma' : 'um')) : (o.plural ? (g === 'f' ? 'as' : 'os') : (g === 'f' ? 'a' : 'o'));
    const s = art + ' ' + (o.plural ? v[1] : v[0]);
    return o.cap ? cap1(s) : s;
  };
  /** Glossário da Ajuda: as duas palavras lado a lado. */
  t.glossario = () => [
    ['Duplicata / título', 'Crédito mercantil a receber, lastreado em NF-e. A empresa escolhe em Configurações se a tela diz "duplicata" (vocabulário bancário) ou "título" (marketplace). No contrato e na trilha fica um só termo, o canônico.'],
    ['Borderô / lote', 'Conjunto de duplicatas (títulos) enviado de uma vez para validação.'],
    ['Sacador / cedente', 'Sacador é quem emite a NF e a duplicata; na cessão a mesma empresa é o cedente. O sacador do título é o cedente da operação.'],
    ['Sacado', 'Quem deve pagar a duplicata no vencimento (o comprador da mercadoria ou do serviço).'],
    ['Cedente', 'Quem cede o crédito ao financiador na operação de antecipação.'],
    ['Cessionário / financiador', 'Quem compra o crédito. É o credor atual quando a regra do programa passa a titularidade (padrão: no pagamento ao cedente).'],
    ['Nosso número', 'Identificador do boleto no banco emissor. A conciliação usa o nosso número primeiro e os 3 fatores como reserva.'],
    ['Domicílio de pagamento', 'Onde o sacado paga: o boleto do cedente (modo A) ou a conta de liquidação em nome do cedente no banco parceiro (modo B).'],
    ['Cadeia do título', 'Quatro papéis em sequência: emitente (sacador), devedor (sacado), credor atual e a quem pagar. Mostra desde quando o credor é quem é e por qual regra.'],
  ];
  C.t = t;
  C.TERMOS = D;
})();
