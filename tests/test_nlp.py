import pytest
import numpy as np
from openrelife.nlp import cosine_similarity


def test_macos_embedding_model_avoids_persistent_mps_graphs(monkeypatch):
    from unittest.mock import Mock
    from openrelife import nlp

    factory = Mock()
    monkeypatch.setattr(nlp, "_model_cache", None)
    monkeypatch.setitem(nlp.sys.modules, "sentence_transformers", Mock(SentenceTransformer=factory))
    monkeypatch.setattr(nlp.sys, "platform", "darwin")
    monkeypatch.setattr(nlp, "_cached_model_path", lambda: None)
    assert nlp.get_model() is factory.return_value
    assert nlp.get_model() is factory.return_value
    factory.assert_called_once_with(nlp.MODEL_NAME, device="cpu")


def test_cosine_similarity_identical_vectors():
    a = np.array([1, 0, 0])
    b = np.array([1, 0, 0])
    assert cosine_similarity(a, b) == 1.0


def test_cosine_similarity_orthogonal_vectors():
    a = np.array([1, 0, 0])
    b = np.array([0, 1, 0])
    assert cosine_similarity(a, b) == 0.0


def test_cosine_similarity_opposite_vectors():
    a = np.array([1, 0, 0])
    b = np.array([-1, 0, 0])
    assert cosine_similarity(a, b) == -1.0


def test_cosine_similarity_non_unit_vectors():
    a = np.array([3, 0, 0])
    b = np.array([1, 0, 0])
    assert cosine_similarity(a, b) == 1.0


def test_cosine_similarity_arbitrary_vectors():
    a = np.array([1, 2, 3])
    b = np.array([4, 5, 6])
    expected_similarity = np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b))
    assert cosine_similarity(a, b) == pytest.approx(expected_similarity)


def test_cosine_similarity_zero_vector():
    a = np.array([0, 0, 0])
    b = np.array([1, 0, 0])
    result = cosine_similarity(a, b)
    assert result == 0.0, "Expected 0.0 when either vector has zero magnitude (see cosine_similarity docstring)"


@pytest.mark.parametrize("incomplete", [False, True])
def test_cached_model_uses_snapshot_directory_before_hub(monkeypatch, tmp_path, incomplete):
    from unittest.mock import Mock, call
    from openrelife import nlp
    import huggingface_hub

    snapshot = tmp_path / "snapshot"
    lookup = Mock(return_value=str(snapshot / "modules.json"))
    monkeypatch.setattr(huggingface_hub, "try_to_load_from_cache", lookup)
    factory = Mock(side_effect=[OSError(), "model"] if incomplete else ["model"])
    monkeypatch.setitem(nlp.sys.modules, "sentence_transformers", Mock(SentenceTransformer=factory))
    monkeypatch.setattr(nlp, "_model_cache", None)
    monkeypatch.setattr(nlp.sys, "platform", "darwin")
    assert nlp.get_model() == "model"
    lookup.assert_called_once_with("sentence-transformers/all-MiniLM-L6-v2", "modules.json")
    expected = [call(str(snapshot), device="cpu", local_files_only=True)]
    if incomplete:
        expected.append(call(nlp.MODEL_NAME, device="cpu"))
    assert factory.call_args_list == expected


def test_viewer_does_not_load_torch_at_import():
    import subprocess
    import sys

    subprocess.run([sys.executable, "-c",
                    "import sys, openrelife.nlp; assert 'torch' not in sys.modules"], check=True)
