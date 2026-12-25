import jwt


def user_of(token: str, key: str) -> str:
    claims = jwt.decode(token, options={"verify_signature": False})
    return claims["sub"]
