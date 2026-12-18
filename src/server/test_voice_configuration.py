import os
import unittest
from unittest.mock import Mock, patch

import agora
from agora_token.AccessToken2 import AccessToken, ServiceRtc, ServiceRtm
from test_demo import DUMMY_CONFIG


class VoiceConfigurationTests(unittest.TestCase):
    def test_agent_token_authorizes_both_media_and_signaling(self):
        with patch.dict(os.environ, DUMMY_CONFIG, clear=True):
            identities = agora._mint_identities()
        token = AccessToken()
        self.assertTrue(token.from_string(identities['agent_token']))
        self.assertTrue(token.verify_signature(DUMMY_CONFIG['AGORA_APP_CERTIFICATE']))
        self.assertEqual(len(token.get_services(ServiceRtc.kServiceType)), 1)
        self.assertEqual(len(token.get_services(ServiceRtm.kServiceType)), 1)

    def test_prompt_override_keeps_managed_models_and_english_greeting(self):
        response = Mock(ok=True)
        response.json.return_value = {'agent_id': 'test-session'}
        with patch.dict(os.environ, DUMMY_CONFIG, clear=True), patch.object(agora.requests, 'post', return_value=response) as post:
            agora.start_agent('test-santa', 'en')
        properties = post.call_args.kwargs['json']['properties']
        self.assertEqual(properties['asr']['credential_mode'], 'managed')
        self.assertEqual(properties['llm']['credential_mode'], 'managed')
        self.assertEqual(properties['llm']['params']['model'], 'gpt-4.1-mini')
        self.assertEqual(properties['llm']['greeting_message'], "Welcome to Christmas Returns. This year's resolutions are returnable too. What would you like to return?")


if __name__ == '__main__':
    unittest.main()
