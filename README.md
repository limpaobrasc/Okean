# OKEAN Suprimentos

Sistema web interno de **gestão de estoque e solicitação de materiais** ("lojinha") para um estaleiro de iates. Interface em português do Brasil, responsiva (computador, tablet e celular), com persistência real em banco de dados.

> **Identidade visual:** original, inspirada no estilo náutico e sofisticado da marca (azul-marinho, dourado-areia, tipografia serifada elegante). Nenhum código, imagem ou logotipo do site oficial foi copiado.
> - **Logotipo** (`public/img/logo-mark.svg`): marca original do produto (perfil de iate sobre linha d'água, em anel). Se a OKEAN preferir o logotipo oficial, substitua este arquivo pela versão autorizada.
> - **Foto do iate** (`public/img/yacht.jpg`): imagem gerada por IA, sem marca nem pessoas identificáveis.
> - **Fontes:** Manrope e Cormorant Garamond, auto-hospedadas em `public/fonts` (licença SIL Open Font License).

---

## Testar no navegador sem instalar nada (GitHub Codespaces)

No repositório, clique em **Code → Codespaces → Create codespace on main**. A instalação roda sozinha e o sistema abre numa aba nova (porta 3000), já com os dados de demonstração. Se a aba não abrir, vá em **Ports** e clique no globo da porta 3000.

## Como executar

Requisitos: **Node.js 20 ou superior** (testado no 22). Não é preciso instalar banco de dados: o SQLite já vem embutido e grava em `data/okean.db`.

```bash
npm install
npm run demo          # cria o banco com dados fictícios (se ainda não existir) e sobe o servidor
```

Acesse **http://localhost:3000**.

> **Se o `npm install` falhar em `better-sqlite3`:** essa biblioteca baixa um binário pronto para Node 20/22 no Windows, macOS e Linux. Use uma versão LTS do Node (20 ou 22). Em versões muito novas ou sem acesso ao GitHub, ela tenta compilar e precisa das ferramentas de build: no Windows, *Visual Studio Build Tools* com "Desenvolvimento para desktop com C++"; no Linux, `build-essential` e `python3`.

### Usuários de demonstração (dados fictícios)

Senha de todos: `Okean#Demo2026` (ou o valor da variável `DEMO_PASSWORD` no momento do `npm run seed`).

| Perfil | E-mail |
|---|---|
| Administrador | `admin@demo.okean.local` |
| Almoxarife | `almoxarife@demo.okean.local` |
| Comprador | `comprador@demo.okean.local` |
| Solicitante | `solicitante@demo.okean.local` |
| Solicitante | `solicitante2@demo.okean.local` |

Outros comandos:

```bash
npm run demo:reset    # apaga e recria o banco de demonstração
npm test              # roda os 36 testes automatizados
npm run backup        # gera backup online íntegro em modo WAL (data/backups/)
npm start             # sobe o servidor sem o modo demonstração
npm run create-admin  # cria um administrador real (pede nome, e-mail e senha)
```

### Aplicativo Mobile / PWA do Solicitante (`/app`)

O sistema inclui um **aplicativo móvel instalável (PWA)** integrado ao mesmo servidor em **`/app`** (também acessível direto pelo botão **App** na tela de login):

- **Instalável na tela inicial** de celulares Android (Chrome) e iPhone/iPad (Safari) com ícone próprio, tela cheia (`standalone`), barra de navegação inferior por toque e tela de contingência caso o sinal Wi-Fi oscile dentro do casco.
- **Operação completa para o chão de fábrica:**
  - **Início:** indicadores rápidos, vale de retirada no balcão (`SOL-...`), alerta imediato de esclarecimentos pendentes, materiais favoritos e repetição de pedidos anteriores em 1 toque.
  - **Catálogo ágil:** busca instantânea, filtro por categoria/saldo/favoritos (★) e busca rápida por etiqueta SKU (com suporte opcional à câmera via `BarcodeDetector`).
  - **Sacola compartilhada:** sincronizada com a sessão da Lojinha, respeitando unidades inteiras/fracionadas, sugestão automática do último centro de custo/casco utilizado, envio imediato ou salvamento de rascunho.
  - **Pedidos e Avisos:** linha do tempo de atendimento, chat de resposta a esclarecimentos do almoxarifado e central de notificações integrada — sem jamais expor custos financeiros (`cost_cents`).

### Roteiro sugerido para testar

1. Entre como **solicitante**, abra a **Lojinha**, busque "parafuso", adicione itens e envie a solicitação.
2. Entre como **almoxarife**. A notificação chega no sino. Abra o pedido e aceite integral ou parcialmente, recuse, ou peça esclarecimento. No aceite, o estoque é baixado na hora e a movimentação fica registrada.
3. Tente aceitar um pedido maior que o saldo: o sistema bloqueia e mostra o item e o saldo disponível.
4. Quando um item atinge o mínimo, um **alerta de reposição** é aberto (um só por produto). Entre como **comprador**, abra *Reposição e compras*, registre o pedido de compra e depois o recebimento: a entrada é lançada no estoque.
5. Em **Relatórios**, filtre e exporte em CSV ou Excel.

---

## Uso em produção

1. Use um banco novo, sem dados de demonstração: **não** rode `npm run seed`.
2. Defina as variáveis de ambiente (veja `.env.example`). No mínimo:
   - `NODE_ENV=production`
   - `SESSION_SECRET`: valor aleatório longo. Sem ele, o sistema gera um aleatório em `data/.session-secret`.
   - `COOKIE_SECURE=1` quando estiver atrás de HTTPS, e `TRUST_PROXY=1` se houver um proxy reverso.
   - `HOST=0.0.0.0` para aceitar conexões da rede; o padrão é só a máquina local.
3. `npm run create-admin` cria o primeiro administrador. Os demais usuários são criados em *Administração > Usuários*.
4. `npm start`

Com `NODE_ENV=production`, o servidor **se recusa a iniciar** se existirem usuários de demonstração ativos ou se `DEMO_MODE=1` estiver definido.

**Backup:** copie `data/okean.db` (de preferência com o servidor parado, ou use `sqlite3 data/okean.db ".backup backup.db"`).

---

## O que está implementado

**Perfis e permissões** (a matriz completa está em *Administração*):

- **Solicitante:** lojinha, criação de pedidos, acompanhamento dos próprios pedidos.
- **Almoxarife:** analisar, aceitar (integral ou parcial), recusar ou pedir esclarecimento; registrar retirada; alterar ou cancelar pedidos aceitos com estorno; cadastro de produtos; entradas, saídas, ajustes e transferências; recebimento de compras; relatórios.
- **Comprador:** alertas de reposição, pedidos de compra (criar, editar, cancelar), recebimento, consulta de estoque e relatórios.
- **Administrador:** tudo, mais usuários, categorias, unidades, fornecedores, centros de custo, configurações e trilha de auditoria.

**Regras de estoque:**

- Toda alteração de saldo passa por um único serviço transacional (`BEGIN IMMEDIATE`) que recusa saldo negativo. O banco ainda tem `CHECK (quantity >= 0)` como última barreira, e a gravação é condicional ao saldo lido.
- Aceite, alteração e cancelamento comparam o que já foi baixado para o pedido com o alvo e lançam **só a diferença** (saída ou estorno). Repetir a operação não duplica movimentações.
- Cada movimentação guarda usuário, data/hora, quantidade, saldo resultante, motivo, pedido ou compra relacionados, fornecedor e documento.
- Ajustes manuais exigem justificativa. Unidades configuráveis definem se o item aceita frações (metro, litro, kg) ou só inteiros.

**Reposição:**

- O alerta é criado quando o saldo fica **igual ou abaixo do mínimo**. Estoque mínimo 0 significa "sem controle".
- Um índice único no banco garante no máximo **um alerta em aberto por produto**.
- A sugestão de compra usa o lote de compra do produto ou, na falta dele, `mínimo × fator − saldo` (o fator é configurável).
- Status do alerta: Aberto → Em cotação → Pedido de compra realizado → Recebido → Encerrado.

**Notificações:** central interna com não lidas, marcar como lida ou todas, e link para o pedido ou item. Avisa o almoxarife sobre novos pedidos; o solicitante sobre aceite, aceite parcial, recusa, esclarecimento, alteração e cancelamento; e comprador e almoxarife sobre itens no mínimo e recebimentos.

**Painel:** total de itens, valor estimado do estoque, itens no mínimo, pedidos aguardando análise, pedidos aceitos não retirados, últimas movimentações, gráfico semanal de entradas e saídas, e movimento por categoria nos últimos 30 dias.

**Relatórios:** estoque, movimentações, solicitações (um item por linha) e reposição, com filtros. Exportam em **CSV** (separador `;`, compatível com o Excel em português) e **Excel (.xlsx)**.

**Segurança:**

- Senhas com bcrypt.
- Sessão httpOnly guardada no banco.
- Token CSRF em todos os formulários.
- Limite de tentativas de login.
- Cabeçalhos de segurança, incluindo CSP sem scripts inline.
- Validação no front-end e no back-end.
- Trilha de auditoria.
- O solicitante só enxerga os próprios pedidos (pedidos de outros respondem 404) e não vê custos.

**Acessibilidade:** contraste adequado, foco visível, rótulos em todos os campos, status com texto (não só cor), link "pular para o conteúdo", menu móvel que funciona sem JavaScript e tabelas que viram cartões no celular.


## Relatório mensal por embarcação

Em **Relatórios → Por embarcação** (`/relatorios/embarcacoes`) o almoxarife, o comprador e o administrador veem, para um mês escolhido, quanto material cada casco recebeu:

- por embarcação: solicitações atendidas, produtos distintos, quantidades por unidade (por exemplo, `15 M · 10 PAR · 4 UN`) e valor estimado;
- "Ver itens": a lista de produtos de uma embarcação no mês, com quantidade, número de solicitações, custo unitário e valor;
- exportação em Excel (abas **Resumo** e **Itens**) ou CSV.

Como é calculado: entram as saídas geradas pelo aceite das solicitações, menos os estornos (cancelamentos e alterações), lançadas dentro do mês no fuso de São Paulo. Pedidos só enviados ou recusados não entram. Uma devolução de material entregue em mês anterior aparece como quantidade negativa no mês em que ocorreu. Os valores usam o custo unitário atual do produto.

As embarcações são cadastradas em **Administração → Embarcações**. O solicitante escolhe a embarcação ao enviar o pedido, tanto pela lojinha quanto pelo App do Solicitante. Pedidos antigos, sem embarcação, aparecem como "Sem embarcação informada". Bancos já existentes recebem a nova coluna automaticamente na primeira inicialização.

## O que depende de configuração externa

| Item | Situação |
|---|---|
| **E-mail** | A estrutura está pronta (`src/services/mailer.js`, com nodemailer). Só envia com `SMTP_HOST` definido no ambiente (usando `SMTP_FROM` como remetente). Sem `SMTP_HOST`, **nada é enviado nem simulado**, e cada notificação registra o status `skipped` ("SMTP não configurado"). O envio real depende de um servidor SMTP acessível na rede. |
| **Integração com ERP/sistema de compras** | Não implementada. Pedidos de compra e recebimentos são registrados manualmente no sistema. |
| **Logotipo oficial da OKEAN** | O sistema usa uma marca própria. Para usar o logotipo oficial, substitua `public/img/logo-mark.svg` pelo arquivo autorizado. |
| **HTTPS** | Responsabilidade do servidor ou proxy reverso (Nginx, Caddy, Cloudflare, IIS). Depois ative `TRUST_PROXY=1` e `COOKIE_SECURE=1`. |
| **Banco de servidor** | O SQLite local em modo WAL atende bem a uma unidade com dezenas de usuários simultâneos em processo único. Para múltiplos processos/servidores horizontais, seria preciso migrar para PostgreSQL e um armazenamento compartilhado de sessão/rate-limit (ex.: Redis). |

## Backup e monitoramento

- **Backup online consistente (`npm run backup`):** utiliza a API nativa de backup online do SQLite (`db.backup()`), consolidando transações do WAL sem interromper a aplicação, verifica `PRAGMA integrity_check` na cópia gerada e grava o arquivo em `./data/backups/` (ou `BACKUP_DIR`) com permissão `0600`.
- **Healthcheck (`GET /saude`):** executa uma consulta leve de leitura (`SELECT 1`) no SQLite e retorna `200 {"ok":true}` ou `503 {"ok":false}`, sem expor detalhes internos.

## Limitações conhecidas

- **Uma localização por produto.** O campo localização representa o endereço principal no almoxarifado. Saldo dividido entre vários depósitos exigiria um modelo multi-local.
- O limite de tentativas de login (por conta e por IP) fica em memória com limite de entradas: é zerado quando o servidor reinicia.
- Os gráficos semanais contam lançamentos de entradas e saídas. O valor financeiro aparece nos indicadores e relatórios para perfis com permissão de custo (`stock.cost`).

## Estrutura

```
server.js              inicialização e encerramento gracioso
src/db.js              esquema SQLite, restrições e permissões de arquivo
src/services/          regras de negócio (estoque, solicitações, compras, usuários, notificações, auditoria)
src/routes/            rotas HTTP por módulo
src/web/               middleware (sessão, CSRF, permissões, rate-limit), listagens, ícones
views/                 telas (EJS)
public/                CSS, JS e imagens
scripts/               dados de demonstração, criação de administrador e backup online
test/                  testes automatizados (node:test + supertest)
```

## Testes

`npm test` executa a suíte automatizada (`test/flows.test.js`, `test/http.test.js` e `test/security.test.js`) cobrindo:

- solicitação → notificação ao almoxarife → aceite com baixa automática e movimentação registrada;
- bloqueio de saída acima do saldo, sem alteração parcial;
- aceite parcial e remoção individual de itens no carrinho;
- cancelamento de pedido aceito com estorno exato e sem duplicação;
- alteração de pedido aceito lançando só a diferença;
- recusa, esclarecimento e bloqueio de produtos arquivados ou centros de custo inativos;
- alerta de reposição sem duplicação (garantido também por índice parcial único no SQLite);
- compra e recebimento parcial/total com entrada no estoque e validação de fornecedor/datas;
- concorrência na mesma conexão e entre conexões;
- permissões por perfil, segregação de `stock.cost` (ocultando custos para almoxarife e solicitante na UI e nas exportações), CSRF, rate-limit de login (incluindo proteção contra bypass por espaços e password spraying por IP), revogação de sessões ao trocar senha, higienização de senhas na sessão, proteção contra open redirect e formula injection em CSV/XLSX;
- healthcheck (`/saude`), cabeçalhos de segurança e backup online (`scripts/backup.js`).
