# Planos de manutenção preventiva

O planejador cadastra um plano para um ativo da filial com resumo do serviço, primeira data e intervalo em dias corridos. Planejadores e técnicos da filial consultam planos e o histórico. A consulta de detalhe mostra até 100 eventos e indica quando há registros mais antigos.

A data de vencimento segue o fuso definido na criação. Filiais de Portugal usam Europe/Lisbon. As outras seguem o fuso da política contábil da empresa, com America/Sao_Paulo para filiais brasileiras sem política e UTC para as demais. A ordem gerada vence na meia-noite local da data prevista, convertida para UTC.

O planejador informa a versão atual e a justificativa para pausar, retomar ou gerar uma ordem preventiva. Cada comando de geração cria uma ordem solicitada para a ocorrência vencida mais antiga e avança o plano a partir dessa data. Pausa e retomada preservam a data prevista. Ocorrências acumuladas são tratadas uma por vez. A geração acontece apenas mediante comando. Um técnico pode iniciar a ordem pelos controles existentes.

O vínculo entre ocorrência e ordem, as datas, as versões e as justificativas ficam no histórico. Calendário de feriados, materiais e custo da manutenção permanecem pendentes.
