# Banco de dados

O pacote `@modelos/database` cria o cliente Prisma com o adaptador PostgreSQL.
A API fornece a URL de conexão e encerra o cliente ao desligar.

- `prisma/schema.prisma` define os modelos do banco.
- `prisma/migrations` guarda o histórico de migrações.
- `prisma/seed.ts` é o ponto de entrada do seed.
- `generated/prisma` recebe o cliente gerado e `dist` recebe a saída do build.

Execute `pnpm db:deploy`, `pnpm db:generate` e, quando precisar,
`pnpm seed` na raiz do projeto. O Prisma carrega a variável
`DATABASE_URL` do `.env` da raiz.
