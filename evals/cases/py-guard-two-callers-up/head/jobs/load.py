import re

from money.rows import to_row

AMOUNT = re.compile(r"[0-9]+[.][0-9]{2}")


def load_all(records):
    return [to_row(r) for r in records if AMOUNT.fullmatch(r["amount"])]
