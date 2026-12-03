"""ENTRADA MAKER de paper (Fran, 3-dic-2026: «el tipo de orden iría siempre por maker, ahorramos en comisión»). Apagada por defecto.

Con ``entrada_maker`` en la config, la entrada del MAESTRO (no rebotes ni noticias) no paga mercado: deja una orden límite al precio de cierre
de la vela de la mirada y espera:

* se llena si una vela posterior ATRAVIESA el precio (compra: mínimo por debajo; venta: máximo por encima; igual que la salida maker, conservador);
  llena al precio de la orden, sin impacto y con comisión maker en la pata de entrada;
* si pasan ``espera_min`` minutos sin llenarse: ``respaldo`` ``mercado`` entra a mercado al cierre de esa vela (como hoy), ``cancelar`` no entra.

La orden espera mientras ocupa un lugar y su saldo; no se abre otra entrada del maestro hasta que se resuelva. Las salidas, los tiempos de
36 h / 24 h y las comisiones de salida cuentan desde el llenado. Solo velas (paper actual de la Terminal y Estrategias); no hay orden real.
Sin la clave todo funciona EXACTAMENTE como antes.
"""

SCHEMA = "balancita-entrada-maker.v1"
RESPALDOS = ("mercado", "cancelar")
ESPERA_MIN, ESPERA_MAX = 5, 240
KIND_PENDIENTE = "entrada_pendiente"


def settings(cfg):
    """``{"espera_min": int, "respaldo": str}`` o ``None`` (entrada a mercado como siempre)."""
    raw = (cfg or {}).get("entrada_maker")
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) != {"espera_min", "respaldo"}:
        raise ValueError("entrada_maker: lleva espera_min y respaldo")
    wait = raw["espera_min"]
    if isinstance(wait, bool) or not isinstance(wait, int) or not ESPERA_MIN <= wait <= ESPERA_MAX or wait % 5:
        raise ValueError("entrada_maker.espera_min: tiene que ser un múltiplo de 5 entre {} y {}".format(ESPERA_MIN, ESPERA_MAX))
    if raw["respaldo"] not in RESPALDOS:
        raise ValueError("entrada_maker.respaldo: tiene que ser {}".format(" o ".join(RESPALDOS)))
    return {"espera_min": wait, "respaldo": raw["respaldo"]}


def reached(side, limit, high, low):
    """True cuando la vela atraviesa el precio de la orden (estricto: tocarlo no llena)."""
    return low < limit if side == "LONG" else high > limit
