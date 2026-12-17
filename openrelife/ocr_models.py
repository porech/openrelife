"""Provision the Windows docTR cache on the first OCR request."""

import hashlib
import os
from pathlib import Path
import tempfile
from urllib.parse import urljoin, urlsplit

# Match the pinned docTR architectures in ocr.py. Its built-in downloader
# retries over HTTP after a TLS failure and can leave an empty model in place.
_MODELS = (
    ("v0.7.0/db_mobilenet_v3_large-81e9b152.pt",
     "81e9b152c11e9681f5eb4a2ec72e5f5d67df8ab860a846e1004756badfa5d37a"),
    ("v0.3.1/crnn_mobilenet_v3_large_pt-f5259ec2.pt",
     "f5259ec2a2f4e9b006f9b986b29a8fbe210a3d82e4f98ac64c00cbef75692da0"),
)


def _require_https(response, **kwargs):
    if response.is_redirect:
        destination = urljoin(response.url, response.headers["Location"])
        if urlsplit(destination).scheme != "https":
            response.close()
            raise ValueError("Insecure OCR model redirect")


def _ensure_model(directory, model, digest):
    import requests

    target = directory / Path(model).name
    if target.is_file():
        with target.open("rb") as cached:
            if hashlib.file_digest(cached, "sha256").hexdigest() == digest:
                return

    # Requests includes a CA bundle even on fresh Windows profiles. Honor
    # explicit trust configuration and never disable certificate checks.
    url = f"https://doctr-static.mindee.com/models?id={model}&src=0"
    with requests.get(url, stream=True, timeout=(15, 60), hooks={"response": _require_https},
                      verify=os.environ.get("SSL_CERT_FILE") or True) as response:
        response.raise_for_status()
        temp = tempfile.NamedTemporaryFile(dir=directory, suffix=".part", delete=False)
        try:
            checksum = hashlib.sha256()
            with temp:
                for chunk in response.iter_content(128 * 1024):
                    if temp.tell() + len(chunk) > 32 * 1024 * 1024:
                        raise ValueError("OCR model exceeds size limit")
                    checksum.update(chunk)
                    temp.write(chunk)
            if checksum.hexdigest() != digest:
                raise ValueError(f"OCR model checksum mismatch for {target.name}")
            os.replace(temp.name, target)
        finally:
            Path(temp.name).unlink(missing_ok=True)


def ensure_windows_models():
    directory = Path(os.environ.get("DOCTR_CACHE_DIR", Path.home() / ".cache" / "doctr")) / "models"
    directory.mkdir(parents=True, exist_ok=True)
    for model, digest in _MODELS:
        _ensure_model(directory, model, digest)
