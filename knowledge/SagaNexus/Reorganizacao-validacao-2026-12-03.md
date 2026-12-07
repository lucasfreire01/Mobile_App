# Reorganização e validação — 2026-12-03

- Estrutura consolidada em `backend/`, `app/` e `bridge/`; fontes antigas permanecem como remoções/movimentações no Git, sem exclusão definitiva por fora do repositório.
- Corrigido o bootstrap de testes para não depender de um registro `.adonisjs` ausente; removido `@ts-expect-error` inválido do teste de enrollment.
- Atualizados scripts e documentação operacional para usar `backend/`, `app/` e `bridge/`.
- Removidos `bin/obj` gerados do extrator da ponte. Restaurados os entrypoints-fonte `backend/bin/console.js` e `backend/bin/server.js`, necessários pelo Adonis.
- `backend`: `npm.cmd run typecheck` passou. `npm.cmd run build` bloqueado porque `@adonisjs/assembler` não está instalado em `node_modules`. Teste funcional bloqueado pela ausência de `backend/.env`.
- `app`: `npm.cmd exec tsc -- --noEmit` passou.
