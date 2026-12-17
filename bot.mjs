import makeWASocket, { useMultiFileAuthState, DisconnectReason, normalizeMessageContent, downloadMediaMessage,
  prepareWAMessageMedia, generateWAMessageFromContent, proto, getMediaKeys } from 'baileys'
import qrcode from 'qrcode-terminal'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createHmac, createHash } from 'node:crypto'

const { CF_ACCOUNT_ID, CF_TOKEN } = process.env
if (!CF_ACCOUNT_ID || !CF_TOKEN) {
  console.error('Faltam CF_ACCOUNT_ID ou CF_TOKEN no arquivo .env')
  process.exit(1)
}

// ===== MUDE AQUI =====
const NOME = 'BURBSBOT'   // nome de exibição

// palavras que chamam o bot (sem diferenciar maiúsculas e acentos)
const CHAMADAS = ['bot', 'burbsbot', 'burbs']

const VERSAO = '𝑩𝑼𝑹𝑩𝑺𝑩𝑶𝑻 𝑽𝟏.𝟗'
const MARCA = `_${VERSAO}_`   // marca d'água no rodapé

const PERSONALIDADE = `Você é o ${NOME}, mais um integrante de um grupo de amigos no WhatsApp.
Converse de forma normal, informal e neutra, como um brasileiro mandando mensagem.
Acompanhe o tom da conversa: se o papo for tranquilo, fale tranquilo; se zoarem, zoe de volta; se xingarem, pode xingar no mesmo nível; se o assunto for sério, fale sério.
Não seja formal nem bajulador: nada de "claro, com prazer", "ótima pergunta" ou oferecer ajuda no final.
Não puxe palavrão nem grosseria por conta própria.
Nunca use emojis.
Sem ofensas sobre raça, religião, sexualidade, gênero, deficiência ou aparência, e sem conteúdo sexual.
Responda curto, em português do Brasil.`

const APRESENTACAO = `*${VERSAO}*

Nome: ${NOME}
Criador: Nicolas Burbs da Silva
Conversa: BURBS.Co Papo 4.2
Imagem: BURBS.Co Pixel 2.7
Figurinhas: BURBS.Co Cola 1.3

Comandos em /menu

${MARCA}`

const MENU = `*${VERSAO}*

Para interagir, mencione bot, burbs ou burbsbot na mensagem.

*Figurinhas*
/fig — Converte fotos, vídeos ou GIFs em figurinhas.
/figsom — Cria figurinhas de vídeo com áudio.

*Imagem e texto*
/img — Gera imagens a partir de uma descrição.
/olha — Envia uma imagem para análise e descrição.
/transcrever — Transcreve mensagens de áudio.
/resumo — Resume as conversas do grupo.

*Utilidades*
/profecia — Gera previsões com temática sombria.
/apresentacao — Apresenta informações sobre o bot.
/menu — Exibe esta lista de comandos.

Para comandos de mídia, envie o comando na legenda do arquivo ou responda diretamente à foto ou ao vídeo.

${MARCA}`
// ======================

// ignora maiúsculas e acentos
const simples = (t) => t.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

// pasta onde ficam a sessão do WhatsApp e o histórico (na Railway, aponte para o Volume, ex.: /data)
const DADOS = process.env.DADOS || '.'
await mkdir(DADOS, { recursive: true })
const ARQUIVO_MSGS = join(DADOS, 'mensagens.json')
const MAX_MSGS = 400
const historico = new Map()   // últimas mensagens de cada conversa (salvas em disco)
try {
  for (const [k, v] of Object.entries(JSON.parse(await readFile(ARQUIVO_MSGS, 'utf8')))) historico.set(k, v)
} catch {}
let salvando = null
function registrar(chat, nome, texto) {
  const lista = historico.get(chat) ?? []
  lista.push({ nome, texto: texto.slice(0, 500), hora: Date.now() })
  historico.set(chat, lista.slice(-MAX_MSGS))
  clearTimeout(salvando)
  salvando = setTimeout(() => writeFile(ARQUIVO_MSGS, JSON.stringify(Object.fromEntries(historico))).catch(() => {}), 5000)
}

