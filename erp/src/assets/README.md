# Cadastro patrimonial

O responsável pelo cadastro registra o identificador, nome, data e valor de aquisição, valor residual, moeda e vida útil. O cadastro começa em rascunho. A gerência ativa ou baixa o ativo com data efetiva e justificativa, usando identidade distinta de quem o cadastrou. A identificação patrimonial é única por empresa. A consulta respeita a filial e os estados são preservados em uma trilha por ativo.

O cálculo usa depreciação linear mensal. Inclui o mês da ativação e exclui o mês da baixa, sem rateio diário. Divide o custo menos o residual pela vida útil em meses. Se houver resto do quociente inteiro, cada uma das primeiras parcelas recebe uma unidade monetária mínima até distribuir o resto. Isso fecha no valor residual quando o ativo permanece em uso durante toda a vida útil. Em caso de baixa, o saldo projetado fica no valor alcançado em seu último mês elegível.

O calendário é uma projeção interna. Reconhecimento contábil, escrituração fiscal, vínculos com Manutenção, reavaliações, transferências, conciliação com o razão e encerramento por competência requerem processos próprios. A projeção não grava lançamentos.

`createAsset` e `actOnAsset` devem receber um cliente PostgreSQL vinculado a uma transação. `getAsset` inclui a trilha, `listAssets` lista até 100 cadastros por filial, e `getAssetSchedule` devolve os períodos e valores projetados. A migração `021-fixed-assets.sql` depende da estrutura de empresas e filiais.
