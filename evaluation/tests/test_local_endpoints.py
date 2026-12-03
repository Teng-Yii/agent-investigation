import io
import unittest
from unittest.mock import patch
from investigation_eval.http import LocalTransport

class LocalEndpoints(unittest.TestCase):
    def test_explicit_loopback_ports(self):
        for port in (4321, 14321, 65535):
            with self.subTest(port=port), patch('urllib.request.build_opener') as factory:
                factory.return_value.open.return_value = io.BytesIO(b'{"csrf":"fixture","runtime":{"mode":"demo"}}')
                client = LocalTransport('http://127.0.0.1:' + str(port))
                self.assertEqual(client.runtime['mode'], 'demo')

    def test_nonlocal_and_ambiguous_addresses_rejected_before_network(self):
        for url in ('https://127.0.0.1:14321','http://example.com:14321','http://127.0.0.1:0','http://user:pass@127.0.0.1:14321','http://127.0.0.1:14321/?q=x','http://127.0.0.1'):
            with self.subTest(url=url), patch('urllib.request.build_opener') as factory:
                with self.assertRaises(ValueError): LocalTransport(url)
                factory.assert_not_called()
