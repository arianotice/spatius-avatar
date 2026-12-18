# Christmas Returns backend

Read `../README.md` for the current configuration, validation results and remaining custom-avatar work. This is adapted from the official Spatius Agora demo.

`python server.py` serves both the built React client and this API at http://127.0.0.1:8790/ . Missing realtime credentials leave the scripted story preview available and cause `POST /api/session` to return HTTP 503. No sample avatar is substituted.

The default language is English. `persona.en.txt` is the runtime system-message override. ASR/LLM/TTS remain hosted by the published Agora pipeline. A local `.env` holds the credentials and is not part of the delivery archive.

After the custom Santa avatar finishes generation, set its final runtime `SPATIUS_AVATAR_ID` and restart the server before live validation.
