import { RtcSession } from './utils/spectrumSession'

const status = document.querySelector<HTMLElement>('#status')!
const run = document.querySelector<HTMLButtonElement>('#run')!
const stop = document.querySelector<HTMLButtonElement>('#stop')!
const lines = document.querySelector<HTMLElement>('#lines')!
const results = document.querySelector<HTMLElement>('#results')!
const container = document.querySelector<HTMLElement>('#avatar')!
let session: RtcSession | null = null
let context: AudioContext | null = null
let cancelled = false
let peak = 0
let speaking = false
let speechSeen = false
let completedSpeech = 0
let interval: number | undefined
let tracks: MediaStreamTrack[] = []
let analyser: AnalyserNode | null = null
let meterSource: MediaStreamAudioSourceNode | null = null
let avatarRendered = false
const meterData = new Float32Array(1024)
const turns = new Map<string, { role: string; text: string }>()

function render() { lines.replaceChildren(...[...turns.values()].map(turn => { const p = document.createElement('p'); p.textContent = `${turn.role}: ${turn.text}`; return p })) }
function assistantText() { return [...turns.values()].filter(turn => turn.role === 'Santa').map(turn => turn.text).join(' ') }
function metrics() { const text = assistantText(); return { asrRecognized: [...turns.values()].some(turn => turn.role === 'Test visitor' && /party|parties/i.test(turn.text)), agentResponded: /approved|absolutely|take.*back|calendar/i.test(text), packagingAsked: /have you opened the packaging/i.test(text), closingSpoken: /no problem.*we take these resolutions back all year round/is.test(text), remoteAudio: peak > 0.001, remoteAudioPeak: peak, speakingFrames: speechSeen } }
function receive(value: unknown) {
  if (!value || typeof value !== 'object') return
  let message = value as Record<string, unknown>
  if (message.type === 'transcript') { message = { ...message, object: message.role === 'you' ? 'user.transcription' : 'assistant.transcription', turn_id: message.id } }
  if (typeof message.message === 'string') { try { message = JSON.parse(message.message) } catch { return } }
  if (typeof message.text !== 'string') return
  const role = message.object === 'user.transcription' ? 'Test visitor' : message.object === 'assistant.transcription' ? 'Santa' : ''
  if (!role) return
  const key = `${role}-${message.turn_id ?? message.message_id ?? turns.size}`
  const previous = turns.get(key)?.text
  let text = message.text
  if (role === 'Santa' && previous && !text.includes(previous)) text = previous.includes(text) ? previous : `${previous} ${text}`
  turns.set(key, { role, text })
  render()
}
async function until(predicate: () => boolean, timeout: number) { const deadline = Date.now() + timeout; while (!cancelled && Date.now() < deadline) { if (predicate()) return true; await new Promise(resolve => setTimeout(resolve, 150)) } return false }
async function play(file: string, description: string) {
  if (!session || !context || cancelled) throw new Error('Check was stopped.')
  const active = session
  status.textContent = description
  const response = await fetch(`/check-audio/${file}`)
  if (!response.ok) throw new Error('Test audio could not be loaded.')
  const buffer = await context.decodeAudioData(await response.arrayBuffer())
  const destination = context.createMediaStreamDestination()
  const source = context.createBufferSource(); source.buffer = buffer; source.connect(destination)
  const track = destination.stream.getAudioTracks()[0]; tracks.push(track)
  await active.publishAudioTrack(track)
  await new Promise(resolve => setTimeout(resolve, 350))
  source.start()
  await new Promise<void>(resolve => { source.onended = () => resolve() })
  await new Promise(resolve => setTimeout(resolve, 1800))
  if (!cancelled) await active.unpublishAudioTrack()
  track.stop(); tracks = tracks.filter(item => item !== track)
}
async function finish() {
  cancelled = true
  if (interval !== undefined) window.clearInterval(interval)
  tracks.forEach(track => track.stop()); tracks = []
  meterSource?.disconnect(); meterSource = null; analyser = null
  await context?.close().catch(() => undefined); context = null
  const active = session
  if (active) {
    await active.reportCheck('check-complete', metrics())
    try { await active.stop() }
    catch { status.textContent = 'Audio is off. Please choose End check again to confirm cleanup.'; return }
  }
  session = null; run.disabled = false; stop.disabled = true
}
run.addEventListener('click', () => {
  if (session) return
  context = new AudioContext(); void context.resume()
  cancelled = false; peak = 0; speaking = false; speechSeen = false; completedSpeech = 0; avatarRendered = false; turns.clear(); render()
  run.disabled = true; stop.disabled = false
  const active = new RtcSession({ onProgress: text => { status.textContent = text }, onDownload: percent => { status.textContent = `Loading Santa ${percent}%` }, onRendered: () => { avatarRendered = true }, onAudioTrack: track => { if (!context) return; meterSource?.disconnect(); meterSource = context.createMediaStreamSource(new MediaStream([track])); analyser = context.createAnalyser(); analyser.fftSize = 1024; meterSource.connect(analyser) }, onMessage: receive, onSpeaking: state => { speaking = state === 'speaking'; if (speaking) speechSeen = true; else if (speechSeen) completedSpeech++ }, onExpired: () => { status.textContent = 'The voice connection ended.'; void finish() } })
  session = active
  void (async () => {
    try {
      await active.start(container)
      if (cancelled) return
      await active.reportCheck('check-started')
      interval = window.setInterval(() => { if (analyser) { analyser.getFloatTimeDomainData(meterData); for (const value of meterData) peak = Math.max(peak, Math.abs(value)) }; results.textContent = JSON.stringify({ ...active.diagnostics, ...metrics(), avatarRendered, audioContextState: context?.state }, null, 2) }, 100)
      status.textContent = 'Waiting for Santa’s voice channel…'
      if (!await active.waitForAgent()) throw new Error('Santa’s voice agent did not join. The connection details have been recorded.')
      await until(() => completedSpeech > 0 && !speaking, 8000)
      let completedBeforeInput = completedSpeech
      await play('01-resolution.wav', 'Test visitor: returning the every-party resolution…')
      await until(() => completedSpeech > completedBeforeInput && !speaking, 20000)
      if (!metrics().packagingAsked && !cancelled) {
        completedBeforeInput = completedSpeech
        await play('02-reason.wav', 'Test visitor: asking for a little time to rest…')
        await until(() => completedSpeech > completedBeforeInput && !speaking, 20000)
      }
      completedBeforeInput = completedSpeech
      if (!cancelled) await play('03-packaging.wav', 'Test visitor: “I have. I opened it.”')
      await until(() => completedSpeech > completedBeforeInput && !speaking, 20000)
      const value = metrics()
      status.textContent = value.asrRecognized && value.closingSpoken && value.remoteAudio && value.speakingFrames && avatarRendered ? 'English voice and animated speech passed the check.' : 'The check found a missing speech step. The connection results have been recorded.'
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'The voice check failed.'
      await active.reportCheck('check-failed', metrics())
    } finally { await finish() }
  })()
})
stop.addEventListener('click', () => { status.textContent = 'Ending the voice check…'; void finish() })
window.addEventListener('pagehide', () => { tracks.forEach(track => track.stop()); void session?.stop() })
document.documentElement.dataset.voiceCheckReady = '1'
