"""Regression: static release entries stay deterministic and actually deflate."""
import pathlib
import runpy
import tempfile
import unittest
import zipfile

package_static = runpy.run_path(str(
    pathlib.Path(__file__).resolve().parents[1] / "package-release.py"
))["package_static"]


class StaticReleaseTest(unittest.TestCase):
    def test_static_zip_is_compressed_and_reproducible(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            dist, out = tmp / "dist", tmp / "release"
            dist.mkdir()
            out.mkdir()
            (dist / "index.html").write_text("<head></head>")
            chunk = b"x=1;" * 65536
            (dist / "chunk.js").write_bytes(chunk)
            path, _ = package_static(dist, out)
            first = path.read_bytes()
            with zipfile.ZipFile(path) as archive:
                entry = archive.getinfo("chunk.js")
                self.assertEqual(entry.compress_type, zipfile.ZIP_DEFLATED)
                self.assertLess(entry.compress_size, entry.file_size)
                self.assertEqual(archive.read(entry), chunk)
            path, _ = package_static(dist, out)
            self.assertEqual(path.read_bytes(), first)


if __name__ == "__main__":
    unittest.main()
