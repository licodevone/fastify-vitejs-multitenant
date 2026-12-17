# Scripts de desenvolvimento

## Usuário

veja o que pode ser inserido no script dev para quando solicitar ele migre os dados do banco e deixe tudo funcionando e insira um script pnpm dev:service para rodar o programa

## Assistente

Vou verificar como o projeto inicia hoje e como as migrações funcionam para integrar as duas etapas ao fluxo de desenvolvimento.

## Usuário

pnpm dev tambem deve instalar a pasta node-modules

## Assistente

Vou incluir `pnpm install --frozen-lockfile` no `pnpm dev` para criar a pasta `node_modules` em uma cópia limpa. Também encontrei uma divergência entre a porta do PostgreSQL no Compose e a do `.env.example`. Vou alinhar as duas.

## Usuário

rodar os scripts de seed

## Assistente

O seed já está na sequência, depois das migrações e da geração do Prisma. O PostgreSQL ficou saudável no Docker. Estou verificando a instalação das dependências e a subida da API e do frontend.

## Usuário

da para o pnpm dev rodar o docker? antes das migracoes

## Assistente

Sim. O `pnpm dev` executa `docker compose up -d --wait postgres` e só inicia as migrações quando o PostgreSQL fica saudável. O Docker Desktop precisa estar aberto para o Compose conseguir iniciar o contêiner.

## Usuário

ja esta inserido? ok

## Assistente

Sim, já está no `package.json`. O `pnpm dev` sobe o PostgreSQL pelo Docker Compose antes das migrações e roda o seed antes de iniciar a aplicação. Estou concluindo o teste desse fluxo.

## Usuário

acabei de ver. Perfeito
