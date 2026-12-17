# Fastify + Vite multitenant

Modelo de aplicação com API Fastify, frontend React com Vite, Tailwind CSS,
PostgreSQL com Prisma e autenticação por organização com Better Auth.

## Estrutura

- `apps/api` contém a API Fastify.
- `apps/web` contém o frontend React com Vite.
- [`packages/database`](./packages/database/DATABASE.md) fornece o cliente Prisma e
  reúne a configuração, o schema, as migrações e o seed.
- `packages/api-contract` guarda o OpenAPI da API e os tipos usados pelo frontend.
- `packages/typescript-config` contém as opções TypeScript compartilhadas.

## Desenvolvimento

Requer Node.js 24, pnpm 12 e Docker com Compose em execução.

```sh
pnpm dev
```

`pnpm dev` instala as dependências, cria o `.env` local com um segredo de
autenticação se o arquivo estiver ausente, aguarda o PostgreSQL, aplica as
migrações pendentes, gera o cliente Prisma e executa o seed antes de iniciar
a API e o frontend.

Com o ambiente preparado, use `pnpm dev:service` para iniciar a API e o
frontend em modo de desenvolvimento. Se um `.env` existente apontar para a
porta 5455 e você usar o PostgreSQL deste Compose, ajuste a URL para a porta 5440.

| Serviço | Endereço local |
| --- | --- |
| Frontend | http://localhost:3004 |
| API | http://localhost:4953 |
| Documentação da API e da autenticação | http://localhost:4953/docs |
| PostgreSQL | 127.0.0.1:5440 |

O cadastro em `/sign-up` abre o onboarding para criar a primeira organização.
O painel permite listar, criar e apagar notas conforme o papel do usuário.
O seletor de organizações altera a organização ativa da sessão no backend.

## Isolamento por organização

As rotas de notas obtêm a organização ativa da sessão, conferem a associação
do usuário no banco e incluem o ID da organização nas consultas, edições e
exclusões. Os testes de integração criam duas organizações e verificam o
isolamento entre elas.

## Verificação e build

```sh
pnpm verify
pnpm preview:frontend
```

`pnpm verify` verifica tipos, roda os testes de integração e compila os dois
apps. Os testes usam o PostgreSQL indicado por `DATABASE_URL` e gravam dados de
teste nele. O backend compilado inicia com `pnpm start`. O frontend é gerado
em `apps/web/dist`.

Ao publicar o frontend, configure o servidor estático para servir
`index.html` nas rotas da aplicação. Defina `VITE_API_URL` antes de gerar o
build e configure `CORS_ORIGIN` no backend com a origem do frontend.

Ao mudar a configuração do Better Auth, use `pnpm auth:generate`, revise
as alterações no schema e crie a migração com `pnpm db:migrate`.

Com a API em execução, use `pnpm gen:api-types` para atualizar o contrato
OpenAPI e os tipos do frontend em `packages/api-contract`.
