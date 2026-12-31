from getpass import getpass
from pathlib import Path
from instagrapi import Client

username = input("Instagram username: ").strip()
password = getpass("Instagram password: ")

session_path = Path.home() / ".momentgrid" / "instagram-session.json"
session_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)

client = Client()
client.login(username, password)
client.dump_settings(str(session_path))

print(f"Session saved to: {session_path}")