"""Agora demo server.

The avatar joins the call itself. Audio travels on an RTC track and the motion Spatius
generates rides along encoded in the video stream, so **nothing streams through this
server** — it only signs the credentials to join a channel and asks Agora to start the
agent in it.

That is the whole difference from Direct Mode:

    Direct    client ──audio──► Motion Server        (client holds the connection)
    Agora     client ◄────  Agora channel  ────► agent + avatar      (neither does)

The conversation is hosted by Agora's Conversational AI Engine: ASR / LLM / TTS and
the voice are configured on a published agent in its console, and there is no worker
to run here. For the same demo with the conversation running on your own machine see
`../../../livekit-demo`.

Configuration comes from a local ignored `.env` or the hosting environment. The
server refuses session creation while a required setting is missing. Public demo
mode uses signed anonymous visitor cookies, same-origin checks, session ownership,
start limits and short credentials. It remains a small public demo, not a durable
multi-instance quota service.
"""

from __future__ import annotations

import logging
import os
import socket
import sys
import threading
import secrets
import time
from urllib.parse import urlsplit
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory, session as visitor_session
from flask_cors import CORS
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired

import agora
from agora import DEFAULT_AVATAR_ID
from session_guard import SessionGuard

ENV_PATH = Path(__file__).resolve().parent / ".env"
load_dotenv(ENV_PATH)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
logger = logging.getLogger(__name__)

app = Flask(__name__)
app.secret_key = os.getenv('DEMO_SIGNING_KEY') or secrets.token_hex(32)
app.config.update(SESSION_COOKIE_NAME='santa_returns', SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE='Lax', SESSION_COOKIE_SECURE=os.getenv('PUBLIC_DEMO') == '1')
CORS(app, origins=["http://localhost:5190", "http://127.0.0.1:5190"])
DIST_PATH = Path(__file__).resolve().parents[1] / "client" / "dist"


def _env(key: str, default: str = "") -> str:
    return (os.getenv(key, default) or "").strip()

def _public_demo():
    return _env('PUBLIC_DEMO') == '1'

def _visitor():
    if 'visitor' not in visitor_session:
        visitor_session['visitor'] = secrets.token_urlsafe(18)
    return visitor_session['visitor']

def _origin_allowed():
    origin = request.headers.get('Origin')
    if not origin:
        return True
    return urlsplit(origin).netloc == request.host

_guard = SessionGuard()
_session_owners = {}
_session_reservations = {}

@app.after_request
def response_headers(response):
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'
    if request.path.startswith('/api/'):
        response.headers['Cache-Control'] = 'no-store'
    return response


# RTC_SERVER_PORT is this server's port. The old name SERVER_PORT still works so
# existing setups keep running.
HTTP_PORT = int(
    os.getenv("PORT") or os.getenv("RTC_SERVER_PORT") or os.getenv("SERVER_PORT") or "8790"
)

# Everything this demo needs before it can serve a session. All of it lives in
# .env — nothing is entered on a client, and nothing is written back from here.
REQUIRED_KEYS = [
    "SPATIUS_APP_ID",
    "SPATIUS_API_KEY",
    "AGORA_APP_ID",
    "AGORA_APP_CERTIFICATE",
    "AGORA_PIPELINE_ID",
    "SPATIUS_AVATAR_ID",
]

PLACEHOLDER_VALUES = {"your_spatius_api_key", "your_spatius_app_id", "replace_me"}

# Which language the conversation runs in. It fixes speech recognition and the persona
# at the moment the agent is started, so it cannot be switched on a running session —
# which is why it is a server setting rather than something a client sends.
CONVERSATION_LANGUAGE = (
    "zh" if _env("CONVERSATION_LANGUAGE", "en").lower().startswith("zh") else "en"
)

def missing_keys():
    required = REQUIRED_KEYS + (['DEMO_SIGNING_KEY'] if _env('VERCEL') == '1' else [])
    return [key for key in required if not _env(key) or _is_placeholder(_env(key))]

def _handles():
    return URLSafeTimedSerializer(app.secret_key, salt='santa-conversation-v1')


def _is_placeholder(value: str) -> bool:
    return value.strip().lower() in PLACEHOLDER_VALUES


def _validate_env_or_exit() -> None:
    """Fail at startup rather than at the first session, so a missing key is one
    message on the terminal that knows rather than a failed /api/session at a client."""
    missing = [k for k in REQUIRED_KEYS if not _env(k) or _is_placeholder(_env(k))]
    if not missing:
        return
    print("\n  Cannot start: these are missing from servers/python/.env\n", file=sys.stderr)
    for key in missing:
        print(f"    {key}", file=sys.stderr)
    print(
        "\n  Copy .env.example to .env and fill them in — every setting this demo has\n"
        "  lives there, including the conversation language.\n",
        file=sys.stderr,
    )
    raise SystemExit(1)


# ---------------------------------------------------------------- Config


