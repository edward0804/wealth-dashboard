import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import server


class ServerSecurityAndLogicTest(unittest.TestCase):
    def test_sanitize_sheet_text_and_ticker_validation(self) -> None:
        self.assertEqual(server.sanitize_sheet_text('  =IMPORTDATA("https://evil")'), '\'=IMPORTDATA("https://evil")')
        self.assertEqual(server.sanitize_sheet_text("+1+2"), "'+1+2")
        self.assertEqual(server.sanitize_sheet_text("-CMD()"), "'-CMD()")
        self.assertEqual(server.sanitize_sheet_text("@SUM(A1:A2)"), "'@SUM(A1:A2)")
        self.assertEqual(server.sanitize_sheet_text("\tpayload"), "'payload")
        self.assertEqual(server.sanitize_sheet_text("正常備註"), "正常備註")

        self.assertEqual(server.normalize_ticker("TW", "0050"), "TPE:0050")
        self.assertEqual(server.normalize_ticker("US", "NASDAQ:BRK.B"), "BRK.B")
        with self.assertRaises(ValueError):
            server.normalize_ticker("TW", '0050")+IMPORTDATA("x")')
        with self.assertRaises(ValueError):
            server.normalize_ticker("US", "A B C")
        with self.assertRaises(ValueError):
            server.normalize_ticker("US", "X" * 25)

    def test_finite_number_and_strict_int_validation(self) -> None:
        with self.assertRaises(ValueError):
            server.handle_fill_dca({"rowNumber": 2.5, "price": 50})
        with self.assertRaises(ValueError):
            server.handle_fill_dca({"rowNumber": 2, "price": float("nan")})
        with self.assertRaises(ValueError):
            server.handle_update_cash({"accountName": "台幣活存", "amount": float("inf")})
        with self.assertRaises(ValueError):
            server.handle_update_initial_cost({"holdingName": "0050", "initQty": "nan", "initAvgCost": "50"})

    def test_compute_overview_row_shifts_respects_relative_order(self) -> None:
        # Layout where TW summary row (row 5) is ABOVE US holdings (rows 6..8)
        shifts_us = server.compute_overview_row_shifts(
            market="US",
            tw_range=(2, 4),
            us_range=(6, 8),
            tw_sum_row=5,
            us_sum_row=9,
            total_row=10,
            lev_row=11,
        )
        # Inserting US row after row 8 MUST NOT shift tw_sum_row (5 <= 8)
        self.assertEqual(shifts_us["tw_sum_row_after"], 5)
        self.assertEqual(shifts_us["us_sum_row_after"], 10)
        self.assertEqual(shifts_us["total_row_after"], 11)
        self.assertEqual(shifts_us["lev_row_after"], 12)
        self.assertEqual(shifts_us["new_tw_start"], 2)
        self.assertEqual(shifts_us["new_tw_end"], 4)
        self.assertEqual(shifts_us["new_us_start"], 6)
        self.assertEqual(shifts_us["new_us_end"], 9)

        # Inserting TW row after row 4 shifts tw_sum_row (5 > 4) and US block (6..8 > 4)
        shifts_tw = server.compute_overview_row_shifts(
            market="TW",
            tw_range=(2, 4),
            us_range=(6, 8),
            tw_sum_row=5,
            us_sum_row=9,
            total_row=10,
            lev_row=11,
        )
        self.assertEqual(shifts_tw["tw_sum_row_after"], 6)
        self.assertEqual(shifts_tw["us_sum_row_after"], 10)
        self.assertEqual(shifts_tw["new_tw_end"], 5)
        self.assertEqual(shifts_tw["new_us_start"], 7)
        self.assertEqual(shifts_tw["new_us_end"], 9)

    def test_build_cash_cell_value_preserves_fx_formula_and_aliases(self) -> None:
        # Preserves arbitrary existing CURRENCY:EURTWD formula
        self.assertEqual(
            server.build_cash_cell_value("歐元帳戶", 500.0, '=100 * GOOGLEFINANCE("CURRENCY:EURTWD")'),
            '=500 * GOOGLEFINANCE("CURRENCY:EURTWD")',
        )
        # Recognizes 日幣 and 美元 aliases as well as 日圓 / 美金
        self.assertEqual(
            server.build_cash_cell_value("日幣旅遊基金", 150000.0, ""),
            '=150000 * GOOGLEFINANCE("CURRENCY:JPYTWD")',
        )
        self.assertEqual(
            server.build_cash_cell_value("美元複委託交割戶", 2500.5, ""),
            '=2500.5 * GOOGLEFINANCE("CURRENCY:USDTWD")',
        )
        self.assertEqual(server.build_cash_cell_value("台幣活存", 12345.0, ""), 12345)

    def test_resolve_header_map_non_colliding_and_extract_row_ticker(self) -> None:
        cmap = server.resolve_header_map(
            ["Market Value", "Initial Shares", "Shares", "Asset", "Price", "Initial Cost"],
            server.OVERVIEW_HEADER_SPECS,
        )
        self.assertEqual(cmap["unitPrice"], 4)
        self.assertEqual(cmap["initCost"], 5)
        self.assertEqual(cmap["weightPct"], -1)
        self.assertEqual(cmap["note"], -1)

        # Common non-ticker words in notes must not be mistaken for tickers
        self.assertIsNone(server.extract_row_ticker(["存款", "", "100", "100", "", "USD ETF DEMO BANK"]))
        self.assertEqual(server.extract_row_ticker(["標普", "", "500", "500", "", "以 USD 計算 VOO ETF"]), "VOO")

    def test_atomic_save_sheets_leaves_no_temp_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            data_f = tmp / "sheet_data.json"
            form_f = tmp / "overview_formulas.json"
            meta_f = tmp / "meta.json"
            with (
                mock.patch.object(server, "DATA_FILE", data_f),
                mock.patch.object(server, "FORMULAS_FILE", form_f),
                mock.patch.object(server, "META_FILE", meta_f),
            ):
                meta = server.save_sheets({"整體財務狀況": [["資產項目"]]}, "test", [["資產項目"]])
                self.assertEqual(meta["source"], "test")
                self.assertTrue(data_f.exists())
                self.assertTrue(form_f.exists())
                self.assertTrue(meta_f.exists())
                self.assertEqual(json.loads(data_f.read_text(encoding="utf-8")), {"整體財務狀況": [["資產項目"]]})
                leftovers = [p.name for p in tmp.iterdir() if p.name.endswith(".tmp")]
                self.assertEqual(leftovers, [])


