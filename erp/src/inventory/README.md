# Inventário cíclico do piloto

O estoquista abre uma contagem para um SKU com posição existente na filial e informa a quantidade física inteira. O controlador, com identidade diferente de quem abriu e de quem contou, aprova ou rejeita com justificativa. A aprovação ajusta apenas o saldo físico e preserva reservas. O movimento aponta para a contagem e pode ser consultado com a trilha de abertura, submissão e decisão.

A aprovação exige a mesma posição e o mesmo último movimento observados na abertura. Uma sequência de movimentações que termine no mesmo saldo também exige nova contagem. Uma contagem obsoleta ou cujo saldo ficaria abaixo da reserva pode ser rejeitada para liberar outra contagem.

O fluxo usa uma posição por SKU e filial. A aprovação aplica um ajuste quantitativo, sem avaliação monetária ou lançamento no razão. Lotes, endereços, unidades fracionárias, custeio da diferença e contabilização dos ajustes de inventário ficam pendentes.
