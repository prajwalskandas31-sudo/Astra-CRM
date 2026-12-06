"""The name a client goes by everywhere in the CRM.

A Non-Individual (Corporate / Firm) client is known by its Firm Name (the Company Name on the Client
Information Page), never by the person who registered it: Laxmipathi registering for "Island Dreams Resort"
appears as "Island Dreams Resort". An Individual client is "<Title> <Client Name>".
"""

NON_INDIVIDUAL = "Non-Individual"


def _text(value) -> str:
    return " ".join(str(value or "").split())


def display_name(*sources, fallback: str = "") -> str:
    """The client's name from the first source that has each field (Client Information details, then the
    sale, paid record, e-sign record …). fallback is used when no source has a Client Name."""
    def first(key):
        for s in sources:
            if isinstance(s, dict) and _text(s.get(key)):
                return _text(s.get(key))
        return ""

    firm = first("firmName")
    if first("clientCategory") == NON_INDIVIDUAL and firm:
        return firm
    person = first("clientName") or _text(fallback)
    return " ".join(x for x in (first("clientPrefix"), person) if x)
