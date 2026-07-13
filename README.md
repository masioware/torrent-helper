# torrent-helper

Cliente de torrent com backend Node (WebTorrent) e UI web estilo terminal.

O torrent roda no servidor Node, então trackers `udp://`, `http://`, `https://`
e `wss://` funcionam, além de DHT e peers TCP — coisas que o navegador sozinho
não consegue fazer.

## Funcionalidades

- Múltiplos torrents em paralelo, com lista + painel de detalhes
- Adicionar por magnet link ou upload de `.torrent`
- Pause/resume por torrent
- Seleção de quais arquivos baixar (checkboxes por arquivo)
- Download sequencial opcional (baixa os chunks em ordem — necessário para
  tocar vídeo enquanto ainda está baixando)
- Player de vídeo embutido para arquivos `.mp4`/`.webm`/`.ogv`/`.mov`, com
  streaming via HTTP Range (dá pra assistir sem esperar o torrent terminar)
- Preview de containers que o navegador não abre nativamente (`.mkv`, etc.)
  via transcode sob demanda com `ffmpeg` — player customizado com seek próprio
  (veja "ffmpeg / preview de .mkv" abaixo)
- Download direto de qualquer arquivo pelo navegador (`[GET]`)
- Remover mantendo os arquivos, ou remover apagando tudo (`rm -rf`)
- Estado persiste em `data/` — os torrents continuam depois de reiniciar o
  servidor

## Uso

```sh
npm install
npm start
```

Abra http://localhost:3000, cole um magnet link ou envie um `.torrent`.

Os downloads vão para o diretório temporário do sistema
(`$TMPDIR/torrent-helper/downloads`). O estado dos torrents (magnet/`.torrent`,
arquivos selecionados, pausado, estratégia de download) fica em `data/` dentro
do projeto. Ambos os diretórios podem ser sobrescritos com
`TORRENT_HELPER_DOWNLOAD_DIR` e `TORRENT_HELPER_DATA_DIR`.

## Docker

A imagem já inclui `ffmpeg` (necessário só para o preview de `.mkv`/outros
containers não suportados pelo navegador):

```sh
docker compose up --build
```

Isso sobe o app em http://localhost:3000, persistindo `data/` e `downloads/`
no diretório do projeto. As portas 6881 (tcp/udp) e 6882 (udp) também são
mapeadas para melhorar a conectividade com outros peers.

## ffmpeg / preview de `.mkv`

Navegadores não conseguem abrir o container Matroska (`.mkv`) nativamente na
tag `<video>`, mesmo quando o codec de vídeo é H.264. Para esses arquivos o
servidor oferece um botão "`[ TRANSCODE PREVIEW ]`" que dispara um transcode
sob demanda com `ffmpeg` (vídeo → H.264, áudio → AAC, saída fragmented-mp4
via stream). Cada seek reinicia o `ffmpeg` a partir do novo tempo (`-ss` antes
do `-i`, seek rápido por keyframe) — por isso o player usa uma barra de
progresso própria em vez do scrubber nativo do `<video>`.

Isso exige o binário `ffmpeg` (e `ffprobe`) no `PATH` do servidor — já incluído
na imagem Docker. Rodando fora do Docker, instale via seu gerenciador de
pacotes (`apt install ffmpeg`, `brew install ffmpeg`, etc.). Sem `ffmpeg`, o
resto do app funciona normalmente; só o preview de containers não suportados
fica indisponível (um aviso aparece no log do servidor ao iniciar).
