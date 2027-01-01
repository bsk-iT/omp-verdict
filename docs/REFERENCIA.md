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
| `/verdict doctor` | Diagnóstico somente leitura (vale desligado): modo e sessão, raiz e validade, modelo principal/verificador e famílias, conflito autor × verificador, presença do Maestro e prontidão |

Desligado, o custo de contexto é **zero** — nenhum protocolo é injetado.

### Consultar de outra extensão

Outra extensão OMP rodando na mesma sessão (por exemplo, o [omp-maestro](https://github.com/bsk-iT/omp-maestro), que decide sobre commit, push ou PR) pode perguntar ao Verdict, pelo barramento `pi.events`, se o trabalho atual está aprovado. O desenho é pensado para essa pergunta:

- **Síncrono:** a resposta chega na própria chamada `emit`, antes de ela retornar — o ouvinte roda no mesmo instante e nenhuma promessa fica pendente. A consulta retrata o instante da varredura: escrita que aterrissa depois dela só aparece na consulta seguinte.
- **Silêncio é ausência:** somente a instância principal dona do `sessionId` responde, no máximo uma vez. Sem resposta, o Verdict não está instalado naquela sessão (ou quem respondeu é uma instância de subagente, que nunca responde). Payload malformado é ignorado.
- **Leitura sem efeito:** a consulta varre o disco antes de responder, mas não consome o `once`, não gasta bloqueios e não encerra ciclo — chamar várias vezes devolve o mesmo estado.
- **Consulta por raiz (aditivo):** o pedido pode trazer `root: string` (absoluta). Sem o campo, responde pela raiz ativa, como sempre. Com o campo, responde **somente** por aquele projeto — ativo ou guardado — revalidando o disco dele e trazendo o `root` respondido: nunca mistura dados de outro projeto. Raiz nunca acompanhada responde `clean` com o gate armado (ou `off` desarmado), `paths` vazio e nenhuma mudança atribuída.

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
| `pending` | Há mudanças ainda não aprovadas, trabalho em andamento (subagente/job rodando), ou mudança sem autor cuja única revisão normal ainda não foi pedida nem tentada. Com FAIL autêntico já observado na revisão atual, traz `technicalFailure: true` (ver abaixo) — e continua sem autorizar publicar. |
| `clean` | Armado, sem mudanças e sem aprovação lembrada. |
| `off` | Desligado e sem aprovação lembrada. |
| `needs-project` | Sem raiz de projeto fixada ainda. Não autoriza publicar — e também não trava leitura, busca ou notas. |
| `unverified` | Orçamento de bloqueios esgotado sem aprovação, **ou mudança sem autor confirmado já pedida/tentada uma vez** (nunca aprovável como um todo; ver Autoria). Antes disso ela lê `pending` — ler a consulta nunca consome a tentativa. Com PASS independente autêntico na revisão, pode trazer `partialPaths` (fatia totalmente atribuída; `paths` continua vazio). Com FAIL autêntico na revisão, traz `technicalFailure: true` inclusive com autoria mista — nunca leia esse caso como simples falta de autoria. |
| `error` | Erro interno ao responder. Nunca trate como aprovação. |

A resposta traz `mode`, `root`, `revision`, `reason`, `changes`, `authors`, `verifier`, `reviewer`, `independent`, `mainReview`, `paths`, `partialPaths`, `technicalFailure` e `pinnedBy` do estado atual — `pinnedBy` é `"operator"` quando a pasta foi fixada por `/verdict on|once <pasta>`, `"delegation"` quando foi fixada pela linha `Project root:` ou por destino de escrita, e `null` sem pin; num payload de Verdict antigo (campo ausente), trate raiz pinada como `"operator"`. `pinned` continua `true` nos dois casos de pin — no `verified` lembrado, os valores são os da aprovação guardada. `paths` (aditivo; `version` continua `1`) lista os arquivos aprovados nesta sessão para `root`, relativos a ela, com separador `/`, sem repetição — inclusive arquivos apagados que fizeram parte da aprovação. Só vem preenchido quando `result` é `verified` (logo após a aprovação e na aprovação lembrada, mesmo com o `once` já desarmado); em qualquer outro resultado é lista vazia. `partialPaths` (aditivo; `version` continua `1`) só vem preenchido quando `result` é `unverified` por mudança sem autor **e** existe um PASS independente autêntico vinculado à revisão atual — receipt escrito pelo verifier (nunca o fallback da sessão principal), `checks` válidos e não vencidos para esta revisão, sem conflito de família de nenhum autor atribuído, sem drift desde a fotografia e sem jobs em andamento. Lista, no mesmo formato de `paths` (relativo a `root`, `/`, sem repetição), somente os caminhos cuja **todas** as mutações têm autor confirmado — caminho misto (mesmo path com mutação sem autor) fica fora. Ausente nos demais resultados (inclusive o `verified` lembrado, onde `paths` já cobre) e quando o PASS não é autêntico ou válido; nunca aprova a revisão inteira. É recalculado a cada consulta a partir do estado vivo — não vira aprovação guardada — por isso segue disponível na hora do commit, depois do encerramento do turno e em consulta por raiz guardada enquanto o disco conferir. `/verdict off` explícito zera o ciclo (como sempre zera mutações e aprovação lembrada), então o campo some junto; o desarme interno do `once` após um `verified` mantém só a aprovação lembrada daquele `verified` — `partialPaths` continua ausente ali e qualquer deriva de disco depois do encerramento derruba a lembrança sem ressuscitar fatia nenhuma. Quem consulta nunca deve tratar ausência de resposta — ou ausência do campo, de um Verdict antigo — como aprovação: sem campo, não foi possível conferir. `mainReview` é `true` **só** enquanto o fallback por falha de provedor do verifier está ativo para a revisão atual (o principal pode revisar e gravar o receipt); é `false` em todos os outros casos — antes da falha, após nova mutação ou novo spawn de verifier, na aprovação lembrada e no `error`. Quem consulta deve usar esse campo, não o texto de `reason`, para liberar leitura e testes ao principal só nesse estado. `pinned` (aditivo; `version` continua `1`) espelha se a raiz foi fixada — por `/verdict on|once <pasta>`, pela linha `Project root:` de um `task`, por destino absoluto de escrita ou por restauração pinada: com `pinned: true`, quem consulta não deve sugerir outra raiz; com `pinned: false` ou campo ausente (Verdict antigo), a raiz corrente, se houver, continua sendo a referência.

`technicalFailure` (aditivo; `version` continua `1`) só existe quando o receipt **observado na escrita** do verifier — ou do fallback da sessão principal aceito para aquela revisão — é um `fail` válido para exatamente a revisão atual, com checks nomeados e sem deriva posterior. Vale também com autoria mista/sem autor, e o ciclo guardado de uma raiz estacionada (`parked`) responde pelo seu próprio receipt. É veto, não permissão: continua presente com jobs em andamento (iniciar trabalho alheio nunca abre janela de publicação) e durante uma nova tentativa de verifier para a mesma revisão — o spawn apaga os campos do receipt, mas o FAIL já observado fica guardado desde a captura (sem consulta intermediária) até um novo `pass` **válido pelo gate completo** substituí-lo ou a revisão mudar — um `pass` sem checks, para outra revisão ou de família/autor proibido é só uma escrita nova e não apaga o veto. Um `fail` sem checks nomeados não é FAIL válido para este campo (mesma exigência de um `pass`): sem o campo, a resposta segue o fluxo normal de autoria; o encerramento do turno continua barrando esse receipt como não aprovado. Ausência de revisão, `pass`, receipt de outra revisão ou gravado direto no disco nunca geram o campo: ausência de revisão não é FAIL. Autorização manual do operador é só o registro de commit do parceiro — nunca vira revisão, não promove `unverified` a `verified` e não apaga um FAIL autêntico.

Depois de aprovar no fim do turno, o Verdict lembra a aprovação: no turno seguinte a consulta continua respondendo `verified` com a revisão, a raiz, os autores e o verificador aprovados — mesmo com o `once` já desarmado — enquanto nenhum arquivo do projeto mudar. Em `/verdict on`, aprovações sucessivas acumulam em `paths`: o arquivo de uma entrega anterior continua na lista enquanto o seu stamp for o stamp aprovado; alterado depois, ele só permanece se a alteração entrar numa aprovação posterior. `reset`, novo arm e troca de sessão zeram a lista, como a aprovação lembrada (trocar de projeto por delegação guarda a lista da raiz, não a zera). Edição, exclusão ou mudança por shell derrubam a lembrança na hora (mudança só sob `.git` não conta), inclusive escrita por ferramenta em pasta ignorada como `dist`, que a varredura não vê. `reset`, novo arm e troca de sessão também a descartam. `/verdict status` mostra essa aprovação lembrada enquanto ela valer.

A aprovação vale para a fotografia tirada quando o verifier foi disparado: qualquer diferença de stamp (`mtime`, tamanho ou `ctime`; renomear só a caixa move o `ctime` no NTFS e também conta) fora das escritas declaradas pelas ferramentas é mudança — entra em `paths` e na revisão e, sem autor observado, **nunca aprova**: o verifier revisa e testa do mesmo jeito, a consulta e o encerramento respondem `unverified` sem repetir o turno por isso, e nada é publicado como verificado. (Escrita declarada por ferramenta continua um registro só, sem pergunta nenhuma.) Isso vale inclusive para troca de conteúdo com mesmo tamanho e `mtime` depois do recibo: um novo verifier cobre o arquivo para revisão, mas sem autoria confirmada a revisão segue `unverified`. Só o recibo do spawn do verifier mais recente é aceito; o de um spawn anterior é ignorado, não apaga nem substitui o atual.

### Saúde entre extensões (`verdict:health`) e `/verdict doctor`

Além da consulta de aprovação, outra extensão da **mesma sessão** pode perguntar se o Verdict está presente e como está vinculado — sem varrer disco, sem gastar o `once` e sem tocar em aprovação lembrada. O contrato é o mesmo dos demais doctors da suíte (`maestro:health`/`verdict:health`), síncrono, no barramento `pi.events`:

```ts
pi.events.emit("verdict:health", {
  version: 1,
  sessionId: ctx.sessionManager.getSessionId(),
  respond: (h) => {
    // h: { version: 1, sessionId, mode: "off"|"once"|"on", root: string|null, pinned: boolean,
    //      pinnedBy: "operator"|"delegation"|null, roots: { root: string, state: "active"|"parked" }[] }
  },
});
```

- Respondem somente a instância principal da própria sessão (`sessionId` igual ao dono). Pedido malformado (versão, `sessionId` ou `respond` inválidos), de outra sessão ou de subagente é **ignorado em silêncio**; campo extra não quebra um pedido válido, e um `respond` que lança erro é contido pelo barramento.
- A resposta lê só o vínculo em memória (`mode`, `root`, `pinned`, `pinnedBy` atuais e `roots` — raiz ativa primeiro, depois as guardadas, sem varrer disco): nenhuma varredura, arquivo, `appendEntry`, alteração de revisão/aprovação ou gasto de `once`. Chamar de novo devolve o mesmo vínculo.
- **Silêncio não prova ausência:** sem resposta, diga apenas *indisponível/incompatível nesta sessão* — a extensão parceira é opcional e o Verdict funciona sem ela. Nunca trate silêncio como aprovação (isso é papel do `verdict:query`, que não deve ser usado para health).

`/verdict doctor` é o diagnóstico humano desse contrato, somente leitura e válido até com o modo `off`. Ele mostra: modo e `sessionId` do vínculo; raiz atual, se ainda existe como diretório e se está pinada; modelo principal efetivo e a resolução de `@verifier`, com as famílias de ambos quando resolvíveis (resolução local — **não é autenticação do provedor nem prova de autoria**); os autores observados da revisão com suas famílias; e a presença do Maestro, sondada uma única vez pelo `maestro:health` da mesma sessão (resposta malformada ou ausente conta como indisponível/incompatível, nunca como certeza de desinstalação). Não lê catálogo de modelos, receipt nem estado em disco, não chama modelo nenhum e não persiste nada.

Quando um autor **observado** na revisão pertence à mesma família do verificador configurado, o doctor reporta `CONFLITO de família` com a ação concreta (configurar `@verifier` de outra família) — o julgamento usa os autores observados, nunca só o modelo principal: um coordenador que só delegou pode ser da família do verificador sem conflito, e um subagente autor dessa família conflita mesmo com o principal de outra. A linha de prontidão resume as pendências acionáveis (verificador não resolvido, raiz inválida ou ausente com o gate armado, conflito de família); o Maestro ausente não bloqueia a prontidão, porque é parceiro opcional. Invocado do contexto de outra sessão que não a dona do vínculo (sem um novo `session_start` nela), o doctor responde apenas indisponível nessa sessão: não exibe raiz/autores da sessão dona, não sonda o Maestro com o `sessionId` alheio e não altera a sessão dona. Uma raiz pinada que não pode ser consultada pelo `stat` (qualquer falha, sem atribuir causa) é reportada como indisponível — "falha ao consultar pasta" — com a ação de verificar caminho e acesso ou rearmar numa pasta acessível; nunca aborta o diagnóstico.

### Várias abas abertas no mesmo vault

O diretório onde o OMP inicia guarda os comprovantes. A pasta do projeto determina quais arquivos verificar. Cada aba deve ter uma sessão própria.

Sem raiz fixada, a sessão **não trava**: leitura, busca, descoberta e escrita de notas no vault passam livremente. A raiz se fixa automaticamente, **antes** de a escrita ou o executor rodar (com a baseline tirada nesse instante), por qualquer um destes caminhos:

1. **Linha de delegação** — a linha literal `Project root: <diretório absoluto existente>` como primeira linha do campo `task` de cada executor (no primeiro `step`, se o item for escalonado). O Verdict a reconhece nas próprias chamadas `tool_call` da sessão — sem depender da ordem de ouvintes de outras extensões — e pina a raiz. É o caminho do coordenador (com ou sem omp-maestro: sem ele, o protocolo injetado em `before_agent_start` orienta o próprio modelo a emitir a linha, descobrindo antes com ferramentas de leitura).
2. **Destino absoluto inequívoco** — a primeira escrita (`edit`/`write`/`apply_patch`) cujo destino absoluto cai dentro de um repositório (ancestral com `.git`, subindo até o limite do vault ou da raiz do volume). O diretório do vault com `.obsidian` nunca é aceito como raiz por essa subida.
3. **Sessão restaurada** — a raiz pinada gravada na sessão anterior.
4. **Comando** — `/verdict on "E:\Projetos\Meu Projeto"` ou `/verdict once "E:\Projetos\Meu Projeto"` (aspas para espaços).

Caminhos soltos no texto de pedidos, prompts e tarefas **não** são destino confiável e nunca fixam raiz. Diretórios absolutos existentes nomeados no pedido são apenas oferecidos no protocolo (via `lib/project.ts`) como **candidatos** à linha `Project root:` — nunca selecionados automaticamente por referência casual. Uma rodada mistura uma raiz só, e a validação é por executor, antes de qualquer um rodar:

- Lote fixando a raiz: **todo** executor declara a mesma raiz na primeira linha — um executor silencioso ou com linha inválida (pasta inexistente/não absoluta) recusa a chamada inteira, para ninguém executar sem vínculo.
- Raiz pinada **pelo operador** (`pinnedBy: "operator"` — arm com pasta, ou restore pinado de Verdict antigo sem o campo): declaração ou destino divergente **nunca** é aceito, limpo ou não; o outro projeto entra só após liquidar a revisão e rearmar com a pasta dele.
- Raiz pinada **por delegação** (`pinnedBy: "delegation"` — linha `Project root:` ou destino absoluto) e raiz não pinada (só o diretório inicial fora do vault): declaração ou destino divergente **guarda o ciclo completo da raiz atual e ativa a outra** (restaurando o ciclo guardado dela, se houver, revalidado contra o disco no retorno) — desde que nenhum subagente ou job esteja rodando e a janela do verifier esteja fechada; com trabalho em andamento a troca é recusada para aquela chamada, para não órfãoar quem ainda vai escrever.
- Destinos de uma escrita contam todos: um patch que toca a raiz pinada e outro projeto nomeia as duas e é recusado como tal.

Cada recusa vale **só para aquela chamada**, com orientação para separar — a troca nunca aprova nada, nunca apaga pendência e nunca mistura alterações, autores, recibos ou paths entre raízes; nunca trava o turno inteiro e nunca pede a pasta ao usuário. Descoberta continua livre: ferramentas de leitura e a localização restrita por nome (`maestro_locate_project`, quando presente) não fixam raiz nem viram candidatas a autoria. Confira `project` e `pinned` em `/verdict status`. Rearmar ou `/verdict reset` inicia uma nova revisão.

### Vários projetos na mesma sessão

Uma sessão pode coordenar vários projetos intercalados: uma raiz ativa por vez, as demais guardadas em memória com o ciclo completo (mutações com autores, snapshot, receipt observado e fotografia da revisão, aprovação lembrada/acumulada, pedidos/tentativas de revisão e orçamento de bloqueios). `current.json` e `receipt.json` continuam um par por sessão, sempre da raiz ativa — receipt de outra raiz nunca aprova a ativa. Escrita observada (ou evento atrasado de subagente) para arquivo de raiz guardada cai no ciclo daquela raiz, ou derruba a aprovação dela; alteração em disco numa raiz guardada invalida a aprovação dela na consulta e na volta. No encerramento do turno, raiz guardada com alterações não aprovadas impede o conjunto `verified` (e o `once` não desarma como aprovado): o gate usa o orçamento de bloqueios citando a raiz para o modelo voltar a ela, e depois encerra `unverified` sem laço infinito; autoria desconhecida segue terminal, com no máximo um pedido de revisão por revisão. Depois do `once` desarmado, a consulta com `root` continua respondendo `verified` para cada raiz aprovada enquanto o disco dela conferir. `reset`, `off`, rearmar e troca de sessão limpam as raízes guardadas; reiniciar recomeça a base, como na raiz única. `/verdict status` e `/verdict doctor` listam as raízes guardadas. Com o gate armado e raiz pinada por delegação, um lote só declara uma raiz por vez — projetos em paralelo só com o gate desligado.

**Dono único por arquivo (raízes aninhadas).** Todo arquivo pertence à raiz acompanhada **mais interna** que o contém (ativa ou guardada): varredura, onset, snapshot, comparação com a fotografia/aprovação lembrada e `paths` de cada raiz ignoram o que está sob uma raiz acompanhada mais interna — a mãe nunca ganha registro sem autor por causa da filha, e a filha nunca é desculpada pela mãe. Escrita observada vai para o ciclo do dono, ativo ou guardado, com a mesma regra de onset da raiz ativa (registro sem autor anterior à chamada é preservado). Declaração ou destino **dentro** de uma raiz já acompanhada não cria raiz nova: resolve para essa raiz externa, que fica ou volta a ser a ativa e cobre o arquivo (com `pinnedBy: "operator"` nada muda); na consulta, `root` dentro de raiz acompanhada responde pelo estado da externa, com `root` = externa. A ordem inversa continua valendo: filha acompanhada antes da mãe mantém a divisão pela raiz mais interna e a base da mãe nasce sem a subárvore — mas se a pasta da filha sumir, as exclusões contam como alteração dela (`missing`) e o conjunto não aprova em silêncio. Com uma raiz só acompanhada, nada muda. Raiz já aprovada e sem pendência cuja pasta sumiu sai do acompanhamento em silêncio (consulta, `promoteApprovedParked` e stops seguintes) **somente quando nenhuma outra raiz acompanhada a contém**; contida numa raiz acompanhada, a exclusão é alteração não revisada dela e vale a regra `missing` acima. Raiz default limpa (sessão iniciada na pasta, nada declarado) pode ser abandonada **somente por estreitamento para dentro dela**: declaração ou destino numa subpasta-projeto passa a valer como raiz e a default não fica guardada — mas a decisão varre o disco antes (ativa varrida na hora; guardada varrida antes de ser apagada), então alteração por shell desde a base conta como registrada e a default é mantida/guardada como qualquer raiz; destino fora dela nunca abandona, só guarda. Patch que mistura destino da default com outro projeto segue recusado. Raiz com pendência cuja pasta sumiu (guardada ou ativa) encerra `unverified` citando a raiz faltante e qualquer pendência guardada revisável — nunca pede volta a ela; raiz guardada terminal só encerra o conjunto quando nenhuma outra pendência revisável existe, senão o bloqueio cita as duas.

A extensão não troca o diretório do terminal. O executor deve trabalhar na pasta fixada. Fora de um vault com `.obsidian`, sem pasta indicada, a referência inicial continua sendo o diretório de trabalho. Arquivos fora do projeto não entram na revisão. A seleção delimita a verificação, não é um sandbox.

### Autoria sem pergunta

O Verdict associa `edit`, `write` e `apply_patch` concluídos com sucesso ao modelo da mensagem que solicitou a operação. Isso vale para o autor principal e para os subagentes `task` observados. Uma troca de modelo não apaga autores anteriores. O modelo que gravou o comprovante como `verifier` é comparado com todos eles (veto de família por autor atribuído). O papel configurado não comprova quem executou a chamada.

Vale para qualquer agente de `task` — inclusive os de leitura/geração (`scout`, `sonic`), sem filtro por nome: o runtime rastreia toda chamada `task` do pai e só o `verifier` é especial (receipt e janela capaz). A escrita do `sonic` entra como autor com o modelo efetivo da mensagem dele e sofre o mesmo veto de família; a leitura do `scout` não é autoria. Cobertura: `tests/authorship.test.ts` (“sonic generation delegate…”, “scout bulk-read delegate…”).

`/verdict status` mostra os modelos observados, os autores e os candidatos. `current.json` inclui `authors` por caminho (a revisão incorpora a autoria) e `candidates`/`candidateUnknown`. Leituras e tentativas que falharam não identificam um autor.

Alteração sem escrita observada — formatador ou gerador por shell, edição manual entre turnos, spawn não observado — **não abre pergunta nenhuma**. O fluxo segue normal: o verifier lê os `paths`, inspeciona e roda os checks como em qualquer mudança. O encerramento pede **uma** revisão normal quando nenhuma foi tentada nesta base (com checks reais nomeados no receipt — nunca afirma revisão sem checks) e registra esse pedido na própria emissão: um segundo encerramento na mesma revisão, sem conseguir disparar o verifier, já encerra `unverified` sem repetir a pergunta dentro do orçamento. Depois da tentativa/pedido, ou se o verifier estiver indisponível, encerra como **`unverified`** sem insistir numa aprovação que a autoria ausente torna impossível. Na consulta (`verdict:query`), a mudança sem autor lê **`pending`** enquanto a revisão única não foi pedida nem tentada — ler a consulta nunca consome a tentativa — e **`unverified`** a partir do pedido ou da tentativa, sem nova solicitação para a mesma revisão; isso mantém o `once` do Maestro alinhado (nem `pending` nem `unverified` autoriza publicar). `unverified` nunca se confunde com `verified`. Com PASS independente autêntico na revisão atual, a consulta `unverified` traz ainda `partialPaths` com a fatia totalmente atribuída (contrato no protocolo de consulta acima); sem esse PASS — ou com o fallback da sessão principal, conflito de família, drift, jobs ou receipt vencido — o campo fica ausente. A revisão e os candidatos **persistem entre turnos**: no turno seguinte o modelo retoma o trabalho, edita e verifica de novo sem que ninguém pergunte nada, até `/verdict reset` ou rearmar recomeçar a base (aí candidatos e registros provisórios são limpos).

Os **candidatos** são os modelos efetivos, do principal ou de subagentes `task` rastreados, que emitiram uma chamada de ferramenta capaz de alterar disco neste ciclo — a lista de ferramentas sabidamente sem escrita é curta (`read`, `grep`, `glob`, `find`, `web_search`, `todo`, `ask`, `wait`, `task`); qualquer outra, incluindo `bash`, `eval` e desconhecidas, conta. Uma escrita que só mira dispositivo (`agent://`, `local://`, `proc://` e afins) ou só o receipt da sessão **não** torna o emissor candidato; alvo ilegível (`<unknown>`) continua contando. Quem só delegou via `task` não é candidato. Candidatos são **pistas para o verifier e para você** (`candidates` no `current.json`, linha no `status`) — nunca autores confirmados: não entram em `authors`, não satisfazem o veto de família e nenhuma confirmação humana ou independente é inventada por perto deles. Se um emissor capaz tiver modelo desconhecido, `candidateUnknown` registra o fato e a lista de candidatos fica vazia, em vez de fingir uma lista curta.

O verifier nunca é candidato. A janela capaz do verifier abre na primeira chamada dele que pode alterar disco (a escrita do receipt não conta) e fecha quando ele termina (`completed`, `failed` ou `aborted`), com uma varredura nesse instante para registrar na janela as mudanças de shell dele. Mudança de shell do próprio verifier entra como qualquer alteração sem autor: revisada no fluxo, `unverified` no fim — o verifier não aprova o trabalho de shell que ele mesmo fez. A varredura de fechamento não invalida um receipt válido quando nada mudou.

A autoria reconhece os formatos de escrita do `edit` (seções por arquivo, `apply_patch`, `magic`, destino de `MV` e de rename). Se a varredura registra uma alteração antes de o evento do subagente chegar, o registro provisório é substituído pela autoria observada quando o evento aterrissa — a mesma escrita não conta duas vezes. No Windows, caminhos e raiz são comparados sem diferenciar maiúsculas.

Artefatos transitórios são ignorados **somente na varredura**, e só com sinal de artefato: arquivo sob `logs/`, `log/`, `test-results/` (não-fonte) ou `playwright-report/`, ou log rotacionado (`*.log.<n>`). Um `.log` solto na raiz **não** é ignorado por extensão genérica. A ignorância nunca alcança: fonte ou config de código onde quer que more (um `test-results/config.ts` é fonte, não ruído); segmentos `fixtures`/`fixture`/`__fixtures__`/`snapshots`/`__snapshots__`/`testdata`/`test-data`, sempre preservados; **arquivo explicitamente escrito ou aprovado neste ciclo** — deriva dele depois do disparo entra como alteração sem autor (inclusive na largada de uma escrita do agente, via onset check) e derruba o `verified`; nem **arquivo rastreado pelo Git** (`example.log`, `test-results/output.json`): havendo candidatos transitórios, o índice é consultado **uma vez em lote** (`git ls-files`, argumentos fixos, sem shell, só então) e rastreados nunca são filtrados — falha da consulta é conservadora (nada é filtrado), e a mesma consulta em lote vale na largada de uma escrita (`onsetCheck`), antes da primeira varredura. Fora de repositório, nada é rastreado e o filtro normal se aplica.

Saída ignorada pelo Git (ex.: `bin/`, `obj/` de build) também é ruído de varredura, **criada ou removida** (um `clean` que apaga a saída não entra na revisão): um único lote `git check-ignore -z --stdin` classifica todos os candidatos contra as regras reais do repositório (`.gitignore` aninhados, exceções `!`, exclude global e do repositório), sem custo por arquivo. Como o `check-ignore` é sensível ao índice, arquivo rastreado ou staged — inclusive o forçado com `git add -f` depois de ignorado, sem mudar o stamp — nunca é filtrado. Arquivo só é filtrado quando está fora de HEAD **e** do índice (listados em um lote cada): `git rm` ou `git rm --cached` de arquivo rastreado sob regra de ignore continua contando, presente ou apagado. HEAD vazio só vale para branch sem commit (ref de `HEAD` ainda inexistente, conferido com `show-ref --verify`); qualquer outra falha ao listar HEAD/índice preserva tudo e não filtra nada. Fora de repositório, nada é ignorado por esta regra. Escrita explícita por ferramenta em path ignorado continua autoria normal e nunca é filtrada.

### Quando o verifier não pode rodar

Se o spawn mais recente do verifier terminar por erro de provedor — limite de uso, cota ou rate limit, autenticação ou serviço indisponível, lidos do `errorMessage`/`stopReason` do turno e do fim por retry no barramento —, o trabalho não fica parado: a sessão principal pode verificar ela mesma aquela revisão e gravar o receipt da própria sessão com `write`, no caminho da sessão. Vale só dentro desse estado e só para aquela revisão: qualquer nova mutação, nova base ou novo spawn de verifier encerra o estado, e um verifier novo que funcione tem precedência. Verdict `"fail"` do verifier, abort pelo usuário e término sem recibo **não** liberam esse caminho.

As exigências são as mesmas do receipt do verifier (revisão, `pass`, `checks` e a fotografia do início da revisão). Candidatos nunca contam como autores aqui também: havendo mudança sem autor, a revisão segue `unverified` mesmo com o receipt da reserva gravado. A identidade do revisor principal precisa ser **observada** na mensagem que emitiu a escrita do receipt (`message_end` correlacionado, com provedor/modelo): sem ela, a escrita é bloqueada com motivo claro e **sem admitir a revisão**, e nem o encerramento nem o `verdict:query` respondem `verified` — o modelo atual (`current()`) nunca substitui a identidade observada. Se a família do modelo principal for diferente da de todos os autores, a aprovação vale direto. Se for a mesma família — ou o principal estiver entre os autores —, a revisão **não é independente**: não há diálogo de consentimento nenhum. Após a falha real de provedor, o Verdict admite a revisão automaticamente, só para aquela revisão, e a registra como não independente (`reviewer: "main"`, `independent: false`) — admissão automática não é aceite do operador, não promove autoria desconhecida (que segue bloqueada acima) e nunca conta como PASS independente ou `partialPaths`. A consulta e o `/verdict status` informam quem revisou (`reviewer: "verifier" | "main" | null`) e se foi independente (`independent`), inclusive na aprovação lembrada. No encerramento bloqueado, o gate orienta o principal a ler o `current.json`, inspecionar os `paths`, rodar os checks reais e gravar o receipt — não manda chamar o verifier de novo.

## Receipt

O runtime publica `session`, `root`, `revision`, `changes`, `paths`, `authors`, `candidates` e `candidateUnknown` em `.omp/verdict/sessions/<sessão>/current.json`. Os caminhos alterados são relativos ao projeto. A revisão inclui a sessão e a raiz. A extensão envia ao verificador a identidade e os caminhos absolutos dos dois arquivos. O verificador lê a revisão do arquivo indicado, sem procurar outras sessões. `candidates` são pistas de autoria, nunca autores confirmados.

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
- todos os autores de IA pertencem a famílias diferentes da do verificador, e **toda** mudança tem autor observado — alteração sem autor é revisada e testada, mas encerra `unverified` (nunca `verified`, nunca libera publicação), sem pergunta ao operador
- exceção (reserva): na falha de provedor do verifier, o principal **identificado** pode gravar o receipt; se a revisão não for independente (mesma família ou principal entre os autores), ela aprova automaticamente, só para aquela revisão e registrada como não independente (`independent: false`), sem diálogo de consentimento — admissão nunca é aceite fingido nem PASS independente

Exemplo: se GPT apenas coordenou, Claude escreveu e GPT verificou, a regra de independência passa. Se GPT também escreveu, a mesma revisão não passa com GPT como verificador.

A sessão dona não pode escrever, editar nem apagar nada sob `.omp/verdict/` — só o subagente verificador pode.

`write` para alvos de device (`xd://`, `memory://`) não entra no conjunto de mudanças — não há arquivo para o verificador inspecionar.

## Limites conhecidos

- **O receipt é vinculado à escrita observada, não assinado.** A aprovação vale para o conteúdo que o verifier de fato gravou; reescrevê-lo por shell depois não muda o resultado, mas escrita observada por ferramenta de outro agente sobre ele invalida o comprovante. Mas não é assinatura criptográfica: o portão garante processo, não segurança contra quem controla a máquina. Ele existe contra conclusão prematura, não contra adversário.
- **Trabalho em andamento segura o encerramento.** Se um subagente ou job seu ainda roda quando o turno termina, o Verdict não aprova nem desarma o `once`: bloqueia dentro do mesmo orçamento e, esgotado, encerra como `unverified`. O que esse trabalho gravar depois entra na revision seguinte — com o autor observado, ou como alteração sem autor, que será revisada e encerrará `unverified` sem pergunta.
- **Edições suas entre turnos são capturadas.** A base da varredura fica armada entre turnos: arquivo alterado por você fora do turno aparece como alteração sem autor, é revisado normalmente e encerra `unverified` — nenhum diálogo confirma autoria, e a revisão persiste entre turnos até `/verdict reset` ou rearmar.
- **Retomar a sessão descarta a pendência.** Reiniciar ou retomar a sessão recomeça a base: uma entrega ainda não verificada desse momento não é perseguida depois. Termine a verificação na mesma sessão.
- **Destinos de device não contam como arquivo.** Escritas para `vault://`, `local://` e afins não entram na revision — não há arquivo do projeto para o verifier inspecionar.
- **Nem todo spawn é observado.** Subagentes lançados fora do `task` direto e execuções em threads de trabalho podem chegar só pela varredura, como alteração sem autor: revisada e testada, encerra `unverified`.
- **Mudança só via shell em pasta gerada é invisível.** A varredura ignora `dist`, `build`, `node_modules` e similares: alteração feita só por shell nesses locais não é detectada (escrita por ferramenta nesses locais, sim — e derruba até a aprovação lembrada já desarmada).
- **Formatador ou gerador rodado por shell aparece como mudança sem autor — revisada, nunca aprovada.** Qualquer diferença de stamp fora das escritas observadas pelas ferramentas entra na revisão sem autor observado; quem rodou o shell nesta sessão fica registrado em `candidates` como pista, mas nenhuma autoria é inventada a partir disso: o verifier revisa e testa no fluxo e o desfecho é `unverified`. Mudança de shell feita pelo próprio verifier dentro da sua janela (até ele terminar) entra do mesmo jeito.
- **Ruído transitório de teste/log não entra na revisão.** `*.log` (e rotações), não-fonte em `test-results/` e `playwright-report/` são ignorados só na varredura — inclusive na comparação da aprovação lembrada. Fonte/config (ex.: `test-results/config.ts`), fixtures, snapshots e qualquer arquivo explicitamente escrito ou aprovado no ciclo são sempre preservados, inclusive na deriva pós-revisão; a decisão não roda `git status` por arquivo. Saída ignorada e não rastreada pelo Git (`bin/`/`obj/`), criada ou removida por build/`clean`, também não entra; deleção presente em HEAD ou no índice sempre entra.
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

### Delegações por rota, uso por papel e tempo até a entrega

Seções novas do mesmo script (CLI `--cwd`/`--json` preservada; JSON ganha `delegations` no topo e, por relatório armado, `usage`/`usageByModel`/`delegations` aditivos — campos legados não mudam):

- **Rota pedida (cabeçalho estrito)** — a medição reconhece só esta forma, no texto `task` ou no **primeiro** prompt de `steps` (nunca no `context` do batch): linha 1 `Project root: <absoluto local>`, linha 2 **exata** `Maestro route: bulk-read` ou `Maestro route: code-write`, linha 3 **só** no `code-write`: `Reference: <caminho>`. No texto todo do item — **todos os `steps` varridos**, não só o primeiro: exatamente uma linha-marca e, no `code-write`, exatamente uma linha `Reference:` (`bulk-read` com qualquer `Reference:` também invalida; 2ª marca ou `Reference:` extra em passo posterior invalida o cabeçalho) — duplicado/conflitante, marcador na linha 1, inline ou dentro de exemplo Markdown no corpo **não** contam como pedido (ficam em `invalidMarkerSpawns`, se o literal aparece). O runtime do portão **não** interpreta o marcador; só a medição o lê, e só para agrupar. A medição **não acessa disco de projeto**: valida a forma do `Reference:` (concreto, sem interpolação/placeholder/controles, sem segmento `..`, sem UNC qualquer grafia, sem drive-relative, absoluto/root-relative só se resolver dentro da raiz declarada — `path.resolve` do dispatch: `\outside\gen.txt` com raiz `E:\fx` cai fora e invalida; raiz declarada com interpolação (`${…}`, `$(`, crase, `%VAR%`) invalida o cabeçalho) — existência, `realpath` e escape por symlink/junction são verificados pelo Maestro no dispatch e não são re-perguntáveis offline (o arquivo pode ter sumido; um caminho UNC vindo de transcript nunca deve disparar rede aqui).
- **Pedido × efetiva** — `byRequested` conta só a intenção sintaticamente válida (cabeçalho estrito acima). `byEffective` agrupa **somente** runs com filho de correspondência única, pelo perfil **observado no argumento final persistido** no transcript (`scout`→`bulk-read`, `sonic`→`code-write`, qualquer outro → `none`) e pelo modelo efetivo do filho. Argumento persistido já revisado não preserva o original, e a medição não reconstrói nada a partir de guards: perfil `task`/omitido/especialista observado **não** é declarado roteado por suposição, e nenhum bloqueio de guard ou recusa de preflight é afirmado sem evidência no transcript. Spawn sem filho único fica `unmatched`/`ambiguous`/`unnamed` — **sem correspondência**, nunca uma alegação de falha ou não-execução.
- **Correspondência única spawn↔filho** — nome de spawn reivindicado por mais de um spawn (homônimos, mesmo de rotas diferentes) **nunca** casa com o transcript: os spawns contam `ambiguous` e o filho vai para o bucket `ambiguous` (papel próprio, fora dos custos legados de agente/verifier), sem agente nem rota atribuídos.
- **Escopo** — todas as sessões varridas após o filtro `--cwd`, armadas ou não (a comparação de rotas é hábito do coordenador, não do portão). As seções legadas continuam: custo/captura só em sessões armadas, bloco de durações global do histórico.
- **Papéis sem mascarar custo** — `main` (transcript principal), `executors` (filhos que não são verifier de correspondência única), `verifier`, `ambiguous` (filhos de nome homônimo) e `total` = soma dos quatro **medidos**. Cada mensagem cai em exatamente um bucket papel/modelo/rota efetiva: conferir a soma é o teste de dupla contagem (`tests/measure.test.ts`).
- **Uso e modelo efetivo** — por mensagem, do próprio transcript: `provider`/`model` gravados na mensagem que gastou (troca de modelo no meio do run vira linhas separadas; sem provider/modelo, `(unknown)`), USD de `usage.cost.total` e tokens `input`/`output`/`cacheRead`/`cacheWrite`/`totalTokens` **como gravados** (no OMP, `input` é o não-cacheado — cache vai separado; somar é leitura sua, rotulada). O modelo de um run é o de mais mensagens com usage (desempate: maior custo medido).
- **Ausência não é zero** — campo não gravado em mensagem nenhuma do bucket fica `null` no JSON / `n/a` no texto, com `coverage` contando quantas mensagens gravaram cada campo e `messagesWithUsage`/`messagesWithCost` de denominador. Nada de economia fabricada: o script não estima o que uma rota "teria custado" sem o marcador.
- **Tempo até a entrega** — primeiro timestamp do filho até o `yield` (sem `yield`, até a última entrada; `endKind` diz qual); `yield` sem timestamp utilizável torna o tempo **desconhecido** (`seconds`/`endKind` `null`), nunca a última entrada cronometrada. O rabo de estacionamento (`session_exit`/TTL) fica fora, como no bloco legado. Soma de runs é soma de durações — runs paralelos se sobrepõem e **não** é tempo de relógio.
- **Retrabalho** — além do `reworkBlocks` legado (sessão armada), cada run ganha `postBlock`: `true` quando começou depois de um bloqueio do portão e antes do próximo spawn do verifier (só timing, sem alegação causal), `false` quando avaliado sem bloqueio nesse intervalo e `null` quando falta timestamp (`reworkEvaluatedRuns` é o denominador).
- **Privacidade da saída nova** — só agregados (rota, agente, modelo, papel, números): nada de texto de prompt, marcador além do valor da rota, caminho, cwd, sessão ou nome de spawn. Strings externas (`agent`, `provider`, `model`) só são republicadas se forem identificadores seguros (sem controles, espaços, barras ou esquema); o resto vira `(invalid)`/`(unknown)` e nunca chega ao JSON nem ao texto. A tabela agente-original × pedida (spawns, verifier incluso) mostra o padrão scout→`bulk-read`, sonic→`code-write`, `task`→livre, sem o script julgar conformidade.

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
extensions/lib/project.ts   candidatos de diretório nomeados no pedido (só sugestão)
extensions/lib/authorship.ts   autoria das chamadas de subagentes
tests/authorship.test.ts   independência, candidatos e unverified sem pergunta
agents/verifier.md      subagente de verificação
scripts/measure.ts      scanner de transcripts (medição)
tests/measure.test.ts   fixtures sintéticas de custo/tokens/rotas (sem sessões reais)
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
