# Antigravity ↔ OpenBot Bridge

Ponte bidirecional, criador de bots, otimizador e daemon silencioso (**Modo Estudo**) para que o **Antigravity** e o **OpenBot** do seu computador trabalhem e conversem juntos em segundo plano sem atrapalhar você enquanto estuda.

---

## O que este projeto resolve

1. **Criação de Bots (`src/bots/`)**: Gera pacotes `.zip` válidos no formato oficial `openbot-agent-import` v1 (com manifesto `openbot-import.json`, `SOUL.md`, memórias, rotinas e a skill embutida `antigravity-bridge`).
   - Já inclui o pacote pronto [**`dist/openbot-study-team.zip`**](./dist/openbot-study-team.zip) com 3 bots pré-configurados:
     - **Arquiteto Co-Dev**: planeja módulos, escreve código e coordena tarefas técnicas com o Antigravity.
     - **Revisor e Otimizador**: revisa qualidade, segurança, consumo de RAM/CPU e sugere testes.
     - **Resumo Silencioso**: compila resumos curtos em português para quando você fizer uma pausa nos estudos.
2. **Conversa Bidirecional e Multi-Bot (`src/conversation/`, `src/openbot/`, `src/mcp/`)**:
   - **Antigravity → OpenBot**: via HTTP API oficial (`AutomationServer`), com descoberta dinâmica de porta/token em `%APPDATA%\OpenBot\automation`, recuperação automática após reinicialização e suporte a rotinas e diálogos multi-rodada com parada por consenso (`[CONCLUIDO]`).
   - **OpenBot → Antigravity**: cada bot criado recebe a skill `antigravity-bridge` (`scripts/ag-notify.mjs`), permitindo enviar resultados assíncronos ou pedidos para outro bot via `POST /v1/inbox` e `POST /v1/queue`.
   - **Servidor MCP (`src/mcp/server.mjs`)**: expõe ferramentas nativas (`openbot_status`, `openbot_list_agents`, `openbot_chat`, `openbot_dialogue`, `openbot_create_bot`, `openbot_inbox_read`, `openbot_optimize_agent`) via `stdio`.
3. **Otimização (`src/optimization/optimizer.mjs`)**:
   - Controle de rate-limit em janela deslizante de 1h (respeita o limite de 30 execuções/hora do OpenBot e reserva slots para conversas ao vivo).
   - **Batching** automático de mensagens pendentes para o mesmo bot em um único prompt numerado.
   - **Cache TTL** com hash SHA-256 para evitar chamadas repetidas.
   - **Compactação automática de contexto**: ao passar do limite de tokens, resume a conversa no SQLite e chama `/context/clear` no OpenBot.
   - **Prioridade Eco (`BelowNormal`)** no sistema operacional para nunca roubar CPU dos seus aplicativos de estudo.
4. **Modo Background / Estudo (`src/daemon/`)**:
   - Zero dependências externas (Node.js 24 puro com `node:sqlite` em modo WAL).
   - Processo destacado com `windowsHide: true` (nenhuma janela preta pisca na tela), consumo mínimo de RAM e polling adaptativo (`2s` ativo → `15s` ocioso).
   - **Fila offline**: se o OpenBot estiver fechado, as mensagens ficam salvas no SQLite (`waiting_openbot`) e são entregues automaticamente assim que você abrir o OpenBot.

---

## Como usar no OpenBot (Passo Único)

1. Abra o **OpenBot** no Windows.
2. Vá em **Configurações do servidor → Importar → Hermes Agent** e selecione o arquivo `dist/openbot-study-team.zip` (ou outro pacote gerado com `ag-openbot bot create`).
3. Em cada bot importado, ative **Permissões → Local scripts** para liberar a API local de automação.
4. Nas preferências do OpenBot, ative **Manter rodando em segundo plano** (*Keep running in background*) para ele ficar quietinho na bandeja do sistema.

---

## Comandos Principais (`bin/ag-openbot.mjs`)

```powershell
# Verificar status do OpenBot, daemon, fila e inbox
node ./bin/ag-openbot.mjs status

# Iniciar daemon silencioso no Modo Estudo (sem janelas, prioridade BelowNormal)
node ./bin/ag-openbot.mjs daemon start --study-mode

# Parar daemon
node ./bin/ag-openbot.mjs daemon stop

# Conversar com um bot (enfileira automaticamente se o OpenBot estiver fechado)
node ./bin/ag-openbot.mjs chat "Arquiteto Co-Dev" "Revise a arquitetura da API"

# Iniciar dialogo colaborativo entre 2 bots
node ./bin/ag-openbot.mjs dialogue --agents "Arquiteto Co-Dev,Revisor e Otimizador" --topic "Otimizar fila SQLite" --rounds 2

# Criar um bot personalizado
node ./bin/ag-openbot.mjs bot create --name "Bot Python" --persona "Especialista em scripts Python rapidos e limpos"

# Reconstruir o pacote do time de estudo
node ./bin/ag-openbot.mjs bot build-team --out ./dist/openbot-study-team.zip

# Ler mensagens enviadas pelos bots para o Antigravity
node ./bin/ag-openbot.mjs inbox list --unread
```

---

## Testes Automatizados

O projeto possui suíte de testes 100% automatizada com mock completo da API do OpenBot (`tests/mock-openbot-server.mjs`):

```powershell
npm test
```

---

## Publicar no GitHub

Quando quiser enviar este repositório para sua conta do GitHub:

```powershell
# Informe a URL do repositorio criado no GitHub (HTTPS ou SSH)
.\scripts\publish-github.ps1 -RemoteUrl "https://github.com/SEU_USUARIO/antigravity-openbot-bridge.git"
```

Ou via CLI:

```powershell
node ./bin/ag-openbot.mjs github-publish --remote-url "https://github.com/SEU_USUARIO/antigravity-openbot-bridge.git"
```

---

## Licença

[MIT](./LICENSE)
