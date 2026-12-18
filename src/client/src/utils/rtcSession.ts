/**
 * The avatar's RTC session: ask the server for a channel, initialize the SDK, load
 * the avatar, connect, publish the microphone.
 *
 * The avatar joins the call itself. The client feeds it no driving data at all: the
 * agent encodes the animation into the video stream's SEI, the SDK parses it out to
 * drive rendering, and audio travels on an RTC track.
 *
 *   Direct    client ──audio──► Motion Server            (client drives)
 *   Agora     client ◄────  Agora channel  ────► agent    (neither — it is in the channel)
 *
 * So there is no `send()` here. Once connected, everything
 * arrives as a stream. `AvatarPlayer` only knows about the provider interface, and
 * `AgoraProvider` is the one used here; the LiveKit demo swaps in `LiveKitProvider`
 * with the rest of this file unchanged.
 */
import {
  AvatarManager,
  AvatarSDK,
  AvatarView,
  DrivingServiceMode,
  LogLevel,
} from '@spatius/avatarkit'
import {
  AgoraProvider,
  AvatarPlayer,
  type RTCConnectionConfig,
} from '@spatius/avatarkit-rtc'
import type { RTMClient } from 'agora-rtm'

/**
 * Where the server lives. Same host as the page, on its port.
 *
 * Read through a function rather than fixed at module load: Next.js prerenders
 * these components on the server, where there is no `location` to read, and a
 * top-level evaluation fails the build outright. Every call site runs in response
 * to a user action, so by then there is always a document.
 */
export function serverUrl(): string {
  // Both build systems' env objects, reached without naming either's globals:
  // this file is compiled by Vite in three clients and by Next in two, and a bare
  // `process` fails to typecheck wherever @types/node is not installed.
  const viteEnv = (import.meta as any).env
  const nodeEnv = (globalThis as any).process?.env
  const configured = viteEnv?.VITE_DEMO_SERVER_URL ?? nodeEnv?.NEXT_PUBLIC_DEMO_SERVER_URL
  if (configured) return configured
  if (typeof location === 'undefined') {
    throw new Error('The server URL is only resolvable in the browser')
  }
  return location.origin
}

/**
 * What the server tells a client on boot.
 *
 * No credential is in it. Everything the demo is configured with — the API key, the
 * Agora certificate, the pipeline id, the conversation language — lives in the
 * server's `.env` and never leaves that machine.
 */
export interface ServerConfig {
  /** The avatar loaded when the user has not picked one. */
  avatarId: string
  /** Which language the conversation runs in, for display only. */
  language: string
  spatiusAppId: string
  ready: boolean
}

export async function fetchConfig(): Promise<ServerConfig> {
  const res = await fetch(`${serverUrl()}/api/config`)
  if (!res.ok) throw new Error(`Cannot reach the demo server (HTTP ${res.status})`)
  return (await res.json()) as ServerConfig
}

/** What the server hands back to join with. */
interface Session {
  sessionId: string
  spatiusAppId: string
  avatarId: string
  appId: string
  channelName: string
  uid: number
  /** The conversational agent's uid, watched for to tell whether it has joined. */
  agentUid: number
  token: string
  expiresAt?: number
}

let sdkInitialization: Promise<void> | null = null

/**
 * Initialized once per page: the SDK reads the App ID only at initialize time, so it
 * cannot be changed afterwards without a reload.
 */
async function initializeSdk(appId: string): Promise<void> {
  if (sdkInitialization) return sdkInitialization
  sdkInitialization = AvatarSDK.initialize(appId, {
    // The RTC driving mode has to be declared — AvatarPlayer validates it — and
    // getting it wrong files this path's telemetry under the wrong category.
    drivingServiceMode: DrivingServiceMode.rtc,
    logLevel: LogLevel.warning,
  }).catch(error => { sdkInitialization = null; throw error })
  await sdkInitialization
}

