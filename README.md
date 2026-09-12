# omp-verdict

Portão de verificação para o OMP: o agente para de poder declarar sucesso sozinho.

Uma extensão `.ts`, um agente verificador e uma linha de config. Sem CLI externo, sem servidor, sem dependências.

## O problema

Um coding agent encerra o turno dizendo "pronto". Nada no harness verifica se aquilo é verdade. O `advisor` revisa de forma passiva e **não bloqueia**; o `todo` é auto-relatado.

## O que muda

1. `/verdict once` arma o portão.
2. Cada `edit`/`write` é observado pelo runtime, que calcula uma **revision** (`sha256` da lista de mudanças).
3. Antes de encerrar, o agente precisa rodar o subagente `verifier` — outro modelo, **de família diferente**.
4. O verificador roda os checks reais e escreve o receipt da sessão (`.omp/verdict/sessions/<sessão>/receipt.json`).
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

O runtime publica `revision` e `changes` em `.omp/verdict/sessions/<sessão>/current.json` a cada mudança. O verificador **lê** esse arquivo e copia o valor — nenhum dado de controle viaja por prompt.

```json
{
  "revision": "9f2c1ab4de770315",
  "verdict": "pass",
  "checks": ["bun test: 42 pass (0.2s)"],
  "verifier": { "model": "openai-codex/gpt-5.6-sol", "effort": "xhigh" }
}
```

`verifier.model`, `verifier.effort` e os segundos por check são **aditivos**: a validação lê `revision`, `verdict`, `checks` (não vazio), o spawn observado e o mtime — qualquer campo extra é ignorado. Receipt antigo, sem eles, continua válido. O verificador os tira de `modelRoles.verifier` no `config.yml` (o papel sob o qual ele roda); servem à auditoria e ao A/B de verificadores (C4).

Não existe campo de timestamp. O runtime usa o **mtime do próprio arquivo**, não um valor que o modelo escreveu.

O portão aceita quando **todas** valem:

- a revision bate com a calculada a partir das chamadas de ferramenta observadas
- `verdict` é `"pass"`
- um spawn de `verifier` foi observado **depois** da última mudança
- o mtime do receipt é posterior à última mudança
- autor e verificador **não** pertencem à mesma família de modelo

A última é reavaliada a cada encerramento, não só ao armar: trocar de modelo no meio da sessão (`/model`, `prewalk`, `plan-yolo`) força a checagem a refazer o cálculo em vez de confiar no que valia no início.

A sessão dona não pode escrever, editar nem apagar nada sob `.omp/verdict/` — só o subagente verificador pode.

`write` para alvos de device (`xd://`, `memory://`) não entra no conjunto de mudanças — não há arquivo para o verificador inspecionar.

## Limites conhecidos

- **O receipt não é criptograficamente vinculado.** O portão garante processo, não segurança: quem quiser forjar, forja. Ele existe contra conclusão prematura, não contra adversário.
- **`on` é intrusivo** em sessão longa: bloqueia em todo encerramento com mudanças não verificadas. Use `once`.
- **Verificação fraca** — se o verificador escrever `pass` sem rodar nada, o portão passa. `checks[]` fica para auditoria humana.
- **Família desconhecida não bloqueia.** Se o OMP não resolver a família de um dos dois lados, o veto não se aplica — os outros quatro fatos continuam valendo.
- Sem mudança de arquivo, não há o que verificar: conversa e pesquisa encerram em silêncio.
- **Estado por sessão.** Estado e receipt vivem em `.omp/verdict/sessions/<sessão>/` — duas sessões no mesmo diretório não se sobrescrevem. Arquivos legados na raiz de `.omp/verdict/` são ignorados; pode apagá-los.
- **Mudança de outro processo.** A varredura que pega mudanças não declaradas continua por diretório: um arquivo alterado no mesmo diretório por outra sessão entra na revisão de quem está armado. Não há como atribuir mudanças de filesystem a um processo.

## Medição

```bash
bun scripts/measure.ts              # relatório legível
bun scripts/measure.ts --json       # dados brutos
bun scripts/measure.ts --cwd bsk    # filtra por projeto
```

Lê os transcripts que o OMP já escreve em `~/.omp/agent/sessions/`. `/verdict status` é diagnóstico ao vivo de uma sessão; este script lê o histórico — é o instrumento que responde "o portão se paga".

**Blocos são contados pelo shape**, não por texto: um `session_stop` bloqueado vira `custom_message` com `customType: "session-stop-continuation"`. Casar string daria falso positivo, porque o protocolo e qualquer nota *sobre* o portão contêm as mesmas palavras.

### Custo

O transcript já grava `usage.cost.total` (USD) por mensagem; o script soma isso em três fatias — thread principal, verifier e demais subagentes (advisor incluso):