class ServerHttpCsrfAndErrorTest(unittest.TestCase):
    def setUp(self) -> None:
        class QuietHandler(server.DashboardHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

        self.httpd = server.ReusableHTTPServer(("127.0.0.1", 0), QuietHandler)
        self.port = self.httpd.server_port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def _request(self, method: str, path: str, body: bytes | str | None = None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw)
        finally:
            conn.close()

    def test_csrf_rejects_text_plain_and_cross_origin_and_bad_host(self) -> None:
        # 1. text/plain simple request must be rejected with 415
        status, data = self._request(
            "POST",
            "/api/trade",
            body='{"ticker":"0050"}',
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(status, 415)
        self.assertFalse(data["ok"])

        # 2. Cross-site Origin must be rejected with 403
        status, data = self._request(
            "POST",
            "/api/trade",
            body='{"ticker":"0050"}',
            headers={"Content-Type": "application/json", "Origin": "https://evil.example.com"},
        )
        self.assertEqual(status, 403)
        self.assertFalse(data["ok"])

        # 3. Cross-site Referer must be rejected with 403
        status, data = self._request(
            "POST",
            "/api/trade",
            body='{"ticker":"0050"}',
            headers={"Content-Type": "application/json", "Referer": "https://evil.example.com/attack"},
        )
        self.assertEqual(status, 403)
        self.assertFalse(data["ok"])

        # 4. Spoofed Host header (DNS rebinding) must be rejected with 403
        status, data = self._request(
            "POST",
            "/api/trade",
            body='{"ticker":"0050"}',
            headers={"Host": "evil.example.com:8765", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 403)
        self.assertFalse(data["ok"])

    def test_bad_json_and_oversized_body_and_missing_data_file(self) -> None:
        valid_headers = {
            "Content-Type": "application/json",
            "Origin": f"http://127.0.0.1:{self.port}",
        }
        # Malformed JSON -> 400
        status, data = self._request("POST", "/api/trade", body="{bad json", headers=valid_headers)
        self.assertEqual(status, 400)
        self.assertFalse(data["ok"])

        # Non-object JSON -> 400
        status, data = self._request("POST", "/api/trade", body="[1,2,3]", headers=valid_headers)
        self.assertEqual(status, 400)
        self.assertFalse(data["ok"])

        # Invalid Content-Length -> 400
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest("POST", "/api/trade")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Origin", f"http://127.0.0.1:{self.port}")
            conn.putheader("Content-Length", "not-a-number")
            conn.endheaders()
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 400)
            self.assertFalse(data["ok"])
        finally:
            conn.close()

        # Oversized body (> 1MB) -> 413 without buffering giant payload
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest("POST", "/api/trade")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Origin", f"http://127.0.0.1:{self.port}")
            conn.putheader("Content-Length", str(server.MAX_BODY_BYTES + 10))
            conn.endheaders()
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 413)
            self.assertFalse(data["ok"])
        finally:
            conn.close()

        # Valid same-origin JSON request reaches route validation (400 from missing ticker, not 403/415)
        status, data = self._request("POST", "/api/trade", body='{"market":"TW","date":"2026-03-01"}', headers=valid_headers)
        self.assertEqual(status, 400)
        self.assertIn("股票代碼", data["error"])

        # Missing DATA_FILE on GET /api/data -> graceful 404 JSON
        with tempfile.TemporaryDirectory() as tmpdir:
            missing_path = Path(tmpdir) / "nonexistent.json"
            with mock.patch.object(server, "DATA_FILE", missing_path):
                status, data = self._request("GET", "/api/data")
                self.assertEqual(status, 404)
                self.assertFalse(data["ok"])
                self.assertIn("sheet_data.json", data["error"])


if __name__ == "__main__":
    unittest.main()
