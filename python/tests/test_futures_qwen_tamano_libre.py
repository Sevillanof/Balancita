"""``posiciones.base``: el tamaño de cada lugar sobre el saldo TOTAL (como siempre) o sobre el saldo LIBRE (opción nueva, apagada)."""
import copy
import unittest
from decimal import Decimal
from types import SimpleNamespace
from unittest import mock

from balancita_engine import futures_estrategias as est
from balancita_engine import futures_qwen_posiciones as pos
from balancita_engine import futures_qwen_reglas as reglas
from balancita_engine import futures_qwen_trader as qt
from test_futures_qwen_posiciones import Market, config

D = Decimal


def market(base=None, movement=True, balance="1000"):
    cfg = config(3)
    if base is not None:
        cfg["posiciones"]["base"] = base
    m = Market(cfg)
    m.trader.movement = SimpleNamespace(active=lambda _: movement)
    m.trader.notional = D(balance)
    return m


def three(m):
    m.looks(1, verdict=2)
    for _ in range(2):
        m.looks(1, verdict=0)
        m.looks(1, verdict=2)
    return [p.notional_usd for p in m.trader.positions]


class SettingsTests(unittest.TestCase):
    def test_without_the_key_it_is_the_old_base_and_the_hash_does_not_change(self):
        self.assertEqual(pos.settings(config(3))["base"], "saldo")
        self.assertEqual(pos.settings({})["base"], "saldo")
        self.assertIsNone(pos.describe(config(3)).get("base"))
        with_key = config(3)
        with_key["posiciones"]["base"] = "libre"
        self.assertEqual(pos.describe(with_key)["base"], "libre")
        self.assertNotEqual(qt.config_hash(with_key), qt.config_hash(config(3)))

    def test_only_saldo_or_libre(self):
        bad = config(3)
        bad["posiciones"]["base"] = "todo"
        with self.assertRaises(ValueError):
            pos.settings(bad)

    def test_libre_needs_a_whole_account(self):
        cfg = config(3, cuenta="parcial")
        cfg["posiciones"]["base"] = "libre"
        with self.assertRaises(qt.TraderError):
            qt.Trader(cfg, "PF_ETHUSD", None, None, key="t", entry_threshold=0.5)


class ReferenceTests(unittest.TestCase):
    def test_saldo_is_identical_to_no_key_to_the_cent(self):
        runs = []
        for base in (None, "saldo"):
            m = market(base)
            sizes = three(m)
            m.looks(2, verdict=0)
            runs.append((sizes, [(e.get("action"), e.get("trade_no")) for e in m.events if e["type"] == "decision"],
                         m.trader.notional))
        self.assertEqual(runs[0], runs[1])
        self.assertEqual(runs[0][0], [D("330")] * 3)


class LibreSizeTests(unittest.TestCase):
    def test_normal_follows_the_example(self):
        sizes = three(market("libre", movement=None))
        self.assertEqual([round(s) for s in sizes], [330, 221, 148])
        self.assertEqual(sizes[1], D("670") * D("0.33"))

    def test_movement_is_not_cut_to_one_place(self):
        sizes = three(market("libre", movement=True))
        self.assertEqual(sizes[0], D("495.00"))
        self.assertEqual([round(s) for s in sizes], [495, 250, 126])

    def test_calm_halves_each_place(self):
        sizes = three(market("libre", movement=False))
        self.assertEqual(sizes[0], D("165.00"))
        self.assertEqual([round(s) for s in sizes], [165, 138, 115])

    def test_never_more_than_the_whole_account_and_the_fee_stays_reserved(self):
        for movement in (True, None, False):
            m = market("libre", movement=movement, balance="1000")
            sizes = three(m)
            self.assertEqual(len(sizes), 3)
            self.assertLessEqual(sum(sizes) * (1 + qt.fee_rate("taker")), D("1000"))

    def test_a_tiny_free_balance_leaves_the_fee_out_of_the_size(self):
        m = market("libre", movement=True)
        m.looks(1, verdict=2)
        m.trader.notional = D("500")                       # 495 committed: 5 free
        m.looks(1, verdict=0)
        m.looks(1, verdict=2)
        second = m.trader.positions[-1]
        self.assertLessEqual(second.notional_usd * (1 + qt.fee_rate("taker")), D("5"))

    def test_the_pending_maker_order_reserves_its_balance(self):
        m = market("libre", movement=None)
        m.trader.pending_entry = {"notional": "300"}
        self.assertEqual(m.trader.committed_usd(), D("300"))
        with mock.patch.object(qt.Trader, "entry_block", lambda *a, **k: None):
            position = m.trader._open(m.trader.t[-1] + qt.BAR_MS, "LONG", 1, "controlled_test")
        self.assertEqual(position.notional_usd, D("700") * D("0.33"))
        self.assertEqual(m.trader.sizing_note["libre_antes_usd"], "700")

    def test_rule_c_multiplies_on_top(self):
        m = market("libre", movement=None)
        m.trader.reglas["C"] = True
        with mock.patch.object(qt.Trader, "_tendencia_at", lambda *a, **k: reglas.NEUTRO):
            m.looks(1, verdict=2)
        self.assertEqual(m.trader.position.notional_usd, D("165.00"))

    def test_the_auditor_note_names_the_base_and_the_free_balance(self):
        m = market("libre", movement=True)
        m.looks(1, verdict=2)
        summary = m.trader.positions_summary()
        self.assertEqual(summary["base"], "libre")
        self.assertEqual(summary["ultima_entrada"]["libre_antes_usd"], "1000")
        self.assertNotIn("base", market(None).trader.positions_summary())


class EstrategiasTests(unittest.TestCase):
    def test_it_is_a_knob_with_two_options_and_the_old_default(self):
        self.assertEqual(est.PERILLAS_PERMITIDAS["posiciones.base"][0], "base")
        est._validar_valor("posiciones.base", "libre", "x")
        with self.assertRaises(est.EstrategiaError):
            est._validar_valor("posiciones.base", "otro", "x")
        for fijo in ("posiciones.max", "posiciones.fraccion"):
            self.assertNotIn(fijo, est.PERILLAS_PERMITIDAS)
