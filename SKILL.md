---
name: antigravity-openbot-bridge
description: Orquestra conversas, criacao instantanea de bots virtuais, Autopilot multi-etapas e execucao silenciosa em segundo plano entre o Antigravity e o OpenBot local.
---

# Antigravity ↔ OpenBot Bridge (Modo Autônomo)

Use este projeto para conversar e colaborar com os bots do OpenBot no computador do usuário sem interromper os estudos.

## Fluxo Autônomo Recomendado

1. **Verificar status**: `node ./bin/ag-openbot.mjs status --json`
2. **Criar bot instantâneo (sem precisar importar `.zip`)**:
   `node ./bin/ag-openbot.mjs bot spawn --name "<nome>" --persona "<instrucoes>"`
3. **Executar objetivo de ponta a ponta (Autopilot)**:
   `node ./bin/ag-openbot.mjs autopilot --goal "<objetivo>" --json`
   - Executa: Planejamento (`Arquiteto Co-Dev`) → Implementação → Revisão/Otimização (`Revisor e Otimizador`) → Resumo Silencioso (`Resumo Silencioso`).
   - Se o OpenBot estiver fechado, enfileira na `task_queue` (`waiting_openbot`) para o daemon entregar automaticamente quando o OpenBot conectar.
4. **Respostas seguras automáticas**:
   - Prompts e aprovações seguras são respondidos automaticamente pelo `AutonomousResponder` (`autonomous-safe`).
   - Comandos destrutivos ou pedidos de credenciais/pagamentos são bloqueados e registrados na `inbox` para revisão humana.
5. **Iniciar OpenBot minimizado sem roubar foco** (apenas quando solicitado):
   `node ./bin/ag-openbot.mjs openbot-start`