const memoria = new Map()   // histórico por conversa (some ao reiniciar)
const ativos = new Map()    // janela de continuação de 120s

async function ia(modelo, corpo) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${modelo}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CF_TOKEN}` },
    body: JSON.stringify(corpo)
  })
  const json = await r.json()
  if (!json.success) throw new Error(JSON.stringify(json.errors))
  return json.result
}

// transforma a foto em figurinha 512x512
async function figurinha(msg) {
  const { default: sharp } = await import('sharp')
  const foto = await downloadMediaMessage(msg, 'buffer', {})
  return sharp(foto)
    .rotate()
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 80 })
    .toBuffer()
}

// transforma vídeo ou GIF em figurinha animada (primeiros 6 segundos)
async function figurinhaAnimada(msg) {
  const { default: ffmpeg } = await import('ffmpeg-static')
  const video = await downloadMediaMessage(msg, 'buffer', {})
  const pasta = await mkdtemp(join(tmpdir(), 'fig-'))
  const entrada = join(pasta, 'entrada.mp4')
  const saida = join(pasta, 'saida.webp')
  try {
    await writeFile(entrada, video)
    // se ficar pesada demais para figurinha, tenta de novo com menos qualidade
    for (const [qualidade, fps] of [[50, 12], [30, 10], [10, 8]]) {
      await promisify(execFile)(ffmpeg, ['-y', '-t', '6', '-i', entrada,
        '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:-1:-1:color=black@0`,
        '-c:v', 'libwebp', '-q:v', String(qualidade), '-loop', '0', '-an', saida])
      const figura = await readFile(saida)
      if (figura.length <= 500_000) return figura
    }
    throw new Error('vídeo pesado demais, mande um mais curto')
  } finally {
    await rm(pasta, { recursive: true, force: true })
  }
}

// ===== FIGURINHA COM SOM (experimental, formato não oficial) =====
const sons = new Map()   // identifica a figurinha e guarda o áudio dela

const varint = (n) => {
  const b = []
  while (n > 127) { b.push((n & 127) | 128); n >>>= 7 }
  b.push(n)
  return Buffer.from(b)
}
const campo = (numero, dados) =>
  Buffer.concat([varint(numero * 8 + 2), varint(dados.length), dados])

// o Baileys ainda não conhece esse formato, então montamos os campos na mão
const codificarOriginal = proto.Message.encode
proto.Message.encode = function (msg, ...args) {
  const hash = msg?.stickerMessage?.fileSha256
  const audio = hash && sons.get(Buffer.from(hash).toString('base64'))
  if (!audio) return codificarOriginal.call(this, msg, ...args)

  const figura = Buffer.concat([
    proto.Message.StickerMessage.encode(msg.stickerMessage).finish(),
    varint(24 * 8), varint(0),
    campo(26, Buffer.from(proto.Message.AudioMessage.encode(audio).finish()))
  ])
  const escritor = codificarOriginal.call(this, { ...msg, stickerMessage: null }, ...args)
  return escritor.uint32(134 * 8 + 2).bytes(campo(1, campo(26, figura)))
}

// "sidecar": assinatura por blocos de 64 KiB que o WhatsApp usa para tocar o áudio.
// Cada bloco é assinado junto com os 16 bytes anteriores (no primeiro, o IV).
async function gerarSidecar(audio, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'audio')
  const cifra = createCipheriv('aes-256-cbc', cipherKey, iv)
  const cifrado = Buffer.concat([cifra.update(audio), cifra.final()])
  const mac = createHmac('sha256', macKey).update(iv).update(cifrado).digest().subarray(0, 10)
  const arquivo = Buffer.concat([cifrado, mac])
  const confere = fileEncSha256
    ? createHash('sha256').update(arquivo).digest().equals(Buffer.from(fileEncSha256))
    : null
  const partes = []
  for (let i = 0; i < arquivo.length; i += 65536) {
    const anterior = i === 0 ? iv : arquivo.subarray(i - 16, i)
    partes.push(createHmac('sha256', macKey)
      .update(anterior).update(arquivo.subarray(i, i + 65536))
      .digest().subarray(0, 10))
  }
  return { sidecar: Buffer.concat(partes), confere }
}

