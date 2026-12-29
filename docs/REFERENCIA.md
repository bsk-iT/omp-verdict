# omp-verdict — referência técnica

Detalhes de funcionamento, contratos e limites. Para apresentação, instalação e uso rápido, veja o [README](../README.md).

Uma extensão TypeScript, um agente verificador e uma linha de config. Sem CLI externo, sem servidor, sem dependências.

## O problema

Um coding agent encerra o turno dizendo "pronto". Nada no harness verifica se aquilo é verdade. O `advisor` revisa de forma passiva e **não bloqueia**; o `todo` é auto-relatado.

## O que muda

1. `/verdict once` arma o portão.
2. Cada `edit`/`write` é observado pelo runtime, que calcula uma **revision** (`sha256` da lista de mudanças).
3. Antes de encerrar, o agente precisa rodar o subagente `verifier` — outro modelo, **de família diferente**.
4. O verificador roda os checks reais e escreve o receipt da sessão (`.omp/verdict/sessions/<sessão>/receipt.json`).
5. O runtime recalcula a revision e compara com o conteúdo que o verifier gravou na escrita observada. Bateu → encerra como `verified`. Não bateu → bloqueia e diz o que falta.
6. Dois bloqueios sem sucesso na mesma revision → o turno encerra marcado **`unverified`**, nunca como concluído. Uma mudança nova zera o contador.

O runtime mede; o agente apenas relata.

## Instalação

```powershell
git clone https://github.com/bsk-iT/omp-verdict.git
powershell -ExecutionPolicy Bypass -File <caminho-do-clone>\deploy.ps1
```

O `deploy.ps1` instala `extensions\verdict.ts` e os módulos `lib\project.ts` e `lib\authorship.ts` em `~/.omp/agent/extensions/`, mantendo a estrutura, e `agents\verifier.md` em `~/.omp/agent/agents/`, com backup. `-DryRun` mostra o que faria.

Depois, adicione o papel do verificador em `~/.omp/agent/config.yml`:

```yaml
modelRoles:
  verifier: anthropic/claude-opus-5:high
```

**A família do verificador deve ser diferente da de cada modelo que escreveu.** A comparação ocorre ao verificar a entrega, não ao armar. Um coordenador que apenas delegou pode pertencer à mesma família do verificador.

## Uso

| Comando | Efeito |
|---|---|
| `/verdict once` | **Recomendado.** Um disparo: exige um receipt válido e desarma |
| `/verdict on` | Permanente: exige receipt em todo encerramento com mudanças |
| `/verdict off` | Desliga |
| `/verdict reset` | Zera a baseline de revision |
| `/verdict status` | Modo, revision, nº de mudanças, bloqueios, resultado |

Desligado, o custo de contexto é **zero** — nenhum protocolo é injetado.

### Consultar de outra extensão

