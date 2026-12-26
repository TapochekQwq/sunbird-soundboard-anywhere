"""Package only the Sunbird files from the windows-dlls Actions artifact."""
import hashlib
from pathlib import Path
import re
import sys
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
artifact = Path(sys.argv[1])
checksums = {Path(name).name: digest for digest, name in
             (line.split() for line in (artifact / "SHA256SUMS").read_text().splitlines())}
files = {}
for name in ("SoundboardGate.dll", "SoundboardMixer.dll", "sba_native.dll"):
    data = (artifact / name).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest != checksums[name] or not data.startswith(b"MZ"):
        sys.exit(f"Bad DLL: {name}")
    if name == "sba_native.dll":
        native_hash = digest
        files[f"native/{digest}.dll"] = data
    else:
        files[f"apo/{name}"] = data

source = (root / "plugin/soundboard-anywhere.js").read_text(encoding="utf8")
source, count = re.subn(r'const hash = "[^"]+";', f'const hash = "{native_hash}";', source)
if count != 1:
    sys.exit("Missing native hash declaration")
files["soundboard-anywhere.js"] = source.encode("utf8")
for name in ("README.md", "LICENSE", "apo/install.ps1", "apo/uninstall.ps1"):
    files[name] = (root / name).read_bytes()
with ZipFile("SoundboardAnywhere-Windows-x64.zip", "w", ZIP_DEFLATED) as archive:
    for name, data in files.items():
        archive.writestr(name, data)
print(native_hash)
