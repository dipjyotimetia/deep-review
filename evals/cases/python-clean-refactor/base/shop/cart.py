def total(items, tax_rate):
    amount = 0
    for item in items:
        amount += item.price * item.quantity
    return round(amount * (1 + tax_rate), 2)
