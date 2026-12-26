# Localização fiscal e operacional

O piloto usa uma distribuidora sintética de médio e grande volume como referência operacional. Configure dois estabelecimentos da mesma entidade e uma segunda entidade para testes de acesso. Para a primeira homologação brasileira, proponha um estabelecimento de compra em SP e uma segunda filial em MG. A escolha das UFs, do regime e das operações efetivas depende do grupo piloto. Auxilie a decisão com amostras autorizadas e anonimizadas do ERP legado, sob orientação dos responsáveis fiscal e contábil.

## Primeiros cenários brasileiros

| Cenário | Entrada a confirmar | Evidência para liberar a operação |
| --- | --- | --- |
| Compra interna de mercadoria | Estabelecimento em SP, fornecedor de SP, débito/crédito conforme regime, NCM e classificação de operação | XML autorizado, conferência por item, lançamento, movimentação de estoque e crédito quando aplicável |
| Compra interestadual de mercadoria | Estabelecimentos envolvidos em SP e MG, origem e condição do fornecedor, NCM, destinação, enquadramento fiscal e data | Casos aprovados para as UFs e produtos, com base, tributos, créditos, custos e explicação de cada regra |
| Recebimento parcial e nota divergente | Pedido, recebimentos por item, unidade de medida, número e chave do documento | Saldo correto, bloqueio do título e decisão registrada com o papel autorizado |
| Devolução e cancelamento | Operação original, período, quantidade, vínculo com evento do documento e motivo | Efeitos fiscal, contábil e de estoque reconciliados, com histórico da operação original |
| Data de transição | Data do fato gerador, vigência dos atos e versão dos leiautes em homologação e produção | Comparação entre períodos, tipos de operação e efeitos calculados |
| Empresa e estabelecimento | Identificação numérica ou alfanumérica, inscrições e autorizadores aplicáveis | Estabelecimento seleciona a regra; uma entidade fica impedida de visualizar o documento de outra |

