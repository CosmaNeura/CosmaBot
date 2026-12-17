#!/usr/bin/env python3
"""Install the user-local capture host for the fixed CosmaBot extension."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--chrome-for-testing", action="store_true",
                    help="Use the Chrome for Testing registration directory")
args = parser.parse_args()
if sys.platform != "darwin":
    parser.error("macOS is required")
os.umask(0o077)
home = Path.home()
support = home / "Library/Application Support"
destination = support / "com.cosmasos.watch-host"
destination.mkdir(mode=0o700, exist_ok=True)
host = destination / "watch-raw"
source = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(dir=destination) as work:
    built = Path(work) / "watch-raw"
    subprocess.run(["xcrun", "swiftc", "-O", str(source / "main.swift"), "-o", str(built)], check=True)
    os.replace(built, host)

def install(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
    os.replace(out.name, path)

label = "com.cosmasos.watch-raw-sweep"
agent = home / "Library/LaunchAgents" / (label + ".plist")
install(agent, plistlib.dumps(dict(Label=label, ProgramArguments=[str(host), "--sweep"],
                                  RunAtLoad=True, StartInterval=15)))
domain = "gui/" + str(os.getuid())
if subprocess.run(["launchctl", "print", domain + "/" + label], capture_output=True).returncode:
    subprocess.run(["launchctl", "bootstrap", domain, str(agent)], check=True)
else:
    subprocess.run(["launchctl", "kickstart", domain + "/" + label], check=True)

profile = json.loads((source / "../../extension/local-profile.json").read_text())
browser = "Chrome for Testing" if args.chrome_for_testing else "Chrome"
manifest = support / "Google" / browser / "NativeMessagingHosts/com.cosmasos.watch_raw.json"
install(manifest, json.dumps(dict(name="com.cosmasos.watch_raw", type="stdio", path=str(host),
                                  description="CosmaBot local encrypted watch capture",
                                  allowed_origins=[profile["extensionOrigin"] + "/"])).encode())
print(manifest)
