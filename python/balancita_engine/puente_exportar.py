"""Puente de datos y maestro: exporta, en SOLO LECTURA, qué vio el maestro en cada mirada de 15 min y qué pasó después.

Lee la base viva de la Terminal (``live.sqlite``: ``decisions``, ``trades``) y la del auditor (``auditor.sqlite``: ``miradas``,
``hechos_mirada``, ``flujo_mirada``, ``mirada_operaciones``, ``resultados_operacion``, ``operaciones``, ``propuestas``,
``miradas_perdidas``) y escribe cuatro archivos livianos en una carpeta de salida: ``miradas.csv``, ``operaciones.csv``, ``LEEME.md`` y
``cobertura.md``. Sirve para que una sesión de la nube lea las decisiones sin tocar bases reales. NO decide nada ni autoriza ninguna regla.

    python -m balancita_engine.puente_exportar --live ruta/live.sqlite --salida puente/ [--auditor ruta/auditor.sqlite]
        [--desde 2026-11-01] [--hasta 2026-12-04] [--maestro config/qwen-lora-maestro.json]

Reglas (maqueta ``puente/maqueta-puente.md``, aprobada por Fran, 4-dic-2026):

* Solo lectura: las bases se abren con ``file:...?mode=ro`` (como ``futures_auditor._live_readonly``) y ``PRAGMA query_only=1``. Nunca se
  escribe, crea ni migra nada en ellas; sin red, sin claves y sin procesos persistentes: lee, escribe los cuatro archivos y termina.
* Cero trampa de futuro: todo lo que mira hacia adelante (movimientos a 30 min..36 h, MFE/MAE, veredictos, cierre y neto de la operación,
  votos posteriores a la entrada) va en columnas ``futuro_*`` y SIEMPRE al final de la fila. El flujo (``flujo_mirada``) solo vale si
  ``fin_ms <= t_ms``: si no, se vacía y queda marcado en ``flujo_hueco``.
* Sin dato = celda vacía, nunca un 0 inventado.
* Fechas: ``--desde`` (por defecto 2026-11-01, hora UTC) sobre ``t_ms`` de la mirada y ``entry_ms`` de la operación. Antes del 1-nov no se exporta
  nada (los días 29 al 31-oct son del bloque 2 de la reserva, cerrado): ``--desde`` anterior se rechaza.
* «Qué pesó»: aporte de cada hecho direccional = coeficiente x valor / sd, calculado con ``score()`` de ``futures_qwen_maestro`` (una llamada por hecho,
  con un maestro de un solo término: la misma cuenta, no una copia). Solo se calcula si el hash del maestro guardado en la mirada coincide con el
  del maestro cargado y la suma de aportes da el puntaje guardado.
"""

import argparse
import contextlib
import csv
import json
import math
import os
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import futures_qwen_maestro as maestro_formula

MADRID = ZoneInfo("Europe/Madrid")
ROOT = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", ".."))
PISO_RESERVA = "2026-11-01"                       # antes de este día (UTC) es del bloque 2 de la reserva: no se exporta
DESDE_DEFECTO = PISO_RESERVA
DAY_MS = 86_400_000
HOUR_MS = 3_600_000
BUCKET_MS = 15 * 60_000
DIAS = ("lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo")
TOLERANCIA_PUNTAJE = 1e-6                         # suma de aportes vs puntaje guardado
ARCHIVOS = ("miradas.csv", "operaciones.csv", "LEEME.md", "cobertura.md")
VENTANAS = ("30m", "1h", "4h")
FLUJO_NOMBRES = ("comprador", "vendedor", "delta", "liquidaciones", "oi_cambio", "oi_pct")

G_TIEMPO, G_DECISION, G_MAESTRO, G_PORTERO = "tiempo", "decisión", "maestro", "portero y noticias"
G_PESO, G_VIO, G_NOMIRA, G_FUTURO = "qué pesó más", "lo que vio el maestro", "lo que el maestro NO mira", "FUTURO"

