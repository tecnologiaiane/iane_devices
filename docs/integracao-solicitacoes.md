# Integração de solicitações com Chamados

A Gestão registra entregas para funcionários ainda sem cadastro e devoluções, substituições e transferências de aparelhos com custódia cadastrada. Na Entrega, o CPF fica na base da Gestão e é mostrado mascarado. A descrição enviada ao Chamados inclui funcionário, cargo, departamento, data desejada e linha. A equipe de TI registra as movimentações no fluxo patrimonial existente. Em Chamados, mantenha nos quatro modelos de checklist uma tarefa obrigatória para registrar a movimentação. A aprovação, a execução do checklist e o encerramento do chamado ocorrem em Chamados.

## Preparação

1. Confirme backups dos bancos, dos anexos e das configurações. Preserve os arquivos `.env` e os volumes existentes ao reconstruir as aplicações.
2. Configure o departamento, a categoria, as subcategorias, o token e os modelos de checklist conforme a documentação de Chamados. Confirme a migração `0028_equipment_requests` e teste o contrato com a coleção do Postman de Chamados. [Documentação de Chamados](https://github.com/tecnologiaiane/iane_chamados/blob/main/docs/integracao-equipamentos.md)
3. Vincule cada conta ativa autorizada ao departamento da integração em Chamados. Use o mesmo e-mail cadastrado na Gestão.
4. Acrescente as variáveis abaixo ao `.env` existente da Gestão. O token deve ser o mesmo que `EQUIPMENT_REQUESTS_TOKEN` em Chamados e deve ficar nos backends.

```dotenv
REQUESTS_INTEGRATION_ENABLED=true
REQUESTS_TICKET_URL=https://chamados.interno.example
REQUESTS_TICKET_PUBLIC_URL=
REQUESTS_TICKET_TOKEN=
REQUESTS_ALLOW_HTTP=false
```

`REQUESTS_TICKET_URL` é a URL base acessível pelo container, sem o caminho da API. Preencha o token no ambiente do servidor. Use `REQUESTS_TICKET_PUBLIC_URL` se o navegador precisar de outro endereço para abrir o portal. Em ambientes com CA interna, disponibilize o certificado confiável ao Node com `NODE_EXTRA_CA_CERTS`. Reserve `REQUESTS_ALLOW_HTTP=true` para testes isolados com dados fictícios.

## Ativação

Reconstrua somente o serviço da Gestão com o Compose existente, mantendo o PostgreSQL e os volumes. Confirme o endpoint `/api/health` e o estado do container. A Gestão usa a estrutura de `movement_requests` já criada pelo servidor, inclusive o campo JSON para os dados da integração. Os registros legados continuam consultáveis. Em bancos existentes, a automigração usa `DATABASE_ADMIN_URL` para conceder ao papel de `DATABASE_URL` acesso de consulta, inserção e atualização em `public.movement_requests`. Confira a listagem autenticada de solicitações após subir o serviço. Em **Movimentações → Solicitações legadas pendentes**, administradores podem aprovar com o registro da movimentação ou recusar solicitações criadas antes da integração. As decisões de solicitações vinculadas à integração continuam no portal de Chamados.

Na edição do usuário, habilite **Solicitações (Abertura)** individualmente, inclusive para administradores que precisarem abrir solicitações. Habilite **Solicitações (Consulta)** para acompanhar. Operadores consultam as próprias solicitações. Administradores e os perfis de gestão existentes com acesso global consultam a lista completa. O link do chamado exige a sessão e as permissões do portal de Chamados.

## Homologação

- Abra uma solicitação de cada tipo. Confira os dados do formulário, o protocolo, a categoria, a subcategoria e o estado **Pendente de aprovação**.
- Aprove no portal e confirme a criação do checklist. Marque o progresso, registre a movimentação pela rotina da TI e finalize o chamado. Confira o acompanhamento na Gestão. Teste também uma recusa e seu motivo.
- Indisponibilize Chamados no ambiente de teste, abra uma solicitação e retome a conexão. Use **Atualizar** ou **Tentar sincronizar**. Confira que o registro original é preservado e que cada solicitação gera um único chamado. Se houver divergência de e-mail, corrija o cadastro na Gestão e sincronize a solicitação original. A nova tentativa lê o e-mail atualizado do solicitante e reutiliza o identificador já registrado.
- Teste um usuário de consulta tentando abrir via tela e API, um usuário de abertura sem consulta e um administrador sem a permissão explícita de abertura.

A Gestão consulta o progresso a cada 30 segundos enquanto a tela está aberta, em lotes, e respeita o intervalo de nova tentativa da API. A data de **conclusão observada** indica quando a Gestão recebeu pela primeira vez o estado `Concluída` neste ciclo. O contrato de Chamados fornece a última atualização, sem um campo específico para a hora do encerramento.

Para pausar aberturas e sincronização, use `REQUESTS_INTEGRATION_ENABLED=false` e atualize o container. A tela continua consultando o último estado persistido e a retomada reutiliza os identificadores já registrados.

## Teste automatizado com PostgreSQL

Execute `npm test`. Para incluir o teste de solicitações com banco, defina `REQUESTS_TEST_DATABASE_URL` com a URL de um banco descartável separado cujo nome termina em `_test`. O servidor cria as tabelas necessárias. O teste usa um servidor HTTP local para simular perda de resposta, progresso e recusa.
