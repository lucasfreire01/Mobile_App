# Instalador Windows seguro — 2026-11-30

- `mobile_vpn/mobile_vpn/scripts/install_gateway_bridge_windows.ps1`: staging em caminho absoluto, validação antes/depois da cópia, ACL restritiva no diretório final, publicação com backup e rollback, limpeza de staging e tarefa agendada.
- Teste executado: `node --test mobile_vpn/mobile_vpn/scripts/tests/bridge_packages.test.mjs` — passou (1/1).
- Pendente: execução em Windows real para confirmar ACL, ICS, firewall, registro/rollback da Scheduled Task e inicialização da ponte.
