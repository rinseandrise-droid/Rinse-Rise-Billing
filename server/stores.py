"""Store definitions and per-request active store context for multi-store billing."""

from __future__ import annotations

import contextvars
from dataclasses import dataclass


@dataclass(frozen=True)
class StoreConfig:
    code: str
    name: str
    full_name: str
    city: str
    address: str
    address_lines: tuple[str, ...]
    phone: str
    hours: str
    pg_schema: str
    sqlite_filename: str
    review_url: str

    def to_dict(self) -> dict[str, object]:
        return {
            "code": self.code,
            "name": self.name,
            "fullName": self.full_name,
            "city": self.city,
            "address": self.address,
            "addressLines": list(self.address_lines),
            "phone": self.phone,
            "hours": self.hours,
            "schema": self.pg_schema,
            "reviewUrl": self.review_url,
        }


STORES: dict[str, StoreConfig] = {
    "RR001": StoreConfig(
        code="RR001",
        name="Ananth Nagar, Bangalore",
        full_name="Rinse & Rise — Ananth Nagar, Bangalore",
        city="Bangalore",
        address=(
            "Shop No 1, Site No 211, 15th Cross, 4th Main, "
            "Ananth Nagar Phase 1, Electronic City, Bangalore 560100"
        ),
        address_lines=(
            "Shop No 1, Site No 211, 15th Cross, 4th Main,",
            "Ananth Nagar Phase 1, Electronic City, Bangalore 560100",
        ),
        phone="9591506548",
        hours="9 AM - 9 PM",
        pg_schema="public",
        sqlite_filename="rinse_rise.db",
        review_url="https://g.page/r/CaSto0sK11yGEAE/review",
    ),
    "RR002": StoreConfig(
        code="RR002",
        name="Risendra, Bangalore",
        full_name="Rinse & Rise — Risendra, Bangalore",
        city="Bangalore",
        address="Risendra, Bangalore",
        address_lines=("Risendra, Bangalore",),
        phone="9591506548",
        hours="9 AM - 9 PM",
        pg_schema="rr002",
        sqlite_filename="rinse_rise_rr002.db",
        review_url="https://g.page/r/CakKLIEQ8ehYEBM/review",
    ),
}

DEFAULT_STORE_CODE = "RR001"
STORE_COOKIE_NAME = "rr_billing_store"

_STORE_ALIASES: dict[str, str] = {
    "RR001": "RR001",
    "ANANTH NAGAR": "RR001",
    "ANANTH NAGAR BANGALORE": "RR001",
    "ANANTH NAGAR BANGLORE": "RR001",
    "ELECTRONIC CITY": "RR001",
    "RR002": "RR002",
    "RISENDRA": "RR002",
    "RISENDRA BANGALORE": "RR002",
    "RISENDRA BANGLORE": "RR002",
}

_active_store_var: contextvars.ContextVar[str] = contextvars.ContextVar(
    "rr_active_store", default=DEFAULT_STORE_CODE
)


def resolve_store_input(raw: str | None) -> StoreConfig:
    cleaned = " ".join(str(raw or "").strip().upper().replace(",", " ").split())
    code = _STORE_ALIASES.get(cleaned)
    if code and code in STORES:
        return STORES[code]
    raise ValueError("Store not found. Enter RR001 or RR002.")


def get_store(code: str | None = None) -> StoreConfig:
    if not code:
        return STORES[get_active_store_code()]
    normalized = str(code).strip().upper()
    if normalized in STORES:
        return STORES[normalized]
    return STORES[DEFAULT_STORE_CODE]


def list_stores() -> list[dict[str, object]]:
    return [STORES[k].to_dict() for k in sorted(STORES.keys())]


def get_active_store_code() -> str:
    code = _active_store_var.get()
    return code if code in STORES else DEFAULT_STORE_CODE


def set_active_store(code: str | None) -> contextvars.Token[str]:
    store = get_store(code)
    return _active_store_var.set(store.code)


def reset_active_store(token: contextvars.Token[str]) -> None:
    _active_store_var.reset(token)
