"""Install the browser modules and license into RCC's active Holotree prefix."""

import base64
import gzip
import hashlib
import io
import sys
import tarfile
from pathlib import Path
from urllib.request import urlopen


def install(version, sha512):
    url = f"https://registry.npmjs.org/three/-/three-{version}.tgz"
    with urlopen(url, timeout=45) as response:
        data = response.read(10_000_000)
    if hashlib.sha512(data).digest() != base64.b64decode(sha512, validate=True):
        raise SystemExit("Three.js integrity check failed")

    dest = Path(sys.prefix) / "share" / "runner-three"
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for name in ("build/three.core.min.js", "build/three.module.min.js", "LICENSE"):
            with archive.extractfile(f"package/{name}") as asset:
                output = dest / (Path(name).name + ".gz")
                output.write_bytes(gzip.compress(asset.read(), mtime=0))
    print(f"Installed Three.js {version} in {dest}")


if __name__ == "__main__":
    install(*sys.argv[1:])
