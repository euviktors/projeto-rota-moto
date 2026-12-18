# FZ15 Road Trip — Itabuna → Cravolândia → Salvador

Aplicação web progressiva (PWA) estática para planejamento, navegação em tempo real, controle de combustível e gestão de paradas de uma viagem de motocicleta (**Yamaha Fazer FZ15 2026**) dividida em duas etapas:

1. **Etapa 1 — Itabuna até Cravolândia:** Itabuna → Ubaitaba → Gandu → Teolândia → Presidente Tancredo Neves → Acesso BR-420 (Laje) → Laje → Mutuípe (ponte asfaltada) → Jiquiriçá → Ubaíra → Santa Inês → Cravolândia.
2. **Etapa 2 — Cravolândia até Salvador:** Cravolândia → Santa Inês → Ubaíra → Jiquiriçá → Mutuípe → Laje → Santo Antônio de Jesus → Salvador.

---

## Como executar localmente

O projeto usa ES Modules (`type="module"`) e `fetch` para carregar `./data/itinerary.json`, portanto deve ser servido por HTTP (não abrindo `index.html` diretamente via `file://`).

Com **Python 3**:

```bash
cd "Projeto Buscar Moto"
python -m http.server 8080
```

Acesse no navegador:

- `http://localhost:8080/fz15-road-trip/` (simula exatamente a publicação em subdiretório do GitHub Pages).

Ou dentro da própria pasta `fz15-road-trip/`:

```bash
cd fz15-road-trip
python -m http.server 8080
```

E acesse `http://localhost:8080/`.

---

## Como publicar no GitHub

1. Crie um repositório no GitHub (por exemplo, `fz15-road-trip`).
2. Envie o conteúdo da pasta `fz15-road-trip/` para a branch `main`:

```bash
cd fz15-road-trip
git init
git add .
git commit -m "Versão inicial FZ15 Road Trip"
git branch -M main
git remote add origin https://github.com/SEU-USUARIO/fz15-road-trip.git
git push -u origin main
```

> **Privacidade:** não versione dados pessoais. Todos os registros da viagem ficam salvos localmente no dispositivo do usuário (LocalStorage + IndexedDB).

---

## Como ativar o GitHub Pages

1. No repositório do GitHub, acesse **Settings → Pages**.
2. Em **Build and deployment**, selecione **Deploy from a branch**.
3. Escolha a branch `main` e a pasta `/ (root)` (ou `/fz15-road-trip` se tiver subido a pasta inteira).
4. Clique em **Save**.
5. O arquivo `.nojekyll` incluído garante que todos os arquivos estáticos sejam servidos sem interferência do Jekyll, e todos os caminhos do projeto são relativos (`./`), funcionando perfeitamente em subdiretórios como `https://seu-usuario.github.io/fz15-road-trip/`.

---

## Como instalar no iPhone (iOS)

1. Abra o link publicado em **HTTPS** no **Safari** do iPhone.
2. Toque no botão **Compartilhar** (quadrado com seta para cima na barra inferior).
3. Role e toque em **Adicionar à Tela de Início** (*Add to Home Screen*).
4. Confirme o nome **FZ15 Trip** e toque em **Adicionar**.
5. Abra pelo ícone da tela inicial para usar em modo **standalone** (tela cheia com suporte às safe areas do iPhone).

No Android (Chrome), toque no menu `⋮` e selecione **Instalar aplicativo** ou **Adicionar à tela inicial**.

---

## Como configurar os parâmetros da motocicleta

Toque no ícone de ajustes (engrenagem/sliders no canto superior direito) para editar:

- Modelo da motocicleta (`Yamaha Fazer FZ15 2026`).
- Data prevista e horário de partida.
- Capacidade do tanque (`11,9 L`) e reserva considerada (`3,0 L`).
- Consumos econômico (`40 km/L`), médio (`35 km/L`) e conservador (`30 km/L`).
- Preço inicial da gasolina (`R$ 7,00/L`), desvio máximo para busca de postos e intervalo recomendado de abastecimento (`150–200 km`).

> **Aviso importante:** o aplicativo não possui conexão física com o sensor/boia da motocicleta. Os níveis e autonomias exibidos são estimativas calculadas com base nos abastecimentos registrados e na distância percorrida.

---

## Como alterar a rota

- Antes de iniciar a viagem, acesse a aba **Roteiro** e clique em **Editar waypoints / paradas opcionais** para adicionar ou remover paradas personalizadas.
- Os pontos obrigatórios de **Laje (Acesso à BR-420)** e **Mutuípe (ponte asfaltada)** ficam protegidos contra remoção acidental para impedir que o roteador substitua o trajeto por estradas rurais de terra.
- Após qualquer alteração, clique em **Recalcular OSRM** para obter a geometria rodoviária atualizada.
- Para edição avançada dos pontos base, edite [`data/itinerary.json`](./data/itinerary.json).

