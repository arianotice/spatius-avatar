import os
import unittest
from unittest.mock import patch

import server
from test_demo import DUMMY_CONFIG


class VoiceCheckTests(unittest.TestCase):
    def test_foreign_or_unsigned_report_is_rejected(self):
        with patch.dict(os.environ, {**DUMMY_CONFIG, 'PUBLIC_DEMO': '1'}):
            client = server.app.test_client()
            client.get('/api/config')
            response = client.post('/api/session/check', json={'sessionId': 'forged', 'phase': 'check-complete'})
            self.assertEqual(response.status_code, 403)

    def test_owned_report_logs_only_bounded_metrics(self):
        with patch.dict(os.environ, {**DUMMY_CONFIG, 'PUBLIC_DEMO': '1'}), patch.object(server.logger, 'info') as log:
            client = server.app.test_client()
            client.get('/api/config')
            with client.session_transaction() as cookie:
                visitor = cookie['visitor']
            handle = server._handles().dumps({'agent': 'test-agent', 'visitor': visitor})
            response = client.post('/api/session/check', json={'sessionId': handle, 'phase': 'check-complete', 'rtcConnected': True, 'remoteCount': 2, 'remoteAudioPeak': 99, 'text': 'private content', 'API_KEY': 'never-log-this'})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(log.call_args.args[2], {'rtcConnected': True, 'remoteCount': 2})
            self.assertNotIn('private content', str(log.call_args))
            self.assertNotIn('never-log-this', str(log.call_args))


if __name__ == '__main__':
    unittest.main()
