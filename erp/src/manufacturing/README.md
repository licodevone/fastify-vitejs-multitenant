# Estruturas de materiais

O planejador cria uma revisão como rascunho. Cada componente é um produto ativo da mesma empresa e indica sua quantidade inteira na unidade cadastrada, para produzir uma unidade do produto final. Para corrigir um rascunho, crie outra revisão. A estrutura é da empresa, com leitura disponível para os papéis de manufatura, estoque e controle.

Um gerente diferente do autor ativa a revisão e informa o motivo. A ativação preserva os dados da revisão substituída, encerra sua vigência e passa a disponibilizar a nova estrutura para planejamento. A gestão também pode desativar a revisão vigente. A verificação de ciclos inclui estruturas ativas em vários níveis e serializa ativações concorrentes da mesma empresa. Uma revisão anterior à última ativada não pode ser reativada.

`GET /api/manufacturing/boms/export` baixa em JSON versionado as estruturas da empresa, com componentes, revisões, autoria e decisões. O download aceita o mesmo filtro opcional `sku` da consulta, preserva suas permissões e sinaliza quando o recorte ultrapassa 100 revisões.

A consulta e o JSON também aceitam `componentSku` para localizar revisões que usam diretamente aquele componente e `status=DRAFT|ACTIVE|RETIRED`. Os filtros são combináveis. A resposta preserva a estrutura completa de cada revisão encontrada. Use `limit` de 1 a 100 e o `nextCursor` retornado para avançar por SKU e revisão decrescente. `total` informa o número de revisões que atendem aos filtros antes do cursor.

Use `asOf=AAAA-MM-DD` na consulta ou na exportação para reconstituir a situação das revisões ao fim dessa data em UTC. A consulta omite revisões criadas depois do corte e decisões posteriores, incluindo seus autores, motivos e horários. O filtro de situação e os totais usam o estado reconstruído. Os comandos de criação, ativação e retirada ficam disponíveis na visão atual.

## Roteiros de fabricação

O cadastro e a exportação de roteiros combinam `sku`, `status` e `asOf=AAAA-MM-DD`. A data de corte mostra as revisões existentes e sua situação ao fim do dia em UTC. Ativações e retiradas posteriores ficam fora do resultado, inclusive seus autores, motivos e horários. O painel oferece comandos de criação e revisão na visão atual.

O planejador cadastra uma revisão por SKU e empresa com até 50 etapas. A ordem informada define a sequência. Cada duração é registrada em minutos e representa uma estimativa de referência. Outro usuário, no papel de gerência, pode ativar ou retirar uma revisão com justificativa. A ativação de uma nova revisão substitui a anterior e preserva suas etapas.

A criação da ordem copia o roteiro vigente no momento em que registra a estrutura de materiais. Ordens anteriores conservam sua revisão ou a ausência de roteiro. O cadastro do roteiro ainda não agenda capacidade, exige apontamentos por etapa ou calcula tempos e custos reais.

`GET /api/manufacturing/routings/export` baixa em JSON versionado o cadastro de roteiros da empresa, com etapas, versões, autoria e decisões. O download preserva o SKU opcional da consulta, as permissões e o limite de 100 revisões. O painel baixa o recorte da última consulta concluída.
