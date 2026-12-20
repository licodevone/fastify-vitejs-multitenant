# Alertas operacionais

A operação técnica registra sintomas observados na filial com categoria, gravidade, referência única e evidência. As categorias cobrem banco de dados, HTTP, integração e processo. Use identificadores de verificações e registros internos como referências.

A controladoria da mesma filial registra ciência e encerra o alerta com evidência de resolução. O responsável pelas decisões deve ser diferente de quem abriu o alerta. A abertura, a ciência e o encerramento permanecem no histórico. O registro documenta a ocorrência e sua tratativa interna. Notificações automáticas e acionamento externo dependem de integração própria.

O detector HTTP observa respostas de operações autenticadas por filial em janelas fixas de cinco minutos por instância. A amostra inclui respostas 2xx, 3xx e 5xx e exclui as rotas de sessão e de operação técnica. Um alerta interno de gravidade alta exige ao menos dez respostas, cinco falhas 5xx e uma proporção de falhas de pelo menos 20%. A referência da janela é única por filial e impede registros duplicados ao reiniciar o processo ou operar mais de uma instância. A evidência guarda a janela e as contagens agregadas. Se a gravação falhar, a próxima tentativa só ocorre após 30 segundos em uma nova resposta elegível da mesma janela. A análise não acumula tráfego entre instâncias ou após reinício.
