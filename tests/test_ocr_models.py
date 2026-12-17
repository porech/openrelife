"""Exercise Windows model provisioning without downloading weights."""

import hashlib
from unittest.mock import MagicMock

import pytest
import requests

from openrelife import ocr_models


@pytest.fixture
def model(tmp_path, monkeypatch):
    payload = b"synthetic model"
    digest = hashlib.sha256(payload).hexdigest()
    monkeypatch.setattr(ocr_models, "_MODELS", [("v1/model.pt", digest)])
    monkeypatch.setenv("DOCTR_CACHE_DIR", str(tmp_path))
    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    response = MagicMock()
    response.__enter__.return_value = response
    response.iter_content.return_value = [payload[:5], payload[5:]]
    download = MagicMock(return_value=response)
    monkeypatch.setattr(requests, "get", download)
    return tmp_path / "models" / "model.pt", download


def test_recover_empty_file_and_reuse_offline(model):
    target, download = model
    target.parent.mkdir()
    target.touch()
    ocr_models.ensure_windows_models()
    assert target.read_bytes() == b"synthetic model"
    ocr_models.ensure_windows_models()
    download.assert_called_once()
    assert download.call_args.args[0].startswith("https://")
    assert download.call_args.kwargs["verify"] is True


def test_reject_bad_model_and_remove_partial(model):
    target, download = model
    download.return_value.iter_content.return_value = [b"invalid"]
    with pytest.raises(ValueError, match="checksum"):
        ocr_models.ensure_windows_models()
    assert not list(target.parent.iterdir())


def test_no_http_retry_after_tls_failure(model, monkeypatch):
    target, download = model
    monkeypatch.setenv("SSL_CERT_FILE", "custom.pem")
    download.side_effect = requests.exceptions.SSLError("test issuer")
    with pytest.raises(requests.exceptions.SSLError):
        ocr_models.ensure_windows_models()
    download.assert_called_once()
    assert download.call_args.kwargs["verify"] == "custom.pem"
    assert not target.exists()


def test_refuse_downgrade_before_following_redirect():
    redirect = requests.Response()
    redirect.url = "https://example.org/model"
    redirect.status_code = 302
    redirect.headers["Location"] = "http://example.org/model"
    redirect._content_consumed = True
    with pytest.raises(ValueError, match="Insecure"):
        ocr_models._require_https(redirect)
    redirect.headers["Location"] = "/cache/model"
    ocr_models._require_https(redirect)
