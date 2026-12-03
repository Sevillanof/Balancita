"""Entrada maker de paper (3-dic-2026): la orden espera al precio de cierre de la mirada, se llena si una vela lo atraviesa, y si pasa la
espera entra a mercado o se cancela. Apagada, todo igual que hoy. Velas inventadas, sin red."""
import copy
import unittest
from decimal import Decimal
from unittest import mock

from balancita_engine import futures_qwen_corta as corta
from balancita_engine import futures_qwen_entrada_maker as em
from balancita_engine import futures_qwen_live as live
from balancita_engine import futures_qwen_trader as qt
from test_futures_qwen_posiciones import BAR, MIN, T0, Market, candle, config, decisions, readings

D = Decimal


def maker_config(espera=45, respaldo="mercado", places=3):
    cfg = config(places)
    cfg["entrada_maker"] = {"espera_min": espera, "respaldo": respaldo}
    return cfg


def step(m, high=None, low=None, close=None, verdict=None):
    """Una vela con máximo y mínimo propios (la ayuda de ``Market`` solo hace velas planas)."""
    close = m.price if close is None else close
    row = dict(candle(m.k, close), high=repr(close if high is None else high), low=repr(close if low is None else low))
    m.verdict = m.verdict if verdict is None else verdict
    with mock.patch.object(corta, "readings", lambda *a, **k: readings(m.verdict, m.keeper)), \
            mock.patch.object(corta, "check", lambda *a, **k: None), \
            mock.patch.object(qt.Trader, "state_text", lambda *a, **k: "ficha"):
        out = m.trader.feed(row)
    m.price = close
    m.k += 1
    m.events += out
    return out


def fills(events):
    return [e for e in events if e["type"] == "entrada_maker"]


class SettingsTests(unittest.TestCase):
    def test_off_and_validation(self):
        self.assertIsNone(em.settings({}))
        self.assertEqual(em.settings({"entrada_maker": {"espera_min": 45, "respaldo": "mercado"}}), {"espera_min": 45, "respaldo": "mercado"})
        for bad in ({"espera_min": 45}, {"espera_min": 7, "respaldo": "mercado"}, {"espera_min": 45, "respaldo": "x"},
                    {"espera_min": 500, "respaldo": "mercado"}, {"espera_min": True, "respaldo": "mercado"}):
            with self.assertRaises(ValueError):
                em.settings({"entrada_maker": bad})

    def test_it_needs_several_places(self):
        with self.assertRaises(qt.TraderError):
            qt.Trader(maker_config(places=1), "PF_ETHUSD", None, entry_threshold=0.5)

    def test_the_condition_is_strict(self):
        self.assertTrue(em.reached("LONG", 100.0, 101.0, 99.9))
        self.assertFalse(em.reached("LONG", 100.0, 101.0, 100.0))
        self.assertTrue(em.reached("SHORT", 100.0, 100.1, 99.0))
        self.assertFalse(em.reached("SHORT", 100.0, 100.0, 99.0))


class OrderTests(unittest.TestCase):
    def pending(self, **kw):
        m = Market(maker_config(**kw))
        m.looks(1, verdict=2)
        return m

    def test_the_signal_leaves_a_waiting_order_not_a_position(self):
        m = self.pending()
        self.assertEqual(m.trader.positions, [])
        self.assertEqual(m.trader.pending_entry["side"], "LONG")
        dec = decisions(m.events)[-1]
        self.assertIsNone(dec["trade_no"])
        self.assertEqual(dec["formula"]["entrada_maker"]["estado"], "esperando")

    def test_the_waiting_order_reserves_a_place_and_blocks_other_entries(self):
        m = self.pending()
        self.assertGreater(m.trader.committed_usd(), 0)
        self.assertEqual(m.trader.entry_block(0, "LONG")[1], em.KIND_PENDIENTE)

    def test_it_fills_at_the_limit_when_a_candle_goes_through_it(self):
        m = self.pending()
        step(m, low=99.0)                                           # 100 -> low 99: atraviesa
        out = fills(m.events)
        self.assertEqual([e["estado"] for e in out], ["llena"])
        pos = m.trader.positions[0]
        self.assertEqual(pos.entry_px, D("100.0"))                  # al precio de la orden, sin impacto
        self.assertTrue(pos.entry_maker)
        self.assertIsNone(m.trader.pending_entry)

    def test_touching_the_price_does_not_fill(self):
        m = self.pending()
        step(m, low=100.0)
        self.assertEqual(m.trader.positions, [])
        self.assertIsNotNone(m.trader.pending_entry)

    def test_the_maker_entry_pays_the_maker_fee_on_that_leg(self):
        m = self.pending()
        step(m, low=99.0)
        pos = m.trader.positions[0]
        done = qt.settle("PF_ETHUSD", pos, 100.0, "strategy_exit", pos.entry_ms + 3600_000, None, pos.notional_usd)
        pos.entry_maker = False
        taker = qt.settle("PF_ETHUSD", pos, 100.0, "strategy_exit", pos.entry_ms + 3600_000, None, pos.notional_usd)
        self.assertLess(done["fees_usd"], taker["fees_usd"])

    def test_after_the_wait_it_falls_back_to_market(self):
        m = self.pending(espera=15)
        for _ in range(3):
            step(m)                                                  # nunca atraviesa
        out = fills(m.events)
        self.assertEqual([e["estado"] for e in out], ["mercado"])
        pos = m.trader.positions[0]
        self.assertFalse(pos.entry_maker)
        self.assertGreater(pos.entry_px, D("100"))                  # compra con impacto, como hoy

    def test_after_the_wait_it_can_cancel(self):
        m = self.pending(espera=15, respaldo="cancelar")
        for _ in range(3):
            step(m)
        self.assertEqual([e["estado"] for e in fills(m.events)], ["cancelada"])
        self.assertEqual(m.trader.positions, [])
        self.assertIsNone(m.trader.pending_entry)

    def test_the_order_survives_a_restart(self):
        m = self.pending()
        memo = m.trader.memo()
        other = Market(maker_config())
        other.trader.load_memo(memo)
        self.assertEqual(other.trader.pending_entry, m.trader.pending_entry)

    def test_the_position_keeps_its_maker_flag_when_stored(self):
        m = self.pending()
        step(m, low=99.0)
        back = live.position_from_json(live.position_to_json(m.trader.positions[0]))
        self.assertTrue(back.entry_maker)


class OffIsAsTodayTests(unittest.TestCase):
    def test_without_the_key_the_entry_is_immediate(self):
        m = Market(config(3))
        m.looks(1, verdict=2)
        self.assertEqual(len(m.trader.positions), 1)
        self.assertFalse(m.trader.positions[0].entry_maker)
        self.assertIsNone(m.trader.pending_entry)


if __name__ == "__main__":
    unittest.main()
