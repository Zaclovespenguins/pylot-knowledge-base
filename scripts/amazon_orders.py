#!/usr/bin/env python3
"""Print the most recent Amazon orders as FeedConnector JSON: {"events": [...], "nextCursor": ...}.

Auth: run `amazon-orders login --browser` once (session persists), or set AMAZON_USERNAME /
AMAZON_PASSWORD / AMAZON_OTP_SECRET_KEY. Logs go to stderr; stdout is JSON only.
Usage: amazon_orders.py [--since CURSOR] [--limit 5]
"""
import argparse
import json
import sys
from datetime import datetime, timezone


def to_event(order) -> dict:
    """One order -> FeedEvent. Order dates have no time, so midnight UTC is used."""
    placed = datetime(order.order_placed_date.year, order.order_placed_date.month,
                      order.order_placed_date.day, tzinfo=timezone.utc)
    items = [{"title": i.title, "price": i.price, "quantity": i.quantity, "asin": i.asin}
             for i in order.items]
    names = ", ".join(i["title"] for i in items[:2]) or "order"
    return {
        "source": "order",
        "sourceid": f"amazon-order:{order.order_number}",
        "timestamp": placed.isoformat().replace("+00:00", "Z"),
        "title": f"Amazon order: {names}" + (" +more" if len(items) > 2 else ""),
        "orderNumber": order.order_number,
        "grandTotal": order.grand_total,
        "itemCount": order.item_count,
        "items": items,
        "orderLink": order.order_details_link,
        "recipient": order.recipient.name if order.recipient else None,
        "paymentMethod": order.payment_method,
        "paymentMethodLast4": order.payment_method_last_4,
    }


def fetch(limit: int) -> list:
    from amazonorders.orders import AmazonOrders
    from amazonorders.session import AmazonSession

    session = AmazonSession()
    session.login()
    client = AmazonOrders(session)
    # No "past 12 months" filter exists, so read this calendar year, then last year if short.
    # shortcut: this pages through the whole year's history; fine for a small account, add a limit if slow.
    this_year = datetime.now().year
    orders = list(client.get_orders(year=this_year))
    if len(orders) < limit:
        orders += list(client.get_orders(year=this_year - 1))
    recent = orders[:limit]  # Amazon lists newest first
    # payment fields only exist on full details; fetch just these orders, not the whole window
    return [client.get_order(o.order_number) for o in recent]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--since", default="")  # unused: inserts dedupe on (source, sourceid)
    p.add_argument("--limit", type=int, default=5)
    args = p.parse_args()
    events = [to_event(o) for o in fetch(args.limit)]
    json.dump({"events": events, "nextCursor": datetime.now(timezone.utc).isoformat()}, sys.stdout)


if __name__ == "__main__":
    main()
