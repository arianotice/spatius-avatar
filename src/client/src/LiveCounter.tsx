import { useEffect, useRef, useState } from 'react'
import { RtcSession, stopSessionOnUnload } from './utils/spectrumSession'
import type { Config } from './App'
export default function LiveCounter({ config, onStarted, onError, onReady, onTranscript }: { config: Config | null; onStarted: (value: boolean) => void; onError: (message: string) => void; onReady: (session: RtcSession | null) => void; onTranscript: (line: { role: 'santa' | 'you'; text: string; id: string }) => void }) {
  const stageRef = useRef<HTMLDivElement>(null); const sessionRef = useRef<RtcSession | null>(null)
  const [status, setStatus] = useState('A little less pressure starts here.'); const [connecting, setConnecting] = useState(false); const [rendered, setRendered] = useState(false); const [ready, setReady] = useState(false); const [mic, setMic] = useState(false); const [micBusy, setMicBusy] = useState(false); const [active, setActive] = useState(false)
  useEffect(() => {
    if (!config?.voicePaused || !config.avatarId || !stageRef.current) return
    const preview = new RtcSession({ onProgress: setStatus, onDownload: percent => setStatus(`Downloading Spectrum Santa ${percent}%`), onRendered: () => { setRendered(true); onStarted(true); setStatus('Meet your Spectrum Santa. Live conversations are currently paused.') } })
    sessionRef.current = preview
    void preview.preview(stageRef.current, config.avatarId).catch(error => { setStatus(error instanceof Error ? error.message : 'The 3D preview could not load.') })
    return () => { if (sessionRef.current === preview) sessionRef.current = null; void preview.stop() }
  }, [config?.voicePaused, config?.avatarId])
  useEffect(() => { const onPageHide = () => { const id = sessionRef.current?.id; if (id) stopSessionOnUnload(id) }; window.addEventListener('pagehide', onPageHide); return () => { window.removeEventListener('pagehide', onPageHide); const session = sessionRef.current; sessionRef.current = null; void session?.stop().catch(() => { if (session.id) stopSessionOnUnload(session.id) }) } }, [])
  async function end(reason?: string) {
    const session = sessionRef.current
    setConnecting(false); setRendered(false); setReady(false); setMic(false); onStarted(false); onReady(null)
    setStatus(reason || 'Closing your conversation…')
    try {
      await session?.stop()
      if (sessionRef.current === session) sessionRef.current = null
      setActive(false); setStatus(reason ? `${reason} Conversation ended. Microphone off.` : 'Conversation ended. Microphone off.')
    } catch (error) {
      setActive(true)
      const message = error instanceof Error ? error.message : 'Please retry End conversation.'
      setStatus(message); onError(message)
    }
  }
  async function start() {
    if (!config?.ready || sessionRef.current || !stageRef.current) return
    setConnecting(true); setStatus('Connecting to Christmas Returns…')
    const session = new RtcSession({ onProgress: setStatus, onDownload: percent => setStatus(`Downloading Santa ${percent}%`), onMessage: value => { if (!value || typeof value !== 'object') return; const line = value as Record<string, unknown>; if (line.type === 'transcript' && (line.role === 'santa' || line.role === 'you') && typeof line.text === 'string' && typeof line.id === 'string') onTranscript({ role: line.role, text: line.text, id: line.id }); else if ((line.type === 'warning' || line.type === 'notice') && typeof line.message === 'string') setStatus(line.message) }, onRendered: () => { if (sessionRef.current === session) { setRendered(true); onStarted(true) } }, onExpired: reason => { if (sessionRef.current === session) void end(reason) } }); sessionRef.current = session; setActive(true)
    try {
      await session.start(stageRef.current, config.avatarId)
      if (sessionRef.current !== session) return
      setStatus('Waiting for Santa…')
      const joined = await session.waitForAgent()
      if (sessionRef.current !== session) return
      if (!joined) throw new Error('Santa could not join. Please check the voice agent and try again.')
      setReady(true); onReady(session); setStatus('Allow your microphone to talk to Santa…')
      try {
        await session.publishMic()
        if (sessionRef.current !== session) return
        setMic(session.micActive)
        setStatus('Listening. Tell Santa what you want to return.')
      } catch {
        setStatus('Santa is connected. Turn on your microphone to speak.')
        onError('Please allow microphone access, then choose Turn on microphone.')
      }
    }
    catch (error) { if (sessionRef.current !== session) return; await end(); const message = error instanceof Error ? error.message : 'Could not connect. Please try again.'; setStatus(message); onError(message) }
    finally { if (sessionRef.current === session) setConnecting(false) }
  }
  async function toggleMic() { const session = sessionRef.current; if (!ready || !session || micBusy) return; setMicBusy(true); try { if (session.micActive) { await session.unpublishMic(); setMic(false); setStatus('Microphone muted.') } else { await session.publishMic(); if (sessionRef.current !== session) return; setMic(session.micActive); setStatus('Listening. Tell Santa what you want to return.') } } catch { onError('Could not open the microphone. Please check browser permissions.') } finally { setMicBusy(false) } }
  return <><div ref={stageRef} className={`live-stage ${rendered ? 'rendered' : ''}`} /><div className={`live-controls ${active || rendered ? 'started' : ''}`}><p role="status">{status}</p>{!active ? <button className="primary-button" disabled={!config?.ready} onClick={() => void start()}>{config?.voicePaused ? 'Live voice is paused' : 'Start a conversation'}</button> : <div><button className="primary-button" disabled={!ready || connecting || micBusy} onClick={() => void toggleMic()}>{mic ? 'Mute microphone' : 'Turn on microphone'}</button><button className="end-button" onClick={() => void end()}>End conversation</button></div>}</div></>
}
