"""Tests for the in-memory embedding index (issue #11): it must return the SAME
ranked results as the reference DB-scan, and stay in sync with OCR-fills and deletes.
"""
import os
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

temp_db_file = tempfile.NamedTemporaryFile(delete=False)
mock_db_path = temp_db_file.name
temp_db_file.close()

with patch('openrelife.config.db_path', mock_db_path):
    from openrelife.database import (
        create_db, insert_entry, insert_entry_stub, update_entry_ocr, delete_entries,
        _ranked_ids_for_query_dbscan, _ranked_ids_for_query, fts_backfill_if_needed,
        fts_keyword_strengths,
    )
    import openrelife.database
    import openrelife.embedding_index as EI

# NB: do NOT set openrelife.database.db_path at module level — that global is shared
# across test modules and would clobber e.g. test_database. setUp(Class) points it at
# our temp DB per-test instead.
DIM = 384


def emb(c):
    """384-dim unit vector with cosine `c` to the query direction e0=[1,0,0,...]."""
    v = np.zeros(DIM, dtype=np.float32)
    v[0] = c
    v[1] = float(np.sqrt(max(0.0, 1.0 - c * c)))
    return v


QUERY = emb(1.0)  # points along e0


class TestEmbeddingIndex(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        openrelife.database.db_path = mock_db_path
        create_db()

    def setUp(self):
        openrelife.database.db_path = mock_db_path
        conn = sqlite3.connect(mock_db_path)
        conn.execute("DELETE FROM entries")
        try:
            conn.execute("INSERT INTO entries_fts(entries_fts) VALUES('delete-all')")
        except sqlite3.Error:
            pass
        conn.commit(); conn.close()
        openrelife.database._invalidate_rank_cache()
        # reset module-global index state
        EI._current = None
        EI._matrix_ready.clear(); EI._fts_ready.clear()
        EI._del_pending.clear()
        EI._loader_alive = False

    def _warm_index(self):
        EI._loader_alive = True   # so notify_delete records (loader normally sets this)
        EI._initial_load()
        EI._matrix_ready.set()
        self.assertTrue(fts_backfill_if_needed())
        EI._fts_ready.set()
        self.assertTrue(EI.ready())

    def _seed(self):
        # ts distinct; distinct app/title so dedupe never collapses; controlled cosines.
        rows = [
            ("annual report final", 5000, emb(0.90), "AppA", "T1"),
            ("report draft notes",  4000, emb(0.84), "AppB", "T2"),
            ("budget overview",     3000, emb(0.80), "AppC", "T3"),   # semantic-only, high
            ("totally unrelated",   2000, emb(0.20), "AppD", "T4"),   # below cutoff, no kw
            ("another report here", 1000, emb(0.05), "AppE", "T5"),   # keyword, low semantic
        ]
        for text, ts, v, app, title in rows:
            insert_entry(text, ts, v, app, title)

    def test_keyword_hits_without_embeddings(self):
        zero = np.zeros(DIM, dtype=np.float32)
        insert_entry("Progetto Aurora", 5000, zero, "Notes", "T1")
        insert_entry("Aurora", 3000, zero, "Browser", "T2")
        insert_entry("Aurora", 1000, zero, "Notes", "T3")
        self._warm_index()
        self.assertEqual(EI.current().n_rows, 0)
        from openrelife import nlp
        with patch.object(nlp, 'get_embedding', side_effect=AssertionError("unnecessary model load")):
            np.testing.assert_array_equal(nlp.get_query_embedding("aurora"), zero)
        for rank in (_ranked_ids_for_query_dbscan, _ranked_ids_for_query):
            for vector in (zero, QUERY):
                self.assertEqual(rank(vector, "aurora", 0.15, 0.12, 0, since=2000, app="Notes"),
                                 ([_id_of(5000)], 1))
                self.assertEqual(rank(vector, "aurora", 0.15, 0.12, 0, until=2000),
                                 ([_id_of(1000)], 1))
                self.assertEqual(rank(vector, "aur", 0.15, 0.12, 0), ([], 0))

    def test_keyword_and_semantic_results_share_ranking(self):
        zero = np.zeros(DIM, dtype=np.float32)
        insert_entry("Progetto Aurora", 5000, zero, "Notes", "T1")
        insert_entry("Aurora", 4000, emb(0.20), "Notes", "T2")
        insert_entry("Sunrise", 3000, emb(0.95), "Browser", "T3")
        self._warm_index()
        for rank in (_ranked_ids_for_query_dbscan, _ranked_ids_for_query):
            for vector, times in [(zero, [5000, 4000]), (QUERY, [5000, 4000, 3000])]:
                self.assertEqual(rank(vector, "aurora", 0.15, 0.12, 0),
                                 ([_id_of(t) for t in times], len(times)))
        search = openrelife.database.search_entries_streaming
        self.assertEqual(search(zero, "aurora")["total"], 2)
        self.assertEqual(search(QUERY, "aurora", limit=1, offset=2)["results"][0]["timestamp"], 3000)

    def test_matrix_matches_dbscan_for_various_queries(self):
        self._seed()
        self._warm_index()
        for qtext in ["report", "", "report draft", "annual"]:
            expected = _ranked_ids_for_query_dbscan(QUERY, qtext, 0.15, 0.12, 0)
            actual = _ranked_ids_for_query(QUERY, qtext, 0.15, 0.12, 0)  # dispatcher -> matrix
            self.assertEqual(actual, expected, f"divergence for query {qtext!r}")

    def test_dispatcher_uses_dbscan_when_not_ready(self):
        self._seed()
        # index not warmed -> ready() False -> dispatcher must equal dbscan
        self.assertFalse(EI.ready())
        q = "report"
        self.assertEqual(_ranked_ids_for_query(QUERY, q, 0.15, 0.12, 0),
                         _ranked_ids_for_query_dbscan(QUERY, q, 0.15, 0.12, 0))

    def test_ocr_fill_appears_after_poll(self):
        self._seed()
        self._warm_index()
        # a brand-new stub (no embedding) is NOT yet in the matrix
        insert_entry_stub(9000, "AppF", "T6")
        EI._poll_once()
        self.assertIsNone(EI._current.id_to_row.get(_id_of(9000)))  # still absent (zero embedding)
        # OCR fills it -> nonzero embedding + updated_at bump
        update_entry_ocr(9000, "fresh report appears", emb(0.95))
        EI._poll_once()
        ids, _ = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0)
        self.assertIn(_id_of(9000), ids, "OCR-filled frame should be searchable after one poll")

    def test_delete_removes_after_poll(self):
        self._seed()
        self._warm_index()
        ids_before, _ = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0)
        rid = _id_of(1000)  # "another report here"
        self.assertIn(rid, ids_before)
        delete_entries([1000])  # calls notify_delete
        EI._poll_once()
        ids_after, _ = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0)
        self.assertNotIn(rid, ids_after)

    def test_until_zero_is_treated_as_no_filter(self):
        # since/until == 0 means "no filter" (DB-scan uses truthy guards); the index
        # must match, not apply `ts <= 0` and return empty.
        self._seed()
        self._warm_index()
        ids0, t0 = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0, since=0, until=0)
        idsN, tN = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0, since=None, until=None)
        self.assertEqual((ids0, t0), (idsN, tN))
        self.assertGreater(t0, 0)

    def test_reconcile_recovers_watermark_missed_fill(self):
        self._seed()
        self._warm_index()
        # Push the watermark high so the trailing window starts well above the low
        # updated_at we force below — simulating an OCR-fill missed by clock skew.
        EI._publish(EI._replace_meta(EI._current, hi_updated=10_000_000))
        insert_entry("late report row", 12345, emb(0.93), "AppG", "T7")
        conn = sqlite3.connect(mock_db_path)
        conn.execute("UPDATE entries SET updated_at=1 WHERE timestamp=12345"); conn.commit(); conn.close()
        rid = _id_of(12345)
        EI._poll_once(reconcile=False)  # watermark poll misses it
        self.assertIsNone(EI._current.id_to_row.get(rid))
        EI._poll_once(reconcile=True)   # reconcile recovers it
        self.assertIsNotNone(EI._current.id_to_row.get(rid))
        ids, _ = _ranked_ids_for_query(QUERY, "report", 0.15, 0.12, 0)
        self.assertIn(rid, ids)

    def test_fts_keyword_parity_with_regex(self):
        self._seed()
        self.assertTrue(fts_backfill_if_needed())
        # "report" matches 3 rows containing the whole word; "annual" matches 1.
        kw = fts_keyword_strengths("report")
        texts = {r[0]: r[1] for r in sqlite3.connect(mock_db_path).execute("SELECT id,text FROM entries")}
        for rid, strength in kw.items():
            self.assertIn("report", texts[rid].lower())
        self.assertEqual(len(kw), 3)


def _id_of(timestamp):
    return sqlite3.connect(mock_db_path).execute(
        "SELECT id FROM entries WHERE timestamp=?", (timestamp,)).fetchone()[0]


if __name__ == '__main__':
    unittest.main()
