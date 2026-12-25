def subtotal(items):
    return sum(item.price * item.quantity for item in items)


def total(items, tax_rate):
    return round(subtotal(items) * (1 + tax_rate), 2)