export interface SessionCallbacks {
  /** Stage text for the waiting overlay. */
  onProgress?: (text: string) => void
  /** Model download progress, 0-100. Only fires on a cache miss. */
  onDownload?: (percent: number) => void
  /** The avatar's first rendered frame — what dismisses the overlay, not "connected". */
  onRendered?: () => void
  /** Actual messages from this session's Agora data channel, used for subtitles and QA. */
  onMessage?: (message: unknown) => void
  onSpeaking?: (state: string) => void
  onAnimations?: (names: string[]) => void
  onExpired?: () => void
}

export class RtcSession {
  private player: AvatarPlayer | null = null
  private provider: AgoraProvider | null = null
  private rtm: RTMClient | null = null
  private captionsConnected = false
  private view: AvatarView | null = null
  private micStream: MediaStream | null = null
  private sessionId = ''
  /** The agent's uid, watched for in the channel's remote users. */
  private agentUid = 0
  /** Once started it is not started again — a session bills from the moment it is
   *  created. */
  private started = false
  private cancelled = false
  private expiryTimer: number | null = null

  private async checkActive(): Promise<void> {
    if (!this.cancelled) return
    await this.stop()
    throw new Error('Session was closed')
  }

  constructor(private readonly callbacks: SessionCallbacks = {}) {}

  get id(): string {
    return this.sessionId
  }

  get isConnected(): boolean {
    return this.player?.isConnected ?? false
  }

  get micActive(): boolean {
    return this.micStream !== null
  }

  private async connectCaptions(session: Session): Promise<void> {
    const { default: AgoraRTM } = await import('agora-rtm')
    if (this.cancelled) return
    const client = new AgoraRTM.RTM(session.appId, String(session.uid), { logLevel: 'error', useStringUserId: true })
    this.rtm = client
    client.addEventListener('message', event => {
      if (this.cancelled) return
      const text = typeof event.message === 'string' ? event.message : new TextDecoder().decode(event.message)
      try { this.callbacks.onMessage?.(JSON.parse(text)) } catch { /* Non-JSON events are not speech transcripts. */ }
    })
    await client.login({ token: session.token })
    if (this.cancelled) { await client.logout(); return }
    await client.subscribe(session.channelName)
    this.captionsConnected = true
    void this.reportCheck('captions-connected')
  }

  get diagnostics() {
    const native = this.player?.getNativeClient() as { remoteUsers?: Array<{ uid: string | number; hasVideo?: boolean; videoTrack?: unknown; audioTrack?: { getVolumeLevel?: () => number } }> } | undefined
    const remote = native?.remoteUsers || []
    let peak = 0
    for (const user of remote) { try { peak = Math.max(peak, user.audioTrack?.getVolumeLevel?.() || 0) } catch { /* A track can end during a sample. */ } }
    return { rtcConnected: this.player?.isConnected || false, agentPresent: remote.some(user => Number(user.uid) === this.agentUid), avatarPresent: remote.some(user => user.hasVideo || !!user.videoTrack), remoteCount: remote.length, micPublished: this.micActive, captionsConnected: this.captionsConnected, remoteAudioPeak: peak }
  }

