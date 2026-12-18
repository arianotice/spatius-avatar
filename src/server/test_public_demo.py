import os
import unittest
from unittest.mock import patch
import server
from session_guard import SessionGuard
from test_demo import DUMMY_CONFIG
from agora import AgoraSession

class PublicDemoTests(unittest.TestCase):
    def test_signed_handle_stops_agent_after_cold_start(self):
        configuration = {**DUMMY_CONFIG, 'PUBLIC_DEMO':'1', 'VERCEL':'1', 'DEMO_SIGNING_KEY':'test-signing-key'}
        value = AgoraSession('cold-session', 'test-app', 'test-channel', 'temporary-token', 123, 'test-santa', 'test-spatius', 'auto', 600000)
        with patch.dict(os.environ, configuration), patch.object(server, '_guard', SessionGuard()), patch.object(server.agora, 'start_agent', return_value=value), patch.object(server.agora, 'stop_agent') as stop:
            client = server.app.test_client(); client.get('/api/config')
            response = client.post('/api/session', json={})
            self.assertEqual(response.status_code, 200)
            handle = response.get_json()['sessionId']
            self.assertNotEqual(handle, value.agent_id)
            server._sessions.clear(); server._session_owners.clear(); server._session_reservations.clear()
            response = client.post('/api/session/stop', json={'sessionId':handle})
            self.assertEqual(response.status_code, 200)
            stop.assert_called_once_with('cold-session')

    def test_signed_cookie_limits_starts_across_cold_workers(self):
        configuration = {**DUMMY_CONFIG, 'PUBLIC_DEMO':'1', 'VERCEL':'1', 'DEMO_SIGNING_KEY':'test-signing-key'}
        value = AgoraSession('test-session', 'test-app', 'test-channel', 'temporary-token', 123, 'test-santa', 'test-spatius', 'auto', 600000)
        with patch.dict(os.environ, configuration), patch.object(server.agora, 'start_agent', return_value=value) as start:
            client=server.app.test_client(); client.get('/api/config')
            for _ in range(3):
                with patch.object(server, '_guard', SessionGuard()):
                    self.assertEqual(client.post('/api/session',json={}).status_code,200)
            with patch.object(server, '_guard', SessionGuard()):
                self.assertEqual(client.post('/api/session',json={}).status_code,429)
            self.assertEqual(start.call_count,3)
        server._sessions.clear(); server._session_owners.clear(); server._session_reservations.clear()

    def test_public_session_requires_page_cookie(self):
        with patch.dict(os.environ, {**DUMMY_CONFIG, 'PUBLIC_DEMO': '1'}), patch.object(server.agora, 'start_agent') as start:
            response = server.app.test_client().post('/api/session', json={})
            self.assertEqual(response.status_code, 403)
            start.assert_not_called()

    def test_foreign_origin_cannot_spend_session_credit(self):
        with patch.dict(os.environ, {**DUMMY_CONFIG, 'PUBLIC_DEMO': '1'}), patch.object(server.agora, 'start_agent') as start:
            client = server.app.test_client()
            client.get('/api/config')
            response = client.post('/api/session', json={}, headers={'Origin': 'https://unrelated.example'})
            self.assertEqual(response.status_code, 403)
            start.assert_not_called()

    def test_another_visitor_cannot_stop_an_active_agent(self):
        server._session_owners['other-session'] = 'other-visitor'
        with patch.dict(os.environ, {'PUBLIC_DEMO': '1'}), patch.object(server.agora, 'stop_agent') as stop:
            client = server.app.test_client(); client.get('/api/config')
            response = client.post('/api/session/stop', json={'sessionId': 'other-session'})
            self.assertEqual(response.status_code, 403)
            stop.assert_not_called()
        server._session_owners.pop('other-session', None)

    def test_limit_counts_pending_starts_and_releases_capacity(self):
        guard = SessionGuard(max_active=2)
        first, _ = guard.reserve('a', '1'); second, _ = guard.reserve('b', '2')
        denied, error = guard.reserve('c', '3')
        self.assertIsNone(denied); self.assertIsNotNone(error)
        guard.release(first)
        admitted, error = guard.reserve('c', '3')
        self.assertIsNotNone(admitted); self.assertIsNone(error)

if __name__ == '__main__':
    unittest.main()
