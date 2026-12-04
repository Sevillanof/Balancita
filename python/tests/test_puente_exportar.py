"""Puente de datos y maestro (``puente_exportar``): solo lectura, filtro de fechas, columnas ``futuro_`` al final, vacío en vez de 0, aportes que suman
el puntaje del maestro, hash del maestro distinto y flujo que mira al futuro. Bases SQLite sintéticas en un directorio temporal; sin red."""
import contextlib
import csv
import hashlib
import io
import json
import math
import os
import shutil
import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone

from balancita_engine import futures_auditor as aud
from balancita_engine import futures_qwen_maestro as maestro_formula
from balancita_engine import puente_exportar as puente

PRODUCT = "PF_ETHUSD"
MIN = 60_000
HOUR = 60 * MIN
BUCKET = 15 * MIN


def utc(texto):
    return int(datetime.strptime(texto, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp() * 1000)


T_VIEJA = utc("2026-10-31 23:45")        # bloque 2 de la reserva: no se exporta
T_ENTRADA = utc("2026-11-02 17:30")      # 18:30 en Madrid
T_MANTIENE = T_ENTRADA + BUCKET
T_OTRO_HASH = T_ENTRADA + 2 * BUCKET
T_SIN_NADA = T_ENTRADA + 3 * BUCKET
T_SALIDA = T_ENTRADA + 4 * BUCKET
T_TARDE = utc("2026-11-10 12:00")

COEF = {"ret_7d": 0.05, "z_7d": -0.04, "ret_24h": -0.12, "z_24h": 0.11, "ret_4h": 0.004, "z_4h": 0.03, "ret_1h": -0.009, "z_1h": -0.002,
        "move15_n": -0.014, "pos24": -0.084, "pos7": -0.016, "since_diff": -0.099, "area_signed": 0.033, "area_out": 0.003, "strength": 0.016}
SD = {"ret_7d": 0.0856, "z_7d": 1.027, "ret_24h": 0.0314, "z_24h": 0.875, "ret_4h": 0.0127, "z_4h": 0.936, "ret_1h": 0.00645, "z_1h": 0.973,
      "move15_n": 1.002, "pos24": 0.519, "pos7": 0.541, "since_diff": 13.49, "area_signed": 0.378, "area_out": 3.615, "strength": 0.971}
HECHOS = {"ret_7d": 0.02, "z_7d": 0.4, "ret_24h": -0.0052, "z_24h": -0.3, "ret_4h": -0.0104, "z_4h": -1.1, "ret_1h": -0.0043, "z_1h": -0.7,
          "move15_n": 0.2, "pos24": -0.76, "pos7": -0.2, "since_diff": 5.0, "area_signed": -0.3, "area_out": 1.2, "strength": 0.0,
          "vol1h": 0.004, "vol24": 0.02, "realized": 0.018, "range24": 0.03, "range7": 0.08}


def maestro_juguete(**extra):
    coef, sd = dict(COEF), dict(SD)
    for nombre, valor in extra.items():
        coef[nombre], sd[nombre] = valor, 1.5
    return {"schema": "balancita-qwen-lora-maestro.v1", "plazo_min": 720, "umbrales": {"flojo": 0.11, "fuerte": 0.19}, "sd": sd,
            "coeficientes": coef}


def archivo_sha(path):
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def leer_texto(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def leer_csv(path):
    with open(path, encoding="utf-8", newline="") as handle:
        filas = list(csv.reader(handle))
    return filas[0], [dict(zip(filas[0], fila)) for fila in filas[1:]]


class PuenteCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.live = os.path.join(self.tmp, "datos", "live.sqlite")
        os.makedirs(os.path.dirname(self.live))
        self.auditor = os.path.join(os.path.dirname(self.live), "auditor.sqlite")
        self.salida = os.path.join(self.tmp, "puente")
        self.teacher = maestro_juguete()
        self.hash = maestro_formula.teacher_hash(self.teacher)
        self.maestro = os.path.join(self.tmp, "maestro.json")
        with open(self.maestro, "w", encoding="utf-8") as handle:
            json.dump(self.teacher, handle)
        self.armar_bases()

    # --- bases sintéticas (el esquema del auditor sale de ``futures_auditor._open``, solo en este directorio temporal)

    def armar_bases(self):
        with contextlib.closing(sqlite3.connect(self.live)) as live:
            live.executescript("""
                CREATE TABLE decisions(product TEXT NOT NULL, bucket_ms INTEGER NOT NULL, t_ms INTEGER NOT NULL, formula_json TEXT);
                CREATE TABLE trades(product TEXT NOT NULL, trade_no INTEGER NOT NULL, status TEXT NOT NULL, side TEXT NOT NULL,
                  entry_ms INTEGER NOT NULL, exit_ms INTEGER, entry_px TEXT, exit_px TEXT, net_bp REAL, net_usd TEXT, closed_by TEXT,
                  exit_reason TEXT, entry_reason TEXT, PRIMARY KEY(product, trade_no));""")
            for t in (T_VIEJA, T_ENTRADA, T_MANTIENE, T_OTRO_HASH, T_SIN_NADA, T_SALIDA, T_TARDE, T_SALIDA + 7 * BUCKET):
                live.execute("INSERT INTO decisions VALUES(?,?,?,?)", (PRODUCT, t - BUCKET, t, "{}"))
            live.executemany("INSERT INTO trades VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", [
                (PRODUCT, 1, "closed", "LONG", T_VIEJA, T_VIEJA + HOUR, "2000", "2010", 40.0, "4.0", "formula", "maestro_vuelta", "maestro"),
                (PRODUCT, 2, "closed", "LONG", T_ENTRADA, T_SALIDA, "2100.5", "2120.25", 97.0, "9.7", "formula", "maestro_vuelta", "maestro fuerte"),
                (PRODUCT, 3, "open", "SHORT", T_TARDE, None, "2200", None, None, None, None, None, "maestro fuerte")])
            live.commit()
        with contextlib.closing(aud._open(self.live)) as db:
            with db:
                self.mirada(db, T_VIEJA, "ENTRAR", trade_no=1)
                self.mirada(db, T_ENTRADA, "ENTRAR", trade_no=2, cond={"motivo": "maestro fuerte y portero a favor", "mercado": {
                    "ret_1h": -0.0043, "ret_4h": -0.0104, "ret_24h": -0.0052, "pos24": -0.76, "volatilidad": "NORMAL", "vol1h": 0.004,
                    "vwap_desde_00utc_pct": -1.21, "strength_btc": -0.14}, "libro": {"desequilibrio": 0.1, "spread_bp": 2.5},
                    "posicionamiento": {"funding_bp": 0.4}, "noticias": {"prioridad": "fuerte"}},
                    despues={"lado_ref": 1, "mov_30m": 10.0, "mov_1h": -5.0, "mov_36h": 120.0, "mfe_36h": 123.0, "mae_36h": -94.0, "hasta_ms": T_ENTRADA + 36 * HOUR},
                    veredictos={"12h": {"acerto": True, "costo_error_pb": 0.0, "valor_pb": 80.0}, "36h": {"acerto": False, "costo_error_pb": 12.5, "valor_pb": -12.5}},
                    resuelto_ms=T_ENTRADA + 40 * HOUR, portero=(1, 0.69, 0.5), puntaje=self.puntaje(HECHOS))
                self.mirada(db, T_MANTIENE, "MANTENER", trade_no=2, estado="en_posicion", puntaje=0.3)
                self.mirada(db, T_OTRO_HASH, "MANTENER", trade_no=2, estado="en_posicion", puntaje=self.puntaje(HECHOS))
                self.mirada(db, T_SIN_NADA, "NO_ENTRAR_maestro", puntaje=None, maestro=None)
                self.mirada(db, T_SALIDA, "SALIR_vuelta", trade_no=2, estado="en_posicion")
                self.mirada(db, T_TARDE, "ENTRAR", trade_no=3)
                self.hechos(db, T_ENTRADA, HECHOS, self.hash)
                self.hechos(db, T_MANTIENE, HECHOS, self.hash)               # puntaje guardado distinto de la suma de aportes
                self.hechos(db, T_OTRO_HASH, HECHOS, "ffffffffffff")         # otro maestro
                self.flujo(db, T_ENTRADA, fin_ms=T_ENTRADA - MIN)
                self.flujo(db, T_MANTIENE, fin_ms=T_MANTIENE + MIN)          # mira al futuro
                db.execute("INSERT INTO propuestas(product, bucket_ms, t_ms, lado, inicio_episodio, estado, motivo_bloqueo, version) "
                           "VALUES(?,?,?,?,?,?,?,?)", (PRODUCT, T_TARDE - BUCKET, T_TARDE, 1, 1, "bloqueada", "lugares_ocupados", aud.VERSION))
                for t, evento, voto in ((T_ENTRADA, "abre", 2), (T_MANTIENE, "mantiene", 1), (T_OTRO_HASH, "mantiene", 0),
                                        (T_SALIDA, "cierra", -1)):
                    db.execute("INSERT INTO mirada_operaciones(product, bucket_ms, trade_no, t_ms, lado, evento, maestro_lado, version) VALUES(?,?,?,?,?,?,?,?)",
                               (PRODUCT, t - BUCKET, 2, t, 1, evento, voto, aud.VERSION))
                db.execute("INSERT INTO resultados_operacion(product, trade_no, lado, entry_ms, exit_ms, neto_pb, neto_usd, mfe_hl_pb, mae_hl_pb, version) "
                           "VALUES(?,?,?,?,?,?,?,?,?,?)", (PRODUCT, 2, 1, T_ENTRADA, T_SALIDA, 97.5, 9.75, 130.0, -90.0, aud.VERSION))
                db.execute("INSERT INTO miradas_perdidas(product, bucket_ms, t_ms, motivo, estado, registrada_ms, version) VALUES(?,?,?,?,?,?,?)",
                           (PRODUCT, T_ENTRADA + 9 * BUCKET, T_ENTRADA + 10 * BUCKET, "proceso_detenido", "plana", T_TARDE, aud.VERSION))

    def puntaje(self, hechos):
        return maestro_formula.score(self.teacher, hechos)

    def mirada(self, db, t, accion, trade_no=None, estado="plana", puntaje=0.59, maestro=2, cond=None, despues=None, veredictos=None,
               resuelto_ms=None, portero=(None, None, None)):
        veredictos = veredictos or {}
        db.execute(
            "INSERT INTO miradas(product, bucket_ms, t_ms, estado, accion, maestro, puntaje, umbral_flojo, umbral_fuerte, portero_si, portero_p, "
            "portero_umbral, lado_posicion, horas_en_posicion, neto_ahora_pb, trade_no, condiciones_json, despues_json, veredicto_12h_json, "
            "veredicto_24h_json, veredicto_36h_json, resuelto_ms, version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (PRODUCT, t - BUCKET, t, estado, accion, maestro, puntaje, 0.23, 0.44, portero[0], portero[1], portero[2], 1 if trade_no else 0, None,
             None, trade_no, json.dumps(cond if cond is not None else {"motivo": None, "mercado": None}),
             None if despues is None else json.dumps(despues),
             *(None if h not in veredictos else json.dumps(veredictos[h]) for h in ("12h", "24h", "36h")), resuelto_ms, aud.VERSION))

    def hechos(self, db, t, hechos, maestro_hash):
        db.execute("INSERT INTO hechos_mirada(product, bucket_ms, t_ms, hechos_json, puntaje, veredicto, maestro_hash, version) VALUES(?,?,?,?,?,?,?,?)",
                   (PRODUCT, t - BUCKET, t, json.dumps(hechos), self.puntaje(hechos) if t != T_MANTIENE else 0.3, 2, maestro_hash, aud.VERSION))

    def flujo(self, db, t, fin_ms):
        db.execute("INSERT INTO flujo_mirada(product, bucket_ms, t_ms, fin_ms, oi, comprador_30m, vendedor_30m, delta_30m, liquidaciones_30m, oi_pct_30m, "
                   "comprador_1h, hueco, motivo_hueco, version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                   (PRODUCT, t - BUCKET, t, fin_ms, 1500.0, 2.19e6, 2.19e6, 0.0, 15_000.0, 0.5, 4.4e6, 1, "cvd_4h:239/240", "flujo.v1"))

    def exportar(self, **kwargs):
        kwargs.setdefault("maestro", self.maestro)
        return puente.exportar(self.live, self.salida, auditor=self.auditor, **kwargs)

    def miradas(self, **kwargs):
        self.exportar(**kwargs)
        return leer_csv(os.path.join(self.salida, "miradas.csv"))

    def fila(self, filas, t_ms):
        return next(f for f in filas if f["t_ms"] == str(t_ms))


class SoloLectura(PuenteCase):
    def test_las_bases_quedan_identicas_bit_a_bit_y_no_aparecen_archivos(self):
        antes = {p: archivo_sha(p) for p in (self.live, self.auditor)}
        carpeta = sorted(os.listdir(os.path.dirname(self.live)))
        self.exportar()
        self.assertEqual({p: archivo_sha(p) for p in antes}, antes)
        self.assertEqual(sorted(os.listdir(os.path.dirname(self.live))), carpeta)
        self.assertEqual(sorted(os.listdir(self.salida)), sorted(puente.ARCHIVOS))

    def test_un_intento_de_escritura_falla(self):
        for ruta in (self.live, self.auditor):
            with contextlib.closing(puente.abrir_solo_lectura(ruta)) as db:
                for sql in ("CREATE TABLE x(a)", "DELETE FROM decisions" if ruta == self.live else "DELETE FROM miradas"):
                    with self.assertRaises(sqlite3.OperationalError):
                        db.execute(sql)

    def test_base_inexistente_no_se_crea(self):
        faltante = os.path.join(self.tmp, "no-esta.sqlite")
        with self.assertRaises(puente.PuenteError):
            puente.exportar(self.live, self.salida, auditor=faltante, maestro=self.maestro)
        self.assertFalse(os.path.exists(faltante))

    def test_auditor_por_defecto_junto_a_live(self):
        puente.exportar(self.live, self.salida, maestro=self.maestro)
        self.assertTrue(os.path.exists(os.path.join(self.salida, "miradas.csv")))


class Fechas(PuenteCase):
    def test_por_defecto_no_exporta_antes_del_1_nov(self):
        _, filas = self.miradas()
        tiempos = {int(f["t_ms"]) for f in filas}
        self.assertNotIn(T_VIEJA, tiempos)
        self.assertEqual(min(tiempos), T_ENTRADA)
        _, ops = leer_csv(os.path.join(self.salida, "operaciones.csv"))
        self.assertEqual([o["trade_no"] for o in ops], ["2", "3"])

    def test_desde_posterior_y_hasta_incluye_todo_el_dia(self):
        _, filas = self.miradas(desde="2026-11-03")
        self.assertEqual([int(f["t_ms"]) for f in filas], [T_TARDE])
        _, filas = self.miradas(hasta="2026-11-02")
        self.assertEqual(max(int(f["t_ms"]) for f in filas), T_SALIDA)
        _, ops = leer_csv(os.path.join(self.salida, "operaciones.csv"))
        self.assertEqual([o["trade_no"] for o in ops], ["2"])

    def test_desde_anterior_a_la_reserva_se_rechaza(self):
        with self.assertRaises(puente.PuenteError):
            self.exportar(desde="2026-10-29")
        self.assertFalse(os.path.exists(self.salida))
        with contextlib.redirect_stderr(io.StringIO()) as errores:
            codigo = puente.main(["--live", self.live, "--salida", self.salida, "--desde", "2026-10-31", "--maestro", self.maestro])
        self.assertEqual(codigo, 2)
        self.assertIn("bloque 2 de la reserva", errores.getvalue())

    def test_fechas_mal_escritas(self):
        with self.assertRaises(puente.PuenteError):
            self.exportar(desde="01/11/2026")
        with self.assertRaises(puente.PuenteError):
            self.exportar(desde="2026-11-05", hasta="2026-11-02")


class Columnas(PuenteCase):
    def comprobar_futuro_al_final(self, nombres):
        primero = next(i for i, n in enumerate(nombres) if n.startswith("futuro_"))
        self.assertTrue(all(n.startswith("futuro_") for n in nombres[primero:]), nombres[primero:])
        self.assertFalse(any(n.startswith("futuro_") for n in nombres[:primero]))

    def test_los_futuro_van_todos_al_final(self):
        self.exportar()
        for archivo, definidas in (("miradas.csv", puente.MIRADAS_COLUMNAS), ("operaciones.csv", puente.OPERACIONES_COLUMNAS)):
            encabezado, _ = leer_csv(os.path.join(self.salida, archivo))
            self.assertEqual(encabezado, [c[0] for c in definidas])
            self.assertEqual(len(set(encabezado)), len(encabezado))
            self.comprobar_futuro_al_final(encabezado)
            self.assertEqual({g for _, g, _ in definidas if g == puente.G_FUTURO}, {puente.G_FUTURO})

    def test_los_grupos_de_miradas_van_en_el_orden_pedido(self):
        orden = []
        for _, grupo, _ in puente.MIRADAS_COLUMNAS:
            if not orden or orden[-1] != grupo:
                orden.append(grupo)
        self.assertEqual(orden, [puente.G_TIEMPO, puente.G_DECISION, puente.G_MAESTRO, puente.G_PORTERO, puente.G_PESO, puente.G_VIO,
                                 puente.G_NOMIRA, puente.G_FUTURO])

    def test_las_filas_traen_lo_de_la_mirada(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_ENTRADA)
        self.assertEqual((f["hora_madrid"], f["dia_semana"], f["fin_de_semana"]), ("2026-11-02T18:30:00+01:00", "lunes", "0"))
        self.assertEqual((f["accion"], f["motivo"], f["trade_no"], f["maestro"], f["portero_si"], f["portero_p"]),
                         ("ENTRAR", "maestro fuerte y portero a favor", "2", "2", "1", "0.69"))
        self.assertEqual((f["ret_1h"], f["volatilidad"], f["vwap_desde_00utc_pct"], f["strength_btc"]), ("-0.0043", "NORMAL", "-1.21", "-0.14"))
        self.assertEqual((f["libro_desequilibrio"], f["libro_spread_pb"], f["funding_pb"], f["noticias_prioridad"]), ("0.1", "2.5", "0.4", "fuerte"))
        self.assertEqual((f["futuro_mov_30m"], f["futuro_mfe_36h"], f["futuro_mae_36h"], f["futuro_lado_ref"]), ("10.0", "123.0", "-94.0", "1"))
        self.assertEqual((f["futuro_veredicto_12h_acerto"], f["futuro_veredicto_36h_acerto"], f["futuro_veredicto_36h_costo_pb"]), ("1", "0", "12.5"))
        self.assertEqual(self.fila(filas, T_TARDE)["propuesta_estado"], "bloqueada")
        self.assertEqual(self.fila(filas, T_TARDE)["motivo_bloqueo"], "lugares_ocupados")

    def test_sin_dato_es_vacio_y_nunca_cero(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_SIN_NADA)
        for nombre in ("maestro", "puntaje", "motivo", "ret_1h", "volatilidad", "strength", "strength_btc", "vwap_desde_00utc_pct", "libro_desequilibrio",
                       "funding_pb", "pesa1_hecho", "pesa1_aporte", "pesa_resto", "maestro_coincide", "flujo_delta_30m", "flujo_oi", "flujo_hueco",
                       "flujo_comprador_4h", "futuro_mov_1h", "futuro_mfe_36h", "futuro_veredicto_12h_acerto", "futuro_resuelto_ms",
                       "horas_en_posicion", "neto_ahora_pb", "trade_no", "portero_si", "propuesta_estado"):
            self.assertEqual(f[nombre], "", nombre)
        # un hecho de la ficha que vale 0.0 por imputación (strength sin dato) no se copia como 0 a la columna de strength
        _, filas = self.miradas()
        self.assertEqual(self.fila(filas, T_ENTRADA)["strength"], "")
        # y lo que falta dentro de una mirada con datos tampoco: el flujo de la entrada no guardó 4 h ni oi_cambio
        self.assertEqual(self.fila(filas, T_ENTRADA)["flujo_comprador_4h"], "")
        self.assertEqual(self.fila(filas, T_ENTRADA)["flujo_oi_cambio_30m"], "")
        self.assertEqual(self.fila(filas, T_ENTRADA)["flujo_delta_30m"], "0.0")      # un 0 real guardado sí se conserva

    def test_base_sin_tablas_opcionales_no_rompe(self):
        with contextlib.closing(sqlite3.connect(self.auditor)) as db:
            for tabla in ("hechos_mirada", "flujo_mirada", "propuestas", "miradas_perdidas", "resultados_operacion"):
                db.execute("DROP TABLE " + tabla)
            db.commit()
        _, filas = self.miradas()
        self.assertEqual(len(filas), 6)
        self.assertEqual(self.fila(filas, T_ENTRADA)["pesa1_hecho"], "")
        leeme = leer_texto(os.path.join(self.salida, "LEEME.md"))
        self.assertIn("hechos_mirada", leeme)
        _, ops = leer_csv(os.path.join(self.salida, "operaciones.csv"))
        self.assertEqual(ops[0]["futuro_neto_pb"], "97.0")        # sin resultados_operacion, el neto sale de trades


class QuePeso(PuenteCase):
    def test_los_aportes_suman_el_puntaje_de_score(self):
        extra = maestro_juguete(strength_btc=0.2, premium_bp=-0.1, funding_bp=0.3)
        hechos = dict(HECHOS, strength_btc=-0.4, premium_bp=2.0, funding_bp=1.5)
        for teacher, row in ((self.teacher, HECHOS), (extra, hechos), (extra, HECHOS)):
            partes = puente.aportes(teacher, row)
            self.assertTrue(math.isclose(math.fsum(partes.values()), maestro_formula.score(teacher, row), rel_tol=0, abs_tol=1e-12))
            for hecho, aporte in partes.items():
                self.assertEqual(aporte, teacher["coeficientes"][hecho] * row[hecho] / teacher["sd"][hecho])
        # con el maestro de ETH, los hechos extra que están cuentan; los que no están, no
        self.assertIn("funding_bp", puente.aportes(extra, hechos))
        self.assertNotIn("funding_bp", puente.aportes(extra, HECHOS))

    def test_el_maestro_real_del_repo_tambien_suma(self):
        real = maestro_formula.load()
        partes = puente.aportes(real, HECHOS)
        self.assertTrue(math.isclose(math.fsum(partes.values()), maestro_formula.score(real, HECHOS), abs_tol=1e-12))

    def test_el_csv_trae_los_tres_mayores_con_signo_y_el_resto(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_ENTRADA)
        self.assertEqual(f["maestro_coincide"], "1")
        partes = puente.aportes(self.teacher, HECHOS)
        esperado = sorted(partes.items(), key=lambda i: (-abs(i[1]), i[0]))[:3]
        self.assertEqual([f["pesa{}_hecho".format(i)] for i in (1, 2, 3)], [h for h, _ in esperado])
        self.assertEqual([float(f["pesa{}_aporte".format(i)]) for i in (1, 2, 3)], [a for _, a in esperado])
        total = sum(float(f["pesa{}_aporte".format(i)]) for i in (1, 2, 3)) + float(f["pesa_resto"])
        self.assertAlmostEqual(total, self.puntaje(HECHOS), places=9)
        self.assertEqual(f["pesa1_hecho"], "pos24")           # -0,084 x -0,76 / 0,519 = +0,123: el mayor en valor absoluto

    def test_hash_del_maestro_distinto_deja_vacio_y_marca_cero(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_OTRO_HASH)
        self.assertEqual(f["maestro_coincide"], "0")
        for nombre in ("pesa1_hecho", "pesa1_aporte", "pesa2_hecho", "pesa2_aporte", "pesa3_hecho", "pesa3_aporte", "pesa_resto"):
            self.assertEqual(f[nombre], "", nombre)
        self.assertEqual(f["puntaje"], str(self.puntaje(HECHOS)))        # el puntaje guardado de la mirada no se toca
        self.assertNotEqual(self.fila(filas, T_ENTRADA)["pesa1_hecho"], "")

    def test_otro_maestro_cargado_deja_todas_las_filas_en_cero(self):
        otro = os.path.join(self.tmp, "otro.json")
        with open(otro, "w", encoding="utf-8") as handle:
            json.dump(maestro_juguete(funding_bp=0.5), handle)
        _, filas = self.miradas(maestro=otro)
        self.assertEqual({f["maestro_coincide"] for f in filas if f["maestro_coincide"]}, {"0"})
        self.assertTrue(all(f["pesa1_hecho"] == "" for f in filas))

    def test_suma_distinta_del_puntaje_guardado_no_se_muestra(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_MANTIENE)                     # hash igual, pero los hechos no dan el puntaje guardado
        self.assertEqual((f["maestro_coincide"], f["pesa1_hecho"]), ("0", ""))

    def test_sin_hechos_guardados_coincide_queda_vacio(self):
        _, filas = self.miradas()
        self.assertEqual(self.fila(filas, T_SALIDA)["maestro_coincide"], "")


class Flujo(PuenteCase):
    def test_flujo_que_termina_despues_de_la_mirada_se_descarta(self):
        _, filas = self.miradas()
        f = self.fila(filas, T_MANTIENE)
        for nombre in ("flujo_comprador_30m", "flujo_vendedor_30m", "flujo_delta_30m", "flujo_liquidaciones_30m", "flujo_oi_pct_30m",
                       "flujo_comprador_1h", "flujo_oi", "flujo_fin_ms"):
            self.assertEqual(f[nombre], "", nombre)
        self.assertEqual(f["flujo_hueco"], "1")
        self.assertIn("fin_ms_posterior_a_t_ms", f["flujo_motivo_hueco"])
        self.assertIn("cvd_4h:239/240", f["flujo_motivo_hueco"])        # se conserva el motivo que ya traía

    def test_flujo_valido_pasa_y_se_cuenta_lo_descartado(self):
        resumen = self.exportar()
        _, filas = leer_csv(os.path.join(self.salida, "miradas.csv"))
        f = self.fila(filas, T_ENTRADA)
        self.assertEqual((f["flujo_comprador_30m"], f["flujo_liquidaciones_30m"], f["flujo_fin_ms"]), ("2190000.0", "15000.0", str(T_ENTRADA - MIN)))
        self.assertEqual(resumen["flujos_descartados"], 1)
        self.assertLessEqual(int(f["flujo_fin_ms"]), int(f["t_ms"]))

    def test_flujo_de_otra_mirada_tampoco_vale(self):
        valor, descartado = puente._flujo_de_mirada(T_ENTRADA, {"t_ms": T_ENTRADA + BUCKET, "fin_ms": T_ENTRADA, "comprador_30m": 5.0})
        self.assertTrue(descartado)
        self.assertIsNone(valor["flujo_comprador_30m"])


class Operaciones(PuenteCase):
    def test_operacion_cerrada_con_enlaces_votos_y_futuro(self):
        self.exportar()
        _, ops = leer_csv(os.path.join(self.salida, "operaciones.csv"))
        o = ops[0]
        self.assertEqual((o["trade_no"], o["lado"], o["entry_ms"], o["entry_hora_madrid"], o["entry_px"]), ("2", "1", str(T_ENTRADA),
                                                                                                             "2026-11-02T18:30:00+01:00", "2100.5"))
        self.assertEqual((o["mirada_entrada_t_ms"], o["puntaje_entrada"], o["portero_p_entrada"]), (str(T_ENTRADA), repr(self.puntaje(HECHOS)), "0.69"))
        self.assertEqual((o["entrada_flujo_comprador_30m"], o["entrada_flujo_vendedor_30m"], o["entrada_flujo_delta_30m"],
                          o["entrada_flujo_liquidaciones_30m"], o["entrada_flujo_oi_pct_30m"]), ("2190000.0", "2190000.0", "0.0", "15000.0", "0.5"))
        self.assertEqual((o["futuro_estado"], o["futuro_exit_ms"], o["futuro_horas"], o["futuro_mirada_salida_t_ms"]),
                         ("cerrada", str(T_SALIDA), "1.0", str(T_SALIDA)))
        self.assertEqual((o["futuro_motivo_cierre"], o["futuro_motivo_salida"], o["futuro_exit_px"]), ("formula", "maestro_vuelta", "2120.25"))
        self.assertEqual(o["futuro_voto_maestro_por_mirada"], "+2|+1|0|-1")
        self.assertEqual(o["futuro_primera_mirada_no_a_favor_ms"], str(T_OTRO_HASH))
        self.assertEqual((o["futuro_neto_pb"], o["futuro_neto_usd"], o["futuro_mfe_pb"], o["futuro_mae_pb"], o["futuro_mfe_mae_fuente"]),
                         ("97.5", "9.75", "130.0", "-90.0", "velas_hl"))

    def test_operacion_abierta_deja_vacio_lo_que_no_se_sabe(self):
        self.exportar()
        _, ops = leer_csv(os.path.join(self.salida, "operaciones.csv"))
        o = next(x for x in ops if x["trade_no"] == "3")
        self.assertEqual((o["lado"], o["futuro_estado"]), ("-1", "abierta"))
        for nombre in ("futuro_exit_ms", "futuro_horas", "futuro_neto_pb", "futuro_neto_usd", "futuro_mfe_pb", "futuro_mae_pb", "futuro_mirada_salida_t_ms",
                       "futuro_voto_maestro_por_mirada", "futuro_motivo_cierre", "futuro_exit_px", "entrada_flujo_delta_30m", "futuro_mfe_mae_fuente"):
            self.assertEqual(o[nombre], "", nombre)
        self.assertEqual(o["mirada_entrada_t_ms"], str(T_TARDE))


class Archivos(PuenteCase):
    def test_leeme_y_cobertura(self):
        resumen = self.exportar()
        leeme = leer_texto(os.path.join(self.salida, "LEEME.md"))
        cobertura = leer_texto(os.path.join(self.salida, "cobertura.md"))
        self.assertIn(self.hash, leeme)
        self.assertIn(aud.VERSION, leeme)
        self.assertIn("no decide nada ni autoriza ninguna regla", leeme)
        self.assertIn("**Nunca se usan como entrada de una regla**", leeme)
        self.assertIn("Filas en `miradas.csv`: 6", leeme)
        self.assertIn("2026-11-02 18:30", leeme)
        for nombre, _, _ in puente.MIRADAS_COLUMNAS + puente.OPERACIONES_COLUMNAS:
            self.assertIn("- `{}`:".format(nombre), leeme)
            self.assertIn("| `{}` |".format(nombre), cobertura)
        self.assertIn("| `flujo_delta_30m` | lo que el maestro NO mira | 1 | 16.7 % | 2026-11-02 18:30 |", cobertura)
        self.assertIn("## huecos", cobertura)
        self.assertEqual(resumen["miradas"], 6)

    def test_huecos_cuentan_perdidas_y_decisiones_sin_mirada_por_dia(self):
        self.exportar()
        cobertura = leer_texto(os.path.join(self.salida, "cobertura.md"))
        huecos = cobertura.split("## huecos")[1]
        self.assertIn("| día | miradas exportadas | miradas perdidas | decisiones sin mirada |", huecos)
        # 2-nov (Madrid): 5 miradas, 1 perdida (21:00) y 1 decisión sin mirada (21:15); 10-nov: 1 mirada
        self.assertIn("| 2026-11-02 | 5 | 1 | 1 |", huecos)
        self.assertRegex(huecos, r"\| 2026-11-10 \| 1 \| 0 \| 0 \|")

    def test_main_sale_con_cero_y_escribe_los_cuatro(self):
        salida = io.StringIO()
        with contextlib.redirect_stdout(salida):
            codigo = puente.main(["--live", self.live, "--auditor", self.auditor, "--salida", self.salida, "--maestro", self.maestro])
        self.assertEqual(codigo, 0)
        self.assertEqual(sorted(os.listdir(self.salida)), sorted(puente.ARCHIVOS))
        self.assertIn("6 miradas", salida.getvalue())

    def test_maestro_inexistente_es_error_claro(self):
        with self.assertRaises(puente.PuenteError):
            self.exportar(maestro=os.path.join(self.tmp, "no-esta.json"))

    def test_maestro_por_defecto_es_el_de_la_terminal_activa(self):
        ruta = puente.maestro_por_defecto()
        self.assertTrue(os.path.isfile(ruta), ruta)
        maestro, hash_ = puente.cargar_maestro(ruta)
        cfg = json.loads(leer_texto(os.path.join(puente.ROOT, "config", "terminal-activa.json")))
        self.assertTrue(hash_.startswith(cfg["config"]["corta"]["maestro_hash"]))
        self.assertIn("coeficientes", maestro)


if __name__ == "__main__":
    unittest.main()