---

## Como testar a geolocalização

### 1. Teste com GPS real / Chrome DevTools
- No navegador desktop (Chrome/Edge), abra o DevTools (`F12`) → menu `⋮` → **More tools → Sensors** → altere **Location** para coordenadas da Bahia (ex.: Itabuna `-14.7931, -39.2750` ou Laje `-13.1810, -39.4223`).
- Teste também negando a permissão de localização para verificar os avisos de tratamento de erro.

### 2. Teste com Modo de Simulação interno
- Abra **Configurações** (ícone no cabeçalho) e ative **Modo de Simulação** (desativado por padrão).
- Inicie a viagem normalmente: o marcador percorrerá a geometria rodoviária real da rota em ritmo acelerado e você poderá usar os atalhos de salto (Laje, Cravolândia, Santo Antônio de Jesus) para validar troca de etapa, alertas de combustível, postos à frente e relatório final.
- Toda sessão com simulação exibe um selo explícito **Simulação** no topo e no relatório final.

### Testes automatizados e validação em iPhone físico

```bash
node --test tests/run-tests.mjs
```

#### Testes executados em ambiente local / navegador simulado
- Geração de URLs oficiais do **Apple Maps** (`https://maps.apple.com/directions`) com múltiplos `waypoint` e coordenadas estratégicas da BR-420 (Laje) e ponte de Mutuípe.
- Validação dos 5 cards de rotas prontas (**Viagem completa**, **Etapa 01**, **Trecho 01**, **Trecho 02**, **Etapa 02**), cálculo real de distância/tempo via OSRM e limites de waypoints.
- Fluxo de viagem completo (iniciar, pausa/parada, abastecimento, troca de etapa, conclusão, exportação GPX/GeoJSON/JSON e correção manual de hodômetro).
- Persistência em `localStorage` + `IndexedDB` após recarregar a página, carregamento em subdiretório compatível com GitHub Pages e simulação de funcionamento offline via Service Worker com bibliotecas Leaflet/Lucide hospedadas localmente em `./vendor/`.

#### Testes que dependem de validação em um iPhone físico
- Abertura real do aplicativo nativo **Mapas** da Apple via Universal Link `https://maps.apple.com/directions` no iOS Safari/PWA e verificação de suporte a múltiplos `waypoint` conforme a versão do iOS instalado no aparelho.
- Download manual das regiões offline dentro do próprio aplicativo **Mapas** da Apple (seguindo `https://support.apple.com/pt-br/105084`).
- Instalação como PWA pela opção **Adicionar à Tela de Início** no Safari do iOS e comportamento real de suspensão/retomada de GPS em segundo plano ao alternar entre o Apple Maps e o FZ15 Road Trip durante o deslocamento.

---

## Integração com Apple Maps e Preparação Offline

- **Central "Rotas e GPS":** permite alternar a qualquer momento entre **Apple Maps (padrão)**, **Google Maps** e **Mapa interno do FZ15 Road Trip** sem perder o estado da viagem.
- **Botão "ABRIR GPS NO IPHONE":** durante uma viagem ativa, gera dinamicamente a rota a partir da última posição válida preservando apenas os pontos obrigatórios ainda pendentes (e permite navegar direto até um posto escolhido, com botão **RETOMAR ROTA ORIGINAL** na volta).
- **Pacote offline ("PREPARAR TODOS OS DADOS OFFLINE"):** armazena GeoJSON completo, instruções de percurso, coordenadas das cidades/postos, links Apple/Google Maps e estado da viagem no IndexedDB + Cache API, além de oferecer exportação de contingência em GPX, GeoJSON, PDF e TXT.

---

## Compartilhar rota ao vivo

Toque no ícone de **antena** no cabeçalho → informe seu nome → **Gerar link e começar**. Envie o link (WhatsApp, "Enviar…" ou copiar) para quem vai acompanhar.

**Quem recebe o link** abre `share.html`: só o mapa em tela cheia, com a posição da moto em tempo real, o caminho já percorrido, a rota planejada (tracejada), a cidade atual, a velocidade, os km rodados e restantes e a previsão de chegada.

**Controles de quem acompanha:** regulador de zoom (barra vertical para arrastar, com + e −); **mira**, que leva o mapa até a posição exata da moto e passa a segui-la; **tela cheia**, que dá zoom na moto e esconde o painel e os botões, deixando só o mapa (no iPhone as barras do Safari continuam visíveis); histórico de paradas; e avisos do navegador.

**Avisos de parada:** quando você marca uma parada, aparece na hora uma tela para quem acompanha, como **"Abastecendo a moto em Posto X • Gandu – BA"** ou **"Parou pra comer em Restaurante Y"**. A parada pode ser marcada de três formas:
- pelos botões rápidos da janela *Rota ao vivo* (Abastecendo, Parei pra comer, Descansando, Parada rápida, De volta à estrada);
- pelo botão **Parada** do app (motivo Abastecimento, Alimentação etc.);
- ao **registrar um abastecimento**.

