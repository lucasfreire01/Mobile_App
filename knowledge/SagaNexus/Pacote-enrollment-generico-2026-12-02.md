# Pacote genérico de enrollment (2026-12-02)

- Ajustado `scripts/build_browan_enrollment_package.py` para ler `SAGANEXUS_BACKEND_URL` e usar `/etc/ssl/certs/ca-certificates.crt` por padrão.
- Gerado `saganexus-gateway-enrollment.tar.gz` com `installPkg/install.sh`, `enroll.cgi`, `bootstrap.conf` e `ca-bundle.pem`; URL configurada pela origem HTTPS pública, sem identidade de gateway ou código.
- Validação: membros/permissões/ausência de identificadores passaram; `python3 -m py_compile` e `python3 -m unittest mobile_vpn/mobile_vpn/scripts/tests/test_enrollment_agent.py` passaram (4 testes).
