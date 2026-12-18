import { AvatarManager, AvatarSDK, AvatarView, DrivingServiceMode, LogLevel } from './utils/spectrumSdk'
const status = document.querySelector('#status')!
void (async () => {
  try {
    const config = await (await fetch('/api/config')).json()
    await AvatarSDK.initialize(config.spatiusAppId, { drivingServiceMode: DrivingServiceMode.rtc, logLevel: LogLevel.warning })
    const params = new URLSearchParams(location.search)
    const avatarId = params.get('avatarId') || config.avatarId
    const avatar = await AvatarManager.shared.load(avatarId)
    const view = new AvatarView(avatar, document.querySelector('#avatar')!, { filmDefinition: 'v5' } as never)
    view.onFirstRendering = () => {
      const film = view as unknown as { privateFilmDefinition(): string; privateFilmActive(): boolean }
      const probe = { avatarId, firstFrame: true, filmDefinition: film.privateFilmDefinition(), filmActive: film.privateFilmActive() }
      status.textContent = `Spectrum first frame rendered · ${avatarId} · ${probe.filmDefinition} / ${probe.filmActive}`
      ;(window as unknown as Record<string, unknown>).spectrumRenderCheck = probe
    }
    window.addEventListener('pagehide', () => view.dispose(), { once: true })
  } catch (error) { status.textContent = String(error) }
})()
