# Razão e períodos contábeis do piloto

Compras e Vendas produzem partidas dobradas dentro da operação de origem. O razão projeta somente lançamentos ainda ausentes do histórico do documento, preserva as linhas e registra estornos com referência ao lançamento original quando disponível. A projeção precisa ocorrer na mesma transação PostgreSQL que os efeitos de estoque, a gravação do documento e a confirmação da chave de idempotência.

- `postJournalDelta(client, actor, { module, documentId, previousEntries, entries })` registra o complemento do diário. Os módulos são `purchase`, `sales` e `opening_balance`. Os lançamentos guardam módulo, identificador do documento, referência original, moeda e instante. A empresa determina o fuso que define o mês contábil. No piloto brasileiro, a política usa `America/Sao_Paulo`.
- `listLedger(pool, actor, { period })` fornece razão cronológico e balancete de movimentos por conta e moeda, limitado à filial ativa. Informe o período como `AAAA-MM`. Débitos, créditos e saldo líquido são números inteiros representados por strings em unidades monetárias mínimas. O saldo reflete os movimentos do mês e conserva a convenção débito menos crédito.
- `listPeriods(pool, actor)` informa os períodos da empresa. O fechamento é por pessoa jurídica e controla lançamentos de todas as suas filiais. Os perfis de controle e de gestão contábil consultam os períodos e os lançamentos dentro do seu escopo.
- `changePeriod(client, actor, { period, action, reason })` usa a transação do chamador, exige o perfil de gestão contábil e aceita `close` e `reopen` com justificativa. Cada mudança acrescenta um registro de auditoria. Operações que gerem lançamentos em período fechado ficam bloqueadas e podem ser executadas após reabertura autorizada.

A migração `004-accounting.sql` projeta os lançamentos existentes com o instante histórico gravado pelos módulos. Ela verifica a presença de linhas e o equilíbrio entre créditos e débitos. Uma inconsistência interrompe a migração e precisa ser reconciliada antes da ativação. A abertura de nova empresa exige incluir sua política contábil.

O piloto utiliza os códigos contábeis de Compras e Vendas. Configuração e versionamento de plano de contas, reconciliação de fechamento, saldos de abertura, consolidação, correção retroativa e homologação pelo responsável contábil permanecem no roteiro.
