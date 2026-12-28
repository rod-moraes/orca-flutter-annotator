# Flutter Annotator para o Orca

Com o app Flutter rodando em debug, toque num widget no simulador, escreva um pedido ou uma pergunta e mande ao agente, ou copie o Markdown.

Este é um fork de [qscr/orca-flutter-annotator](https://github.com/qscr/orca-flutter-annotator), criado por Max Petrov. O crédito pela ideia e pela maior parte do código é do projeto original.

## Como usar

1. Inicie o app em debug pelo Flutter Toolkit ou com `flutter run` num terminal do Orca.
2. Abra o painel **Flutter Annotator** e conecte:
   - se o `flutter run` está num terminal do worktree, clique em **Find flutter run**;
   - se o app foi iniciado pelo Flutter Toolkit, use **Copy VM URI** nele, cole em **Dart VM Service URL** e clique em **Connect**. O Toolkit não abre terminal, então a busca não o encontra.
3. Clique em **Annotate widget** (ou `Cmd+Option+A`) e toque num widget no simulador.
4. Se o toque pegou um widget interno, escolha o pai em **Widget or parent**.
5. Marque **Change** ou **Question**, escreva o texto e clique em **Add** para juntar várias anotações ou em **Send now** para mandar só essa.
6. Clique em **Send to agent** ou em **Copy Markdown**.

O Markdown leva o nome do widget, o `arquivo:linha:coluna`, o caminho na árvore, o texto visível e o seu comentário.

**Reload** e **Restart** aparecem quando há um `flutter run` ligado ao app. Depois de um Restart, ligue o **Annotate widget** de novo.

## O que mudou em relação ao original (0.3.0)

Saiu:

- criar, clonar, ligar, desligar e apagar simulador, e o simulador por worktree;
- os scripts que o plugin gravava na pasta do usuário e a fila de slots da máquina;
- a ponte com o plugin de workflow;
- o botão Launch, o Stop, o console e o arquivo `.orca/flutter-annotator.json`, que podia rodar comando de shell do repositório;
- o controle por arquivo de PID dentro do repositório.

Mudou:

- a conexão só aceita `127.0.0.1`, `localhost` ou `::1`;
- o envio só vai para terminal com agente aberto, porque num shell comum o texto viraria comando;
- o hot reload e o hot restart pedem a ação ao próprio `flutter run` pela VM Service; sem isso, digitam `r` ou `R` no terminal dele.

## Permissões

| Permissão | Para quê |
| --- | --- |
| `storage:own` | guardar as anotações e o último endereço usado |
| `workspace:read` | saber o worktree em foco, a pasta dele e os terminais |
| `terminal:read` | procurar o endereço da VM Service na saída do `flutter run` |
| `terminal:send` | mandar o Markdown ao agente e digitar `r` ou `R` no `flutter run` |
| `agent:read` | listar os agentes que podem receber o Markdown |

O plugin roda com o seu usuário. O único programa que ele abre é o de copiar texto do sistema (`pbcopy`, `clip`, `wl-copy` ou `xclip`), e ele só grava no storage próprio.

## Desenvolvimento

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

## Licença

[MIT](LICENSE), com o copyright do autor original.
