# Ponte SagaNexus para Windows

O instalador Windows x64 é universal e inclui Node.js; o computador de destino não precisa ter Node instalado nem receber credenciais. Em um computador Windows de desenvolvimento com internet, abra PowerShell na pasta `mobile_vpn/mobile_vpn` e monte o EXE:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\package_gateway_bridge_windows.ps1 $env:TEMP\saganexus-gateway-bridge-windows-x64.exe
```

Será criado um instalador autoextraível `%TEMP%\saganexus-gateway-bridge-windows-x64.exe`. Copie-o para o notebook de produção e execute-o:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
Unblock-File .\saganexus-gateway-bridge-windows-x64.exe
 .\saganexus-gateway-bridge-windows-x64.exe
```

A instalação pede elevação uma vez para tentar habilitar o compartilhamento de internet entre a interface com rota padrão e a Ethernet do gateway, além de criar as regras privadas do Firewall para TCP 8787 e TCP 8800–8863. Se o Windows recusar ICS ou Firewall, isso vira um aviso e a ponte ainda é instalada e iniciada; nesse caso, libere as portas e configure o compartilhamento manualmente. A ponte não contém credenciais nem IP de gateway: ela detecta as interfaces Wi-Fi e Ethernet e varre as sub-redes atuais. O celular e o Wi-Fi do notebook precisam estar na mesma rede local.

O cliente OpenSSH do Windows precisa estar instalado, incluindo `ssh.exe` e `ssh-keyscan.exe`; o instalador verifica isso antes de alterar a instalação existente.

## Assinatura Authenticode

O EXE pode ser assinado no Windows após a geração, usando um certificado de código já instalado em `Cert:\CurrentUser\My`; nenhum certificado, chave privada ou segredo deve entrar no repositório ou no pacote. Em PowerShell elevado, execute o empacotador informando somente a impressão digital do certificado:

```powershell
.\scripts\package_gateway_bridge_windows.ps1 -OutputPath .\saganexus-gateway-bridge.exe -CertificateThumbprint '<THUMBPRINT>'
Get-AuthenticodeSignature .\saganexus-gateway-bridge.exe
```

O empacotador exige status `Valid` e usa timestamping; se a assinatura for omitida, o EXE continua sendo gerado sem assinatura para validação local. A publicação deve aceitar apenas um resultado `Valid` e a política de certificado da organização.

Para remover, abra o Agendador de Tarefas, exclua `SagaNexus Gateway Bridge` e remova `%LOCALAPPDATA%\SagaNexus\GatewayBridge`.
