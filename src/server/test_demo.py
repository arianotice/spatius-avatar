import os
import unittest
from unittest.mock import Mock, patch

import agora
import server

DUMMY_CONFIG = {
    'SPATIUS_APP_ID': 'test-app', 'SPATIUS_API_KEY': 'test-key',
    'SPATIUS_AVATAR_ID': 'test-santa', 'AGORA_APP_ID': 'a' * 32,
    'AGORA_APP_CERTIFICATE': 'b' * 32, 'AGORA_PIPELINE_ID': 'test-pipeline',
}

class DemoTests(unittest.TestCase):
    def setUp(self):
        self.client = server.app.test_client()

    def test_missing_credentials_blocks_paid_session(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(agora, 'start_agent') as start:
            response = self.client.post('/api/session', json={})
            self.assertEqual(response.status_code, 503)
            start.assert_not_called()

    def test_config_has_no_long_lived_credentials(self):
        with patch.dict(os.environ, DUMMY_CONFIG, clear=True):
            data = self.client.get('/api/config').get_json()
            self.assertTrue(data['ready'])
            self.assertEqual(set(data), {'ready', 'missing', 'language', 'avatarId', 'spatiusAppId'})
            self.assertFalse(any('key' in key.lower() or 'certificate' in key.lower() for key in data))

    def test_no_sample_avatar_substitution(self):
        config = {key: value for key, value in DUMMY_CONFIG.items() if key != 'SPATIUS_AVATAR_ID'}
        with patch.dict(os.environ, config, clear=True):
            self.assertFalse(self.client.get('/api/config').get_json()['ready'])
            self.assertEqual(self.client.post('/api/session', json={}).status_code, 503)

    def test_unapproved_avatar_is_rejected(self):
        with patch.dict(os.environ, DUMMY_CONFIG, clear=True), patch.object(agora, 'start_agent') as start:
            response = self.client.post('/api/session', json={'avatarId': 'another-avatar'})
            self.assertEqual(response.status_code, 400)
            start.assert_not_called()

    def test_real_join_uses_santa_prompt_and_published_pipeline(self):
        response = Mock(ok=True)
        response.json.return_value = {'agent_id': 'test-session'}
        with patch.dict(os.environ, DUMMY_CONFIG, clear=True), patch.object(agora.requests, 'post', return_value=response) as post:
            session = agora.start_agent('test-santa', 'zh')
            self.assertEqual(session.agent_id, 'test-session')
            payload = post.call_args.kwargs['json']
            self.assertEqual(payload['pipeline_id'], 'test-pipeline')
            prompt = payload['properties']['llm']['system_messages'][0]['content']
            self.assertIn('包装拆了吗？', prompt)
            self.assertIn('没关系。这种flag我们全年包退。', prompt)
            self.assertEqual(payload['properties']['avatar']['params']['spatius_avatar_id'], 'test-santa')

    def test_stop_failure_is_not_reported_as_success(self):
        server._sessions.add('test-session')
        with patch.object(agora, 'stop_agent', side_effect=RuntimeError('upstream unavailable')):
            response = self.client.post('/api/session/stop', json={'sessionId': 'test-session'})
            self.assertEqual(response.status_code, 502)
            self.assertIn('test-session', server._sessions)
        server._sessions.discard('test-session')

    def test_stop_success_clears_tracked_session(self):
        server._sessions.add('test-session')
        with patch.object(agora, 'stop_agent') as stop:
            response = self.client.post('/api/session/stop', json={'sessionId': 'test-session'})
            self.assertEqual(response.status_code, 200)
            stop.assert_called_once_with('test-session')
            self.assertNotIn('test-session', server._sessions)

if __name__ == '__main__':
    unittest.main()
