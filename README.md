# SagaNexus

Estrutura do projeto:

- `backend/` — API, banco, workers e testes do servidor.
- `app/` — aplicativo Expo/React Native e testes E2E.
- `bridge/` — scripts, instaladores, documentação e artefatos da ponte.
- `knowledge/` — histórico técnico e decisões.
- `../artifacts/` — artefatos gerados preservados.
- `.reorg-backup/` — cópias das estruturas antigas para rollback; não remover nesta etapa.

Para desenvolvimento local, configure `backend/.env`, instale as dependências em `backend/` e `app/`, e execute `app/dev.sh`.