@app.get("/api/config")
def read_config():
    """What a client needs to boot, and nothing else.

    No credential is echoed back: the API key, the Agora certificate and the pipeline
    id never leave this machine. The clients only need to know which avatar to load
    by default and which language the conversation will run in.
    """
    _visitor()
    return jsonify(
        {
            "avatarId": _env("SPATIUS_AVATAR_ID"),
            "spatiusAppId": _env("SPATIUS_APP_ID"),
            "language": CONVERSATION_LANGUAGE,
            "ready": not missing_keys(),
            "missing": missing_keys(),
        }
    )


# ---------------------------------------------------------------- Sessions

# Open sessions, by ConvoAI agent id. The agent id doubles as the sessionId: later
# actions look the agent up by it, so there is no second mapping to keep.
_sessions: set[str] = set()
_sessions_lock = threading.Lock()


@app.post("/api/session")
def create_session():
    """Everything the client needs to join: a channel, a token, and the agent on its way.

    Accepts `{ avatarId }` — the character the user picked, and the only genuinely
    per-session thing a client knows. The language, the credentials and everything else
    come from this server's .env, which was validated at startup.

    ⚠️ Billing starts here — the client must call /api/session/stop when it leaves.
    """
    body = request.get_json(silent=True) or {}
    if missing_keys():
        return jsonify({"error": "Realtime credentials are not configured", "missing": missing_keys()}), 503
    avatar_id = str(body.get("avatarId") or "").strip()
    if avatar_id and avatar_id != _env("SPATIUS_AVATAR_ID"):
        return jsonify({"error": "This demo uses the configured Santa avatar only"}), 400
    language = CONVERSATION_LANGUAGE

    reservation = None
    visitor = visitor_session.get('visitor')
    if _public_demo():
        if not _origin_allowed() or not visitor:
            return jsonify({'error': 'Open the demo page before starting a conversation.'}), 403
        now = time.time()
        recent = [stamp for stamp in visitor_session.get('starts', []) if stamp > now - 900]
        if len(recent) >= 3:
            return jsonify({'error': 'Please come back in a few minutes for another return.'}), 429
        address = request.headers.get('X-Forwarded-For', request.remote_addr or '').split(',')[0].strip()
        reservation, error = _guard.reserve(visitor, address)
        if error:
            return jsonify({'error': error}), 429
        visitor_session['starts'] = recent + [now]

    try:
        session = agora.start_agent(avatar_id, language)
    except Exception as exc:  # noqa: BLE001 — everything becomes a JSON error
        if reservation:
            _guard.release(reservation)
        logger.error("[session] create failed: %s", exc)
        return jsonify({"error": str(exc)}), 500

    with _sessions_lock:
        _sessions.add(session.agent_id)
        _session_owners[session.agent_id] = visitor
        _session_reservations[session.agent_id] = reservation
    def expire_session():
        with _sessions_lock:
            if session.agent_id not in _sessions:
                return
        try:
            agora.stop_agent(session.agent_id)
        except Exception:
            logger.warning("Automatic session cleanup failed")
        finally:
            with _sessions_lock:
                _sessions.discard(session.agent_id)
                _session_owners.pop(session.agent_id, None)
                token = _session_reservations.pop(session.agent_id, None)
            if token:
                _guard.release(token)
    # Vercel invocations may move to another worker or freeze after the response.
    # The signed handle lets any worker stop the upstream agent. Browser expiry,
    # 180-second RTC credentials and the upstream idle timeout bound its lifetime.
    if _env('VERCEL') != '1':
        expiry = threading.Timer(180, expire_session)
        expiry.daemon = True
        expiry.start()

    logger.info("[session] created %s (%s)", session.channel_name, language)
    return jsonify(
        {
            "sessionId": _handles().dumps({'agent': session.agent_id, 'visitor': visitor}) if _public_demo() else session.agent_id,
            "expiresAt": int((time.time() + 175) * 1000),
            "appId": session.app_id,
            "channelName": session.channel_name,
            "token": session.token,
            "uid": session.uid,
            # ConvoAI starts the agent asynchronously after /join returns, so the client
            # watches for this uid to appear before letting anyone speak.
            "agentUid": session.agent_uid,
            "spatiusAppId": session.spatius_app_id,
            "spatiusRegion": session.spatius_region,
            "avatarId": session.avatar_id,
        }
    )


