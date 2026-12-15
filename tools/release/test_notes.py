import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_notes
import notes_feed


class ReleaseNotesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.com")

    @staticmethod
    def git(*args):
        subprocess.run(["git", *args], check=True, capture_output=True)

    def commit(self, message):
        self.git("commit", "--allow-empty", "-m", message)

    def test_published_tags_and_reruns(self):
        self.commit("feat(archive): 识别分卷")
        self.git("tag", "-a", "v1.0.6", "-m", "old")
        self.commit("fix: 修复输出目录")
        self.git("tag", "v1.0.7")
        self.commit("fix: 修复输出目录")
        self.git("tag", "v1.0.9")
        self.commit("perf(queue): 优化队列")
        self.commit("feat(mac)!: 支持新的日志筛选")
        self.git("tag", "v1.0.12")
        self.git("tag", "v9.0.0")
        feed = build_notes.build("v1.0.12", {"v1.0.6", "v1.0.9", "v1.0.12", "v9.0.0", "invalid"})
        rows = feed["releases"]
        self.assertEqual([r["version"] for r in rows], ["v1.0.12", "v1.0.9", "v1.0.6"])
        self.assertEqual(rows[0]["previous"], "v1.0.9")
        self.assertEqual(len(rows[1]["changes"]), 1)
        self.assertTrue(rows[0]["changes"][1]["breaking"])
        body = build_notes.markdown(rows[0])
        self.assertIn("## 新功能", body)
        self.assertIn("## 性能改进", body)
        self.assertIn("支持新的日志筛选", body)
        self.assertNotIn("修复输出目录", body)
        notes_feed.write("changelog.json", feed)
        self.assertEqual(json.loads(Path("changelog.json").read_text(encoding="utf8")), feed)

    def test_first_build_and_version_filter(self):
        self.commit("fix: 处理文件名 <test>")
        feed = build_notes.build("v1.0.1", set())
        self.assertEqual(feed["schema"], 1)
        self.assertIn("&lt;test&gt;", build_notes.markdown(feed["releases"][0]))
        with self.assertRaises(ValueError):
            build_notes.build("v1.0.1-rc1", set())


if __name__ == "__main__":
    unittest.main()
