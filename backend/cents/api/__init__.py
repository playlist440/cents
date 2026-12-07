"""All API routers. To add one: create `api/<name>.py` with `router = APIRouter()` and append
it below. PUBLIC routers need no session; every other router requires one."""

from __future__ import annotations

from fastapi import APIRouter

from . import (accounts, assets, besparen, bootstrap, calendar, categories, checklist, checks, creditcard, data, goals, health, imports, manual_subs, mortgage, networth, overview,
               own_rules, prices, recap, recurring, review, rules, session, settings, smart, sort, tags, transactions)

PUBLIC_ROUTERS: list[APIRouter] = [session.public_router, health.public_router]

PROTECTED_ROUTERS: list[APIRouter] = [
    session.router,
    bootstrap.router,
    imports.router,
    transactions.router,
    sort.router,
    review.router,
    categories.router,
    tags.router,
    rules.router,
    own_rules.router,
    accounts.router,
    settings.router,
    data.router,
    # analytics
    overview.router,
    recurring.router,
    manual_subs.router,
    checklist.router,
    smart.router,
    goals.router,
    networth.router,
    mortgage.router,
    assets.router,
    prices.router,
    calendar.router,
    recap.router,
    checks.router,
    besparen.router,
    creditcard.router,
]