```
cost (armed sessions with usage: 2):
  total $587.00   main $569.87   subagents $17.13
  per session: p50 $582.30   p90 $582.30   max $582.30
  verifier $11.79 -> 2.0% of armed spend
  mean session: verified $293.50 (n=2)   unverified $0.00 (n=0)
  jq cross-check: jq -s '[.[].message.usage.cost.total // empty] | add' <transcript>.jsonl
```

Definições:

- **overhead do portão** = custo do verifier ÷ custo total das sessões armadas. Turnos gastos refazendo o trabalho após um bloqueio não são atribuíveis ao portão e ficam fora da conta.
- **p50/p90** = custo total por sessão armada (thread principal + subagentes).
- O verifier é reconhecido pelo `name` do spawn de `task` com `agent: "verifier"`; o transcript irmão com esse nome (`<sessão>/<name>.jsonl`) é o que carrega o custo dele.
- A coluna `cost` da tabela é o total da sessão. Conferência manual: o one-liner `jq` acima soma o transcript principal; a soma dos `.jsonl` irmãos em `<sessão>/` dá o resto.

### Captura

Quatro contadores, todos derivados do transcript — nenhum depende de o modelo relatar bem:

```
capture (armed sessions: 2):
  receipts that failed:      1   (blocks citing verdict "fail")
  blocks followed by rework: 2/7   (an edit after the block, not just a fresh receipt)
  unverified rate:           0% (0/2)
  steps to first mutation:   p50 15 (n=2)
```

- **receipts that failed** — bloqueio cujo motivo é `verdict is "fail"`: o verificador escreveu um receipt de falha. A string vem do próprio runtime (`.omp/verdict`), não de prosa do modelo.
- **blocks followed by rework** — bloqueio com pelo menos uma mutação **antes da próxima verificação**. Bloqueio resolvido só com um receipt novo, sem edição no meio, é burocracia — não captura.
- **unverified rate** — fração das sessões armadas que terminaram `unverified` (bloqueadas sem nenhum verifier observado).
- **steps to first mutation** — chamadas de ferramenta até a primeira mutação, inclusive; p50 entre as sessões armadas.

Limite: um receipt `fail` que chega junto com a correção no mesmo turno não vira bloqueio e não aparece aqui — o contador vê o que o **portão recusou**, não o que o verificador reprovou em silêncio.

### Execuções reais

Duas sessões armadas, um repo de teste com bug de uma linha (`gpt-5.6-luna` autor, `claude-opus-5:medium` verificador):

| Sessão | Modo | Spawns de verifier | Bloqueios | Resultado |
|---|---|---|---|---|
| `12-41-43` | `on` | 3 | 2 | verified |
| `12-49-37` | `once` | 1 | 0 | verified |

`2.00 verifier spawns por sessão verificada` — a primeira execução é a que infla. A segunda, depois das correções, fez em uma passada.

### Distribuição de duração de subagente

Mesma varredura, 66 execuções reais:

| | |
|---|---|
| p50 | 3,9 min |
| p90 | 9,2 min |
| p95 | 10,1 min |
| máx | 20,6 min |

> [!warning] A armadilha do estacionamento
> O JSONL continua escrevendo por **7 min** depois do agente fazer `yield`: o runtime arma `task.agentIdleTtlMs` (420 000 ms) e anexa um `session_exit` ao estacionar. São 62 de 66 runs neste histórico.
>
> Contar esse rabo infla toda duração em exatamente 7 min — e faria qualquer watchdog baseado em timestamp disparar sobre um agente **estacionado**, que é estado normal, não travamento.
>
> O script mede até o `yield`, não até o último timestamp.

O que um `task.maxRuntimeMs` mataria:

| Cap | Execuções abortadas |
|---|---|
| 10 min | 4/66 (6,1%) |
| 15 min | 2/66 (3,0%) |
| 20 min | 1/66 (1,5%) |
| **30 min** | **0/66** |
| 45 min | 0/66 |

**Não configure abaixo de 15 min.** `30 min` é rede de segurança que nunca disparou em 66 execuções.

O cap **não substitui** um watchdog: ele aborta o spawn (estado `aborted`, sessão descartada, terminal) e não avisa antes. O watchdog avisaria cedo e nomearia o job; o cap apenas limita o pior caso.

### Não há evidência de travamento

Varredura das mesmas 92 sessões: **0** `task` resultados mencionando `aborted`, **0** mencionando falha, **0** retries, **0** descartes. As lacunas internas que pareciam travamento são o estacionamento acima.

Um watchdog aqui seria construído contra um problema que ainda não se manifestou.

## Arquivos

```
extensions/verdict.ts   runtime: observação, revision, portão, toggle
agents/verifier.md      subagente de verificação
scripts/measure.ts      scanner de transcripts (medição)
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
