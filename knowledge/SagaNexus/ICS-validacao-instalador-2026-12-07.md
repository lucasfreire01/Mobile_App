# ICS: validação do instalador Windows — 2026-12-07

O instalador verifica SharedAccess em execução, evita reativar compartilhamento já correto e consulta SharingEnabled e SharingConnectionType nas duas interfaces. Falhas com Ethernet ativa interrompem a instalação; sem Ethernet, permanece permitido instalar com aviso.

Arquivos: bridge/scripts/install_gateway_bridge_windows.ps1; bridge/scripts/tests/install_gateway_bridge_windows.test.mjs; bridge/scripts/tests/bridge_packages.test.mjs.

Teste: node --test bridge/scripts/tests/install_gateway_bridge_windows.test.mjs bridge/scripts/tests/bridge_packages.test.mjs — 8 aprovados, 0 falhas. git diff --check sem erros.

Limitações: verificações estáticas e empacotamento em Linux; PowerShell nativo, COM/ICS real, recuperação de rede e revisão independente ainda pendentes. Nenhum EXE novo gerado.
