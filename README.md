<p align="center">
  <a href="https://github.com/bsk-iT"><img src="docs/brand/logo.svg" alt="BSK" width="130"></a>
</p>

<h1 align="center">omp-verdict</h1>

<p align="center"><strong>Portão de verificação para o OMP: o agente deixa de poder declarar sucesso sozinho.</strong></p>

<p align="center"><strong>Português</strong> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licen%C3%A7a-MIT-3b82f6?labelColor=24292f" alt="Licença MIT"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white&labelColor=24292f" alt="TypeScript"></a>
  <a href="#testes"><img src="https://img.shields.io/badge/testes-Bun-f9f1e1?logo=bun&logoColor=white&labelColor=24292f" alt="Testes com Bun"></a>
  <a href="https://github.com/can1357/oh-my-pi"><img src="https://img.shields.io/badge/OMP-extens%C3%A3o-ef4444?labelColor=24292f" alt="Extensão do OMP"></a>
  <a href="#instalação"><img src="https://img.shields.io/badge/Windows-PowerShell-0078d4?labelColor=24292f" alt="Instalador para Windows PowerShell"></a>
  <a href="https://github.com/bsk-iT/omp-verdict"><img src="https://img.shields.io/badge/c%C3%B3digo-GitHub-8b5cf6?logo=github&labelColor=24292f" alt="Código no GitHub"></a>
</p>

<p align="center">Feito por <a href="https://github.com/bsk-iT">bsk-iT</a> · Extensão para o <a href="https://github.com/can1357/oh-my-pi">Oh My Pi (OMP)</a> · Combina com o <a href="https://github.com/bsk-iT/omp-maestro">omp-maestro</a></p>

---

Um agente de código encerra o turno dizendo "pronto", e nada confere se é verdade. O Verdict observa as alterações e só encerra como `verified` quando exatamente aquela versão foi revisada, por padrão por outro modelo.

- **Revisor independente:** o `verifier` precisa ser de uma família de modelos diferente da de quem escreveu. A única exceção é o revisor reserva após falha real de provedor — admitido automaticamente e registrado como não independente quando é da mesma família, nunca como aceite seu.
- **O runtime mede, o agente relata:** a aprovação vale para a revisão calculada pela extensão. Se um arquivo observado mudar depois, ela cai.
- **Leve:** uma extensão TypeScript e um agente. Sem servidor, sem CLI externo, sem dependências. Desligado, não injeta nada no contexto.

## Recursos

| Parte | Conteúdo |
|---|---|
| Portão | bloqueia o encerramento sem comprovante válido; depois de dois bloqueios na mesma revisão, encerra como `unverified`, nunca como concluído |
| Autoria | identifica o modelo de cada escrita observada (inclusive subagentes); mudança sem autor é revisada e encerra `unverified` |
| Revisor reserva | se o `verifier` cair por limite de uso ou falha do provedor, o modelo principal pode revisar; se a revisão não for independente, ela vale registrada como não independente, sem nenhum diálogo de consentimento |
| Várias abas | cada sessão tem o próprio estado e o próprio projeto, mesmo com todas abertas na mesma pasta |
| Consulta | outras extensões perguntam pelo evento `verdict:query` se o trabalho está aprovado e quais arquivos a aprovação cobre |
| Medição | `scripts/measure.ts` lê o histórico do OMP: custo, bloqueios, retrabalho e delegações por rota, papel e modelo |

## Como funciona

1. `/verdict once` arma o portão.
2. A extensão observa as alterações do projeto e calcula uma **revisão**.
3. O subagente `verifier` roda as checagens reais do projeto e grava o comprovante.
4. A extensão compara o comprovante com a revisão atual. Se bater, encerra como `verified`; se não, bloqueia e diz o que falta.

## Instalação

