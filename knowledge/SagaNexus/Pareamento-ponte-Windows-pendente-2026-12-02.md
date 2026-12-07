# Pareamento da ponte Windows pendente — 2026-12-02

- A ponte Windows v17 foi recompilada, instalada e iniciada no PC.
- Verificação local: ponte ouvindo em UDP 8786 e TCP 8787/8800; Ethernet do PC em `10.42.0.1`; gateway detectado em `10.42.0.2`.
- Verificação direta somente leitura: `https://10.42.0.2/cgi-bin/saganexus_enroll.cgi?identity=1` respondeu HTTP 200 com modelo `WSMS-155` e MAC `00:16:16:2b:c7:26`. Portanto, o agente/endpoint de enrollment está instalado e ativo.
- Log da ponte: descoberta encontrou 1 gateway, mas o POST de enrollment falhou com `O gateway recusou a chave SSH.`
- Conclusão: não é falha de cabo, descoberta ou ausência do agente. O próximo teste deve usar um código de vínculo novo e válido para o gateway/MAC identificado. Não registrar códigos, chaves ou credenciais neste arquivo.
- Próxima ação combinada: amanhã gerar/obter novo código de vínculo no painel para esse gateway e repetir o pareamento pelo app com o PC conectado por Ethernet. Se falhar novamente, capturar o status/corpo da resposta do POST no gateway antes de alterar qualquer configuração.
