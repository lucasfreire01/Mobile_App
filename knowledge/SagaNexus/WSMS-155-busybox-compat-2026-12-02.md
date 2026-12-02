# WSMS-155 BusyBox sem ferramentas GNU

- Alterados `mobile_vpn/mobile_vpn/scripts/browan_package/install.sh` e `gateway_enrollment_agent.sh` para usar BusyBox `wget` com `--ca-certificate`, parser `awk` validado e fingerprint SSH SHA256 derivado do blob da chave com `openssl`; CA, validação, fingerprint, confirmação e rollback preservados.
- Teste: `sh -n .../install.sh .../gateway_enrollment_agent.sh && python3 .../scripts/tests/test_enrollment_agent.py && git diff --check` — passou; nenhum gateway, backend ou app foi instalado/publicado.
