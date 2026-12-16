# Inicialização do Windows e acesso pelo RustDesk

Na página do computador, **Última inicialização** mostra a data informada pelo equipamento. A data da coleta aparece separadamente: o inventário não é uma consulta em tempo real e a última comunicação com o OCS não representa um reinício.

O IANE lê `uptime.LOG_DATE` do [plugin Uptime](https://github.com/PluginsOCSInventory-NG/uptime) quando essa seção está disponível na API. Também aceita `hardware.LASTBOOTUPTIME` e a coleta de registro abaixo. Sem uma data válida, mostra **Não informado pelo OCS**.

## Coleta pelo registro do Windows

1. Revise `scripts/Collect-IaneInventory.ps1` e execute em um computador piloto, como administrador:

   ```powershell
   .\Collect-IaneInventory.ps1
   ```

   O script consulta `Win32_OperatingSystem.LastBootUpTime` e, se instalado, executa apenas `rustdesk.exe --get-id`, com limite de 5 segundos. Grava os resultados em `HKLM\SOFTWARE\IANE\Inventory`, nas visões de 32 e 64 bits. Não reinicia o computador, instala software, muda senhas, cria tarefas agendadas nem abre sessões remotas. Para uma instalação portátil, informe `-RustDeskPath 'C:\caminho\rustdesk.exe'`.

2. No OCS, habilite a configuração **REGISTRY** e cadastre as seguintes consultas. Os nomes precisam ser exatamente os da tabela:

   | Nome da consulta | Hive | Chave | Valor |
   | --- | --- | --- | --- |
   | `IANE.LastBootUpTime` | `HKEY_LOCAL_MACHINE` | `SOFTWARE\IANE\Inventory` | `LastBootUpTime` |
   | `IANE.CollectedAt` | `HKEY_LOCAL_MACHINE` | `SOFTWARE\IANE\Inventory` | `CollectedAt` |
   | `IANE.RustDeskID` | `HKEY_LOCAL_MACHINE` | `SOFTWARE\IANE\Inventory` | `RustDeskID` |

3. Execute um novo inventário pelo método já usado na empresa. Confira na API `/ocsapi/v1/computer/ID` a seção `registry`, com os campos `NAME` e `REGVALUE`, e atualize a página do equipamento no IANE.
4. Após validar o piloto, distribua a coleta pelo método corporativo existente. Execute após a inicialização e periodicamente para manter os dados atualizados. A execução única registra apenas o estado daquele momento.

A [documentação do OCS](https://wiki.ocsinventory-ng.org/03.Basic-documentation/Administration-of-OCS-Inventory-NG/#using-registry-query-feature) descreve a configuração das consultas. O campo Windows representa a inicialização do sistema; desligamentos com Inicialização Rápida podem preservar a sessão do kernel.

## Vínculo e acesso RustDesk

- Usuários com permissão de edição de dispositivos podem consultar e vincular o ID. O vínculo é gravado no PostgreSQL, isolado por servidor OCS e ID do computador, e incluído no backup.
- O ID vinculado no IANE tem prioridade. Salvar o campo vazio volta a usar o ID do inventário. Também são aceitos `rustdesk.RUSTDESK_ID`, `rustdesk.RUSTDESKID` e `hardware.RUSTDESKID` quando houver uma coleta personalizada.
- **Copiar ID** permite abrir a conexão manualmente. **Abrir RustDesk** usa `rustdesk://connect/ID`, conforme a [documentação do protocolo](https://github.com/rustdesk/rustdesk/issues/616#issuecomment-1837468064). O navegador pode pedir autorização para abrir o aplicativo instalado no computador do técnico.
- Os clientes precisam estar configurados para o servidor RustDesk usado pela empresa. A senha ou aprovação da conexão continuam sendo tratadas pelo RustDesk; o IANE não armazena senhas nem as inclui em URLs.
- Se o OCS estiver indisponível, um vínculo já salvo continua consultável. Vincular ou alterar um ID exige validar o equipamento no OCS. Abertura do cliente não comprova que a sessão remota foi estabelecida.

## Atualização do IANE

Atualize o código e refaça a imagem da aplicação. A migração cria `computer_remote_access` e concede `SELECT`, `INSERT` e `UPDATE` ao usuário real de `DATABASE_URL`, pela conexão de `DATABASE_ADMIN_URL`. O usuário da aplicação continua sem privilégios de DDL. Os scripts de inicialização também incluem as permissões necessárias para `iane_app`.
