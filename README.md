# omp-verdict

Portão de verificação para o OMP: o agente para de poder declarar sucesso sozinho.

Uma extensão `.ts`, um agente verificador e uma linha de config. Sem CLI externo, sem servidor, sem dependências.

## O problema

Um coding agent encerra o turno dizendo "pronto". Nada no harness verifica se aquilo é verdade. O `advisor` revisa de forma passiva e **não bloqueia**; o `todo` é auto-relatado.

## O que muda

1. `/verdict once` arma o portão.
2. Cada `edit`/`write` é observado pelo runtime, que calcula uma **revision** (`sha256` da lista de mudanças).
3. Antes de encerrar, o agente precisa rodar o subagente `verifier` — outro modelo, **de família diferente**.
4. O verificador roda os checks reais e escreve `.omp/verdict/receipt.json`.
5. O runtime recalcula a revision e lê o receipt. Bateu → encerra como `verified`. Não bateu → bloqueia e diz o que falta.
6. Dois bloqueios sem sucesso → o turno encerra marcado **`unverified`**, nunca como concluído.

O runtime mede; o agente apenas relata.

## Instalação

```powershell
git clone https://github.com/<user>/omp-verdict.git
powershell -ExecutionPolicy Bypass -File <caminho-do-clone>\deploy.ps1
```

O `deploy.ps1` copia `extensions\verdict.ts` para `~/.omp/agent/extensions/` e `agents\verifier.md` para `~/.omp/agent/agents/`, com backup. `-DryRun` mostra o que faria.

Depois, adicione o papel do verificador em `~/.omp/agent/config.yml`:

```yaml
modelRoles:
  verifier: anthropic/claude-opus-5:high
```

**A família precisa ser diferente do modelo que escreve.** Se a sessão roda em OpenAI, o verificador vai em Anthropic — ou o inverso. O `/verdict on` recusa armar quando as famílias coincidem.

## Uso

| Comando | Efeito |
|---|---|
| `/verdict once` | **Recomendado.** Um disparo: exige um receipt válido e desarma |
| `/verdict on` | Permanente: exige receipt em todo encerramento com mudanças |
| `/verdict off` | Desliga |
| `/verdict reset` | Zera a baseline de revision |
| `/verdict status` | Modo, revision, nº de mudanças, bloqueios, resultado |

Desligado, o custo de contexto é **zero** — nenhum protocolo é injetado.

## Receipt

O runtime publica `revision` e `changes` em `.omp/verdict/current.json` a cada mudança. O verificador **lê** esse arquivo e copia o valor — nenhum dado de controle viaja por prompt.

```json
{
  "revision": "9f2c1ab4de770315",
  "verdict": "pass",
  "checks": ["bun test: 42 pass"]
}
```

Não existe campo de timestamp. O runtime usa o **mtime do próprio arquivo**, não um valor que o modelo escreveu.

O portão aceita quando **todas** valem:

- a revision bate com a calculada a partir das chamadas de ferramenta observadas
- `verdict` é `"pass"`
- um spawn de `verifier` foi observado **depois** da última mudança
- o mtime do receipt é posterior à última mudança
- autor e verificador **não** pertencem à mesma família de modelo

A última é reavaliada a cada encerramento, não só ao armar: trocar de modelo no meio da sessão (`/model`, `prewalk`, `plan-yolo`) força a checagem a refazer o cálculo em vez de confiar no que valia no início.

A sessão dona não pode escrever, editar nem apagar nada sob `.omp/verdict/` — só o subagente verificador pode.

## Limites conhecidos

- **O receipt não é criptograficamente vinculado.** O portão garante processo, não segurança: quem quiser forjar, forja. Ele existe contra conclusão prematura, não contra adversário.
- **`on` é intrusivo** em sessão longa: bloqueia em todo encerramento com mudanças não verificadas. Use `once`.
- **Verificação fraca** — se o verificador escrever `pass` sem rodar nada, o portão passa. `checks[]` fica para auditoria humana.
- **Família desconhecida não bloqueia.** Se o OMP não resolver a família de um dos dois lados, o veto não se aplica — os outros quatro fatos continuam valendo.
- Sem mudança de arquivo, não há o que verificar: conversa e pesquisa encerram em silêncio.

## Medição

Duas execuções reais num repo de teste com um bug de uma linha, sessão em `gpt-5.6-luna`, verificador em `claude-opus-5:medium`:

| Métrica | Antes das correções | Depois |
|---|---|---|
| Spawns de verifier | 3 | 1 |
| Bloqueios do portão | múltiplos | 0 |
| Placeholder copiado pelo modelo | `"revision": "clean"` | nenhum |
| Timestamp inventado pelo modelo | `00:00:00Z` | campo removido |

A primeira execução expôs os dois defeitos: o protocolo injetava um placeholder (`<clean>`) antes do primeiro edit, e o modelo o copiava literalmente; e o verificador inventava o timestamp. O portão rejeitou ambos os receipts falsos — o mecanismo funcionava, o custo é que não. Depois das correções o dado de controle vem do filesystem e o agente cumpre o protocolo sem bloqueio.

## Arquivos

```
extensions/verdict.ts   runtime: observação, revision, portão, toggle
agents/verifier.md      subagente de verificação
tests/verdict.test.ts   testes das funções puras
deploy.ps1              instala em ~/.omp/agent/
```

## Inspirações

- `sipyourdrink-ltd/bernstein` — separar o que o runtime mede do que o engine relata
- `Spielewoy/autoprompt-skill` — verificação por quem não escreveu, e `unverified` como estado terminal honesto
- `alvinunreal/oh-my-opencode-slim` — schema de papéis por modelo
- `Enderfga/claw-orchestrator` — `verified` distinto de `ok`

## Testes

```bash
bun test
```

MIT.
