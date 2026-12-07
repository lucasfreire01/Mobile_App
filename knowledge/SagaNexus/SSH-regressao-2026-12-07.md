# Revisão SSH e regressão — 2026-12-07

Alterados CGI principal/compat, bridge_pairing_relay.ts e testes: codificação, deduplicação, rejeição de chave alterada/revogada, seleção antes do POST, confiança após verificação SSH e IdentitiesOnly.

node --test bridge/scripts/tests/*.test.mjs: 75/75. python3 -m unittest discover -s bridge/scripts/tests -p test_*.py: 7/7. git diff --check: limpo.

Limites: HTTPS inicial sem validação de certificado; TOFU; teste de ordem estático; sem gateway físico/Windows; EXE não gerado.
