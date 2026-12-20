# Saldo físico de abertura

O almoxarifado informa referência, data de corte e até 100 SKUs com quantidades inteiras positivas. A prévia sinaliza referências repetidas, linhas problemáticas, produtos inativos e posições já utilizadas. A prévia não escreve saldos nem cria posições. O lote guarda as linhas originais para conferência.

O controle, com identidade diferente de quem criou o lote, aplica ou rejeita com justificativa. Na aplicação, as posições são travadas na ordem dos SKUs e todas as linhas passam por nova verificação. Uma posição com saldo, reserva ou qualquer movimento anterior impede a aplicação do lote, inclusive se o saldo atual for zero. Cada movimento aponta para o lote de origem. A data de corte registra a referência da migração. O instante do movimento é o da aplicação.

O piloto carrega quantidades na posição de estoque da filial. Valoração, contabilidade, lotes, séries, saldos de terceiros e migração de documentos de origem continuam fora deste recorte.
