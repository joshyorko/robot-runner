import gzip
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from runner.__main__ import THREE, create_app


class AppearanceTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def connect(self):
        app = create_app("http://testserver", "fixture", home=self.home)
        return self.enterContext(TestClient(app))

    def test_only_authenticated_changes_persist_across_sessions(self):
        client = self.connect()
        self.assertIn('data-theme="system"', client.get("/").text)
        self.assertEqual(client.post("/appearance", json={"theme":"dark"}).status_code, 403)
        client.headers["X-Runner-Key"] = "fixture"
        self.assertEqual(client.post("/appearance", json={"theme":"invalid"}).status_code, 422)
        for theme in ("dark", "light", "system"):
            client.post("/appearance", json={"theme":theme}).raise_for_status()
            self.assertIn(f'data-theme="{theme}"', self.connect().get("/").text)

    def test_static_asset_boundary_and_holotree(self):
        client = self.connect()
        self.assertEqual(client.get("/ui/library.json").status_code, 403)
        self.assertEqual(client.get("/ui/scene.js", headers={"Origin":"null"}).status_code,403)
        self.assertEqual(client.get("/ui/scene.js", headers={"Host":"example.org"}).status_code,403)
        self.assertEqual(client.get("/runs").status_code, 403)
        for path in ("scene.js", "three.core.min.js", "three.module.min.js", "LICENSE"):
            plain = client.get("/ui/"+path, headers={"Accept-Encoding":"identity"})
            plain.raise_for_status()
            compressed = client.get("/ui/"+path, headers={"Accept-Encoding":"gzip"})
            self.assertEqual(compressed.headers["Content-Encoding"],"gzip")
            self.assertEqual(plain.content, compressed.content)
            self.assertTrue(plain.content)
            if path != "scene.js":
                self.assertEqual(plain.content,gzip.decompress((THREE/(path+".gz")).read_bytes()))
