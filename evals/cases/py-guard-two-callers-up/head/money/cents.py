def cents(text):
    whole, fraction = text.split(".")
    return int(whole) * 100 + int(fraction)
