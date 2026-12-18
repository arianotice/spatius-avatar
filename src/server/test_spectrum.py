import json, os, unittest
from unittest.mock import AsyncMock, patch
import spectrum_server as server

class SpectrumBoundaries(unittest.TestCase):
    def setUp(self):
        self.env=patch.dict(os.environ,{name:'configured' for name in server.REQUIRED}|{'DEMO_SIGNING_KEY':'test-signing-key','PUBLIC_DEMO':'0','VOICE_ENABLED':'1'})
        self.env.start();self.client=server.app.test_client();server.app.config['TESTING']=True
        server.guard=server.SessionGuard()
    def tearDown(self):self.env.stop()
    def open(self):return self.client.get('/api/config').get_json()
    def handle(self):
        self.open()
        with self.client.session_transaction() as s:visitor=s['visitor']
        return server.signer().dumps({'visitor':visitor,'room':'santa-test','reservation':'test','expires':10**10})
    def test_public_config_contains_no_server_secrets(self):
        result=self.open()
        self.assertEqual(result['model'],'spectrum');self.assertEqual(result['rtc'],'livekit')
        self.assertNotIn('LIVEKIT_API_SECRET',result);self.assertNotIn('SPATIUS_API_KEY',result);self.assertNotIn('ELEVENLABS_API_KEY',result)
    def test_missing_voice_key_disables_start(self):
        os.environ['LIVEKIT_INFERENCE_API_SECRET']=''
        self.assertFalse(self.open()['ready']);self.assertEqual(self.client.post('/api/session',json={}).status_code,503)
    def test_paused_voice_never_creates_billed_room(self):
        os.environ['VOICE_ENABLED']='0'
        config=self.open();self.assertFalse(config['ready']);self.assertTrue(config['voicePaused'])
        with patch.object(server,'room_operation',AsyncMock()) as operation:
            self.assertEqual(self.client.post('/api/session',json={}).status_code,503)
            operation.assert_not_called()
    def test_no_session_before_page_visit(self):
        self.assertEqual(self.client.post('/api/session',json={}).status_code,403)
    def test_other_avatar_cannot_be_injected(self):
        self.open();self.assertEqual(self.client.post('/api/session',json={'avatarId':'stock-substitute'}).status_code,400)
    def test_cross_origin_start_blocked(self):
        self.open();self.assertEqual(self.client.post('/api/session',json={},headers={'Origin':'https://different.example'}).status_code,403)
    def test_other_visitor_cannot_stop(self):
        token=self.handle();other=server.app.test_client();other.get('/api/config')
        self.assertEqual(other.post('/api/session/stop',json={'sessionId':token}).status_code,403)
    def test_stop_works_on_other_function_instance(self):
        token=self.handle()
        with patch.object(server,'room_operation',AsyncMock()) as operation:
            response=self.client.post('/api/session/stop',json={'sessionId':token})
            self.assertEqual(response.status_code,200);operation.assert_awaited_once_with('delete','santa-test')
    def test_failed_stop_is_not_reported_as_success(self):
        token=self.handle()
        with patch.object(server,'room_operation',AsyncMock(side_effect=RuntimeError('unavailable'))):
            self.assertEqual(self.client.post('/api/session/stop',json={'sessionId':token}).status_code,502)
    def test_repeated_starts_have_bounded_limit(self):
        self.open()
        with self.client.session_transaction() as s:s['starts']=[10**10]*3
        self.assertEqual(self.client.post('/api/session',json={}).status_code,429)
    def test_worker_handle_is_visitor_bound(self):
        self.open();self.assertEqual(self.client.post('/api/session/run',json={'sessionId':'forged'}).status_code,403)
    def test_expired_worker_cannot_start(self):
        self.open()
        with self.client.session_transaction() as s:visitor=s['visitor']
        token=server.signer().dumps({'visitor':visitor,'room':'santa-test','expires':0})
        self.assertEqual(self.client.post('/api/session/run',json={'sessionId':token}).status_code,410)

if __name__=='__main__':unittest.main()