Outra extensão OMP rodando na mesma sessão (por exemplo, o [omp-maestro](https://github.com/bsk-iT/omp-maestro), que decide sobre commit, push ou PR) pode perguntar ao Verdict, pelo barramento `pi.events`, se o trabalho atual está aprovado. O desenho é pensado para essa pergunta:

- **Síncrono:** a resposta chega na própria chamada `emit`, antes de ela retornar — o ouvinte roda no mesmo instante e nenhuma promessa fica pendente. A consulta retrata o instante da varredura: escrita que aterrissa depois dela só aparece na consulta seguinte.
- **Silêncio é ausência:** somente a instância principal dona do `sessionId` responde, no máximo uma vez. Sem resposta, o Verdict não está instalado naquela sessão (ou quem respondeu é uma instância de subagente, que nunca responde). Payload malformado é ignorado.
- **Leitura sem efeito:** a consulta varre o disco antes de responder, mas não consome o `once`, não gasta bloqueios e não encerra ciclo — chamar várias vezes devolve o mesmo estado.

```ts
let status: VerdictQueryResponse | undefined;
pi.events.emit("verdict:query", {
  version: 1,
  sessionId: ctx.sessionManager.getSessionId(),
  respond: (s) => {
    status = s;
  },
});
if (status?.result !== "verified") {
  // Sem `verified`, nada segue como verificado: não commite, não pushe, não abra PR como se estivesse.
}
```

| `result` | Significado |
|---|---|
| `verified` | Aprovado — pelo receipt atual ou pela aprovação lembrada — e o disco ainda confere com o que foi aprovado. **Só este valor autoriza seguir como verificado.** |
| `pending` | Há mudanças ainda não aprovadas, ou trabalho em andamento (subagente/job rodando). |
| `clean` | Armado, sem mudanças e sem aprovação lembrada. |
| `off` | Desligado e sem aprovação lembrada. |
| `needs-project` | Sem raiz de projeto selecionada, ou raiz ambígua. |
| `unverified` | Orçamento de bloqueios esgotado sem aprovação. |
| `error` | Erro interno ao responder. Nunca trate como aprovação. |

A resposta traz `mode`, `root`, `revision`, `reason`, `changes`, `authors`, `verifier`, `reviewer`, `independent`, `mainReview` e `paths` do estado atual — no `verified` lembrado, os valores são os da aprovação guardada. `paths` (aditivo; `version` continua `1`) lista os arquivos aprovados nesta sessão para `root`, relativos a ela, com separador `/`, sem repetição — inclusive arquivos apagados que fizeram parte da aprovação. Só vem preenchido quando `result` é `verified` (logo após a aprovação e na aprovação lembrada, mesmo com o `once` já desarmado); em qualquer outro resultado é lista vazia. Quem consulta nunca deve tratar ausência de resposta — ou ausência do campo, de um Verdict antigo — como aprovação: sem campo, não foi possível conferir. `mainReview` é `true` **só** enquanto o fallback por falha de provedor do verifier está ativo para a revisão atual (o principal pode revisar e gravar o receipt); é `false` em todos os outros casos — antes da falha, após nova mutação ou novo spawn de verifier, na aprovação lembrada e no `error`. Quem consulta deve usar esse campo, não o texto de `reason`, para liberar leitura e testes ao principal só nesse estado.

Depois de aprovar no fim do turno, o Verdict lembra a aprovação: no turno seguinte a consulta continua respondendo `verified` com a revisão, a raiz, os autores e o verificador aprovados — mesmo com o `once` já desarmado — enquanto nenhum arquivo do projeto mudar. Em `/verdict on`, aprovações sucessivas acumulam em `paths`: o arquivo de uma entrega anterior continua na lista enquanto o seu stamp for o stamp aprovado; alterado depois, ele só permanece se a alteração entrar numa aprovação posterior. `reset`, novo arm e troca de sessão ou de projeto zeram a lista, como a aprovação lembrada. Edição, exclusão ou mudança por shell derrubam a lembrança na hora (mudança só sob `.git` não conta), inclusive escrita por ferramenta em pasta ignorada como `dist`, que a varredura não vê. `reset`, novo arm, troca de sessão ou de projeto também a descartam. `/verdict status` mostra essa aprovação lembrada enquanto ela valer.

A aprovação vale para a fotografia tirada quando o verifier foi disparado: qualquer diferença de stamp (`mtime`, tamanho ou `ctime`; renomear só a caixa move o `ctime` no NTFS e também conta) fora das escritas declaradas pelas ferramentas é mudança — entra em `paths` e na revisão e, sem autor observado, pede confirmação na próxima verificação (escrita declarada por ferramenta continua um registro só, sem pergunta). Isso vale inclusive para troca de conteúdo com mesmo tamanho e `mtime` depois do recibo: o encerramento bloqueia como não verificado até um novo verifier cobrir o arquivo. Só o recibo do spawn do verifier mais recente é aceito; o de um spawn anterior é ignorado, não apaga nem substitui o atual.

### Várias abas abertas no mesmo vault

O diretório onde o OMP inicia guarda os comprovantes. A pasta do projeto determina quais arquivos verificar. Cada aba deve ter uma sessão própria.

1. Arme `/verdict once` ou `/verdict on`. Informe no pedido o caminho absoluto de uma pasta existente. Use aspas para caminhos com espaços.
2. Se houver mais de uma pasta ou faltar a pasta no vault, informe uma única raiz. Para fixá-la explicitamente, use `/verdict on "E:\Projetos\Meu Projeto"` ou `/verdict once "E:\Projetos\Meu Projeto"`.
3. Confira `project` em `/verdict status`. Conclua as mudanças pendentes antes de mudar de projeto. Rearmar inicia uma nova revisão.

A extensão não troca o diretório do terminal. O executor deve trabalhar na pasta escolhida. Fora de um vault com `.obsidian`, sem pasta indicada, a referência inicial continua sendo o diretório de trabalho. Arquivos fora do projeto não entram na revisão. A seleção delimita a verificação, não é um sandbox.

### Autoria e confirmação manual

O Verdict associa `edit`, `write` e `apply_patch` concluídos com sucesso ao modelo da mensagem que solicitou a operação. Isso vale para o autor principal e para os subagentes `task` observados. Uma troca de modelo não apaga autores anteriores. O modelo que gravou o comprovante como `verifier` é comparado com todos eles. O papel configurado não comprova quem executou a chamada.

`/verdict status` mostra os modelos observados. `current.json` inclui `authors` por caminho e a revisão incorpora a autoria. Leituras e tentativas que falharam não identificam um autor.

Se a varredura encontrar alterações sem uma escrita observada, antes da revisão o Verdict pergunta quem fez as alterações listadas, com três respostas:

1. **Fui eu** — você fez pessoalmente todas as alterações listadas, sem IA nem processo externo. Vale o comportamento anterior de confirmação manual.
2. **Foi um agente desta sessão** — as alterações passam a ter como autores **todos os modelos candidatos do ciclo**: os modelos efetivos, do principal ou de subagentes `task` rastreados, que emitiram uma chamada de ferramenta capaz de alterar disco. A lista de ferramentas sabidamente sem escrita é curta (`read`, `grep`, `glob`, `find`, `web_search`, `todo`, `ask`, `wait`, `task`); qualquer outra — incluindo `bash`, `eval` e ferramentas desconhecidas — conta. Uma escrita (`edit`/`write`/`apply_patch`) que só mira dispositivo (`agent://`, `local://`, `proc://` e afins) ou só o receipt da sessão **não** torna o emissor candidato; alvo ilegível (`<unknown>`) continua contando. Quem só delegou via `task` não é candidato. Essa resposta só é oferecida quando há candidato com modelo identificado; sem candidato, ou com emissor capaz de modelo desconhecido, ela nem aparece. Um formatador rodado por shell por um agente desta sessão segue normalmente por aqui, sem exigir um "não" que travasse a entrega.
3. **Não sei / cancelar** — nenhuma autoria é atribuída e a verificação bloqueia, como antes. Fechar o diálogo ou cancelar a seleção (`select` resolve `undefined`) e sessões sem interface seguem o mesmo caminho: bloqueiam, sem aprovação automática.

A autoria múltipla entra na revisão, em `authors` no `current.json`, no `/verdict status`, no `verdict:query` e na aprovação lembrada — uma contribuição registrada por modelo candidato. O veto de família vale contra **cada** candidato, e a revisão reserva do principal também os considera autores ao pedir aceite. Se o evento atribuído chegar atrasado depois da resposta do agente, ele substitui o registro provisório (e as cópias dos demais candidatos) como antes. Candidatos são limpos a cada nova base. A resposta vale só para as alterações apresentadas, não para futuras edições do arquivo.

O verifier nunca é candidato. A janela capaz do verifier abre na primeira chamada dele que pode alterar disco (a escrita do receipt não conta) e fecha quando ele termina (`completed`, `failed` ou `aborted`), com uma varredura nesse instante para registrar na janela as mudanças de shell dele. Mudança sem autor registrada **dentro** da janela não recebe a resposta do agente — o verifier não aprova o trabalho de shell que ele mesmo fez. Mudança registrada **depois** que a janela fechou (por exemplo, o formatador de um `task` que corrigiu o que o verifier reprovou) volta a ter a resposta do agente normalmente. A varredura de fechamento não invalida um receipt válido quando nada mudou.

A autoria reconhece os formatos de escrita do `edit` (seções por arquivo, `apply_patch`, `magic`, destino de `MV` e de rename). Se a varredura registra uma alteração antes de o evento do subagente chegar, o registro provisório é substituído pela autoria observada quando o evento aterrissa — a mesma escrita não conta duas vezes nem vira "manual" por confirmação. No Windows, caminhos e raiz são comparados sem diferenciar maiúsculas.

### Quando o verifier não pode rodar

Se o spawn mais recente do verifier terminar por erro de provedor — limite de uso, cota ou rate limit, autenticação ou serviço indisponível, lidos do `errorMessage`/`stopReason` do turno e do fim por retry no barramento —, o trabalho não fica parado: a sessão principal pode verificar ela mesma aquela revisão e gravar o receipt da própria sessão com `write`, no caminho da sessão. Vale só dentro desse estado e só para aquela revisão: qualquer nova mutação, nova base ou novo spawn de verifier encerra o estado, e um verifier novo que funcione tem precedência. Verdict `"fail"` do verifier, abort pelo usuário e término sem recibo **não** liberam esse caminho.

As exigências são as mesmas do receipt do verifier (revisão, `pass`, `checks` e a fotografia do início da revisão). Os modelos candidatos atribuídos pela resposta do agente contam como autores também aqui. A identidade do revisor principal precisa ser **observada** na mensagem que emitiu a escrita do receipt (`message_end` correlacionado, com provedor/modelo): sem ela, a escrita é bloqueada com motivo claro e **sem oferta de aceite**, e nem o encerramento nem o `verdict:query` respondem `verified` — o modelo atual (`current()`) nunca substitui a identidade observada. Se a família do modelo principal for diferente da de todos os autores, a aprovação vale direto. Se for a mesma família — ou o principal estiver entre os autores —, a revisão **não é independente**: o Verdict explica isso e só aprova com o seu aceite, válido só para aquela revisão; sem UI ou com recusa, o recibo é bloqueado. A consulta e o `/verdict status` informam quem revisou (`reviewer: "verifier" | "main" | null`) e se foi independente (`independent`), inclusive na aprovação lembrada. No encerramento bloqueado, o gate orienta o principal a ler o `current.json`, inspecionar os `paths`, rodar os checks reais e gravar o receipt — não manda chamar o verifier de novo.

## Receipt

O runtime publica `session`, `root`, `revision`, `changes` e `paths` em `.omp/verdict/sessions/<sessão>/current.json`. Os caminhos alterados são relativos ao projeto. A revisão inclui a sessão e a raiz. A extensão envia ao verificador a identidade e os caminhos absolutos dos dois arquivos. O verificador lê a revisão do arquivo indicado, sem procurar outras sessões.

```json
{
  "revision": "9f2c1ab4de770315",
  "verdict": "pass",
  "checks": ["bun test: 42 pass (0.2s)"],
  "verifier": { "model": "openai-codex/gpt-5.6-sol", "effort": "xhigh" }
}
```

`verifier.model`, `verifier.effort` e os segundos por check são campos opcionais de auditoria. O runtime não confia nesses campos para identificar o revisor: exige a escrita observada do comprovante pelo agente `verifier`.

Não existe campo de timestamp. O runtime usa o **momento e o conteúdo da escrita observada** do verifier, não um valor que o modelo escreveu nem o arquivo relido depois: reescrever `receipt.json` por shell em seguida não aprova nem troca o verdict observado (o arquivo não é relido); já uma escrita **observada** por ferramenta de outro agente/sessão sobre o receipt invalida o comprovante observado.

O portão aceita quando **todas** valem:

- a revision bate com a calculada a partir das chamadas de ferramenta observadas
- `verdict` é `"pass"` no conteúdo gravado pelo verifier
- `checks` não é vazio e cada item é um texto não vazio (um `pass` sem nomear check não aprova)
- um spawn de `verifier` foi observado **depois** da última mudança
- o runtime observou o `verifier` gravar esse comprovante e identificou seu modelo observado (na reserva por falha de provedor, vale o modelo observado do principal — ver exceção abaixo)
- todos os autores de IA pertencem a famílias diferentes da do verificador, e alterações sem autoria observada foram confirmadas pelo operador como dele ("Fui eu") ou atribuídas aos modelos candidatos do ciclo ("Foi um agente desta sessão")
- exceção (reserva): na falha de provedor do verifier, o principal **identificado** pode gravar o receipt; se a revisão não for independente (mesma família ou principal entre os autores), ela só aprova como não independente com o aceite do operador para aquela revisão — sem aceite ou sem UI, bloqueia

Exemplo: se GPT apenas coordenou, Claude escreveu e GPT verificou, a regra de independência passa. Se GPT também escreveu, a mesma revisão não passa com GPT como verificador.

A sessão dona não pode escrever, editar nem apagar nada sob `.omp/verdict/` — só o subagente verificador pode.

`write` para alvos de device (`xd://`, `memory://`) não entra no conjunto de mudanças — não há arquivo para o verificador inspecionar.

## Limites conhecidos

- **O receipt é vinculado à escrita observada, não assinado.** A aprovação vale para o conteúdo que o verifier de fato gravou; reescrevê-lo por shell depois não muda o resultado, mas escrita observada por ferramenta de outro agente sobre ele invalida o comprovante. Mas não é assinatura criptográfica: o portão garante processo, não segurança contra quem controla a máquina. Ele existe contra conclusão prematura, não contra adversário.
- **Trabalho em andamento segura o encerramento.** Se um subagente ou job seu ainda roda quando o turno termina, o Verdict não aprova nem desarma o `once`: bloqueia dentro do mesmo orçamento e, esgotado, encerra como `unverified`. O que esse trabalho gravar depois entra na revision seguinte — com o autor observado, ou como alteração sem autor pedindo sua confirmação.
- **Edições suas entre turnos são capturadas.** A base da varredura fica armada entre turnos: arquivo alterado por você fora do turno aparece como alteração sem autor e pede confirmação antes da revisão. Confirme só o que foi seu: a pergunta lista os arquivos.
- **Retomar a sessão descarta a pendência.** Reiniciar ou retomar a sessão recomeça a base: uma entrega ainda não verificada desse momento não é perseguida depois. Termine a verificação na mesma sessão.
- **Destinos de device não contam como arquivo.** Escritas para `vault://`, `local://` e afins não entram na revision — não há arquivo do projeto para o verifier inspecionar.
- **Nem todo spawn é observado.** Subagentes lançados fora do `task` direto e execuções em threads de trabalho podem chegar só pela varredura, como alteração sem autor: nesse caso, confirme apenas se foi você quem fez.
- **Mudança só via shell em pasta gerada é invisível.** A varredura ignora `dist`, `build`, `node_modules` e similares: alteração feita só por shell nesses locais não é detectada (escrita por ferramenta nesses locais, sim — e derruba até a aprovação lembrada já desarmada).
- **Formatador ou gerador rodado por shell aparece como mudança sem autor — até a pergunta.** Qualquer diferença de stamp fora das escritas observadas pelas ferramentas entra na revisão sem autor observado e abre a pergunta de autoria. Se quem rodou o shell foi um agente desta sessão (principal ou `task` rastreado), a resposta **Foi um agente desta sessão** atribui a mudança a todos os modelos candidatos do ciclo; se foi você, **Fui eu**; sem candidato identificado, a resposta do agente nem é oferecida. Mudança de shell feita pelo próprio verifier dentro da sua janela (até ele terminar) nunca segue pela resposta do agente; depois que a janela fecha, mudanças de outros agentes voltam a seguir por ela.
- **`on` é intrusivo** em sessão longa: bloqueia em todo encerramento com mudanças não verificadas. Use `once`.
- **Verificação fraca** — se o verificador escrever `pass` sem rodar nada, o portão passa. `checks[]` fica para auditoria humana.
- **Identidade incompleta bloqueia.** Se faltar o modelo de uma escrita observada, o modelo real do verificador ou uma família necessária, o portão não aprova. Mudanças indiretas por shell e ferramentas sem eventos correlacionáveis podem aparecer como alterações sem autor.
- Sem mudança de arquivo, não há o que verificar: conversa e pesquisa encerram em silêncio.
- **Estado por sessão.** Estado e receipt vivem em `.omp/verdict/sessions/<sessão>/` — duas sessões no mesmo diretório não se sobrescrevem. Arquivos legados na raiz de `.omp/verdict/` são ignorados; pode apagá-los.
- **Mesma árvore de projeto.** A varredura não distingue processos que alteram a mesma árvore. Para trabalho concorrente no mesmo projeto, use raízes separadas. Compartilhar apenas o vault de início não exige essa separação.

## Medição

```bash
bun scripts/measure.ts              # relatório legível
bun scripts/measure.ts --json       # dados brutos
bun scripts/measure.ts --cwd bsk    # filtra por projeto
```

Lê os transcripts que o OMP já escreve em `~/.omp/agent/sessions/`. `/verdict status` é diagnóstico ao vivo de uma sessão; este script lê o histórico — é o instrumento que responde "o portão se paga".

**Blocos são contados pelo shape com filtro de texto no motivo**: um `session_stop` bloqueado vira `custom_message` com `customType: "session-stop-continuation"` e só conta se o `reason` contém `verdict` (ver `scripts/measure.ts`). O shape evita contar o protocolo e qualquer nota *sobre* o portão; o filtro separa o bloqueio do gate das demais continuações.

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
extensions/lib/project.ts   seleção de diretórios no pedido
extensions/lib/authorship.ts   autoria das chamadas de subagentes
tests/authorship.test.ts   independência e confirmação de autoria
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
