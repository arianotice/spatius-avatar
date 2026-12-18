import { AvatarManager, AvatarSDK, AvatarView, DrivingServiceMode, LogLevel, AvatarPlayer, LiveKitProvider } from './spectrumSdk'
import { RoomEvent, type Room } from 'livekit-client'

export function serverUrl() { return location.origin }
export type ServerConfig = { ready: boolean; voicePaused: boolean; missing: string[]; avatarId: string; spatiusAppId: string; spatiusRegion: string; language: string }
export async function fetchConfig(): Promise<ServerConfig> {
  const res = await fetch('/api/config'); if (!res.ok) throw new Error('The live counter is offline.'); return res.json()
}
type Callbacks = {
  onProgress?: (text: string) => void; onDownload?: (percent: number) => void;
  onRendered?: () => void; onExpired?: (reason?: string) => void; onMessage?: (value: unknown) => void;
  onAudioTrack?: (track: MediaStreamTrack) => void;
  onSpeaking?: (state: string) => void; onAnimations?: (names: string[]) => void
}
let initialization: Promise<void> | null = null
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
export class RtcSession {
  private sessionId = ''; private player: AvatarPlayer | null = null; private view: AvatarView | null = null
  private room: Room | null = null; private micStream: MediaStream | null = null
  private stream = new AbortController(); private cancelled = false; private ready = false
  private failure = ''; private timer: number | null = null; private ended = false
  constructor(private callbacks: Callbacks = {}) {}
  get id() { return this.sessionId }
  get isConnected() { return this.player?.isConnected ?? false }
  get micActive() { return !!this.micStream }
  get diagnostics() {
    const peers = [...(this.room?.remoteParticipants.values() || [])]
    return { rtcConnected: this.isConnected, agentPresent: this.ready, avatarPresent: peers.some(p => p.identity === 'santa-avatar'),
      remoteIdentities: peers.map(p => p.identity).join(','),
      remoteCount: peers.length, micPublished: this.micActive, captionsConnected: this.ready,
      remoteAudioPeak: Math.max(0, ...peers.filter(p => p.identity === 'santa-avatar').map(p => p.audioLevel)) }
  }
  getCustomAnimationNames() { return this.view?.controller.getCustomAnimationNames() || [] }
  playCustomAnimation(name: string) { if (!this.getCustomAnimationNames().includes(name)) return false; this.view?.controller.playCustomAnimation(name); return true }
  /** End the conversation exactly once, with a reason the UI can show. */
  private finish(reason: string) {
    if (this.cancelled || this.ended) return
    this.ended = true; this.failure = reason
    this.callbacks.onExpired?.(reason)
  }
  async preview(container: HTMLElement, avatarId?: string) {
    const config = await fetchConfig()
    if (!('gpu' in navigator)) throw new Error('Please use a recent desktop Chrome or Edge with WebGPU enabled.')
    this.callbacks.onProgress?.('Loading your Spectrum Santa. The first visit may take 15–30 seconds…')
    initialization ??= AvatarSDK.initialize(config.spatiusAppId, { region: config.spatiusRegion, drivingServiceMode: DrivingServiceMode.rtc, logLevel: LogLevel.warning }).catch(e => { initialization = null; throw e })
    await initialization
    if (this.cancelled) return
    const id = avatarId || config.avatarId
    const avatar = AvatarManager.shared.retrieve(id) || await AvatarManager.shared.load(id, info => {
      if (typeof info.progress === 'number') this.callbacks.onDownload?.(Math.round(info.progress * 100))
    })
    if (this.cancelled) return
    container.replaceChildren(); this.view = new AvatarView(avatar, container, { audioFormat: { channelCount: 1, sampleRate: 16000 }, filmDefinition: 'v5' } as never)
    // The algorithm SDK's player needs the view's film driver to have rendered
    // its first frame before it attaches incoming RTC animation and audio.
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { window.clearTimeout(timer); this.stream.signal.removeEventListener('abort', abort); error ? reject(error) : resolve() }
      const abort = () => finish()
      const timer = window.setTimeout(() => finish(new Error('Santa’s 3D view took too long to render. Please retry.')), 30000)
      this.stream.signal.addEventListener('abort', abort, { once: true })
      this.view!.onFirstRendering = () => { if (!this.cancelled) { this.callbacks.onRendered?.(); this.callbacks.onAnimations?.(this.getCustomAnimationNames()) }; finish() }
    })
  }
  async start(container: HTMLElement, avatarId?: string) {
    try {
      const config = await fetchConfig()
      if (!config.ready) throw new Error('Santa’s live counter is still being configured.')
      const id = avatarId || config.avatarId
      await this.preview(container,id)
      if (this.cancelled) return
      const view = this.view
      if (!view) throw new Error('Santa’s 3D view could not be prepared.')
      this.callbacks.onProgress?.('Opening Santa’s voice room…')
      const response = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatarId: id }) })
      const session = await response.json()
      if (!response.ok) throw new Error(session.error || 'The counter could not connect.')
      this.sessionId = session.sessionId
      if (this.cancelled) { await stopSession(this.sessionId); this.sessionId = ''; return }
      this.timer = window.setTimeout(() => this.finish('This conversation has reached its three-minute limit.'), Math.max(0, session.expiresAt - Date.now()))
      const provider = new LiveKitProvider()
      this.player = new AvatarPlayer(provider, view, { logLevel: 'error' })
      this.player.on('emotion-changed', ({ state }) => this.callbacks.onSpeaking?.(String(state)))
      await this.player.connect({ url: session.url, token: session.token, roomName: session.roomName })
      if (this.cancelled) { await this.stop(); return }
      this.room = provider.getNativeClient() as unknown as Room
      this.room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        if (participant.identity === 'santa-avatar' && track.kind === 'audio') this.callbacks.onAudioTrack?.(track.mediaStreamTrack)
      })
      for (const participant of this.room.remoteParticipants.values()) {
        if (participant.identity === 'santa-avatar') for (const publication of participant.audioTrackPublications.values()) {
          if (publication.track) this.callbacks.onAudioTrack?.(publication.track.mediaStreamTrack)
        }
      }
      this.room.on(RoomEvent.DataReceived, (bytes, participant, _kind, topic) => {
        if (participant?.identity !== 'santa-agent' || topic !== 'santa-events') return
        try {
          const event = JSON.parse(new TextDecoder().decode(bytes)) as { type?: string; message?: string }
          if (event.type === 'ready') this.ready = true
          if (event.type === 'listening') this.view?.setListening(true)
          if (['thinking', 'speaking', 'idle'].includes(event.type ?? '')) this.view?.setListening(false)
          if (event.type === 'speaking' || event.type === 'idle') this.callbacks.onSpeaking?.(event.type === 'speaking' ? 'speaking' : 'idle')
          // Terminal events arrive here as well as on the stream, so a dropped stream
          // never leaves the visitor waiting on a dead conversation.
          if (event.type === 'error') { this.finish(event.message || 'The voice service was interrupted.'); return }
          if (event.type === 'ended') { this.finish(''); return }
          this.callbacks.onMessage?.(event)
        } catch { /* Ignore unrelated data. */ }
      })
      this.room.on(RoomEvent.Disconnected, () => this.finish('The voice room disconnected.'))
      this.room.on(RoomEvent.Reconnecting, () => this.callbacks.onProgress?.('Reconnecting to Santa…'))
      this.room.on(RoomEvent.Reconnected, () => this.callbacks.onProgress?.('Listening. Tell Santa what you want to return.'))
      await this.room.startAudio()
      void this.runWorker()
    } catch (error) { await this.stop(); throw error }
  }
  private async runWorker() {
    // The stream only mirrors lifecycle events; the RTC data channel is the source of
    // truth. A dropped stream is therefore retried instead of ending the conversation.
    for (let attempt = 0; attempt < 4 && !this.cancelled && !this.ended; attempt++) {
      try {
        const response = await fetch('/api/session/run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: this.sessionId }), signal: this.stream.signal })
        // Another instance already runs this conversation; the data channel carries its events.
        if (response.status === 409) return
        if (!response.ok || !response.body) {
          if (response.status >= 400 && response.status < 500) { this.finish('Santa’s voice service could not start.'); return }
          throw new Error('Santa’s voice service could not start.')
        }
        const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = ''
        while (!this.cancelled && !this.ended) {
          const { done, value } = await reader.read(); if (done) break
          pending += decoder.decode(value, { stream: true })
          let split: number
          while ((split = pending.indexOf('\n\n')) >= 0) {
            const line = pending.slice(0, split); pending = pending.slice(split + 2)
            if (!line.startsWith('data: ')) continue
            const event = JSON.parse(line.slice(6)) as { type?: string; message?: string }
            if (event.type === 'ready') this.ready = true
            if (event.type === 'error') { this.finish(event.message || 'The voice service was interrupted.'); return }
            if (event.type === 'ended') { this.finish(''); return }
          }
        }
        if (this.cancelled || this.ended) return
      } catch (error) {
        if (this.cancelled || this.ended) return
        if (error instanceof DOMException && error.name === 'AbortError') return
      }
      this.callbacks.onProgress?.('Reconnecting to Santa…')
      await pause(600 * (attempt + 1))
    }
    if (!this.cancelled && !this.ended) this.finish('The voice connection was interrupted.')
  }
  async waitForAgent(timeoutMs = 65000) {
    const deadline = Date.now() + timeoutMs
    while (!this.cancelled && !this.failure && Date.now() < deadline) {
      if (this.ready) return true
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    if (this.failure) throw new Error(this.failure)
    return false
  }
  async sendText(text: string) {
    if (!this.ready || !this.room || this.cancelled) throw new Error('Start a conversation first.')
    await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'text', text: text.trim().slice(0, 400) })), { reliable: true, topic: 'santa-input' })
  }
  async publishAudioTrack(track: MediaStreamTrack) { if (!this.player || this.cancelled) throw new Error('The voice room is closed.'); await this.player.publishAudio(track) }
  async unpublishAudioTrack() { await this.player?.unpublishAudio() }
  async publishMic() {
    if (this.micStream || !this.isConnected || this.cancelled) return
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    if (this.cancelled) { stream.getTracks().forEach(t => t.stop()); return }
    try { await this.publishAudioTrack(stream.getAudioTracks()[0]); this.micStream = stream }
    catch (e) { stream.getTracks().forEach(t => t.stop()); throw e }
  }
  async unpublishMic() {
    try { await this.unpublishAudioTrack() } finally { this.micStream?.getTracks().forEach(t => t.stop()); this.micStream = null }
  }
  async reportCheck(phase: string, metrics: Record<string, boolean | number> = {}) {
    if (this.id) await fetch('/api/session/check', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: this.id, phase, ...metrics }), signal: AbortSignal.timeout(2500) }).catch(() => undefined)
  }
  async stop() {
    this.cancelled = true; this.ready = false
    if (this.timer !== null) window.clearTimeout(this.timer); this.timer = null
    this.micStream?.getTracks().forEach(t => t.stop()); this.micStream = null
    // Deleting the room closes the worker even when this stop hits another instance.
    let failure: unknown
    if (this.sessionId) {
      try { await stopSession(this.sessionId); this.sessionId = '' } catch (e) { failure = e }
    }
    this.stream.abort()
    await this.player?.disconnect().catch(() => undefined); this.player = null; this.room = null
    this.view?.dispose(); this.view = null
    if (failure) throw failure
  }
}
export async function stopSession(sessionId: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch('/api/session/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }), keepalive: true, signal: AbortSignal.timeout(10000) })
      if (res.ok) return
    } catch { /* Retry once; the worker also enforces expiry. */ }
  }
  throw new Error('Microphone is off. Please retry End conversation to confirm cleanup.')
}
export function stopSessionOnUnload(sessionId: string) {
  if (sessionId) navigator.sendBeacon('/api/session/stop', new Blob([JSON.stringify({ sessionId })], { type: 'text/plain' }))
}
