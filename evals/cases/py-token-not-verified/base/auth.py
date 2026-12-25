import jwt


def user_of(token: str, key: str) -> str:
    claims = jwt.decode(token, key, algorithms=["HS256"])
    return claims["sub"]
