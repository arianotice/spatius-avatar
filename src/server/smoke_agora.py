"""Explicit one-shot Agora connection check; no microphone, no substitute avatar."""
from pathlib import Path
from dotenv import load_dotenv
import requests
import agora

load_dotenv(Path(__file__).with_name('.env'), override=True)
ids = agora._mint_identities()
agent_id = ''
try:
    response = requests.post(
        f'{agora._base_url()}/api/conversational-ai-agent/v2/projects/{agora._require("AGORA_APP_ID")}/join',
        headers={'Authorization': agora._auth_header(), 'Content-Type': 'application/json'},
        json={
            'name': ids['channel'], 'pipeline_id': agora._require('AGORA_PIPELINE_ID'),
            'properties': {
                'channel': ids['channel'], 'token': ids['agent_token'],
                'agent_rtc_uid': str(ids['agent_uid']), 'remote_rtc_uids': [str(ids['user_uid'])],
                'idle_timeout': 10,
                'llm': {'system_messages': [{'role': 'system', 'content': agora._prompt('en')}]},
            },
        }, timeout=20,
    )
    if not response.ok:
        raise RuntimeError(agora._safe_upstream_message(agora._json_or_none(response), response.status_code))
    agent_id = response.json().get('agent_id', '')
    if not agent_id:
        raise RuntimeError('No agent ID returned')
    print('PASS: published English Santa pipeline accepted a real Agora session.')
finally:
    if agent_id:
        agora.stop_agent(agent_id)
        print('PASS: test session explicitly stopped. No microphone was opened.')
