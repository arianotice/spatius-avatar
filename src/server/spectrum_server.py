"""Spectrum + LiveKit voice counter. One worker per room, started on first attach.

The browser/voice/Spectrum media use LiveKit. The SSE response only mirrors lifecycle
events: the worker outlives any single stream, so a dropped response no longer ends the
conversation, and the browser reads terminal events from the RTC data channel. Deleting
the room still stops a call on another instance.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import queue
import secrets
import threading
import time
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, request, send_from_directory, session
from itsdangerous import URLSafeTimedSerializer, BadSignature
from session_guard import SessionGuard

load_dotenv(Path(__file__).with_name('.env.spectrum'))
load_dotenv(Path(__file__).with_name('.env'))
log = logging.getLogger(__name__)
app = Flask(__name__)
app.secret_key = os.getenv('DEMO_SIGNING_KEY') or secrets.token_hex(32)
app.config.update(SESSION_COOKIE_NAME='santa_spectrum', SESSION_COOKIE_HTTPONLY=True,
                  SESSION_COOKIE_SAMESITE='Lax', SESSION_COOKIE_SECURE=os.getenv('PUBLIC_DEMO')=='1',
                  MAX_CONTENT_LENGTH=16384)
DIST = Path(__file__).resolve().parents[1]/'public'
REQUIRED = ['SPATIUS_APP_ID','SPATIUS_API_KEY','SPATIUS_AVATAR_ID',
            'LIVEKIT_URL','LIVEKIT_API_KEY','LIVEKIT_API_SECRET',
            'LIVEKIT_INFERENCE_API_KEY','LIVEKIT_INFERENCE_API_SECRET']
guard = SessionGuard()
DURATION = 175
workers = {}
workers_lock = threading.Lock()


class Worker:
    """One voice worker per room, owned by the instance that started it.

    The worker outlives any single SSE response: the browser reads lifecycle events
    from the RTC data channel, so a dropped stream must not end the conversation.
    """

    def __init__(self, handle):
        self.handle = handle
        self.stop = threading.Event()
        self.subscribers = set()
        self.lock = threading.Lock()

    def emit(self, value):
        with self.lock:
            targets = list(self.subscribers)
        for events in targets:
            try:
                events.put_nowait(value)
            except queue.Full:
                pass

    def subscribe(self):
        events = queue.Queue(maxsize=32)
        with self.lock:
            self.subscribers.add(events)
        return events

    def unsubscribe(self, events):
        with self.lock:
            self.subscribers.discard(events)


def room_has_agent(name):
    """True when another instance already runs the agent for this room."""
    from livekit import api

    async def check():
        client = api.LiveKitAPI(env('LIVEKIT_URL'), env('LIVEKIT_API_KEY'), env('LIVEKIT_API_SECRET'))
        try:
            listed = await client.room.list_participants(api.ListParticipantsRequest(room=name))
            return any(participant.identity == 'santa-agent' for participant in listed.participants)
        finally:
            await client.aclose()

    try:
        return asyncio.run(check())
    except Exception:
        log.exception('Could not inspect the room participants')
        return False


def local_worker(room):
    with workers_lock:
        worker = workers.get(room)
    return worker if worker and not worker.stop.is_set() else None


def start_worker(handle):
    """Start the voice worker for this room, or return the one already running here."""
    room = handle['room']
    with workers_lock:
        worker = workers.get(room)
        if worker and not worker.stop.is_set():
            return worker
        worker = Worker(handle)
        workers[room] = worker

    def target():
        from livekit_voice import run_voice

        async def bounded():
            async with asyncio.timeout(max(0, handle['expires'] - time.time())):
                await run_voice(handle, worker.stop, worker.emit, rtc_token)

        try:
            asyncio.run(bounded())
        except TimeoutError:
            pass
        except Exception:
            log.exception('Spectrum voice session failed')
            worker.emit({'type': 'error', 'message': 'The voice service could not connect. Please end and retry.'})
        finally:
            guard.release(handle['reservation'])
            worker.emit({'type': 'ended'})
            with workers_lock:
                if workers.get(room) is worker:
                    del workers[room]

    threading.Thread(target=target, daemon=True).start()
    return worker

def env(name, default=''):
    return os.getenv(name, default).strip()

def missing_keys():
    names=REQUIRED+(['DEMO_SIGNING_KEY'] if env('VERCEL')=='1' else [])
    return [name for name in names if not env(name)]

def voice_enabled():
    return env('VOICE_ENABLED','1')=='1'

def signer():
    return URLSafeTimedSerializer(app.secret_key, salt='santa-spectrum-v2')

def same_origin():
    origin=request.headers.get('Origin')
    return not origin or urlsplit(origin).netloc==request.host

def owned_handle(body):
    if not same_origin() or not session.get('visitor'):
        raise ValueError('Open the demo page before starting.')
    try:
        handle=signer().loads(str(body.get('sessionId','')), max_age=600)
    except BadSignature:
        raise ValueError('Invalid or expired conversation.') from None
    if handle.get('visitor')!=session['visitor']:
        raise ValueError('This conversation belongs to another visitor.')
    return handle

def rtc_token(room, identity, publisher=True, ttl=200):
    from livekit import api
    return (api.AccessToken(env('LIVEKIT_API_KEY'),env('LIVEKIT_API_SECRET'))
            .with_identity(identity).with_ttl(timedelta(seconds=ttl))
            .with_grants(api.VideoGrants(room_join=True,room=room,can_publish=publisher,
                                        can_subscribe=True,can_publish_data=True)).to_jwt())

async def room_operation(action, name):
    from livekit import api
    client=api.LiveKitAPI(env('LIVEKIT_URL'),env('LIVEKIT_API_KEY'),env('LIVEKIT_API_SECRET'))
    try:
        if action=='create':
            await client.room.create_room(api.CreateRoomRequest(name=name,empty_timeout=20,max_participants=3,
               departure_timeout=10, metadata=json.dumps({'expiresAt':int(time.time()+DURATION)})))
        else:
            try:
                await client.room.delete_room(api.DeleteRoomRequest(room=name))
            except api.TwirpError as exc:
                if str(exc.code)!='not_found': raise
    finally:
        await client.aclose()

@app.after_request
def headers(response):
    response.headers['X-Content-Type-Options']='nosniff'
    response.headers['Referrer-Policy']='strict-origin-when-cross-origin'
    if request.path.startswith('/api/'):
        response.headers['Cache-Control']='no-store'
    return response

@app.get('/api/config')
def config():
    session.setdefault('visitor',secrets.token_urlsafe(18))
    return jsonify(ready=voice_enabled() and not missing_keys(),voicePaused=not voice_enabled(),missing=missing_keys(),avatarId=env('SPATIUS_AVATAR_ID'),
                   spatiusAppId=env('SPATIUS_APP_ID'),language='en',model='spectrum',rtc='livekit',
                   spatiusRegion=env('SPATIUS_REGION','cn-beijing'),
                   sdk='algorithm-v5b',voiceProvider='livekit-inference',voiceName='Kiefer',maxSessionSeconds=DURATION)

@app.post('/api/session')
def create():
    if not voice_enabled(): return jsonify(error='Live conversations are paused. The Spectrum preview and story experience are available.'),503
    if missing_keys(): return jsonify(error='The live counter is being configured.',missing=missing_keys()),503
    if not same_origin() or not session.get('visitor'): return jsonify(error='Open the demo page first.'),403
    body=request.get_json(silent=True) or {}
    if body.get('avatarId') and body['avatarId']!=env('SPATIUS_AVATAR_ID'):
        return jsonify(error='This counter uses the configured Santa avatar.'),400
    now=time.time(); recent=[x for x in session.get('starts',[]) if x>now-900]
    if len(recent)>=3: return jsonify(error='Please return in a few minutes for another conversation.'),429
    address=request.headers.get('X-Forwarded-For',request.remote_addr or '').split(',')[0]
    reservation,error=guard.reserve(session['visitor'],address)
    if error: return jsonify(error=error),429
    name='santa-spectrum-'+secrets.token_hex(10)
    try:
        asyncio.run(room_operation('create',name))
    except Exception:
        guard.release(reservation); log.exception('LiveKit room creation failed')
        return jsonify(error='Santa’s voice room could not be opened. Please try again.'),502
    session['starts']=recent+[now]
    handle=signer().dumps({'room':name,'visitor':session['visitor'],'reservation':reservation,'expires':now+DURATION})
    return jsonify(sessionId=handle,expiresAt=int((now+DURATION)*1000),avatarId=env('SPATIUS_AVATAR_ID'),
                   spatiusAppId=env('SPATIUS_APP_ID'),url=env('LIVEKIT_URL'),roomName=name,
                   token=rtc_token(name,'visitor'),agentIdentity='santa-agent')

@app.post('/api/session/run')
def run():
    try: handle=owned_handle(request.get_json(silent=True) or {})
    except ValueError as exc: return jsonify(error=str(exc)),403
    if handle['expires']<=time.time(): return jsonify(error='Conversation expired.'),410
    worker=local_worker(handle['room'])
    if worker is None:
        # A second agent in the same room would fight over the avatar, so never start one
        # when another instance is already serving this conversation.
        if room_has_agent(handle['room']): return jsonify(error='Santa is already in this room.',attached=True),409
        worker=start_worker(handle)
    events=worker.subscribe()
    def stream():
        try:
            yield ': opening\n\n'
            while not worker.stop.is_set():
                try: event=events.get(timeout=2)
                except queue.Empty:
                    yield ': keepalive\n\n'; continue
                yield 'data: '+json.dumps(event)+'\n\n'
                if event['type'] in {'ended','error'}: break
        finally:
            # Detach only. The worker keeps the call alive; the browser reads lifecycle
            # events from the RTC data channel and may re-attach this stream later.
            worker.unsubscribe(events)
    return Response(stream(),mimetype='text/event-stream',headers={'X-Accel-Buffering':'no'})

@app.post('/api/session/stop')
def stop():
    try: handle=owned_handle(request.get_json(silent=True,force=True) or {})
    except ValueError as exc: return jsonify(error=str(exc)),403
    with workers_lock: worker=workers.pop(handle['room'],None)
    if worker: worker.stop.set()
    try: asyncio.run(room_operation('delete',handle['room']))
    except Exception:
        log.exception('LiveKit room cleanup failed')
        return jsonify(error='Microphone is off. Please retry End conversation to confirm cleanup.'),502
    guard.release(handle['reservation'])
    return jsonify(ok=True)

@app.post('/api/session/check')
def check():
    try: owned_handle(request.get_json(silent=True) or {})
    except ValueError as exc: return jsonify(error=str(exc)),403
    return jsonify(ok=True)

@app.get('/health')
def health(): return jsonify(ok=True,ready=voice_enabled() and not missing_keys(),voicePaused=not voice_enabled(),model='spectrum',rtc='livekit')

@app.get('/')
def index(): return send_from_directory(DIST,'index.html')

@app.get('/<path:asset>')
def static_asset(asset): return send_from_directory(DIST,asset)

if __name__=='__main__': app.run(host='127.0.0.1',port=int(env('PORT','8791')),threaded=True)
