"""LiveKit Inference gateway. Protocol follows the official Agents 1.9.2 SDK.

Uses the existing lightweight HTTP/WebSocket stack so the Spectrum worker keeps
its pinned RTC runtime. Project credentials never leave the server.
"""
from __future__ import annotations

import base64
import json
import os
from datetime import timedelta
from urllib.parse import urlencode

import aiohttp
from livekit import api

GATEWAY = 'https://agent-gateway.livekit.cloud/v1'
TTS_MODEL = 'cartesia/sonic-3.6'
VOICE = '228fca29-3a0a-435c-8728-5cb483251068'  # Kiefer, US male
STT_MODEL = 'deepgram/flux-general-multi'
LLM_MODEL = 'openai/gpt-4.1-mini'


def authorization():
    token = (api.AccessToken(os.environ['LIVEKIT_INFERENCE_API_KEY'],
                            os.environ['LIVEKIT_INFERENCE_API_SECRET'])
             .with_identity('christmas-returns')
             .with_inference_grants(api.access_token.InferenceGrants(perform=True))
             .with_ttl(timedelta(seconds=240)).to_jwt())
    return {'Authorization': 'Bearer ' + token,
            'User-Agent': 'spatius-christmas-returns/2'}


def service_error(status):
    if status == 429:
        return RuntimeError('The free voice allowance is currently unavailable. Please try again later.')
    return RuntimeError('The live voice provider could not connect. Please retry.')


async def reply(http, messages):
    async with http.post(GATEWAY + '/chat/completions', headers=authorization(),
                         json={'model': LLM_MODEL, 'messages': messages,
                               'max_tokens': 180, 'temperature': 0.7},
                         timeout=aiohttp.ClientTimeout(total=25)) as response:
        if response.status != 200:
            raise service_error(response.status)
        result = await response.json()
        return result['choices'][0]['message']['content'].strip()


async def stream_reply(http, messages):
    """Yield assistant text deltas from a streaming chat completion.

    The gateway speaks the OpenAI-compatible SSE protocol, so the first sentence can
    reach synthesis before the model has finished the whole reply.
    """
    async with http.post(GATEWAY + '/chat/completions', headers=authorization(),
                         json={'model': LLM_MODEL, 'messages': messages,
                               'max_tokens': 180, 'temperature': 0.7, 'stream': True},
                         timeout=aiohttp.ClientTimeout(total=25)) as response:
        if response.status != 200:
            raise service_error(response.status)
        async for raw in response.content:
            line = raw.decode('utf-8', 'ignore').strip()
            if not line.startswith('data:'):
                continue
            payload = line[5:].strip()
            if payload == '[DONE]':
                return
            try:
                chunk = json.loads(payload)
            except ValueError:
                continue
            for choice in chunk.get('choices') or []:
                delta = (choice.get('delta') or {}).get('content')
                if delta:
                    yield delta


async def synthesize(http, text, language='en'):
    """Yield raw mono signed PCM16 at 16 kHz, suitable for Spectrum."""
    url = GATEWAY.replace('https:', 'wss:') + '/tts?' + urlencode({'model': TTS_MODEL})
    extra = {'speed': 0.94, 'emotion': 'content'}
    async with http.ws_connect(url, headers=authorization(), heartbeat=15,
                               receive_timeout=20) as ws:
        await ws.send_json({'type': 'session.create', 'model': TTS_MODEL,
                            'voice': VOICE, 'sample_rate': '16000',
                            'encoding': 'pcm_s16le', 'language': language,
                            'extra': extra, 'fallback': {'models': []}})
        await ws.send_json({'type': 'input_transcript', 'transcript': text + ' ',
                            'generation_config': {'model': TTS_MODEL,
                                                  'voice': VOICE, 'language': language},
                            'extra': extra})
        await ws.send_json({'type': 'session.flush'})
        async for message in ws:
            if message.type != aiohttp.WSMsgType.TEXT:
                raise RuntimeError('Voice synthesis disconnected.')
            event = json.loads(message.data)
            if event.get('type') == 'output_audio':
                yield base64.b64decode(event['audio'], validate=True)
            elif event.get('type') == 'done':
                return
            elif event.get('type') == 'error':
                raise RuntimeError('Voice synthesis was refused.')
        raise RuntimeError('Voice synthesis ended before completion.')


async def transcribe(http):
    url = GATEWAY.replace('https:', 'wss:') + '/stt?' + urlencode({'model': STT_MODEL})
    ws = await http.ws_connect(url, headers=authorization(), heartbeat=15,
                                receive_timeout=185)
    await ws.send_json({'type': 'session.create', 'model': STT_MODEL,
                        'settings': {'sample_rate': '16000', 'encoding': 'pcm_s16le',
                                     'extra': {'language_hints': ['en', 'zh']}}})
    return ws