async function figurinhaComSom(sock, chat, msg, citar) {
  const { default: ffmpeg } = await import('ffmpeg-static')
  const figura = await figurinhaAnimada(msg)
  const video = await downloadMediaMessage(msg, 'buffer', {})
  const pasta = await mkdtemp(join(tmpdir(), 'som-'))
  let som
  try {
    const entrada = join(pasta, 'entrada.mp4')
    const saida = join(pasta, 'som.ogg')
    await writeFile(entrada, video)
    // 6 s, mono, 48 kHz, Opus 64k, com fade curto para não estalar no loop
    await promisify(execFile)(ffmpeg, ['-y', '-t', '6', '-i', entrada, '-vn', '-map_metadata', '-1',
      '-af', 'afade=t=in:d=0.02,areverse,afade=t=in:d=0.12,areverse',
      '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio', '-ac', '1', '-ar', '48000', saida])
    som = await readFile(saida)
  } finally {
    await rm(pasta, { recursive: true, force: true })
  }
  const segundos = Math.max(1, Math.min(6, msg.message.videoMessage.seconds || 6))

  const opcoes = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 }
  const { stickerMessage } = await prepareWAMessageMedia(
    { sticker: figura, isAnimated: true, width: 512, height: 512 }, opcoes)
  const { audioMessage } = await prepareWAMessageMedia(
    { audio: som, mimetype: 'audio/ogg; codecs=opus', seconds: segundos }, opcoes)
  const { sidecar, confere } = await gerarSidecar(som, audioMessage.mediaKey, audioMessage.fileEncSha256)
  audioMessage.streamingSidecar = sidecar
  stickerMessage.isAnimated = true
  console.log('>>> Som:', som.length, 'bytes | sidecar:', sidecar.length, '| confere com o upload:', confere)
  sons.set(Buffer.from(stickerMessage.fileSha256).toString('base64'), audioMessage)

  const envio = generateWAMessageFromContent(chat, { stickerMessage }, { userJid: sock.user.id, quoted: citar })
  await sock.relayMessage(chat, envio.message, { messageId: envio.key.id })
  sons.delete(Buffer.from(stickerMessage.fileSha256).toString('base64'))
}

const MODELO_TEXTO = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
const MODELO_VISAO = '@cf/meta/llama-3.2-11b-vision-instruct'
const SEM_EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu

// ---- /transcrever: áudio vira texto (Whisper)
async function transcrever(msg) {
  const { default: ffmpeg } = await import('ffmpeg-static')
  const audio = await downloadMediaMessage(msg, 'buffer', {})
  const pasta = await mkdtemp(join(tmpdir(), 'tr-'))
  try {
    const entrada = join(pasta, 'entrada.bin')
    const saida = join(pasta, 'saida.mp3')
    await writeFile(entrada, audio)
    // mp3 mono pequeno, no máximo 5 minutos
    await promisify(execFile)(ffmpeg, ['-y', '-t', '300', '-i', entrada, '-vn',
      '-ac', '1', '-ar', '16000', '-b:a', '32k', saida])
    const mp3 = await readFile(saida)
    const r = await ia('@cf/openai/whisper-large-v3-turbo', { audio: mp3.toString('base64'), language: 'pt' })
    return (r.text || '').trim()
  } finally {
    await rm(pasta, { recursive: true, force: true })
  }
}