Requisitos: [OMP](https://github.com/can1357/oh-my-pi) e Windows PowerShell.

```powershell
git clone https://github.com/bsk-iT/omp-verdict.git
powershell -ExecutionPolicy Bypass -File .\omp-verdict\deploy.ps1
```

O instalador copia a extensão e o agente `verifier` para `~/.omp/agent/`, com backup dos arquivos substituídos. Use `-DryRun` para ver o que ele faria.

Confira o modelo do verificador em `~/.omp/agent/config.yml`. Escolha uma família diferente da que escreve o seu código:

```yaml
modelRoles:
  verifier: anthropic/claude-opus-5:high
```

Reinicie o OMP para carregar a extensão.

## Uso

| Comando | Ação |
|---|---|
| `/verdict once` | **Recomendado.** Exige uma aprovação e desarma |
| `/verdict on` | Exige aprovação em todo encerramento com mudanças |
| `/verdict off` | Desliga |
| `/verdict reset` | Recomeça a contagem de mudanças |
| `/verdict status` | Mostra modo, projeto, revisão, autores e resultado |
| `/verdict doctor` | Diagnóstico somente leitura (funciona desligado): modo, raiz, modelos, conflito de família e prontidão |

Se o OMP abre num vault do Obsidian e o projeto fica em outra pasta, **ninguém precisa dizer a pasta ao Verdict**. A raiz se fixa sozinha — linha `Project root:` como primeira linha do `task`, primeiro destino absoluto dentro do projeto, raiz restaurada ou comando:

```text
/verdict on "E:\Projetos\Meu Projeto"
```

Caminhos soltos em pedidos e tarefas nunca fixam raiz. Leitura e notas no vault funcionam sem raiz; chamada mista é recusada só naquela chamada.

**Vários projetos numa sessão:** delegar ou escrever noutro projeto guarda o estado do atual e ativa o outro, sem misturar pendências nem aprovações. Projeto guardado com pendência segura o `verified` do conjunto até voltar a ele.

## Limites

- **Não é sandbox nem assinatura criptográfica.** O portão evita conclusão prematura, não um adversário com acesso à máquina.
- **A qualidade depende do verificador.** Um `pass` dado sem rodar nada ainda passa; as checagens ficam registradas para você auditar.
- **Pastas geradas ficam fora da varredura.** Mudança feita só por shell em `dist`, `build` ou `node_modules` não é detectada.
- **Artefatos transitórios ficam fora da varredura** (`logs/`, `test-results/`, `playwright-report/`, logs rotacionados). Fonte, fixtures e arquivo rastreado pelo Git nunca são ignorados.
- **Saída ignorada do Git fica fora da varredura** (`bin/`, `obj/` de build, criada ou removida por `clean` — uma consulta em lote ao `git check-ignore`). Rastreado ou staged (inclusive forçado) e deleção em HEAD/índice sempre contam.
- **Mudança sem autor nunca aprova a revisão inteira:** uma revisão normal é pedida uma vez e o turno encerra `unverified`, sem insistir. Com PASS independente autêntico na revisão atual, a consulta traz `partialPaths` só com os caminhos totalmente atribuídos — o restante **não autoriza publicar** e nada vira `verified`. Com FAIL autêntico do verifier na revisão atual, a consulta traz `technicalFailure: true` — inclusive com autoria mista — para o parceiro bloquear pela falha, e não pela autoria; sem revisão, o campo não aparece.
- **Retomar a sessão recomeça a base.** Termine a verificação na mesma sessão.

A [referência técnica](docs/REFERENCIA.md) traz o formato do comprovante, a consulta entre extensões, as regras de autoria, a lista completa de limites e as medições.

## Medição

```sh
bun scripts/measure.ts             # relatório legível
bun scripts/measure.ts --json      # dados brutos (aditivo: chave `delegations`)
```

Além do portão, o script compara delegações pelo cabeçalho do `task`, separando rota **pedida** de **efetiva**. Custo e tokens vêm por papel e modelo; o que não foi gravado fica `n/a`/`null`. Detalhes na [referência técnica](docs/REFERENCIA.md#medição).

## Testes

```sh
bun test
```

## Licença

[MIT](LICENSE).
