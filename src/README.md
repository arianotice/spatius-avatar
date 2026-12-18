# Christmas Returns · Spectrum + LiveKit Inference

Updated December 12, 2026. Public entry: https://spatius-christmas-returns-demo.vercel.app/

The original silver-haired Santa uses Spectrum N3d5 and LiveKit Inference voice. ElevenLabs is no longer required. LiveKit stays on the free Build plan: model calls consume its shared inference allowance and stop when exhausted. No paid subscription was enabled.

## Runtime and experience

- Avatar: 64ca9915-818d-48d0-9f78-008431c7c3ab. Reconstruction b7012a2c-bcce-4a97-945a-ae99830c19cd succeeded.
- Recognition: deepgram/flux-general-multi, English/Chinese hints and provider turn detection.
- Dialogue: openai/gpt-4.1-mini through LiveKit Inference, with explicit language selection. A packaging confirmation produces the exact short closing line.
- Synthesis: cartesia/sonic-3.6, Kiefer US male voice 228fca29-3a0a-435c-8728-5cb483251068, speed 0.94, content emotion. Samples: /santa-voice-en.wav and /santa-voice-zh.wav.
- Real generated PCM16 at 16 kHz drives Spectrum motion. Spectrum is the sole remote audio publisher; TTS is not played twice.
- Calls last up to 175 seconds and accept up to 20 user turns. Visitors can speak or type, mute and explicitly end. Deleting the room stops the worker across Vercel instances.
- The story preview, browser-local return lists, PNG receipts and sharing remain available.
- Desktop Chrome/Edge with WebGPU is needed for the avatar. No dedicated approving nod animation has been added.

## Configuration and development

The Vercel entry is main.py → server/spectrum_server.py → server/livekit_voice.py. Gateway calls live in server/livekit_inference.py, following the official LiveKit Agents 1.9.2 HTTP/WebSocket protocol without adding that framework or changing the pinned RTC runtime. The Web SDK/WASM/workers are pinned under client/public/vendor/spectrum; see PROVENANCE.md.

Use Python 3.12 and server/requirements.txt. Install and build client, then run node scripts/copy-public.mjs from the app folder. Run python server/spectrum_server.py and open http://127.0.0.1:8791/. The start-demo.ps1 script also supports the bundled Python.

Copy server/.env.spectrum.example to the ignored server/.env.spectrum and configure:

- SPATIUS_APP_ID, SPATIUS_API_KEY, SPATIUS_AVATAR_ID.
- LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET for the existing Spectrum media rooms.
- LIVEKIT_INFERENCE_API_KEY and LIVEKIT_INFERENCE_API_SECRET for the dedicated Spatius Christmas Demo key in the owner's LiveKit Cloud project. These are separate from media-room credentials.
- Persistent DEMO_SIGNING_KEY, PUBLIC_DEMO=1 on Vercel and VOICE_ENABLED=1. Set voice to 0 to pause live calls.

All credentials stay on the server and are excluded from delivery archives. The existing Audrey agent was not changed. Legacy Agora and ElevenLabs files are retained but are not active entrypoints.

## Verification

Run python -m unittest discover -s server -p test_spectrum.py -q. These checks cover ownership, origins, expiry, missing credentials, pause gating, frequency limits and cross-instance cleanup. A real RTC probe injected English speech, received recognized input and spoken replies, switched to Chinese, observed a single Spectrum audio publisher and a motion track, and confirmed room deletion.

/voice-check.html sends fixed speech through the browser RTC path without requesting the microphone. /avatar-check.html checks native rendering. See DELIVERY.zh-CN.md for final browser acceptance and remaining limitations. Anonymous rate limits remain best effort across scaled instances; the demo does not implement a durable global quota service.