Modele o regime da entidade e do fornecedor, identificadores, origem/destino, NCM, CFOP, CST ou CSOSN conforme o caso, e classificação do produto no período. Mantenha fontes e classificações particulares de cada operação no cadastro. Obtenha a classificação NCM e o histórico no Classif e confira os manuais e as notas técnicas do documento no portal de emissão. [Receita Federal — Classif](https://www.gov.br/receitafederal/pt-br/assuntos/aduana-e-comercio-exterior/classificacao-fiscal-de-mercadorias/classif) · [Portal Nacional da NF-e](https://www.nfe.fazenda.gov.br/portal/principal.aspx)

## Contrato executável

O módulo `src/localization/index.mjs` disponibiliza capacidades para identificadores fiscais, determinação de tributos, documentos, obrigações, folha, pagamentos e requisitos de dados. A escolha considera país, ambiente, jurisdições, regime, operação, entidade, data legal e data de avaliação. Uma execução por país permite registrar os efeitos de origem e destino em vínculos separados no documento operacional.

O início de vigência é inclusivo e o fim é exclusivo. Use `taxDate` para o fato gerador e `evaluationDate` para o momento da adoção, quando diferirem. Uma regra restrita pode substituir outra quando incluir todas as restrições anteriores e acrescentar pelo menos uma. Regras com a mesma precedência ou com restrições incomparáveis exigem revisão. Registre a evidência de aprovação fora do módulo e forneça a referência na configuração.

```js
import { LocalizationRegistry, syntheticRules } from "./src/localization/index.mjs";

const registry = new LocalizationRegistry({ rules: syntheticRules });
const context = {
  capability: "taxDetermination",
  country: "XZ",
  jurisdictions: ["XZ"],
  regime: "standard",
  operation: "domesticGoodsPurchase",
  entityId: "empresa-piloto",
  environment: "sandbox",
  taxDate: "2026-07-01",
};

const trace = await registry.execute(context, { baseMinor: 10000 });
console.log(trace.output, trace.rule.version);
console.log(await registry.replay(trace));
```

As localizações fictícias `XZ` e `XY` usam valores de teste. O registro recusa regras sintéticas em produção. `execute` fornece contexto, entrada, resultado e identificação da regra para o chamador persistir. Para comparar uma regra aprovada com a ativa em homologação, passe `{ simulation: true, simulationRule: { id, version } }` como terceiro argumento. `replay` requer a versão original do código em memória. O vínculo durável, a administração de regras e as chamadas externas pertencem à aplicação e aos conectores. Use funções determinísticas nas regras e encaminhe efeitos externos exclusivamente por operações de integração da aplicação.

`isValidBrazilianCnpj` verifica formato e dígitos locais sem consultar a situação cadastral. `normalizeBrazilianCnpj` preserva zeros à esquerda e retorna o identificador textual compacto. O manual oficial cobre os pesos e a conversão ASCII usados no cálculo. [Receita Federal — cálculo do DV do CNPJ alfanumérico](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/publicacoes/documentos-tecnicos/cnpj/)

## Pré-entrada de NF-e em homologação

Contas a pagar e Controladoria podem vincular uma prévia de NF-e com `tpAmb=2` declarado a uma compra da própria filial. A mesma chave é aceita uma vez por empresa. O registro conserva a prévia estruturada, participantes e protocolo declarados, autor e data do envio, quantidade de bytes e revisão da compra usada na conferência. O XML original fica fora do armazenamento de pré-entrada. Quando a compra contém um CNPJ mestre do fornecedor, ele é a referência para conferir o emitente. Nos demais casos o operador pode informar o CNPJ esperado. O destinatário pode ser comparado com o valor esperado informado pelo operador. A evidência registra a origem de cada comparação.

A conferência preliminar usa igualdade exata entre `cProd` e SKU, acumula as quantidades por produto e verifica preços em BRL e totais por linha com arredondamento de meio centavo para cima. O total exibido é a soma dos valores declarados de produtos, com frete, desconto e outros componentes fora do cálculo. Resultado parcial indica quantidade inferior à comprada. Divergências nas quantidades, produtos e valores ficam disponíveis para revisão. A conferência usa a revisão registrada do pedido e deve ser refeita quando a decisão depender de recebimentos, notas anteriores ou alterações posteriores no pedido.

O painel da compra pode filtrar as pré-entradas pela situação da conferência e pelas datas UTC de importação. A consulta `GET /api/fiscal/nfe/incoming` combina `purchaseId`, `comparisonStatus`, `from` e `to` (datas inclusivas em `AAAA-MM-DD`) antes do limite de 100 registros. A rota `/export` exporta somente os identificadores internos da pré-entrada e da compra, a situação, a revisão da compra usada e a data da importação. O arquivo indica quando há mais registros no recorte.

A pré-entrada preserva `verification: unverified`. Para homologar entrada fiscal real, associe identificadores aos cadastros da filial e do fornecedor, valide leiaute e situação com o ambiente oficial, trate distribuição e eventos e estabeleça guarda do original conforme o caso aprovado. Os efeitos de estoque, valor a pagar e escrituração continuam nos respectivos fluxos de negócio. [Manual de Orientação ao Contribuinte da NF-e](https://www.nfe.fazenda.gov.br/portal/listaConteudo.aspx?AspxAutoDetectCookieSupport=1&tipoConteudo=ndIjl+iEFdE%3D)

## O que exige homologação por operação

| Prompt | Dependência para produção | Evidência esperada |
| --- | --- | --- |
| D03 | Matriz de regras aprovadas para o produto, regime, data e jurisdição. Acompanhar IBS, CBS, IS e tributos anteriores conforme a transição | Casos validados de cálculo, explicação por item, arredondamento e ajuste |
| D04–D05 | Perfil de emitente/destinatário e autorização do grupo piloto, manual, esquemas e ambiente atual | XML e protocolos autorizados em homologação, eventos, rejeições e reconciliação de respostas ambíguas |
| D06–D07 | Escolha de municípios, UFs, autorizações e tipos de documento por operação | Provas separadas por leiaute, versão e ambiente para cada competência e evento suportado |
| D08 | Matriz de obrigações e competências, plano de contas, classificação e arquivos de comparação | Validação oficial e conciliação com documentos, submódulos e razão |
| D09 | Calendário e grupos aplicáveis, regras de folha aprovadas, integrações e dados permitidos | Recibos, fechamento, reabertura, retificações e conciliação por competência |
| D10 | Seleção de bancos e intermediários, credenciais de homologação e leiautes contratados | Pagamento e cobrança de teste, retornos e conciliação com reenvio controlado |
| D11 | Inventário de dados pessoais, finalidades, retenção e responsáveis pelo atendimento | Testes de acesso, atendimento de direitos, segregação de dados e descarte do fluxo homologado |
| G01–G03 | País, região e setor aprovados, manuais da autoridade local e responsável fiscal local | Piloto do segundo país validado no ambiente oficial e regressão dos processos brasileiros |

- Reforma e documentos eletrônicos. [Ministério da Fazenda](https://www.gov.br/fazenda/pt-br/assuntos/noticias/2026/dezembro/receita-federal-e-comite-gestor-do-ibs-consolidam-regras-sobre-documentos-fiscais-eletronicos/) · [MOC da NF-e](https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?AspxAutoDetectCookieSupport=1&conteudo=LrBx7WT9PuA%3D) · [Ambientes e leiautes da NFS-e](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual)
- SPED, folha e obrigações. [Validadores do SPED](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/download/sped/) · [Documentação técnica do eSocial](https://www.gov.br/esocial/pt-br/documentacao-tecnica/) · [Integração EFD-Reinf e DCTFWeb](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/perguntas-frequentes/sped/efd-reinf/efdr/7-integracao-da-efd-reinf-com-a-dctfweb/7-4-como-e-feita) · [Manual do FGTS Digital](https://www.gov.br/trabalho-e-emprego/pt-br/servicos/empregador/fgtsdigital/manual-e-documentacao-tecnica/manual)
- Pagamentos e privacidade. [Pix Cobrança — Banco Central](https://www.bcb.gov.br/estabilidadefinanceira/pix-cobranca) · [LGPD — Planalto](https://planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709compilado.htm)
