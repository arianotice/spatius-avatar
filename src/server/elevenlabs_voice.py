"""ElevenLabs Agent audio and transcripts bridged into Spectrum over LiveKit."""
from __future__ import annotations
import asyncio, base64, contextlib, json, os, time
from datetime import datetime, timezone
import aiohttp
from livekit import rtc
from spatius import LiveKitTransportConfig, new_spectrum_session
from websockets.asyncio.client import connect

def env(name,default=''):return os.getenv(name,default).strip()

async def run_voice(handle,stop,emit,token):
    room=rtc.Room();closed=asyncio.Event();configured=asyncio.Event();tasks=set();ws=None
    inputs=asyncio.Queue(maxsize=100)
    motion=new_spectrum_session(api_key=env('SPATIUS_API_KEY'),app_id=env('SPATIUS_APP_ID'),
      avatar_id=env('SPATIUS_AVATAR_ID'),sample_rate=16000,
      expire_at=datetime.fromtimestamp(handle['expires'],timezone.utc),
      transport=LiveKitTransportConfig(url=env('LIVEKIT_URL'),token=token(handle['room'],'santa-avatar')))
    def spawn(coro):
        task=asyncio.create_task(coro);tasks.add(task)
        def done(value):
            tasks.discard(value)
            if not value.cancelled() and value.exception():
                import logging
                logging.getLogger(__name__).error('Voice bridge task failed',exc_info=value.exception())
                emit({'type':'error','message':'The live audio connection was interrupted.'});closed.set()
        task.add_done_callback(done);return task
    async def publish(value):
        await room.local_participant.publish_data(json.dumps(value).encode(),reliable=True,topic='santa-events')
    async def forward(track):
        stream=rtc.AudioStream(track,sample_rate=16000,num_channels=1)
        try:
            async for event in stream:
                if stop.is_set():break
                if configured.is_set():
                    inputs.put_nowait({'user_audio_chunk':base64.b64encode(bytes(event.frame.data)).decode()})
        finally:
            await stream.aclose()
    @room.on('track_subscribed')
    def subscribed(track,publication,participant):
        if participant.identity=='visitor' and track.kind==rtc.TrackKind.KIND_AUDIO:spawn(forward(track))
    @room.on('data_received')
    def data(packet):
        if packet.topic!='santa-input' or not packet.participant or packet.participant.identity!='visitor':return
        try:
            message=json.loads(packet.data)
            if message.get('type')=='text' and isinstance(message.get('text'),str):
                text=message['text'].strip()[:400]
                if text:inputs.put_nowait({'type':'user_message','text':text})
        except (ValueError,asyncio.QueueFull):pass
    @room.on('disconnected')
    def disconnected(*args):closed.set()
    @room.on('participant_disconnected')
    def left(participant):
        if participant.identity=='visitor':closed.set()
    async def monitor():
        while not stop.is_set() and time.time()<handle['expires'] and not closed.is_set():await asyncio.sleep(.2)
        closed.set()
    try:
        await room.connect(env('LIVEKIT_URL'),token(handle['room'],'santa-agent',False))
        await motion.init();detail=await motion.get_avatar_detail();await motion.start()
        async with aiohttp.ClientSession(trust_env=True) as http:
            async with http.get('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url',
              params={'agent_id':env('ELEVENLABS_AGENT_ID')},headers={'xi-api-key':env('ELEVENLABS_API_KEY')},
              timeout=aiohttp.ClientTimeout(total=15)) as response:
                if response.status!=200:raise RuntimeError('ElevenLabs agent authentication failed')
                signed=(await response.json())['signed_url']
        if not signed.startswith('wss://api.elevenlabs.io/v1/convai/conversation?'):
            raise RuntimeError('Unexpected ElevenLabs WebSocket destination')
        ws=await connect(signed,open_timeout=20,max_size=8*1024*1024)
        await ws.send(json.dumps({'type':'conversation_initiation_client_data'}))
        metadata=json.loads(await asyncio.wait_for(ws.recv(),20))
        if metadata.get('type')!='conversation_initiation_metadata':raise RuntimeError('ElevenLabs agent did not initialize')
        formats=metadata['conversation_initiation_metadata_event']
        if formats['user_input_audio_format']!='pcm_16000':raise RuntimeError('Agent input must be PCM 16 kHz')
        output_format=formats['agent_output_audio_format']
        if not output_format.startswith('pcm_'):raise RuntimeError('Agent output must be raw PCM')
        rate=int(output_format.split('_')[1])
        configured.set();emit({'type':'ready'});await publish({'type':'ready'})
        async def input_loop():
            while True:
                event=await inputs.get()
                await ws.send(json.dumps(event))
                if event.get('type')=='user_message':
                    await publish({'type':'transcript','role':'you','text':event['text'],'id':'text-'+str(time.time())})
        async def output_loop():
            reply=False;listening=False;pending=bytearray();resampler=None;emotion='happy'
            audio_seconds=0.;started=0.;playout_until=0.;had_turn=False
            async def finish_reply():
                nonlocal reply,playout_until
                if not reply:return
                if resampler:
                    for frame in resampler.flush():pending.extend(frame.data)
                await motion.send_audio(bytes(pending),end=True);pending.clear();reply=False
                playout_until=max(time.monotonic(),started+audio_seconds+1)
            async for raw in ws:
                event=json.loads(raw);kind=event.get('type')
                if kind=='ping':await ws.send(json.dumps({'type':'pong','event_id':event['ping_event']['event_id']}))
                elif kind=='vad_score' and event['vad_score_event']['vad_score']>.8 and not listening:
                    # ElevenLabs confirms sustained interruptions separately.
                    if not reply and time.monotonic()>playout_until:
                        await motion.user_speak_start();listening=True;had_turn=True
                        await publish({'type':'listening'})
                elif kind=='interruption':
                    if had_turn:
                        await motion.interrupt()
                    reply=False;pending.clear();playout_until=0.
                    await motion.user_speak_start();listening=True;had_turn=True
                    await publish({'type':'listening'})
                elif kind=='user_transcript':
                    value=event['user_transcription_event']
                    if listening:await motion.user_speak_end();listening=False
                    await publish({'type':'transcript','role':'you','text':value['user_transcript'],'id':'u-'+str(value.get('event_id',time.time()))})
                elif kind=='agent_response':
                    value=event['agent_response_event'];text=value['agent_response']
                    emotion='neutral' if 'packaging' in text.lower() or '包装' in text else 'happy'
                    await publish({'type':'transcript','role':'santa','text':text,'id':'a-'+str(value.get('event_id',time.time()))})
                elif kind=='audio':
                    if not reply:
                        if listening:await motion.user_speak_end();listening=False
                        if playout_until>time.monotonic():await asyncio.sleep(playout_until-time.monotonic())
                        selected=emotion if emotion in detail.available_emotions else detail.default_emotion
                        await motion.begin_reply(selected);reply=True;had_turn=True
                        resampler=rtc.AudioResampler(rate,16000,num_channels=1) if rate!=16000 else None
                        pending.clear();audio_seconds=0.;started=time.monotonic()
                    pcm=base64.b64decode(event['audio_event']['audio_base_64']);audio_seconds+=len(pcm)/(rate*2)
                    if resampler:
                        for frame in resampler.push(bytearray(pcm)):pending.extend(frame.data)
                    else:pending.extend(pcm)
                    while len(pending)>=3200:
                        chunk=bytes(pending[:3200]);del pending[:3200];await motion.send_audio(chunk)
                elif kind=='agent_response_complete':await finish_reply()
                elif kind=='client_error':raise RuntimeError('ElevenLabs returned a voice-session error')
        spawn(input_loop());spawn(output_loop());spawn(monitor());await closed.wait()
    finally:
        for task in list(tasks):task.cancel()
        await asyncio.gather(*list(tasks),return_exceptions=True)
        if ws:
            with contextlib.suppress(Exception):await ws.close()
        with contextlib.suppress(Exception):await asyncio.wait_for(motion.close(),5)
        with contextlib.suppress(Exception):await room.disconnect()
        from spectrum_server import room_operation
        with contextlib.suppress(Exception):await room_operation('delete',handle['room'])