  async reportCheck(phase: string, metrics: Record<string, boolean | number> = {}): Promise<void> {
    if (!this.sessionId) return
    try { await fetch(`${serverUrl()}/api/session/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: this.sessionId, phase, ...this.diagnostics, ...metrics }), keepalive: true, signal: AbortSignal.timeout(8000) }) } catch { /* Diagnostics must not interrupt a conversation. */ }
  }

  async publishAudioTrack(track: MediaStreamTrack): Promise<void> {
    if (!this.player?.isConnected || this.cancelled) throw new Error('The voice channel is not connected.')
    await this.player.publishAudio(track)
  }

  async unpublishAudioTrack(): Promise<void> {
    if (this.player?.isConnected) await this.player.unpublishAudio()
  }

  getCustomAnimationNames(): string[] {
    return this.view?.controller.getCustomAnimationNames() || []
  }

  playCustomAnimation(name: string): boolean {
    if (!this.view || !this.getCustomAnimationNames().includes(name)) return false
    this.view.controller.playCustomAnimation(name)
    return true
  }

  /**
   * `avatarId` is the only thing sent: the character the user picked, which the server
   * needs so the ConvoAI agent brings that same avatar into the channel. Language and
   * credentials are the server's own settings.
   */
  async start(container: HTMLElement, avatarId?: string): Promise<void> {
    if (this.started) return
    this.started = true
    this.cancelled = false
    const progress = (text: string) => this.callbacks.onProgress?.(text)

    try {
      // Load the model before creating a billed agent. A first download can take
      // longer than Agora's remote-user idle timeout.
      const config = await fetchConfig()
      if (!config.ready || !config.spatiusAppId) throw new Error('Santa is still being prepared. Please try again shortly.')
      await initializeSdk(config.spatiusAppId)
      await this.checkActive()
      progress('Loading Santa…')
      const id = avatarId || config.avatarId
      const avatar = AvatarManager.shared.retrieve(id) || await AvatarManager.shared.load(id, info => {
        if (typeof info.progress === 'number') this.callbacks.onDownload?.(Math.min(100, Math.max(0, Math.round(info.progress * 100))))
      })
      await this.checkActive()
      if (!avatar) throw new Error('Santa could not be loaded.')
      container.replaceChildren()
      this.view = new AvatarView(avatar, container)
      this.view.onFirstRendering = () => {
        this.callbacks.onRendered?.()
        this.callbacks.onAnimations?.(this.getCustomAnimationNames())
      }

      progress('Opening the Christmas counter…')
      const response = await fetch(`${serverUrl()}/api/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatarId: id }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error || `Could not start a session (HTTP ${response.status})`)
      }
      const session = await response.json() as Session
      this.sessionId = session.sessionId
      this.agentUid = session.agentUid
      if (session.expiresAt) {
        this.expiryTimer = window.setTimeout(() => {
          this.expiryTimer = null
          if (this.callbacks.onExpired) this.callbacks.onExpired()
          else void this.stop().catch(() => console.warn('[rtc] Session cleanup needs a retry.'))
        }, Math.max(0, session.expiresAt - Date.now()))
      }
      await this.checkActive()
      // Captions are optional; a Signaling timeout must not delay microphone access.
      void this.connectCaptions(session).catch(() => { console.warn('[rtc] Live captions could not connect.'); void this.reportCheck('captions-failed') })
      const provider = new AgoraProvider()
      const player = new AvatarPlayer(provider, this.view, { logLevel: 'error' })
      this.player = player
      this.provider = provider
      player.on('conversation-state-changed', state => this.callbacks.onSpeaking?.(String(state)))
      player.on('stalled', () => {
        if (!this.cancelled) void player.reconnect().catch(() => console.warn('[rtc] Reconnection failed.'))
      })
      progress('Joining Santa…')
      const connection: RTCConnectionConfig = {
        appId: session.appId, channel: session.channelName,
        token: session.token, uid: session.uid,
      }
      await player.connect(connection)
      void this.reportCheck('rtc-connected')
      await this.checkActive()
      progress('Connected.')
    } catch (error) {
      if (!this.cancelled) void this.reportCheck('check-failed')
      await this.stop()
      throw error
    }
  }

  /**
   * Wait until the agent is ready to be spoken to.
   *
   * ConvoAI starts the agent asynchronously after the session call returns, and audio
   * sent before it is in the channel is simply dropped — the symptom is a channel that
   * connects but never answers.
   *
   * Polled rather than subscribed because the client's `user-joined` event fires for
   * whoever arrives first, and the avatar's own publishing endpoint is in the channel
   * too — it generally beats the agent there. So the uid the server minted is what has
   * to be matched, and reading `remoteUsers` answers that directly.
   *
   * ConvoAI has no "ready" signal beyond joining; joined is the strongest available,
   * and in practice the engine is serving by then.
   */
  async waitForAgent(timeoutMs = 20000): Promise<boolean> {
    const client = this.provider?.getNativeClient() as
      | { remoteUsers?: Array<{ uid: string | number }> }
      | undefined
    if (!client || !this.agentUid) return false

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (client.remoteUsers?.some(u => Number(u.uid) === this.agentUid)) { void this.reportCheck('agent-ready'); return true }
      await new Promise(r => setTimeout(r, 300))
    }
    void this.reportCheck('agent-timeout')
    return false
  }

  /**
   * Capture the microphone and publish it.
   *
   * Unlike the native clients, the web publishAudio wants the host to supply the
   * track — permission and device selection belong to the page in a browser, so the
   * SDK does not reach past it to call getUserMedia.
   */
  async publishMic(): Promise<void> {
    // Idempotent, and quiet when there is nothing to publish to. Callers should not
    // have to track whether the microphone is already open or whether the channel is
    // still connected — getting either wrong used to surface as an SDK error at the
    // user ("Not connected. Please call connect() first.") for an action that was
    // simply unnecessary.
    if (!this.player?.isConnected || this.micStream) return
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (this.cancelled || !this.player?.isConnected) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    this.micStream = stream
    const track = stream.getAudioTracks()[0]
    if (!track) throw new Error('No audio track')
    try {
      await this.player.publishAudio(track)
      void this.reportCheck('microphone-published')
    } catch (error) {
      stream.getTracks().forEach(track => track.stop())
      this.micStream = null
      throw error
    }
  }

  async unpublishMic(): Promise<void> {
    // Same as publishMic: closing a microphone that is not open, or one whose channel
    // has already gone, is a no-op rather than an error.
    if (!this.micStream) return
    try {
      if (this.player?.isConnected) await this.player.unpublishAudio()
    } finally {
      this.micStream?.getTracks().forEach(t => t.stop())
      this.micStream = null
    }
  }

  /**
   * Stop the session explicitly rather than leaving it to ConvoAI's idle timeout —
   * that waits a minute, and the minute is billed.
   */
  async stop(): Promise<void> {
    this.cancelled = true
    if (this.expiryTimer !== null) window.clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.micStream?.getTracks().forEach(t => t.stop())
    this.micStream = null
    const captions = this.rtm
    this.rtm = null
    this.captionsConnected = false
    if (captions) await captions.logout().catch(() => undefined)
    try {
      await this.player?.disconnect()
    } catch (err) {
      console.warn('[rtc] disconnect failed', err)
    }
    this.player = null
    this.provider = null
    // Disposed rather than dropped: the view owns a canvas and a render loop, and
    // letting it go without this leaves both running behind the next one.
    try {
      this.view?.dispose()
    } catch (err) {
      console.warn('[rtc] view dispose failed', err)
    }
    this.view = null
    if (this.sessionId) {
      await stopSession(this.sessionId)
      void this.reportCheck('check-stopped', { stopConfirmed: true })
      this.sessionId = ''
    }
    this.started = false
  }
}

export async function stopSession(sessionId: string): Promise<void> {
  if (!sessionId) return
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${serverUrl()}/api/session/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        keepalive: true,
      })
      if (response.ok) return
    } catch { /* One bounded retry, then the server's session cap remains active. */ }
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Your microphone is off, but server cleanup could not be confirmed. Please retry End conversation.')
}

/**
 * The stop sent as the page closes.
 *
 * sendBeacon rather than fetch: the page is unloading and the browser cuts ordinary
 * requests off, which would leave the agent up and billing. text/plain rather than
 * JSON because JSON triggers a preflight, and unload has no time to complete one.
 */
export function stopSessionOnUnload(sessionId: string): void {
  if (!sessionId) return
  const payload = JSON.stringify({ sessionId })
  const sent =
    typeof navigator.sendBeacon === 'function' &&
    navigator.sendBeacon(
      `${serverUrl()}/api/session/stop`,
      new Blob([payload], { type: 'text/plain' }),
    )
  if (!sent) void stopSession(sessionId)
}