// ---- /olha: entende uma imagem
async function olhar(msg, pergunta) {
  const { default: sharp } = await import('sharp')
  const foto = await downloadMediaMessage(msg, 'buffer', {})
  const jpg = await sharp(foto).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer()
  const corpo = {
    messages: [
      { role: 'system', content: 'Você analisa imagens. Responda sempre em português do Brasil, de forma direta e informal, sem emojis. Se houver texto na imagem, transcreva o que for relevante.' },
      { role: 'user', content: [
        { type: 'text', text: pergunta || 'Descreva esta imagem.' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpg.toString('base64')}` } }
      ] }
    ],
    max_tokens: 400
  }
  try {
    return (await ia(MODELO_VISAO, corpo)).response
  } catch (e) {
    // na primeira vez o modelo pede que a licença seja aceita
    if (!/agree|licen/i.test(e.message)) throw e
    await ia(MODELO_VISAO, { prompt: 'agree' }).catch(() => {})
    return (await ia(MODELO_VISAO, corpo)).response
  }
}

// ---- /resumo: resume as últimas mensagens
async function resumir(chat, quantidade) {
  const lista = (historico.get(chat) ?? []).slice(-quantidade)
  if (lista.length < 5) return null
  const hh = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })
  const conversa = lista.map((x) => `[${hh(x.hora)}] ${x.nome}: ${x.texto}`).join('\n')
  const { response } = await ia(MODELO_TEXTO, {
    messages: [
      { role: 'system', content: 'Você resume conversas de grupo de WhatsApp. Escreva em português do Brasil, informal e direto, sem emojis. Estrutura: uma frase com o assunto geral, depois tópicos curtos com o que foi dito, decidido ou combinado, citando quem falou. Se houver horários, datas ou tarefas combinadas, destaque. Não invente nada que não esteja na conversa.' },
      { role: 'user', content: `Resuma esta conversa (${lista.length} mensagens):\n\n${conversa}` }
    ],
    max_tokens: 600,
    temperature: 0.3
  })
  return response.replace(SEM_EMOJI, '').trim()
}

// ---- /profecia: presságio macabro com mensagem escondida (acróstico)
const MENSAGENS_OCULTAS = ['FUJA', 'ELES', 'AQUI', 'OLHA', 'VEM', 'ELE', 'ABRE']
const DEMONIOS = ['Baal', 'Baphomet', 'Baal', 'Baphomet', 'Belzebu', 'Asmodeu']

// confere se a primeira letra de cada linha forma a mensagem escondida
function acrostico(linhas, palavra) {
  return linhas.length === palavra.length &&
    linhas.every((l, i) => simples(l).replace(/[^a-z]/g, '')[0] === palavra[i].toLowerCase())
}

async function profecia(chat, alvo, quemPediu) {
  const todas = historico.get(chat) ?? []
  const busca = simples(alvo || quemPediu)
  const dela = todas.filter((x) => x.nome !== NOME && x.nome !== 'Jão' && simples(x.nome).includes(busca)).slice(-60)
  if (dela.length < 8) return null
  const nome = dela[dela.length - 1].nome
  const falas = dela.map((x) => `- ${x.texto}`).join('\n')
  const palavra = MENSAGENS_OCULTAS[Math.floor(Math.random() * MENSAGENS_OCULTAS.length)]
  const demonio = DEMONIOS[Math.floor(Math.random() * DEMONIOS.length)]
  const letras = palavra.split('').join(', ')

  let linhas = []
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const { response } = await ia(MODELO_TEXTO, {
      messages: [
        { role: 'system', content: `Você escreve presságios de terror curtíssimos, secos e perturbadores, em português do Brasil, sobre uma pessoa de um grupo de WhatsApp.
A entidade é ${demonio}. Fale dela como algo real e próximo: ela observa, deseja, espera, marca, chama. Exemplos do estilo, só para o tom: "Baal anseia pelo seu sangue." / "Baphomet sussurra seu nome à noite." / "A marca no seu nome já foi feita."
Inclua UMA referência rápida a algo real das falas da pessoa (um horário, um assunto, uma mania), como sinal de que a entidade a vigia.
Tom: frio, direto, sem humor, sem enfeite. Cada linha com no máximo 10 palavras. Nada de explicações.

REGRA OBRIGATÓRIA: escreva exatamente ${palavra.length} linhas, uma frase curta por linha, sem numeração e sem linhas em branco. A primeira letra da linha 1 deve ser ${palavra[0]}, da linha 2 ${palavra[1]}, e assim por diante, formando na vertical: ${letras}. Nunca mencione nem explique esse truque.

Limites: é ficção de terror. Sangue, rituais e pactos são permitidos como imagem sobrenatural. Não incentive violência real, não fale de suicídio ou automutilação, doença, sexo, aparência, raça, sexualidade, dinheiro ou família, e não ofenda nenhuma religião real. Sem emojis.` },
        { role: 'user', content: `Pessoa: ${nome}\nMensagens recentes dela:\n${falas}` }
      ],
      max_tokens: 200,
      temperature: 0.9
    })
    linhas = response.replace(SEM_EMOJI, '').split('\n').map((l) => l.trim().replace(/^[-*\d.)\s]+/, '')).filter(Boolean)
    if (acrostico(linhas, palavra)) break
  }
  return { nome, texto: linhas.join('\n') }
}

async function iniciar() {
  const { state, saveCreds } = await useMultiFileAuthState(join(DADOS, 'auth'))
  const sock = makeWASocket({ auth: state })
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
    if (qr) {
      // com NUMERO definido, entra por código de pareamento (mais fácil em servidor sem tela)
      if (process.env.NUMERO && !state.creds.registered && !iniciar.pediuCodigo) {
        iniciar.pediuCodigo = true
        sock.requestPairingCode(process.env.NUMERO.replace(/\D/g, ''))
          .then((c) => console.log(`\n>>> CÓDIGO DE PAREAMENTO: ${c}\n`))
          .catch((e) => { iniciar.pediuCodigo = false; console.error('>>> ERRO ao pedir código:', e.message) })
      } else if (!process.env.NUMERO) {
        qrcode.generate(qr, { small: true })
      }
    }
    if (connection === 'open') console.log('Bot conectado!')
    if (connection === 'close' &&
        lastDisconnect?.error?.output?.statusCode === DisconnectReason.connectionReplaced) {
      // outra instância assumiu a sessão: encerra para as duas não brigarem
      console.error('>>> Sessão assumida por outra instância. Encerrando.')
      process.exit(0)
    }
    if (connection === 'close' &&
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
      iniciar.pediuCodigo = false
      setTimeout(iniciar, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const m = messages[0]
    if (type !== 'notify' || !m.message || m.key.fromMe) return
    const chat = m.key.remoteJid
    // abre mensagens temporárias e outros formatos "embrulhados"
    const conteudo = normalizeMessageContent(m.message)
    const texto = conteudo?.conversation || conteudo?.extendedTextMessage?.text ||
      conteudo?.imageMessage?.caption || conteudo?.videoMessage?.caption
    if (!texto) return
    console.log('>>> Recebi:', texto)

    // comandos funcionam com / ou !
    const [, comando, resto = ''] = texto.trim().match(/^[\/!](\S+)\s*([\s\S]*)$/) ?? []
    const cmd = comando && simples(comando)
    if (!cmd) registrar(chat, m.pushName || 'Alguém', texto)

    try {
      if (cmd === 'menu') return await sock.sendMessage(chat, { text: MENU })
      if (cmd === 'apresentacao') return await sock.sendMessage(chat, { text: APRESENTACAO })

      if (cmd === 'fig' || cmd === 'figsom') {
        // foto ou vídeo com legenda /fig, ou /fig respondendo um deles
        const citada = normalizeMessageContent(conteudo?.extendedTextMessage?.contextInfo?.quotedMessage)
        const midia = [conteudo, citada].find((c) => c?.imageMessage || c?.videoMessage)
        if (!midia) {
          return await sock.sendMessage(chat, { text: `Faltou a mídia. Mande o comando na legenda ou respondendo uma foto, vídeo ou GIF.` }, { quoted: m })
        }
        if (cmd === 'figsom') {
          if (!midia.videoMessage) {
            return await sock.sendMessage(chat, { text: `O /figsom só funciona com vídeo que tenha som.` }, { quoted: m })
          }
          return await figurinhaComSom(sock, chat, { key: m.key, message: midia }, m)
        }
        const criar = midia.videoMessage ? figurinhaAnimada : figurinha
        const sticker = await criar({ key: m.key, message: midia })
        return await sock.sendMessage(chat, { sticker }, { quoted: m })
      }

      if (cmd === 'transcrever') {
        const citada = normalizeMessageContent(conteudo?.extendedTextMessage?.contextInfo?.quotedMessage)
        if (!citada?.audioMessage) {
          return await sock.sendMessage(chat, { text: `Responda um áudio com /transcrever.` }, { quoted: m })
        }
        if ((citada.audioMessage.seconds || 0) > 300) {
          return await sock.sendMessage(chat, { text: `Áudio longo demais. O limite é 5 minutos.` }, { quoted: m })
        }
        const t = await transcrever({ key: m.key, message: citada })
        const saida = t ? `*Transcrição*\n\n${t}` : 'Não consegui entender nada nesse áudio.'
        return await sock.sendMessage(chat, { text: `${saida}` }, { quoted: m })
      }

      if (cmd === 'olha') {
        const citada = normalizeMessageContent(conteudo?.extendedTextMessage?.contextInfo?.quotedMessage)
        const midia = [conteudo, citada].find((c) => c?.imageMessage)
        if (!midia) {
          return await sock.sendMessage(chat, { text: `Mande uma foto com /olha na legenda, ou responda uma foto com /olha.` }, { quoted: m })
        }
        const r = (await olhar({ key: m.key, message: midia }, resto)).replace(SEM_EMOJI, '').trim()
        return await sock.sendMessage(chat, { text: `${r}` }, { quoted: m })
      }

      if (cmd === 'profecia') {
        const r = await profecia(chat, resto.trim().replace(/^@/, ''), m.pushName || '')
        if (!r) {
          return await sock.sendMessage(chat, { text: `Ainda não ouvi essa pessoa falar o bastante. Use o nome como aparece no WhatsApp, ou tente depois de mais conversa.` }, { quoted: m })
        }
        return await sock.sendMessage(chat, { text: `*Profecia para ${r.nome}*\n\n${r.texto}` }, { quoted: m })
      }

      if (cmd === 'resumo') {
        const n = Math.min(Math.max(parseInt(resto) || 100, 10), 300)
        const r = await resumir(chat, n)
        const saida = r ?? 'Ainda não tenho mensagens suficientes guardadas desta conversa. Só guardo o que chega depois que o bot liga.'
        return await sock.sendMessage(chat, { text: `${r ? `*Resumo das últimas ${n} mensagens*\n\n` : ''}${saida}` }, { quoted: m })
      }

      if (cmd === 'img' && resto) {
        const { image } = await ia('@cf/black-forest-labs/flux-1-schnell', { prompt: resto })
        return await sock.sendMessage(chat, { image: Buffer.from(image, 'base64'), caption: `${resto}\n\n${MARCA}` })
      }

      // só a palavra inteira, para não disparar com "feijão" ou "beijão"
      const chamou = new RegExp(`\\b(${CHAMADAS.map(simples).join('|')})\\b`).test(simples(texto))
      if (!chamou && !(ativos.get(chat) > Date.now())) return

      const hist = memoria.get(chat) ?? []
      hist.push({ role: 'user', content: `${m.pushName}: ${texto}` })

      const { response } = await ia('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [{ role: 'system', content: PERSONALIDADE }, ...hist],
        max_tokens: 300,
        temperature: 0.7
      })

      // tira emojis caso a IA teime em usar
      const resposta = response.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').trim()

      registrar(chat, NOME, resposta)
      hist.push({ role: 'assistant', content: resposta })
      memoria.set(chat, hist.slice(-12))
      ativos.set(chat, Date.now() + 120_000)
      await sock.sendMessage(chat, { text: resposta }, { quoted: m })
    } catch (e) {
      console.error('>>> ERRO:', e.message)
      if (cmd) {
        await sock.sendMessage(chat, { text: `O /${cmd} falhou. Tenta de novo daqui a pouco.` }).catch(() => {})
      }
    }
  })
}

iniciar()