@app.post('/api/session/check')
def record_voice_check():
    """Log bounded transport metrics; never transcripts, audio or credentials."""
    body = request.get_json(silent=True) or {}
    session_id = str(body.get('sessionId') or '')
    if not session_id:
        return jsonify({'error': 'sessionId is required'}), 400
    if _public_demo():
        if not _origin_allowed():
            return jsonify({'error': 'Cross-origin requests are not allowed.'}), 403
        try:
            handle = _handles().loads(session_id, max_age=600)
        except (BadSignature, SignatureExpired):
            return jsonify({'error': 'Invalid conversation handle.'}), 403
        if not visitor_session.get('visitor') or handle.get('visitor') != visitor_session.get('visitor'):
            return jsonify({'error': 'This conversation belongs to another visitor.'}), 403
    phase = body.get('phase')
    if phase not in {'rtc-connected', 'captions-connected', 'captions-failed', 'agent-ready', 'agent-timeout', 'microphone-published', 'check-started', 'check-complete', 'check-failed', 'check-stopped'}:
        return jsonify({'error': 'Invalid check phase.'}), 400
    names = ('rtcConnected', 'agentPresent', 'avatarPresent', 'micPublished', 'captionsConnected', 'asrRecognized', 'agentResponded', 'packagingAsked', 'closingSpoken', 'remoteAudio', 'speakingFrames', 'stopConfirmed')
    metrics = {name: body[name] for name in names if isinstance(body.get(name), bool)}
    for name, maximum in [('remoteAudioPeak', 1), ('remoteCount', 10)]:
        value = body.get(name)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= maximum:
            metrics[name] = value
    logger.info('[voice-check] %s %s', phase, metrics)
    return jsonify({'ok': True})


@app.post("/api/session/stop")
def stop_session():
    """End a session. Called on the way out, including as the page unloads.

    Not left to ConvoAI's idle timeout: that waits a minute, and the minute is billed.
    """
    # force=True because this also arrives as a sendBeacon on page unload, which
    # sends text/plain: JSON would trigger a preflight, and unload has no time to
    # complete one. Without this the body is ignored and the agent bills on.
    body = request.get_json(silent=True, force=True) or {}
    session_id = str(body.get("sessionId") or "").strip()
    if not session_id:
        return jsonify({"error": "sessionId is required"}), 400

    if _public_demo():
        if not _origin_allowed():
            return jsonify({'error': 'Cross-origin requests are not allowed.'}), 403
        try:
            handle = _handles().loads(session_id, max_age=3600)
        except (BadSignature, SignatureExpired):
            return jsonify({'error': 'Invalid conversation handle.'}), 403
        if handle.get('visitor') != visitor_session.get('visitor'):
            return jsonify({'error': 'This conversation belongs to another visitor.'}), 403
        session_id = handle.get('agent', '')
        if not session_id:
            return jsonify({'error': 'Invalid conversation handle.'}), 403

    # An unknown id predates a restart. It is still the agent id, so it can still be
    # stopped; one that has already exited is not a failure.
    try:
        agora.stop_agent(session_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[session] stop failed; automatic cleanup remains scheduled")
        return jsonify({"error": "Session stop could not be confirmed. Please retry."}), 502
    with _sessions_lock:
        _sessions.discard(session_id)
        _session_owners.pop(session_id, None)
        token = _session_reservations.pop(session_id, None)
    if token:
        _guard.release(token)
    return jsonify({"ok": True})


@app.get("/health")
def health():
    """Alive, and where a phone can reach this machine.

    Nothing polls this — the mobile READMEs point at `lanUrl` for the address to put
    in `Config.swift` / `local.properties`.
    """
    return jsonify({"ok": True, "ready": not missing_keys()})

@app.get("/")
def index():
    return send_from_directory(DIST_PATH, "index.html")

@app.get("/<path:asset>")
def static_asset(asset):
    return send_from_directory(DIST_PATH, asset)


# ---------------------------------------------------------------- Plumbing


def _lan_ip() -> str:
    """This machine's address on the LAN, for reaching the demo from a phone.

    The usual trick — open a UDP socket towards a public address and read back the
    local one — finds whichever interface holds the default route. With a VPN running
    that is the tunnel, and it answers with something like 172.19.0.1: a real address,
    on a network the phone is not on. So private ranges are collected from every
    interface first, and the probe is only the fallback.
    """
    candidates: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            candidates.append(info[4][0])
    except OSError:
        pass

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("8.8.8.8", 80))
            candidates.append(probe.getsockname()[0])
    except OSError:
        pass

    # Home and office networks in the order they are actually met. 192.168/16 first
    # because a VPN or container bridge is far more likely to be sitting on 172.16/12
    # than a router is.
    for prefix in ("192.168.", "10.", "172."):
        for address in candidates:
            if address.startswith(prefix):
                return address
    return next((a for a in candidates if not a.startswith("127.")), "127.0.0.1")


if __name__ == "__main__":
    if missing_keys():
        logger.info("Starting in preview mode. Missing config names: %s", ", ".join(missing_keys()))

    lan = _lan_ip()
    print("\n  Agora demo server")
    bind_host = os.getenv("BIND_HOST", "127.0.0.1")
    print(f"  HTTP  http://{bind_host}:{HTTP_PORT}")
    print(f"  Conversation language: {CONVERSATION_LANGUAGE}\n")

    app.run(host=bind_host, port=HTTP_PORT, debug=False)
