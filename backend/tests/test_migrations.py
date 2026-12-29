from pathlib import Path
import sqlite3
import unittest


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "migrations"


class Migration0004Tests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        for migration in sorted(MIGRATIONS.glob("*.sql")):
            self.db.executescript(migration.read_text(encoding="utf-8"))

    def tearDown(self):
        self.db.close()

    def test_tiered_memory_columns_and_index_exist(self):
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(conversations)")}
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(conversations)")}
        self.assertIn("summary", columns)
        self.assertIn("archived_at", columns)
        self.assertIn("idx_conversations_user_updated", indexes)

    def test_existing_conversations_are_preserved(self):
        self.db.execute("INSERT INTO users(id) VALUES ('user-1')")
        self.db.execute(
            "INSERT INTO conversations(id,user_id,client,title) VALUES (?,?,?,?)",
            ("chat-1", "user-1", "telegram", "Existing chat"),
        )
        row = self.db.execute(
            "SELECT id,title,summary,archived_at FROM conversations WHERE id='chat-1'"
        ).fetchone()
        self.assertEqual(row, ("chat-1", "Existing chat", None, None))

    def test_summary_can_be_saved_and_updated(self):
        self.db.execute("INSERT INTO users(id) VALUES ('user-1')")
        self.db.execute(
            "INSERT INTO conversations(id,user_id,client,summary) VALUES (?,?,?,?)",
            ("chat-1", "user-1", "telegram", "First summary"),
        )
        self.db.execute(
            "UPDATE conversations SET summary=?, archived_at=CURRENT_TIMESTAMP WHERE id=?",
            ("Updated summary", "chat-1"),
        )
        row = self.db.execute(
            "SELECT summary,archived_at FROM conversations WHERE id='chat-1'"
        ).fetchone()
        self.assertEqual(row[0], "Updated summary")
        self.assertIsNotNone(row[1])


if __name__ == "__main__":
    unittest.main()
