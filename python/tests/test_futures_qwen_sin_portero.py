"""Maestro de historia larga SIN portero (``corta.portero_modo: acompana``) y su traspaso plano."""
import copy
import hashlib
import json
import os
import tempfile
import unittest
from unittest import mock

from balancita_engine import futures_qwen_corta as sheet
from balancita_engine import futures_qwen_live as live
from balancita_engine import futures_qwen_trader as qt
from test_futures_qwen_live import LIVE_CFG, make

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TRASPASO = os.path.join(ROOT, "config", "qwen-live-maestro-largo.json")
ACTIVA = os.path.join(ROOT, "config", "terminal-activa.json")
AHORA = qt.date_ms("2026-12-13")


def activa():
    with open(ACTIVA, encoding="utf-8") as handle:
        return json.load(handle)["config"]


def sin_portero(cfg):
    cfg = copy.deepcopy(cfg)
    cfg["corta"].pop("portero_autonomo", None)
    cfg["corta"]["portero_modo"] = "acompana"
    return cfg


class VotoAcompanaTests(unittest.TestCase):
    def lectura(self, score):
        cfg = sin_portero(LIVE_CFG)
        cfg["corta"].pop("portero", None)
        cfg["corta"].pop("portero_hash", None)
        env = make(self, cfg=cfg, db=self.enterContext(tempfile.TemporaryDirectory()))
        env.op.start()
        trader = env.op.traders["PF_ETHUSD"]
        at = trader.t[-1] + qt.BAR_MS
        with mock.patch.object(sheet.maestro, "score", return_value=score), \
                mock.patch("balancita_engine.futures_qwen_independent_gate.read", side_effect=AssertionError("no se lee el portero")):
            return sheet.readings(trader, at)

    def test_largo_corto_y_cero(self):
        largo, corto, cero = self.lectura(10.0), self.lectura(-10.0), self.lectura(0.0)
        self.assertEqual((largo["portero_direccion"], largo["portero_autonomo"]["chosen"]), (1, "LARGO"))
        self.assertEqual((corto["portero_direccion"], corto["portero_autonomo"]["chosen"]), (-1, "CORTO"))
        self.assertEqual((cero["portero_direccion"], cero["portero_autonomo"]["chosen"]), (0, "ESPERAR"))
        self.assertEqual(largo["portero_autonomo"]["modo"], "acompana")
        self.assertNotIn("model_sha256", largo["portero_autonomo"])
        self.assertTrue(largo["portero_si"] and corto["portero_si"] and not cero["portero_si"])
        self.assertEqual(sheet.formula_action(largo, None)[0], "LARGO")
        self.assertEqual(sheet.formula_action(corto, None)[0], "CORTO")
        self.assertEqual(sheet.formula_action(cero, None)[0], "ESPERAR")

    def test_flat_action_entra_con_maestro_fuerte_sin_portero(self):
        base = {"portero_direccion": 1, "portero_si": True, "noticias_si": False}
        self.assertEqual(sheet._flat_action(dict(base, veredicto=2))[0], "LARGO")
        self.assertEqual(sheet._flat_action(dict(base, veredicto=-2, portero_direccion=-1))[0], "CORTO")
        self.assertEqual(sheet._flat_action(dict(base, veredicto=1))[0], "ESPERAR")
        self.assertEqual(sheet._flat_action(dict(base, veredicto=0, portero_direccion=0, portero_si=False))[0], "ESPERAR")

    def test_no_carga_el_portero_legacy_y_el_modo_no_pisa_a_un_portero_autonomo(self):
        self.assertTrue(sheet.acompana({"portero_modo": "acompana"}))
        self.assertFalse(sheet.acompana({"portero_modo": "acompana", "portero_autonomo": {"path": "x", "sha256": "y"}}))
        self.assertFalse(sheet.acompana({}))


class TraspasoRealTests(unittest.TestCase):
    def pedido(self):
        with open(TRASPASO, "rb") as handle:
            return {"path": TRASPASO, "sha256": hashlib.sha256(handle.read()).hexdigest()}

    def test_el_traspaso_cambia_solo_nota_y_corta(self):
        origen = activa()
        destino = live.pending_config(origen, self.pedido())
        esperado = copy.deepcopy(origen["corta"])
        esperado.update(maestro="candidates/maestro-eth-larga-20260417.json", maestro_hash="06f122e9f217", portero_modo="acompana")
        del esperado["portero_autonomo"]
        self.assertEqual(destino["corta"], esperado)
        cambiadas = {k for k in set(origen) | set(destino) if origen.get(k) != destino.get(k)}
        self.assertEqual(cambiadas, {"note", "corta", "runtime"})
        self.assertEqual(destino["runtime"]["activation_request_sha256"], self.pedido()["sha256"])
        with open(TRASPASO, encoding="utf-8") as handle:
            self.assertEqual(json.load(handle)["base_config_hash"], qt.config_hash(origen))
        live.validate_activation(destino, now_ms=AHORA)
        teacher, keeper = sheet.formulas(destino, AHORA)
        self.assertEqual(teacher["provenance"]["fit_until_ms"], 1776556800000)
        self.assertIsNone(keeper)

    def test_validate_activation_acepta_y_rechaza(self):
        destino = live.pending_config(activa(), self.pedido())
        live.validate_activation(destino, now_ms=AHORA)
        # corte posterior a ahora
        with self.assertRaises(qt.TraderError):
            live.validate_activation(destino, now_ms=1776556800000 - 1)
        # sin funding exacto
        malo = copy.deepcopy(destino)
        malo["funding_model"] = qt.exact_funding.LEGACY_MODEL
        with self.assertRaises(qt.TraderError):
            live.validate_activation(malo, now_ms=AHORA)
        # corte posterior a la reserva, o etiquetas mal ordenadas
        for cambios in ({"fit_until_ms": qt.load_holdout_ms() + 1}, {"fit_until_ms": None},
                        {"last_label_end_ms": 1776556800000}, {"last_label_end_ms": 0}, {"last_label_end_ms": "x"}):
            teacher = copy.deepcopy(sheet.formulas(destino, AHORA)[0])
            teacher["provenance"].update(cambios)
            with self.subTest(cambios=cambios), mock.patch.object(sheet, "formulas", return_value=(teacher, None)), \
                    self.assertRaises(qt.TraderError):
                live.validate_activation(destino, now_ms=AHORA)
        # sin el modo y sin portero autónomo: no hay camino
        sin_modo = copy.deepcopy(destino)
        del sin_modo["corta"]["portero_modo"]
        with self.assertRaises(qt.TraderError):
            live.validate_activation(sin_modo, now_ms=AHORA)

    def test_el_camino_viejo_sigue_igual(self):
        live.validate_activation(activa(), now_ms=AHORA)


if __name__ == "__main__":
    unittest.main()
