# Refatoração estrutural — 2026-12-08

- Controllers delegam regras de negócio a serviços; schemas e validações isolados. SSH, operações de rede, health, enrollment e perfil VPN organizados por responsabilidade.
- AWS Client VPN compartilha consulta e validação de sessões; rejeita respostas inválidas/ambíguas. Cache compartilhado substitui cópias locais redundantes de health e perfil VPN; deduplicação de consultas em andamento preservada.
- Bridge separa descoberta, interfaces e túneis; build do backend inclui scripts canônicos e entrypoints.
- Mobile extrai configuração Ethernet e validação de payload; npm ci restaurou 831 pacotes, sem divergência em relação ao lockfile.
- Verificações: npm test (PostgreSQL temporário local, 198/198, banco e role removidos); npm run build e tsc backend aprovados; comparação byte a byte dos dez scripts incluídos no build; node --test --test-force-exit app/tests/*.test.mjs bridge/scripts/tests/*.test.mjs backend/scripts/tests/*.test.mjs (114/114); python3 -m unittest discover -s backend/scripts/tests -p 'test_*.py' (10/10); tsc --noEmit e npm run lint no mobile aprovados; git diff --check aprovado.
- Revisão Ponytail: corrigidos cache redundante e autorização do download; mantidos limites, validações e tratamento de erros. Não houve validação física, deploy ou revisão por agentes independentes. Instalação npm ci sem lifecycle scripts; não é build nativo.