# (nombre, grupo, descripción): el orden de esta lista es el de las columnas del CSV y del diccionario del LEEME.
MIRADAS_COLUMNAS = [
    ("producto", G_TIEMPO, "producto (por ejemplo PF_ETHUSD)"),
    ("t_ms", G_TIEMPO, "momento de la mirada en milisegundos UTC (cierre del balde de 15 min); clave para unir con operaciones.csv"),
    ("hora_madrid", G_TIEMPO, "la misma hora en Europe/Madrid, ISO 8601 con desfase"),
    ("dia_semana", G_TIEMPO, "día de la semana en hora de Madrid (lunes..domingo)"),
    ("fin_de_semana", G_TIEMPO, "1 si es sábado o domingo en hora de Madrid, 0 si no"),
    ("accion", G_DECISION, "qué decidió la mirada: ENTRAR, ENTRAR_noticias, NO_ENTRAR_portero, NO_ENTRAR_maestro, NO_ENTRAR_regla, MANTENER, SALIR_vuelta, SALIR_24h, SALIR_12h_noticias, SALIR_36h, SALIR_otro"),
    ("motivo", G_DECISION, "motivo crudo de la fórmula (condiciones_json.motivo); vacío si no lo guardó"),
    ("estado", G_DECISION, "plana o en_posicion al empezar la mirada"),
    ("lado_posicion", G_DECISION, "+1 largo / -1 corto de la operación sobre la que decidió la mirada; 0 en NO_ENTRAR_*"),
    ("horas_en_posicion", G_DECISION, "horas que llevaba abierta la posición en esta mirada (vacío si estaba plana)"),
    ("neto_ahora_pb", G_DECISION, "neto de la posición en esta mirada, en puntos básicos (pb)"),
    ("trade_no", G_DECISION, "número de la operación sobre la que decidió la mirada (enlaza con operaciones.csv)"),
    ("propuesta_estado", G_DECISION, "estado de la señal de entrada si hay fila en propuestas: abierta o bloqueada"),
    ("motivo_bloqueo", G_DECISION, "por qué una propuesta no abrió (lugares_ocupados, mismo_episodio, subida_30d, separacion_60min, enfriamiento, cierre_en_la_mirada, otro)"),
    ("maestro", G_MAESTRO, "veredicto del maestro: +2 largo fuerte, +1 largo flojo, 0 nada, -1 corto flojo, -2 corto fuerte"),
    ("puntaje", G_MAESTRO, "puntaje del maestro (logit) tal como lo guardó la mirada"),
    ("umbral_flojo", G_MAESTRO, "umbral de |puntaje| para flojo usado en esa mirada"),
    ("umbral_fuerte", G_MAESTRO, "umbral de |puntaje| para fuerte usado en esa mirada"),
    ("maestro_coincide", G_MAESTRO, "1 si el hash del maestro guardado en la mirada es el del maestro cargado y la suma de aportes da el puntaje guardado; 0 si no (los campos pesa_* quedan vacíos); vacío si la mirada no guardó hechos"),
    ("portero_si", G_PORTERO, "1 si el portero dijo que conviene, 0 si no"),
    ("portero_p", G_PORTERO, "probabilidad o apoyo del portero"),
    ("portero_umbral", G_PORTERO, "umbral del portero en esa mirada"),
    ("noticias_si", G_PORTERO, "1 si las noticias habilitaron la entrada, 0 si no"),
    ("noticias_lado", G_PORTERO, "lado de la noticia (+1 / -1); vacío sin noticia"),
    ("noticias_prioridad", G_PORTERO, "prioridad de la noticia (condiciones_json.noticias.prioridad), si la hay"),
    ("pesa1_hecho", G_PESO, "el hecho direccional del maestro con mayor aporte absoluto en el puntaje"),
    ("pesa1_aporte", G_PESO, "su aporte = coeficiente x valor / sd, con signo (positivo empuja a largo)"),
    ("pesa2_hecho", G_PESO, "segundo hecho en aporte absoluto"),
    ("pesa2_aporte", G_PESO, "su aporte con signo"),
    ("pesa3_hecho", G_PESO, "tercer hecho en aporte absoluto"),
    ("pesa3_aporte", G_PESO, "su aporte con signo"),
    ("pesa_resto", G_PESO, "suma de los aportes de todos los demás hechos; pesa1+pesa2+pesa3+pesa_resto = puntaje recalculado"),
    ("ret_1h", G_VIO, "retorno de 1 h en fracción (0,01 = 1 %), lo que vio la ficha"),
    ("ret_4h", G_VIO, "retorno de 4 h en fracción"),
    ("ret_24h", G_VIO, "retorno de 24 h en fracción"),
    ("volatilidad", G_VIO, "régimen de volatilidad de la fórmula: ALTA, NORMAL o BAJA"),
    ("vol1h", G_VIO, "volatilidad de 1 h de la ficha"),
    ("vol24", G_VIO, "volatilidad de 24 h de la ficha"),
    ("realized", G_VIO, "volatilidad realizada de la semana de la ficha"),
    ("pos24", G_VIO, "posición del precio dentro del rango de 24 h"),
    ("strength", G_VIO, "fuerza relativa contra los otros activos de la ficha (solo de condiciones_json: sin dato = vacío)"),
    ("strength_btc", G_VIO, "fuerza relativa contra BTC (solo de condiciones_json: sin dato = vacío)"),
    ("vwap_desde_00utc_pct", G_VIO, "distancia del precio al VWAP desde las 00 UTC, en % (precio vs VWAP)"),
    ("flujo_comprador_30m", G_NOMIRA, "compras agresoras de los 30 min que terminan en flujo_fin_ms (<= t_ms)"),
    ("flujo_vendedor_30m", G_NOMIRA, "ventas agresoras de esos 30 min"),
    ("flujo_delta_30m", G_NOMIRA, "compras menos ventas de esos 30 min"),
    ("flujo_liquidaciones_30m", G_NOMIRA, "volumen liquidado en esos 30 min (total, Kraken no lo separa en largos y cortos)"),
    ("flujo_oi_cambio_30m", G_NOMIRA, "cambio del interés abierto en 30 min"),
    ("flujo_oi_pct_30m", G_NOMIRA, "cambio del interés abierto en 30 min, en %"),
    ("flujo_comprador_1h", G_NOMIRA, "compras agresoras de 1 h"),
    ("flujo_vendedor_1h", G_NOMIRA, "ventas agresoras de 1 h"),
    ("flujo_delta_1h", G_NOMIRA, "compras menos ventas de 1 h"),
    ("flujo_liquidaciones_1h", G_NOMIRA, "volumen liquidado en 1 h"),
    ("flujo_oi_cambio_1h", G_NOMIRA, "cambio del interés abierto en 1 h"),
    ("flujo_oi_pct_1h", G_NOMIRA, "cambio del interés abierto en 1 h, en %"),
    ("flujo_comprador_4h", G_NOMIRA, "compras agresoras de 4 h"),
    ("flujo_vendedor_4h", G_NOMIRA, "ventas agresoras de 4 h"),
    ("flujo_delta_4h", G_NOMIRA, "compras menos ventas de 4 h"),
    ("flujo_liquidaciones_4h", G_NOMIRA, "volumen liquidado en 4 h"),
    ("flujo_oi_cambio_4h", G_NOMIRA, "cambio del interés abierto en 4 h"),
    ("flujo_oi_pct_4h", G_NOMIRA, "cambio del interés abierto en 4 h, en %"),
    ("flujo_oi", G_NOMIRA, "nivel del interés abierto al final de la ventana"),
    ("flujo_fin_ms", G_NOMIRA, "donde terminan las ventanas de flujo; siempre <= t_ms (si no lo era, el flujo se vació)"),
    ("flujo_hueco", G_NOMIRA, "1 si falta algún dato de flujo o se descartó; 0 si está completo; vacío si no hay fila de flujo"),
    ("flujo_motivo_hueco", G_NOMIRA, "por qué hay hueco (por ejemplo cvd_4h:239/240, oi_sin_datos, fin_ms_posterior_a_t_ms)"),
    ("libro_desequilibrio", G_NOMIRA, "desequilibrio del libro de órdenes (compra - venta) / total en los 5 primeros niveles; solo si el trader tenía el libro"),
    ("libro_spread_pb", G_NOMIRA, "spread del libro en pb; solo si el trader tenía el libro"),
    ("funding_pb", G_NOMIRA, "funding en pb (tasa x 10.000), de condiciones_json.posicionamiento"),
    ("futuro_lado_ref", G_FUTURO, "lado de referencia de la mirada (posición, si no maestro, puntaje, noticias): los futuro_mfe/mae y veredictos son de ese lado"),
    ("futuro_mov_30m", G_FUTURO, "movimiento del precio a 30 min desde la mirada, en pb, sin signo de lado (positivo = subió)"),
    ("futuro_mov_1h", G_FUTURO, "ídem a 1 h"),
    ("futuro_mov_4h", G_FUTURO, "ídem a 4 h"),
    ("futuro_mov_12h", G_FUTURO, "ídem a 12 h"),
    ("futuro_mov_24h", G_FUTURO, "ídem a 24 h"),
    ("futuro_mov_36h", G_FUTURO, "ídem a 36 h"),
    ("futuro_mfe_36h", G_FUTURO, "máximo a favor del lado de referencia en 36 h, en pb, sobre cierres de 5 min (corre hasta que pasan 36 h)"),
    ("futuro_mae_36h", G_FUTURO, "máximo en contra del lado de referencia en 36 h, en pb (<= 0)"),
    ("futuro_hasta_ms", G_FUTURO, "hasta qué cierre llegan futuro_mfe_36h y futuro_mae_36h"),
    ("futuro_veredicto_12h_acerto", G_FUTURO, "1 si la decisión acertó a 12 h, 0 si no, vacío si no se juzga (veredicto provisorio)"),
    ("futuro_veredicto_12h_costo_pb", G_FUTURO, "costo de haberse equivocado a 12 h, en pb"),
    ("futuro_veredicto_12h_valor_pb", G_FUTURO, "valor medido por la regla del veredicto a 12 h, en pb"),
    ("futuro_veredicto_24h_acerto", G_FUTURO, "ídem a 24 h"),
    ("futuro_veredicto_24h_costo_pb", G_FUTURO, "ídem a 24 h"),
    ("futuro_veredicto_24h_valor_pb", G_FUTURO, "ídem a 24 h"),
    ("futuro_veredicto_36h_acerto", G_FUTURO, "ídem a 36 h (definitivo)"),
    ("futuro_veredicto_36h_costo_pb", G_FUTURO, "ídem a 36 h"),
    ("futuro_veredicto_36h_valor_pb", G_FUTURO, "ídem a 36 h"),
    ("futuro_resuelto_ms", G_FUTURO, "cuándo el auditor completó los veredictos a 36 h; vacío = todavía sin resolver"),
]