O nome do posto ou do restaurante aparece quando você está a até ~350 m de um deles no mapa. Quando a moto volta a andar, quem acompanha recebe "voltou pra estrada depois de X min parado". Há também um histórico de paradas, e quem acompanha pode ativar avisos do navegador.

**Como funciona por dentro**
- O app é estático (sem servidor próprio). As atualizações são enviadas por **MQTT sobre WebSocket** a dois servidores públicos e gratuitos ao mesmo tempo (HiveMQ e EMQX), sem cadastro. Cada envio é uma mensagem *retida*: quem abre o link mais tarde já recebe o estado atual, o trajeto e as paradas.
- **Criptografia de ponta a ponta (AES-GCM):** a chave fica só no `#fragmento` do link, que o navegador nunca envia a servidor nenhum. Os servidores só veem conteúdo cifrado.
- **Frequência:** em movimento, uma atualização a cada ~45 s (depois de andar 150 m). Parado, uma a cada 2 min. Mudanças de status são enviadas na hora.
- **Sem sinal de internet:** o app mantém a conexão com os servidores aberta e registra um "último desejo" (*last will* do MQTT). Se o celular perder o sinal, o próprio servidor percebe em até ~45 s e avisa quem acompanha: aparece **"Russo está sem sinal de internet. Assim que o sinal voltar, a gente te atualiza"**, com a última posição conhecida e a moto apagada no mapa. Enquanto isso, o app continua gravando o trajeto e as paradas (com o horário real) e tenta enviar pelo menos uma vez por minuto, ou na hora em que o sinal voltar. Quando reconecta, quem acompanha recebe "O sinal voltou!", o trajeto completo e as paradas feitas sem sinal.
- **App fechado ou em segundo plano:** ao fechar o FZ15 Trip ou trocar de app, o celular avisa quem acompanha antes de pausar. Aparece **"Russo saiu do app da viagem"** com a última posição, e não "sem sinal". Ao abrir o app de novo, a posição volta a atualizar sozinha e quem acompanha recebe "Russo voltou ao app!".
- **Cidade:** obtida pelo Nominatim (OpenStreetMap). Sem internet, usa a cidade mais próxima do roteiro ("Perto de X").
- **Parar de compartilhar** encerra o link: quem acompanha vê "Compartilhamento encerrado" e a posição deixa de aparecer.
- Posições do **Modo de Simulação nunca são compartilhadas**.

**Limitações:**
- Para a posição atualizar, o FZ15 Trip precisa estar **aberto na tela**. Navegadores (iOS e Android) pausam o GPS de apps web fechados ou em segundo plano (por exemplo, com o Apple Maps na frente). Enviar a localização com o app fechado exigiria um app nativo.
- Os servidores MQTT públicos são gratuitos e sem garantia de disponibilidade. Por isso são usados dois ao mesmo tempo.
- *(O ntfy.sh foi a primeira opção, mas desde 16/12/2026 ele bloqueia envios feitos por páginas web.)*

---

## Como funcionam os serviços de mapas

- **Leaflet.js + OpenStreetMap (OSM):** renderização interativa do mapa com atribuição visível aos colaboradores do OSM.
- **OSRM (`router.project-osrm.org`):** cálculo da rota rodoviária real via HTTPS/CORS por etapas, preservando todos os waypoints obrigatórios e retornando geometria GeoJSON, distâncias e tempos por trecho.
- **Overpass API (`overpass-api.de` com fallback em `overpass.kumi.systems`):** consulta de postos (`amenity=fuel`) ao longo do corredor e verificação de tags `surface` de pavimentação quando disponíveis no OSM. Quando não há dados suficientes de superfície ou horário, o aplicativo informa explicitamente que o dado não foi confirmado.

---

## Limitações do modo offline

- O Service Worker armazena em cache o shell da aplicação (HTML, CSS, JS, ícones e `itinerary.json`), enquanto o **IndexedDB** armazena a última geometria de rota carregada, postos encontrados, histórico de localização, abastecimentos, paradas e estado da viagem.
- **Tiles de mapa:** servidores públicos do OpenStreetMap proíbem download em massa de mapas. Apenas blocos já visualizados/em cache do navegador estarão visíveis sem internet; áreas novas exibirão aviso de mapa-base indisponível mantendo os dados locais da rota funcionais.
- **Consultas externas:** recálculo de rota no OSRM e atualização de postos na Overpass API exigem internet.
- **Segundo plano no celular:** navegadores móveis (especialmente iOS Safari) podem suspender a execução com a tela bloqueada ou em segundo plano. O aplicativo oferece suporte opcional à **Screen Wake Lock API** e sinaliza eventuais lacunas de tempo no registro do GPS ao retornar.
