# Antigravity ↔ OpenBot Bridge (v2.0 Autônomo)

Ponte bidirecional, **bots virtuais instantâneos**, **Autopilot multi-etapas**, **auto-resposta segura** e daemon silencioso (**Modo Estudo**) para que o **Antigravity** e o **OpenBot** do seu computador trabalhem e conversem juntos em segundo plano sem atrapalhar você enquanto estuda.

---

## O que este projeto faz

1. **Autopilot de Ponta a Ponta (`src/autonomous/autopilot.mjs`)**:
   - Recebe um único objetivo (`--goal`) e executa automaticamente:
     `Planejar (Arquiteto Co-Dev)` → `Implementar` → `Revisar e Otimizar (Revisor e Otimizador)` → `Resumo Silencioso (Resumo Silencioso)`.
   - Se o OpenBot estiver fechado, o pedido fica salvo na fila offline (`waiting_openbot`) e o daemon executa tudo assim que o OpenBot conectar.
2. **Bots Virtuais Instantâneos — Zero Cliques (`src/bots/virtual-bots.mjs`)** & **Pacotes `.zip` (`src/bots/`)**:
   - Com `ag-openbot bot spawn`, você cria novos bots na hora direto no SQLite (sem precisar exportar/importar `.zip` na interface). Eles são multiplexados dinamicamente sobre qualquer agente ativo do OpenBot com isolamento de contexto (`/context/clear`).
   - Também gera pacotes `.zip` oficiais (`openbot-agent-import` v1), incluindo o time pronto [**`dist/openbot-study-team.zip`**](./dist/openbot-study-team.zip).
3. **Auto-Resposta Segura (`src/autonomous/auto-responder.mjs`)**:
   - Aprovações seguras (como rodar testes ou editar arquivos do projeto) e perguntas com opções recomendadas são respondidas automaticamente pela API oficial sem interromper seus estudos.
   - Ações destrutivas (`rm -rf`, `format`, `git push --force`, `drop table`) ou pedidos envolvendo senhas/pagamentos são recusados/retidos e registrados na `inbox` com auditoria completa (`audit`).
4. **Otimização (`src/optimization/optimizer.mjs`)**:
   - Controle de rate-limit em janela deslizante de 1h (respeita o limite de 30 execuções/hora do OpenBot com reserva interativa).
   - *Batching* automático de mensagens pendentes, cache SHA-256 com TTL, compactação automática de contexto (`/context/clear`) e prioridade `BelowNormal` no Windows.
5. **Modo Background / Estudo (`src/daemon/`) & Inicialização Sem Foco (`src/openbot/lifecycle.mjs`)**:
   - Zero dependências externas (Node.js 24 puro com `node:sqlite` WAL).
   - Daemon destacado com `windowsHide: true` (nenhuma janela pisca na tela) e polling adaptativo (`2s` ativo → `15s` ocioso).
   - Comando `openbot-start` inicia o `OpenBot.exe` minimizado sem roubar foco (`SW_SHOWMINNOACTIVE`).
6. **Servidor MCP (`src/mcp/server.mjs`)**:
   - Expõe `openbot_status`, `openbot_list_agents`, `openbot_chat`, `openbot_dialogue`, `openbot_autopilot`, `openbot_spawn_virtual_bot`, `openbot_create_bot`, `openbot_inbox_read`, `openbot_optimize_agent`, `openbot_autonomy_audit` e `openbot_ensure_running` via `stdio`.

---

## Configuração Única no OpenBot (1 clique para todos os bots)

Por segurança do próprio OpenBot, a permissão **Local scripts** precisa ser liberada por você uma única vez:

1. No OpenBot, vá em **Configurações do servidor → Padrões dos agentes** e ative **Local scripts** (e **Manter rodando em segundo plano** nas preferências do app).
2. A partir daí, **todos os agentes atuais e futuros** herdam essa permissão automaticamente — e nossos Bots Virtuais + Autopilot assumem todo o resto sem nenhum clique adicional.

---

## Comandos Principais (`bin/ag-openbot.mjs`)

```powershell
# Verificar status do OpenBot, daemon, fila e inbox
node ./bin/ag-openbot.mjs status

# Executar Autopilot completo (Planejar -> Implementar -> Revisar -> Resumo Silencioso)
node ./bin/ag-openbot.mjs autopilot --goal "Criar API REST com testes automatizados"

# Criar bot virtual instantaneo (sem precisar importar .zip)
node ./bin/ag-openbot.mjs bot spawn --name "Especialista Python" --persona "Escreva scripts Python rapidos e seguros" --effort high

# Conversar com qualquer bot (real ou virtual)
node ./bin/ag-openbot.mjs chat "Arquiteto Co-Dev" "Revise a arquitetura da fila"

# Dialogo colaborativo entre bots
node ./bin/ag-openbot.mjs dialogue --agents "Arquiteto Co-Dev,Revisor e Otimizador" --topic "Otimizar memoria" --rounds 2

# Iniciar OpenBot minimizado sem roubar foco
node ./bin/ag-openbot.mjs openbot-start

# Ver auditoria de decisoes autonomas (prompts/aprovacoes)
node ./bin/ag-openbot.mjs audit

# Daemon silencioso em background (Modo Estudo)
node ./bin/ag-openbot.mjs daemon start --study-mode
node ./bin/ag-openbot.mjs daemon stop
```

---

## Testes Automatizados

```powershell
npm test
```

---

## Publicar no GitHub

```powershell
.\scripts\publish-github.ps1 -RemoteUrl "https://github.com/SEU_USUARIO/antigravity-openbot-bridge.git"
```

---

## Licença

[MIT](./LICENSE)