FLUJO_ENTRADA = ("comprador", "vendedor", "delta", "liquidaciones", "oi_pct")
OPERACIONES_COLUMNAS = [
    ("producto", G_TIEMPO, "producto (por ejemplo PF_ETHUSD)"),
    ("trade_no", G_DECISION, "número de la operación (enlaza con trade_no de miradas.csv)"),
    ("lado", G_DECISION, "+1 largo / -1 corto"),
    ("entry_ms", G_TIEMPO, "momento de la entrada en milisegundos UTC"),
    ("entry_hora_madrid", G_TIEMPO, "la misma hora en Europe/Madrid, ISO 8601"),
    ("motivo_entrada", G_DECISION, "motivo de entrada guardado en la operación"),
    ("entry_px", G_DECISION, "precio de entrada"),
    ("mirada_entrada_t_ms", G_DECISION, "t_ms de la mirada de entrada (enlace a miradas.csv); vacío si esa mirada no está en el rango exportado"),
    ("puntaje_entrada", G_MAESTRO, "puntaje del maestro en la mirada de entrada"),
    ("portero_p_entrada", G_PORTERO, "probabilidad o apoyo del portero en la mirada de entrada"),
] + [("entrada_flujo_{}_30m".format(n), G_NOMIRA, "flujo_{}_30m de la mirada de entrada (solo hay ventanas de 30 m, 1 h y 4 h; no de 15 min)".format(n))
     for n in FLUJO_ENTRADA] + [
    ("futuro_estado", G_FUTURO, "cerrada o abierta al momento de exportar"),
    ("futuro_exit_ms", G_FUTURO, "momento de la salida en milisegundos UTC"),
    ("futuro_exit_hora_madrid", G_FUTURO, "la misma hora en Europe/Madrid"),
    ("futuro_horas", G_FUTURO, "horas entre entrada y salida"),
    ("futuro_motivo_cierre", G_FUTURO, "quién cerró (closed_by de la operación)"),
    ("futuro_motivo_salida", G_FUTURO, "motivo de la salida (exit_reason de la operación)"),
    ("futuro_exit_px", G_FUTURO, "precio de salida"),
    ("futuro_mirada_salida_t_ms", G_FUTURO, "t_ms de la mirada de salida (enlace a miradas.csv); vacío si no está en el rango exportado"),
    ("futuro_voto_maestro_por_mirada", G_FUTURO, "voto del maestro a favor de la posición en cada mirada desde la entrada, separado por |: +2 fuerte, +1 flojo, 0 neutral, negativos en contra, ? sin dato"),
    ("futuro_primera_mirada_no_a_favor_ms", G_FUTURO, "t_ms de la primera mirada con el maestro neutral o en contra de la posición (incluye la de entrada)"),
    ("futuro_neto_pb", G_FUTURO, "neto final después de costos, en pb; vacío si la operación sigue abierta"),
    ("futuro_neto_usd", G_FUTURO, "neto final después de costos, en US$"),
    ("futuro_mfe_pb", G_FUTURO, "máximo a favor durante la operación, en pb"),
    ("futuro_mae_pb", G_FUTURO, "máximo en contra durante la operación, en pb (<= 0)"),
    ("futuro_mfe_mae_fuente", G_FUTURO, "de dónde salen mfe/mae: velas_hl (máximos y mínimos de velas, operaciones cerradas) o cierres_5m (cierres de 5 min)"),
]

FLUJO_PLANOS = ["flujo_{}_{}".format(n, w) for w in VENTANAS for n in FLUJO_NOMBRES]


class PuenteError(Exception):
    """Un problema que el usuario puede corregir (ruta, fecha, maestro): sale con código 2 y el mensaje."""


# --------------------------------------------------------------------------- lectura (solo lectura)


