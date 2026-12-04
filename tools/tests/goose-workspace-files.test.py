import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

module = Path(__file__).resolve().parents[1] / "goose-workspace-files.py"
spec = importlib.util.spec_from_file_location("workspace_files", module)
files = importlib.util.module_from_spec(spec)
spec.loader.exec_module(files)


class UploadTest(unittest.TestCase):
    def test_workspace_whitelist_and_real_file_semantics(self):
        self.assertTrue(files.allowed("uploads/資料/hello.bin", False))
        self.assertFalse(files.allowed("uploads/../secret", True))
        self.assertFalse(files.allowed(".agents/plugins/plugin/hooks/hooks.json", True))
        self.assertFalse(files.allowed(".agents/skills/review/SKILL.md", False))
        self.assertTrue(files.allowed(".agents/skills/review/SKILL.md", True))
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as outside:
            root = Path(root)
            fd = os.open(root, files.DIRECTORY)
            try:
                target = "uploads/iréne/raw"
                files.create(fd, target, b"\x00data")
                self.assertEqual((root / target).read_bytes(), b"\x00data")
                with self.assertRaises(FileExistsError):
                    files.create(fd, target, b"overwrite")
                self.assertEqual((root / target).read_bytes(), b"\x00data")
                (root / "uploads" / "escape").symlink_to(outside, target_is_directory=True)
                with self.assertRaises(OSError):
                    files.create(fd, "uploads/escape/target", b"unexpected")
                self.assertEqual(list(Path(outside).iterdir()), [])
            finally:
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
