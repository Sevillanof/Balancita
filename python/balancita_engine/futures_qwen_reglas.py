"""DOS REGLAS DE ENTRADA DEL MAESTRO (Fran, 12-nov-2026; ``analisis/maestro-paso-a-paso-12nov``). Solo ETH, solo paper, apagadas por defecto.

* ``no_vender_subida_30d`` (regla A): el maestro no abre ventas (entradas CORTO) cuando el cierre de la última vela cerrada está
  ``SUBIDA_MIN`` (10 %) o más por encima del cierre de la vela que cerró 30 días antes. No toca compras, salidas, rebotes ni noticias.
  Sin 30 días de historia no bloquea. La historia sale de ``analista.Movement`` (la lee desde 100 días antes del calentamiento).
* ``sumar_lugares_60min`` (regla B): con alguna posición del maestro abierta, otra del mismo lado entra aunque la señal no se haya apagado
  (se quita el bloqueo ``mismo_episodio``), pero solo si la posición más reciente de ese lado entró hace ``SEPARACION_MIN`` (60) minutos o más.

* ``media_apuesta_neutro`` (regla C, 3-dic-2026, pedido de Fran; regla sellada en ``analisis/maestro-tendencias-13nov/regla-media-apuesta-escrita-antes.md``):
  toda entrada del maestro con la tendencia D1 en NEUTRO abre con la MITAD del tamaño (``TENDENCIA_FACTOR`` 0,5, encima del tamaño que ya le toca). No quita
  entradas, no toca salidas, rebotes ni noticias. D1: ALCISTA si ret30 >= +8 % y precio > media de 50 días; BAJISTA si ret30 <= -8 % y precio < media;
  una vez alcista sigue mientras ret30 > 0 y precio > media (análogo bajista); si no, NEUTRO. Precio = el de las 00:00 UTC de cada día. Sin historia
  suficiente (sin ret30 o sin media) NO achica: entra con tamaño completo («sin dato»).

Sin la clave ``reglas_maestro`` (o con las dos en ``apagado``) todo funciona EXACTAMENTE como antes. Valores fijos: no son perillas.
Los motivos de bloqueo nuevos son ``subida_30d`` y ``separacion_60min`` (los registra el auditor).
"""

DAY_MS = 86_400_000
MINUTE_MS = 60_000
SUBIDA_DIAS = 30
SUBIDA_MIN = 0.10
SEPARACION_MIN = 60
CLAVES = ("no_vender_subida_30d", "sumar_lugares_60min", "media_apuesta_neutro")
ESTADOS = ("apagado", "prendido")
KIND_SUBIDA, KIND_SEPARACION = "subida_30d", "separacion_60min"
TENDENCIA_FACTOR = 0.5
TENDENCIA_ENTRADA_PCT = 0.08          # ret30 de +-8 % para entrar en alcista / bajista
TENDENCIA_SMA_DIAS = 50
TENDENCIA_RET_DIAS = 30
TENDENCIA_MIN_DIAS = 45               # días con precio dentro de la media de 50 para aceptarla
ALCISTA, NEUTRO, BAJISTA = 1, 0, -1
NOMBRES_TENDENCIA = {ALCISTA: "alcista", NEUTRO: "neutro", BAJISTA: "bajista"}


def settings(cfg):
    """``{"A": bool, "B": bool, "C": bool}`` de una config; sin la clave, todas apagadas."""
    raw = (cfg or {}).get("reglas_maestro")
    if raw is None:
        return {"A": False, "B": False, "C": False}
    if not isinstance(raw, dict) or set(raw) - set(CLAVES):
        raise ValueError("reglas_maestro: lleva {}".format(", ".join(CLAVES)))
    for clave, valor in raw.items():
        if valor not in ESTADOS:
            raise ValueError("reglas_maestro.{}: tiene que ser {}".format(clave, " o ".join(ESTADOS)))
    return {"A": raw.get("no_vender_subida_30d") == "prendido", "B": raw.get("sumar_lugares_60min") == "prendido",
            "C": raw.get("media_apuesta_neutro") == "prendido"}


def subida_30d(last_close, past_close):
    """``cierre / cierre de hace 30 días - 1``, o ``None`` sin los dos precios."""
    if not last_close or not past_close or past_close <= 0:
        return None
    return last_close / past_close - 1.0


def vende_bloqueada(rise):
    """True cuando la subida de 30 días alcanza el 10 % (la regla A veta la venta)."""
    return rise is not None and rise >= SUBIDA_MIN - 1e-12


def lugar_reciente(positions, side_name, t_ms):
    """True cuando alguna posición abierta del maestro de ese lado entró hace menos de ``SEPARACION_MIN`` minutos (regla B)."""
    return any(p.side == side_name and t_ms - p.entry_ms < SEPARACION_MIN * MINUTE_MS for p in positions)


class Tendencia:
    """Tendencia D1 de ETH día a día (``+1`` alcista, ``0`` neutro, ``-1`` bajista, ``None`` sin historia) con el freno a los cambios.

    ``closes`` es el diccionario ``fin de vela de 5 min -> cierre`` de ``analista.Movement`` (el mismo objeto: se ve crecer). El precio del día
    ``d`` es el de las 00:00 UTC (cierre de la vela que termina a esa hora). Solo usa días ya empezados (nada del futuro). El estado del
    freno arranca en neutro el primer día con datos y avanza día a día; cada día se calcula una sola vez.
    """

    def __init__(self, closes):
        self.closes = closes
        self.states = {}
        self._cur = NEUTRO
        self._next = None

    def _price(self, day):
        return self.closes.get(day * DAY_MS)

    def _state_of(self, day):
        now = self._price(day)
        past = self._price(day - TENDENCIA_RET_DIAS)
        window = [self._price(k) for k in range(day - TENDENCIA_SMA_DIAS + 1, day + 1)]
        window = [p for p in window if p]
        if not now or not past or len(window) < TENDENCIA_MIN_DIAS:
            return None
        ret = now / past - 1.0
        sma = sum(window) / len(window)
        cur = self._cur
        if cur == ALCISTA and not (ret > 0 and now > sma):
            cur = NEUTRO
        elif cur == BAJISTA and not (ret < 0 and now < sma):
            cur = NEUTRO
        if cur == NEUTRO:
            if ret >= TENDENCIA_ENTRADA_PCT and now > sma:
                cur = ALCISTA
            elif ret <= -TENDENCIA_ENTRADA_PCT and now < sma:
                cur = BAJISTA
        self._cur = cur
        return cur

    def at(self, t_ms):
        """El estado del día de ``t_ms`` (``None`` si no hay 50 días de historia)."""
        day = t_ms // DAY_MS
        if not self.closes:
            return None
        if self._next is None:
            self._next = min(self.closes) // DAY_MS + 1
        while self._next <= day:
            self.states[self._next] = self._state_of(self._next)
            self._next += 1
        return self.states.get(day)


def media_apuesta(estado):
    """El factor de tamaño de la regla C para un estado de tendencia: 0,5 en neutro, 1 en cualquier otro caso (incluido sin dato)."""
    return TENDENCIA_FACTOR if estado == NEUTRO else 1.0