def abrir_solo_lectura(path):
    """Abre una base SQLite con ``mode=ro`` y ``query_only``. Falla si el archivo no existe (no lo crea)."""
    ruta = os.path.abspath(path)
    if not os.path.isfile(ruta):
        raise PuenteError("no existe la base: {}".format(path))
    db = sqlite3.connect(Path(ruta).as_uri() + "?mode=ro", uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=1")
    return db


def _leer(db, tabla, columnas, requeridas=(), donde="", args=(), orden=""):
    """Filas (dicts) de ``tabla`` con las ``columnas`` pedidas; las que la base no tiene valen ``None``. ``None`` si falta la tabla o alguna
    columna ``requeridas``. ``tabla`` y ``columnas`` son constantes de este módulo (nunca datos del usuario)."""
    existentes = {r[1] for r in db.execute("PRAGMA table_info({})".format(tabla))}
    if not existentes or any(c not in existentes for c in requeridas):
        return None
    cols = ", ".join(c if c in existentes else "NULL AS {}".format(c) for c in columnas)
    sql = "SELECT {} FROM {}{}{}".format(cols, tabla, " WHERE " + donde if donde else "", " ORDER BY " + orden if orden else "")
    return [dict(r) for r in db.execute(sql, args)]


def _json(text):
    if not text:
        return None
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return None


def _dic(valor):
    return valor if isinstance(valor, dict) else {}


def _numero(valor):
    """Un número finito como float o ``None`` (nunca 0 inventado). Los booleanos no son números."""
    if valor is None or isinstance(valor, bool):
        return None
    try:
        out = float(valor)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _primero(*valores):
    for valor in valores:
        if valor is not None:
            return valor
    return None


# --------------------------------------------------------------------------- tiempo


def dia_ms(texto):
    """Medianoche UTC en ms de ``YYYY-MM-DD``."""
    try:
        momento = datetime.strptime(texto, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        raise PuenteError("fecha inválida (se espera AAAA-MM-DD): {}".format(texto)) from None
    return int(momento.timestamp() * 1000)


def _madrid(ms):
    return datetime.fromtimestamp(ms / 1000, tz=MADRID)


def hora_madrid(ms):
    return None if ms is None else _madrid(ms).isoformat(timespec="seconds")


def rango(desde, hasta):
    """``(desde_ms, hasta_ms_exclusivo o None)``. ``hasta`` incluye todo el día UTC indicado. ``desde`` antes del piso se rechaza."""
    desde_ms = dia_ms(desde)
    if desde_ms < dia_ms(PISO_RESERVA):
        raise PuenteError("--desde {} es anterior a {}: esos días son del bloque 2 de la reserva (cerrado) y no se exportan".format(
            desde, PISO_RESERVA))
    hasta_ms = None if not hasta else dia_ms(hasta) + DAY_MS
    if hasta_ms is not None and hasta_ms <= desde_ms:
        raise PuenteError("--hasta {} es anterior a --desde {}".format(hasta, desde))
    return desde_ms, hasta_ms


# --------------------------------------------------------------------------- el maestro y «qué pesó»


def maestro_por_defecto():
    """Ruta del maestro que usa la Terminal: ``config/terminal-activa.json`` (``config.corta.maestro``, la configuración activa) si existe; si no,
    ``config/qwen-live.json`` (``corta.maestro``). Con ``corta.pares`` vale el del último trimestre."""
    activa = os.path.join(ROOT, "config", "terminal-activa.json")
    config = os.path.join(ROOT, "config", "qwen-live.json")
    spec = None
    if os.path.exists(activa):
        try:
            with open(activa, encoding="utf-8") as handle:
                spec = _dic(_dic(json.load(handle).get("config")).get("corta"))
            config = activa
        except (OSError, ValueError):
            spec = None
    if not spec or not spec.get("maestro"):
        config = os.path.join(ROOT, "config", "qwen-live.json")
        try:
            with open(config, encoding="utf-8") as handle:
                spec = _dic(json.load(handle).get("corta"))
        except (OSError, ValueError) as error:
            raise PuenteError("no pude leer {}: {}".format(config, error)) from None
    if spec.get("pares"):
        from . import futures_qwen_corta
        spec = futures_qwen_corta.quarter_spec(spec, None)
    nombre = spec.get("maestro")
    if not nombre:
        raise PuenteError("{} no declara corta.maestro; usá --maestro".format(config))
    return nombre if os.path.isabs(nombre) else os.path.join(ROOT, "config", nombre)


def cargar_maestro(ruta):
    """El maestro (``futures_qwen_maestro.load``) y su hash de 12 caracteres."""
    try:
        maestro = maestro_formula.load(ruta)
        return maestro, maestro_formula.teacher_hash(maestro)
    except (OSError, ValueError, KeyError, maestro_formula.qt.TraderError) as error:
        raise PuenteError("no pude cargar el maestro {}: {}".format(ruta, error)) from None


def _termino(maestro, hecho):
    """El maestro de un solo término ``hecho``: ``score()`` sobre él es exactamente el aporte de ese hecho."""
    return {"coeficientes": {hecho: maestro["coeficientes"][hecho]}, "sd": {hecho: maestro["sd"][hecho]}}


def aportes(maestro, hechos):
    """``{hecho: aporte}`` de cada hecho direccional del maestro presente en ``hechos`` (coeficiente x valor / sd, con signo), calculado con
    ``futures_qwen_maestro.score`` sobre un maestro de un solo término (misma cuenta que el puntaje, sin duplicarla). Un hecho ausente o
    ``None`` no aporta ni se lista. Un hecho con ``sd <= 0`` no entra en ``score()`` y tampoco acá."""
    out = {}
    for hecho in maestro_formula.ALL_DIRECTIONAL:
        if hecho not in maestro["coeficientes"] or maestro["sd"].get(hecho, 0) <= 0:
            continue
        valor = _numero(hechos.get(hecho))
        if valor is None:
            continue
        out[hecho] = maestro_formula.score(_termino(maestro, hecho), {hecho: valor})
    return out


def pesa(maestro, hechos):
    """Los tres aportes de mayor valor absoluto, con signo, y la suma del resto. Devuelve ``(top3, resto, total)``: ``top3`` = lista de
    ``(hecho, aporte)``; ``total`` = suma de todos (debe dar el puntaje). Sin hechos direccionales: ``([], None, None)``."""
    todos = aportes(maestro, hechos)
    if not todos:
        return [], None, None
    orden = sorted(todos.items(), key=lambda item: (-abs(item[1]), item[0]))
    top = orden[:3]
    resto = math.fsum(v for _, v in orden[3:]) if len(orden) > 3 else None
    return top, resto, math.fsum(todos.values())


def _mismo_hash(guardado, cargado):
    if not guardado or not cargado:
        return False
    n = min(len(guardado), len(cargado))
    return guardado[:n] == cargado[:n]


def _peso_de_mirada(maestro, hash_maestro, hechos_fila, puntaje_mirada):
    """``(coincide, columnas pesa_*)`` de una mirada. Sin fila de hechos o sin hechos legibles: ``coincide`` vacío y todo vacío. Con hash
    distinto, o suma de aportes distinta del puntaje guardado: ``coincide = 0`` y los campos de «pesó» vacíos."""
    vacio = {"pesa{}_{}".format(i, k): None for i in (1, 2, 3) for k in ("hecho", "aporte")}
    vacio["pesa_resto"] = None
    hechos = _json(hechos_fila.get("hechos_json")) if hechos_fila else None
    if not isinstance(hechos, dict) or not hechos:
        return None, vacio
    if not _mismo_hash(hechos_fila.get("maestro_hash"), hash_maestro):
        return 0, vacio
    top, resto, total = pesa(maestro, hechos)
    guardado = _numero(_primero(hechos_fila.get("puntaje"), puntaje_mirada))
    if total is None or (guardado is not None and abs(total - guardado) > TOLERANCIA_PUNTAJE):
        return 0, vacio
    out = dict(vacio)
    for i, (hecho, aporte) in enumerate(top, start=1):
        out["pesa{}_hecho".format(i)], out["pesa{}_aporte".format(i)] = hecho, aporte
    out["pesa_resto"] = resto
    return 1, out


# --------------------------------------------------------------------------- flujo (solo vale lo que termina antes de la mirada)


_FLUJO_VALORES = FLUJO_PLANOS + ["flujo_oi", "flujo_fin_ms"]


def _flujo_de_mirada(t_ms, fila):
    """``(dict de columnas flujo_*, descartado)``. Sin fila: todo vacío. Con ``fin_ms > t_ms`` (o una fila de otro ``t_ms``): se vacían los
    valores, ``flujo_hueco = 1`` y el motivo lo dice."""
    out = {nombre: None for nombre in _FLUJO_VALORES + ["flujo_hueco", "flujo_motivo_hueco"]}
    if not fila:
        return out, False
    fin = fila.get("fin_ms")
    motivo = None
    if fila.get("t_ms") is not None and fila["t_ms"] != t_ms:
        motivo = "flujo_de_otra_mirada"
    elif fin is not None and fin > t_ms:
        motivo = "fin_ms_posterior_a_t_ms"
    if motivo:
        previo = fila.get("motivo_hueco")
        out["flujo_hueco"], out["flujo_motivo_hueco"] = 1, "{};{}".format(motivo, previo) if previo else motivo
        return out, True
    for ventana in VENTANAS:
        for nombre in FLUJO_NOMBRES:
            out["flujo_{}_{}".format(nombre, ventana)] = _numero(fila.get("{}_{}".format(nombre, ventana)))
    out["flujo_oi"], out["flujo_fin_ms"] = _numero(fila.get("oi")), fin
    out["flujo_hueco"] = None if fila.get("hueco") is None else int(bool(fila["hueco"]))
    out["flujo_motivo_hueco"] = fila.get("motivo_hueco")
    return out, False


# --------------------------------------------------------------------------- miradas.csv


def _flag(valor):
    return None if valor is None else int(bool(valor))


def _veredicto(texto, horizonte):
    dato = _dic(_json(texto))
    acerto = dato.get("acerto")
    return {"futuro_veredicto_{}_acerto".format(horizonte): None if not isinstance(acerto, bool) else int(acerto),
            "futuro_veredicto_{}_costo_pb".format(horizonte): _numero(dato.get("costo_error_pb")),
            "futuro_veredicto_{}_valor_pb".format(horizonte): _numero(dato.get("valor_pb"))}


def fila_mirada(mirada, hechos_fila, flujo_fila, propuesta, maestro, hash_maestro):
    """La fila de ``miradas.csv`` (dict por nombre de columna) y si el flujo se descartó por mirar al futuro."""
    t_ms = mirada["t_ms"]
    momento = _madrid(t_ms)
    cond = _dic(_json(mirada.get("condiciones_json")))
    mercado, libro, posicion = _dic(cond.get("mercado")), _dic(cond.get("libro")), _dic(cond.get("posicionamiento"))
    hechos = _dic(_json(hechos_fila.get("hechos_json"))) if hechos_fila else {}
    despues = _dic(_json(mirada.get("despues_json")))
    coincide, peso = _peso_de_mirada(maestro, hash_maestro, hechos_fila, mirada.get("puntaje"))
    flujo, descartado = _flujo_de_mirada(t_ms, flujo_fila)
    row = {
        "producto": mirada["product"], "t_ms": t_ms, "hora_madrid": momento.isoformat(timespec="seconds"),
        "dia_semana": DIAS[momento.weekday()], "fin_de_semana": int(momento.weekday() >= 5),
        "accion": mirada.get("accion"), "motivo": cond.get("motivo"), "estado": mirada.get("estado"),
        "lado_posicion": mirada.get("lado_posicion"), "horas_en_posicion": _numero(mirada.get("horas_en_posicion")),
        "neto_ahora_pb": _numero(mirada.get("neto_ahora_pb")), "trade_no": mirada.get("trade_no"),
        "propuesta_estado": (propuesta or {}).get("estado"), "motivo_bloqueo": (propuesta or {}).get("motivo_bloqueo"),
        "maestro": mirada.get("maestro"), "puntaje": _numero(mirada.get("puntaje")),
        "umbral_flojo": _numero(mirada.get("umbral_flojo")), "umbral_fuerte": _numero(mirada.get("umbral_fuerte")),
        "maestro_coincide": coincide,
        "portero_si": _flag(mirada.get("portero_si")), "portero_p": _numero(mirada.get("portero_p")),
        "portero_umbral": _numero(mirada.get("portero_umbral")), "noticias_si": _flag(mirada.get("noticias_si")),
        "noticias_lado": mirada.get("noticias_lado"),
        "noticias_prioridad": _dic(cond.get("noticias")).get("prioridad"),
        # Hechos que la ficha nunca imputa: condiciones y, si faltan, los hechos del maestro. strength*: ``flat_facts`` pone 0 cuando no hay
        # dato, así que solo valen las de condiciones_json (sin dato = vacío).
        "ret_1h": _numero(_primero(mercado.get("ret_1h"), hechos.get("ret_1h"))),
        "ret_4h": _numero(_primero(mercado.get("ret_4h"), hechos.get("ret_4h"))),
        "ret_24h": _numero(_primero(mercado.get("ret_24h"), hechos.get("ret_24h"))),
        "volatilidad": mercado.get("volatilidad"),
        "vol1h": _numero(_primero(mercado.get("vol1h"), hechos.get("vol1h"))),
        "vol24": _numero(_primero(mercado.get("vol24"), hechos.get("vol24"))),
        "realized": _numero(_primero(mercado.get("realized"), hechos.get("realized"))),
        "pos24": _numero(_primero(mercado.get("pos24"), hechos.get("pos24"))),
        "strength": _numero(mercado.get("strength")), "strength_btc": _numero(mercado.get("strength_btc")),
        "vwap_desde_00utc_pct": _numero(mercado.get("vwap_desde_00utc_pct")),
        "libro_desequilibrio": _numero(libro.get("desequilibrio")), "libro_spread_pb": _numero(libro.get("spread_bp")),
        "funding_pb": _numero(posicion.get("funding_bp")),
        "futuro_lado_ref": despues.get("lado_ref"),
        "futuro_mfe_36h": _numero(despues.get("mfe_36h")), "futuro_mae_36h": _numero(despues.get("mae_36h")),
        "futuro_hasta_ms": despues.get("hasta_ms"), "futuro_resuelto_ms": mirada.get("resuelto_ms"),
    }
    for nombre in ("30m", "1h", "4h", "12h", "24h", "36h"):
        row["futuro_mov_" + nombre] = _numero(despues.get("mov_" + nombre))
    for nombre in ("12h", "24h", "36h"):
        row.update(_veredicto(mirada.get("veredicto_{}_json".format(nombre)), nombre))
    row.update(peso)
    row.update(flujo)
    return row, descartado


# --------------------------------------------------------------------------- operaciones.csv


def _voto(valor):
    return "?" if valor is None else ("{:+d}".format(int(valor)) if valor else "0")


def fila_operacion(trade, resultado, excursion, votos, mirada_entrada, mirada_salida_t_ms):
    """La fila de ``operaciones.csv``. ``votos`` = filas de ``mirada_operaciones`` de la operación (por ``t_ms``); ``mirada_entrada`` = la fila
    de ``miradas.csv`` de la entrada (o ``None``); ``mirada_salida_t_ms`` = el ``t_ms`` enlazado de la salida (o ``None``)."""
    entry = trade["entry_ms"]
    cerrada = trade.get("status") == "closed" and trade.get("exit_ms") is not None
    salida = trade["exit_ms"] if cerrada else None
    resultado = resultado or {}
    excursion = excursion or {}
    mfe, mae, fuente = _numero(resultado.get("mfe_hl_pb")), _numero(resultado.get("mae_hl_pb")), "velas_hl"
    if mfe is None and mae is None:
        mfe, mae, fuente = _numero(excursion.get("mfe_pb")), _numero(excursion.get("mae_pb")), "cierres_5m"
    if mfe is None and mae is None:
        fuente = None
    neto_pb = _primero(_numero(resultado.get("neto_pb")), _numero(trade.get("net_bp")) if cerrada else None)
    neto_usd = _primero(_numero(resultado.get("neto_usd")), _numero(trade.get("net_usd")) if cerrada else None)
    cadena = [_voto(v.get("maestro_lado")) for v in votos]
    no_favor = next((v["t_ms"] for v in votos if v.get("maestro_lado") is not None and v["maestro_lado"] <= 0), None)
    entrada = mirada_entrada or {}
    row = {
        "producto": trade["product"], "trade_no": trade["trade_no"], "lado": 1 if trade.get("side") in ("LONG", "LARGO") else
        -1 if trade.get("side") in ("SHORT", "CORTO") else None,
        "entry_ms": entry, "entry_hora_madrid": hora_madrid(entry), "motivo_entrada": trade.get("entry_reason"),
        "entry_px": trade.get("entry_px"),
        "mirada_entrada_t_ms": None if mirada_entrada is None else mirada_entrada["t_ms"],
        "puntaje_entrada": entrada.get("puntaje"), "portero_p_entrada": entrada.get("portero_p"),
        "futuro_estado": "cerrada" if cerrada else "abierta",
        "futuro_exit_ms": salida, "futuro_exit_hora_madrid": hora_madrid(salida),
        "futuro_horas": None if salida is None else (salida - entry) / HOUR_MS,
        "futuro_motivo_cierre": trade.get("closed_by") if cerrada else None,
        "futuro_motivo_salida": trade.get("exit_reason") if cerrada else None,
        "futuro_exit_px": trade.get("exit_px") if cerrada else None,
        "futuro_mirada_salida_t_ms": mirada_salida_t_ms,
        "futuro_voto_maestro_por_mirada": "|".join(cadena) if cadena else None,
        "futuro_primera_mirada_no_a_favor_ms": no_favor,
        "futuro_neto_pb": neto_pb, "futuro_neto_usd": neto_usd, "futuro_mfe_pb": mfe, "futuro_mae_pb": mae,
        "futuro_mfe_mae_fuente": fuente,
    }
    for nombre in FLUJO_ENTRADA:
        row["entrada_flujo_{}_30m".format(nombre)] = entrada.get("flujo_{}_30m".format(nombre))
    return row


# --------------------------------------------------------------------------- escritura de los CSV


def _celda(valor):
    if valor is None:
        return ""
    if isinstance(valor, bool):
        return str(int(valor))
    if isinstance(valor, float):
        return repr(valor) if math.isfinite(valor) else ""
    return str(valor)


def _escribir_atomico(path, texto):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as handle:
        handle.write(texto)
    os.replace(tmp, path)


def escribir_csv(path, columnas, filas):
    nombres = [c[0] for c in columnas]
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(nombres)
        for fila in filas:
            writer.writerow([_celda(fila.get(n)) for n in nombres])
    os.replace(tmp, path)


# --------------------------------------------------------------------------- exportar


def _clave(fila):
    return fila["product"], fila["bucket_ms"]


def exportar(live, salida, auditor=None, desde=DESDE_DEFECTO, hasta=None, maestro=None):
    """Lee las bases en solo lectura, escribe los cuatro archivos en ``salida`` y devuelve un resumen (dict). Nunca escribe en las bases."""
    desde_ms, hasta_ms = rango(desde, hasta)
    auditor = auditor or os.path.join(os.path.dirname(os.path.abspath(live)), "auditor.sqlite")
    ruta_maestro = maestro or maestro_por_defecto()
    teacher, hash_maestro = cargar_maestro(ruta_maestro)
    donde_t = "t_ms>=?" + ("" if hasta_ms is None else " AND t_ms<?")
    args_t = (desde_ms,) + (() if hasta_ms is None else (hasta_ms,))
    with contextlib.closing(abrir_solo_lectura(live)) as db_live, contextlib.closing(abrir_solo_lectura(auditor)) as db_aud:
        miradas = _leer(db_aud, "miradas", (
            "product", "bucket_ms", "t_ms", "estado", "accion", "maestro", "puntaje", "umbral_flojo", "umbral_fuerte", "portero_si",
            "portero_p", "portero_umbral", "noticias_si", "noticias_lado", "lado_posicion", "horas_en_posicion", "neto_ahora_pb",
            "trade_no", "condiciones_json", "despues_json", "veredicto_12h_json", "veredicto_24h_json", "veredicto_36h_json",
            "resuelto_ms", "version"), ("product", "bucket_ms", "t_ms"), donde_t, args_t, "t_ms, product")
        if miradas is None:
            raise PuenteError("{} no tiene la tabla miradas".format(os.path.basename(auditor)))
        crudas = {
            "hechos_mirada": _leer(db_aud, "hechos_mirada", ("product", "bucket_ms", "hechos_json", "puntaje", "maestro_hash", "version"),
                                   ("product", "bucket_ms"), donde_t, args_t),
            "flujo_mirada": _leer(db_aud, "flujo_mirada", (
                "product", "bucket_ms", "t_ms", "fin_ms", "oi", "hueco", "motivo_hueco",
                *["{}_{}".format(n, w) for w in VENTANAS for n in FLUJO_NOMBRES]), ("product", "bucket_ms"), donde_t, args_t),
            "propuestas": _leer(db_aud, "propuestas", ("product", "bucket_ms", "estado", "motivo_bloqueo"), ("product", "bucket_ms"),
                                donde_t, args_t)}
        hechos, flujos, propuestas = ({_clave(r): r for r in crudas[n] or []} for n in ("hechos_mirada", "flujo_mirada", "propuestas"))
        perdidas = _leer(db_aud, "miradas_perdidas", ("product", "t_ms"), ("t_ms",), donde_t, args_t)
        resultados = {(r["product"], r["trade_no"]): r for r in _leer(db_aud, "resultados_operacion", (
            "product", "trade_no", "neto_pb", "neto_usd", "mfe_hl_pb", "mae_hl_pb"), ("trade_no",)) or []}
        excursiones = {(r["product"], r["trade_no"]): r for r in _leer(db_aud, "operaciones", (
            "product", "trade_no", "mfe_pb", "mae_pb"), ("trade_no",)) or []}
        votos_crudos = _leer(db_aud, "mirada_operaciones", (
            "product", "trade_no", "t_ms", "evento", "maestro_lado"), ("trade_no", "t_ms"), "t_ms>=?", (desde_ms,), "t_ms") or []
        trades = _leer(db_live, "trades", (
            "product", "trade_no", "status", "side", "entry_ms", "exit_ms", "entry_px", "exit_px", "net_bp", "net_usd", "closed_by",
            "exit_reason", "entry_reason"), ("trade_no", "entry_ms"), donde_t.replace("t_ms", "entry_ms"), args_t, "entry_ms, product, trade_no")
        decisiones = _leer(db_live, "decisions", ("product", "t_ms", "formula_json"), ("t_ms",), donde_t, args_t)
    filas_m, descartados, versiones, hashes = [], 0, {}, {}
    indice_m = {}
    for mirada in miradas:
        clave = _clave(mirada)
        fila, descartado = fila_mirada(mirada, hechos.get(clave), flujos.get(clave), propuestas.get(clave), teacher, hash_maestro)
        # para enlazar y para el flujo de la entrada: lo que se exporta, ya limpio
        filas_m.append(fila)
        indice_m[(mirada["product"], mirada["t_ms"])] = fila
        descartados += int(descartado)
        versiones[mirada.get("version")] = versiones.get(mirada.get("version"), 0) + 1
    for fila in hechos.values():
        hashes[fila.get("maestro_hash")] = hashes.get(fila.get("maestro_hash"), 0) + 1
    # --- operaciones: enlaces con las miradas exportadas
    votos = {}
    for voto in votos_crudos:
        votos.setdefault((voto["product"], voto["trade_no"]), []).append(voto)
    entradas, salidas = {}, {}
    for voto in votos_crudos:
        if voto.get("evento") == "abre":
            entradas.setdefault((voto["product"], voto["trade_no"]), voto["t_ms"])
        elif voto.get("evento") == "cierra":
            salidas.setdefault((voto["product"], voto["trade_no"]), voto["t_ms"])
    for fila in miradas:                           # respaldo: la mirada que nombra la operación al entrar / salir
        clave = (fila["product"], fila["trade_no"])
        if fila["trade_no"] is None:
            continue
        if str(fila.get("accion")).startswith("ENTRAR"):
            entradas.setdefault(clave, fila["t_ms"])
        elif str(fila.get("accion")).startswith("SALIR"):
            salidas.setdefault(clave, fila["t_ms"])
    filas_o = []
    for trade in trades or []:
        clave = (trade["product"], trade["trade_no"])
        t_entrada, t_salida = entradas.get(clave), salidas.get(clave)
        fila_entrada = indice_m.get((trade["product"], t_entrada)) if t_entrada is not None else None
        enlace_salida = t_salida if t_salida is not None and (trade["product"], t_salida) in indice_m else None
        filas_o.append(fila_operacion(trade, resultados.get(clave), excursiones.get(clave), votos.get(clave, []), fila_entrada, enlace_salida))
    # --- archivos
    os.makedirs(salida, exist_ok=True)
    escribir_csv(os.path.join(salida, "miradas.csv"), MIRADAS_COLUMNAS, filas_m)
    escribir_csv(os.path.join(salida, "operaciones.csv"), OPERACIONES_COLUMNAS, filas_o)
    resumen = {
        "miradas": len(filas_m), "operaciones": len(filas_o), "flujos_descartados": descartados, "versiones": versiones,
        "maestro_hash": hash_maestro, "maestro_ruta": ruta_maestro, "hashes_guardados": hashes,
        "desde": desde, "hasta": hasta, "t_min": min((f["t_ms"] for f in filas_m), default=None),
        "t_max": max((f["t_ms"] for f in filas_m), default=None),
        "entry_min": min((f["entry_ms"] for f in filas_o), default=None), "entry_max": max((f["entry_ms"] for f in filas_o), default=None),
        "maestro_coincide_0": sum(1 for f in filas_m if f["maestro_coincide"] == 0),
        "maestro_coincide_1": sum(1 for f in filas_m if f["maestro_coincide"] == 1),
        "sin_hechos": sum(1 for f in filas_m if f["maestro_coincide"] is None),
        "maestro_plazo_min": teacher.get("plazo_min"), "tablas_ausentes": [],
    }
    for nombre, valor in (("hechos_mirada", crudas["hechos_mirada"]), ("flujo_mirada", crudas["flujo_mirada"]),
                          ("propuestas", crudas["propuestas"]), ("miradas_perdidas", perdidas), ("trades", trades),
                          ("decisions", decisiones)):
        if valor is None:
            resumen["tablas_ausentes"].append(nombre)
    _escribir_atomico(os.path.join(salida, "LEEME.md"), texto_leeme(resumen, filas_m, filas_o, os.path.basename(live), os.path.basename(auditor)))
    _escribir_atomico(os.path.join(salida, "cobertura.md"), texto_cobertura(
        filas_m, filas_o, perdidas, decisiones, miradas, desde_ms, hasta_ms))
    return resumen


# --------------------------------------------------------------------------- LEEME.md y cobertura.md


def _fecha_madrid(ms):
    return "-" if ms is None else _madrid(ms).strftime("%Y-%m-%d %H:%M")


def texto_leeme(resumen, filas_m, filas_o, nombre_live, nombre_auditor):
    lineas = ["# Puente de datos y maestro", "",
              "Generado el {} (hora de Madrid) por `python -m balancita_engine.puente_exportar` a partir de `{}` y `{}`, abiertas en SOLO LECTURA.".format(
                  _fecha_madrid(int(datetime.now(timezone.utc).timestamp() * 1000)), nombre_live, nombre_auditor), "",
              "> **Este puente no decide nada ni autoriza ninguna regla.** Solo muestra qué vio el maestro en cada mirada y qué pasó después.", "",
              "## ADVERTENCIA: columnas `futuro_`", "",
              "Todo lo que mira hacia adelante (movimientos a 30 min..36 h, máximo a favor y en contra, veredictos, cierre y neto de la operación, "
              "votos posteriores a la entrada) está en columnas con prefijo `futuro_`, siempre al final de la fila. Sirven SOLO para juzgar una "
              "decisión después. **Nunca se usan como entrada de una regla**: en el momento de decidir no existían. En `operaciones.csv` también "
              "llevan `futuro_` la salida, el motivo de cierre, las horas y el voto por mirada, porque son posteriores a la entrada.", "",
              "## Qué hay", "",
              "- Rango pedido: desde {} hasta {} (hora UTC; `--hasta` incluye todo ese día). Antes del {} no se exporta nada (bloque 2 de la reserva, cerrado).".format(
                  resumen["desde"], resumen["hasta"] or "hoy", PISO_RESERVA),
              "- Rango real de miradas: {} a {} (hora de Madrid). Filas en `miradas.csv`: {}.".format(
                  _fecha_madrid(resumen["t_min"]), _fecha_madrid(resumen["t_max"]), resumen["miradas"]),
              "- Filas en `operaciones.csv`: {} (entradas de {} a {}).".format(
                  resumen["operaciones"], _fecha_madrid(resumen["entry_min"]), _fecha_madrid(resumen["entry_max"])),
              "- Versión de código guardada en las miradas (`version`): {}.".format(
                  ", ".join("{} ({} filas)".format(v or "sin dato", n) for v, n in sorted(resumen["versiones"].items(), key=lambda i: str(i[0]))) or "-"),
              "- Maestro cargado: `{}`, hash `{}`, plazo {} min.".format(os.path.basename(resumen["maestro_ruta"]), resumen["maestro_hash"],
                                                                      resumen["maestro_plazo_min"]),
              "- Hash del maestro guardado en las miradas: {}.".format(
                  ", ".join("`{}` ({} filas)".format(h or "vacío", n) for h, n in sorted(resumen["hashes_guardados"].items(), key=lambda i: str(i[0]))) or "-"),
              "- `maestro_coincide`: 1 en {} filas, 0 en {} (hash distinto o suma de aportes distinta del puntaje: «qué pesó» vacío), vacío en {} (la mirada no guardó hechos).".format(
                  resumen["maestro_coincide_1"], resumen["maestro_coincide_0"], resumen["sin_hechos"]),
              "- Flujos descartados por terminar después de la mirada (`fin_ms > t_ms`): {}.".format(resumen["flujos_descartados"]),
              "- Tablas que no estaban en las bases: {}.".format(", ".join(resumen["tablas_ausentes"]) or "ninguna"), "",
              "## Reglas de lectura", "",
              "- Celda vacía = sin dato. Nunca se rellena con 0.",
              "- «Qué pesó»: aporte de cada hecho direccional = coeficiente x valor / sd (misma cuenta que `score()` del maestro), con signo; "
              "positivo empuja a largo. Es del maestro cargado, no un juicio de su calidad (el maestro de hoy está entrenado hasta 31-ene-2026).",
              "- `strength` y `strength_btc` salen solo de `condiciones_json`: la ficha pone 0 cuando no hay dato y eso no se copia.",
              "- Retornos, volatilidades y `pos24` están en las unidades de la ficha (fracciones: 0,01 = 1 %). Los pb son puntos básicos (1 pb = 0,01 %).",
              "- `lado`, `lado_posicion`: +1 largo, -1 corto. `t_ms` y `entry_ms`: milisegundos UTC; las horas legibles son de Madrid.",
              "- Se unen por `producto` + `t_ms`; `trade_no` enlaza miradas y operaciones.",
              "- La base de flujo solo tiene ventanas de 30 min, 1 h y 4 h (no hay 5 ni 15 min). Mirá `cobertura.md` para ver desde cuándo hay datos de cada una.", ""]
    for titulo, columnas in (("miradas.csv", MIRADAS_COLUMNAS), ("operaciones.csv", OPERACIONES_COLUMNAS)):
        lineas += ["## Diccionario de `{}`".format(titulo), ""]
        grupo = None
        for nombre, g, descripcion in columnas:
            if g != grupo:
                grupo = g
                lineas.append("**{}**".format(g))
                lineas.append("")
            lineas.append("- `{}`: {}".format(nombre, descripcion))
        lineas.append("")
    return "\n".join(lineas)


def _cobertura_tabla(titulo, columnas, filas, clave_tiempo):
    total = len(filas)
    lineas = ["## {} ({} filas)".format(titulo, total), "", "| columna | grupo | filas con dato | % | desde |", "|---|---|---:|---:|---|"]
    for nombre, grupo, _ in columnas:
        con = [f for f in filas if f.get(nombre) not in (None, "")]
        desde = min((f[clave_tiempo] for f in con if f.get(clave_tiempo) is not None), default=None)
        lineas.append("| `{}` | {} | {} | {} | {} |".format(
            nombre, grupo, len(con), "-" if not total else "{:.1f} %".format(100.0 * len(con) / total), _fecha_madrid(desde)))
    lineas.append("")
    return lineas


def _por_dia(momentos):
    dias = {}
    for ms in momentos:
        dia = _madrid(ms).strftime("%Y-%m-%d")
        dias[dia] = dias.get(dia, 0) + 1
    return dias


def texto_cobertura(filas_m, filas_o, perdidas, decisiones, miradas, desde_ms, hasta_ms):
    lineas = ["# Cobertura: qué columnas tienen dato", "",
              "Para cada columna, cuántas filas la tienen y desde qué fecha (hora de Madrid, primera fila con dato). Sirve para ver qué falta guardar. "
              "Las columnas `futuro_` quedan vacías en las filas recientes porque todavía no pasó el horizonte.", ""]
    lineas += _cobertura_tabla("miradas.csv", MIRADAS_COLUMNAS, filas_m, "t_ms")
    lineas += _cobertura_tabla("operaciones.csv", OPERACIONES_COLUMNAS, filas_o, "entry_ms")
    lineas += ["## huecos", "", "Días en hora de Madrid. «Miradas perdidas»: las que la Terminal no hizo (`miradas_perdidas`). «Decisiones sin mirada»: filas de "
               "`decisions` de la base viva que el auditor no tiene en `miradas`.", ""]
    por_mirada = _por_dia([f["t_ms"] for f in filas_m])
    por_perdida = None if perdidas is None else _por_dia([p["t_ms"] for p in perdidas])
    vistas = {(m["product"], m["t_ms"]) for m in miradas}
    sin_mirada = None if decisiones is None else _por_dia([d["t_ms"] for d in decisiones if d.get("formula_json") is not None and (d["product"], d["t_ms"]) not in vistas])
    if por_perdida is None:
        lineas += ["La base del auditor no tiene la tabla `miradas_perdidas`: no hay dato de miradas perdidas.", ""]
    if sin_mirada is None:
        lineas += ["La base viva no tiene la tabla `decisions`: no hay comparación de decisiones.", ""]
    dias = sorted(set(por_mirada) | set(por_perdida or {}) | set(sin_mirada or {}))
    lineas += ["| día | miradas exportadas | miradas perdidas | decisiones sin mirada |", "|---|---:|---:|---:|"]
    for dia in dias:
        lineas.append("| {} | {} | {} | {} |".format(dia, por_mirada.get(dia, 0), "-" if por_perdida is None else por_perdida.get(dia, 0),
                                                     "-" if sin_mirada is None else sin_mirada.get(dia, 0)))
    if not dias:
        lineas.append("| (sin días en el rango) | 0 | - | - |")
    lineas.append("")
    return "\n".join(lineas)


# --------------------------------------------------------------------------- línea de comandos


def _parser():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--live", required=True, help="ruta de live.sqlite de la Terminal (solo lectura)")
    parser.add_argument("--auditor", default=None, help="ruta de auditor.sqlite (solo lectura); por defecto, junto a --live")
    parser.add_argument("--salida", required=True, help="carpeta donde se escriben miradas.csv, operaciones.csv, LEEME.md y cobertura.md")
    parser.add_argument("--desde", default=DESDE_DEFECTO, help="AAAA-MM-DD (UTC); por defecto %(default)s y no puede ser anterior")
    parser.add_argument("--hasta", default=None, help="AAAA-MM-DD (UTC), incluye todo ese día; por defecto, sin tope")
    parser.add_argument("--maestro", default=None, help="maestro a usar para «qué pesó»; por defecto el de config/terminal-activa.json (o qwen-live.json)")
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        resumen = exportar(args.live, args.salida, auditor=args.auditor, desde=args.desde, hasta=args.hasta, maestro=args.maestro)
    except PuenteError as error:
        print("error: {}".format(error), file=sys.stderr)
        return 2
    except sqlite3.Error as error:
        print("error al leer las bases (solo lectura): {}".format(error), file=sys.stderr)
        return 2
    print("puente escrito en {}: {} miradas, {} operaciones, maestro {}, {} flujos descartados".format(
        args.salida, resumen["miradas"], resumen["operaciones"], resumen["maestro_hash"], resumen["flujos_descartados"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
