# Achados da análise (30/11/2026, versão 1.4.5)

Pontos levantados numa revisão geral do código, para tratar depois. Ordem sugerida: 1 e 2 primeiro.

## 1. `npm start` não funciona no Windows

Os scripts do `package.json` (`start`, `icons`, `dist`) usam `env -u ELECTRON_RUN_AS_NODE`. No Windows o npm roda os scripts pelo `cmd.exe`, que não tem `env`. O CI não é afetado porque chama `npx electron-builder` direto.

**Correção:** um script Node pequeno (ex.: `scripts/run-electron.js`) que apaga `process.env.ELECTRON_RUN_AS_NODE` e inicia o Electron com `child_process.spawn`.

## 2. Risco de perder a lista de contas

`src/main.js`, `loadState` e `saveState`:

- Se `accounts.json` estiver corrompido, `loadState` começa com uma lista vazia e o `saveState` seguinte sobrescreve o arquivo. Os logins continuam em `Partitions/`, mas ficam órfãos.
- `saveState` usa `writeFileSync` direto no arquivo final. Se o app cair no meio da gravação, o arquivo fica corrompido e cai no caso acima.

**Correção:** gravar num arquivo temporário e renomear (gravação atômica), e guardar uma cópia `accounts.json.bak` do arquivo corrompido antes de recomeçar.

## 3. `wait_for` falha com "Erro interno" se a conta for removida

`src/main.js`, `mcpApi.waitFor`: `owner` vira `undefined` se a conta for removida durante a espera, e `owner.id` gera um TypeError. O Claude Code recebe "Erro interno" em vez de uma mensagem clara.

**Correção:** conferir a conta no laço (ex.: `agentTab(childId)` a cada volta) e lançar um `ToolError` explicativo.

## 4. PIN sem limite de tentativas

Só há um atraso de 800 ms por erro, então com PIN de 4 dígitos dá para tentar todos. O risco é baixo, porque o PIN protege só a interface (o README já avisa).

**Possível melhoria:** atraso crescente ou bloqueio temporário depois de N erros.

## 5. Permissão do arquivo do token no Windows

`regenerateMcpToken` grava o token com `mode: 0o600`, que não tem efeito no Windows. Lá a proteção é só a permissão da pasta do usuário. Basta documentar, ou usar `safeStorage` do Electron para cifrar o token.

## 6. Atalhos ⌘1…⌘9 ignoram as abas filhas

Os atalhos ⌘1…⌘9 usam `state.accounts`, enquanto Ctrl+Tab usa `orderedTabs()` e passa também pelas filhas. Pode ser intencional; decidir e documentar.

## 7. Manutenção

- Sem testes nem lint.
- `src/main.js` (~1350 linhas) concentra quase tudo. Separar em módulos (ex.: `pin.js`, `mcp-api.js`, `views.js`, `state.js`) facilitaria a manutenção.

## Pendências do ROADMAP que valem mais

- Criptografar os cookies (fuse `EnableCookieEncryption`) e desligar os fuses de depuração no app empacotado (`RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, `EnableNodeCliInspectArguments`).
- Atualização automática com `electron-updater`: os `latest*.yml` já são publicados nos releases.
