import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('csp', Path(__file__).parents[1] / 'generate-csp.py')
csp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(csp)

class CspTests(unittest.TestCase):
    def test_only_inline_scripts_are_hashed_and_origins_deduplicated(self):
        result = csp.policy('<script src="x.js"></script><script>alert(1)</script>', ['https://api.example', 'https://api.example/'])
        self.assertIn("'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='", result)
        self.assertEqual(result.count('https://api.example'), 1)
        self.assertIn("frame-ancestors 'none'", result)
    def test_rejects_malicious_origins(self):
        for value in ['https://a.example/route', 'https://user:password@a.example', 'https://*.example', 'https://a.example;script-src *', 'https://a.example/?x=1', 'data:text/plain,x']:
            with self.subTest(value=value), self.assertRaises(ValueError):
                csp.origin(value)

if __name__ == '__main__':
    unittest.main()
