import numpy as np
import logging
import sys
from pathlib import Path

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Constants
MODEL_NAME: str = "all-MiniLM-L6-v2"
EMBEDDING_DIM: int = 384  # Dimension for all-MiniLM-L6-v2

# Global model cache
_model_cache = None

def _cached_model_path():
    # Even local_files_only with a Hub ID can issue a HEAD request. Supplying
    # the snapshot directory also keeps optional file probes on disk.
    from huggingface_hub import try_to_load_from_cache
    modules = try_to_load_from_cache(f"sentence-transformers/{MODEL_NAME}", "modules.json")
    return str(Path(modules).parent) if isinstance(modules, str) else None


def get_model():
    """Lazy load the SentenceTransformer model"""
    global _model_cache
    if _model_cache is None:
        try:
            # Keep archive viewing and keyword search independent of PyTorch DLLs.
            from sentence_transformers import SentenceTransformer
            logger.info(f"Loading SentenceTransformer model '{MODEL_NAME}'...")
            # On macOS, variable text shapes accumulate persistent MPS graphs.
            # This small model uses CPU inference to keep long-running workers
            # bounded; other platforms retain automatic device selection.
            device = "cpu" if sys.platform == "darwin" else None
            snapshot = _cached_model_path()
            if snapshot:
                try:
                    _model_cache = SentenceTransformer(snapshot, device=device, local_files_only=True)
                except (OSError, ValueError):
                    logger.warning("Incomplete embedding model cache, attempting download")
            if _model_cache is None:
                _model_cache = SentenceTransformer(MODEL_NAME, device=device)
            logger.info(f"SentenceTransformer model '{MODEL_NAME}' loaded successfully.")
        except Exception as e:
            logger.error(f"Failed to load SentenceTransformer model '{MODEL_NAME}': {e}")
            _model_cache = None
            return None
    return _model_cache


def get_query_embedding(text: str) -> np.ndarray:
    """Skip model startup when there are no indexed vectors to compare."""
    from openrelife import embedding_index
    snapshot = embedding_index.current()
    if embedding_index.ready() and snapshot is not None and snapshot.n_rows == 0:
        return np.zeros(EMBEDDING_DIM, dtype=np.float32)
    return get_embedding(text)


def get_embedding(text: str) -> np.ndarray:
    """
    Generates a sentence embedding for the given text.

    Splits the text into lines, encodes each line using the pre-loaded
    SentenceTransformer model, and returns the mean of the embeddings.
    Handles empty input text by returning a zero vector.

    Args:
        text: The input string to embed.

    Returns:
        A numpy array representing the mean embedding of the text lines,
        or a zero vector if the input is empty, whitespace only, or the
        model failed to load. The array type is float32.
    """
    model = get_model()
    if model is None:
        logger.error("SentenceTransformer model is not loaded. Returning zero vector.")
        return np.zeros(EMBEDDING_DIM, dtype=np.float32)

    if not text or text.isspace():
        logger.warning("Input text is empty or whitespace. Returning zero vector.")
        return np.zeros(EMBEDDING_DIM, dtype=np.float32)

    # Split text into non-empty lines
    sentences = [line for line in text.split("\n") if line.strip()]

    if not sentences:
        logger.warning("No non-empty lines found after splitting. Returning zero vector.")
        return np.zeros(EMBEDDING_DIM, dtype=np.float32)

    try:
        sentence_embeddings = model.encode(sentences)
        # Calculate the mean embedding
        mean_embedding = np.mean(sentence_embeddings, axis=0, dtype=np.float32)
        return mean_embedding
    except Exception as e:
        logger.error(f"Error generating embedding: {e}")
        return np.zeros(EMBEDDING_DIM, dtype=np.float32)


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """
    Calculates the cosine similarity between two numpy vectors.

    Args:
        a: The first numpy array.
        b: The second numpy array.

    Returns:
        The cosine similarity score (float between -1 and 1),
        or 0.0 if either vector has zero magnitude.
    """
    norm_a = np.linalg.norm(a)
    norm_b = np.linalg.norm(b)

    if norm_a == 0 or norm_b == 0:
        logger.warning("One or both vectors have zero magnitude. Returning 0 similarity.")
        return 0.0

    similarity = np.dot(a, b) / (norm_a * norm_b)
    # Clip values to handle potential floating-point inaccuracies slightly outside [-1, 1]
    return float(np.clip(similarity, -1.0, 1.0))
