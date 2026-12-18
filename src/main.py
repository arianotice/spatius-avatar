"""Vercel's supported Flask entrypoint; local development stays in server/."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'server'))
from spectrum_server import app
