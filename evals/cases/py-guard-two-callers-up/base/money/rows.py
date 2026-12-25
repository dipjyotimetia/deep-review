from money.cents import cents


def to_row(record):
    return {"name": record["name"], "cents": cents(record["amount"])}
