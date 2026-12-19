"""Expose the existing Flask entrypoint when Vercel builds from the Git root."""
from src.main import app
