# Mudanças regulatórias

O cadastro reúne título, jurisdição, data de vigência, URL HTTPS fornecida pelo analista e avaliação de impacto. O endereço passa por validação sintática, sem consulta da página pelo servidor. A revisão humana verifica a autoria, a situação e a aplicabilidade da fonte.

O analista registra preparação, simulação e envio. Preparação e simulação exigem referência de evidência. O revisor pode devolver para alterações ou aprovar. Alterações em rascunho guardam os dados antes e depois. A devolução exige nova preparação e simulação. A identidade do revisor precisa ser independente de quem atuou na análise. O responsável pelo registro de ativação é independente da análise e da revisão e informa uma referência da evidência de ativação.

O estado **Ativação registrada** indica que a operação foi documentada. O módulo não muda parâmetros, não aciona integrações, não agenda vigências e não certifica conformidade. As evidências são referências fornecidas pelas pessoas responsáveis, como números de revisão ou endereços de repositórios aprovados.

`createRegulatoryChange` e `actOnRegulatoryChange` devem receber um cliente PostgreSQL vinculado a uma transação. A consulta detalhada devolve a trilha. A lista devolve as últimas 100 mudanças da filial. A migração `024-regulatory-changes.sql` depende de empresas e filiais.
