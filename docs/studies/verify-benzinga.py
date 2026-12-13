#!/usr/bin/env python3
"""Alpaca の公式例を検証。--live は契約の範囲内で実行する取得性調査専用。"""

import argparse
import json
import os
import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

DOCS = ("https://raw.githubusercontent.com/alpacahq/alpaca-docs/"
        "2080c5e0efbbd812c48eef9209a7a9962de67d2a/content/")
API = "https://data.alpaca.markets/v1beta1/news"
NAMES = {"BTCUSD": r"bitcoin|btc", "ETHUSD": r"ethereum|ether|eth", "SOLUSD": r"solana|sol"}
DAY = timedelta(days=1)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def get(url, headers):
    with build_opener(NoRedirect).open(Request(url, headers=headers), timeout=12) as response:
        if response.status != 200:
            raise ValueError
        data = response.read(2_000_001)
        if len(data) > 2_000_000:
            raise ValueError
        return data.decode("utf-8")


def timestamp(value):
    try:
        t = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return t if t.tzinfo else None
    except (AttributeError, ValueError):
        return None


def exact_time(value):
    # datetime はマイクロ秒に切り捨てる。RFC3339 の残りを保持して境界を比較する。
    if not isinstance(value, str):
        return None
    match = re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})", value)
    dt = timestamp(value) if match else None
    if not dt:
        return None
    return dt, (match.group(1) or "")[6:].rstrip("0")


def mentions(row, symbol):
    text = f"{row.get('headline', '')} {row.get('summary', '')}"
    return bool(re.search(r"\b(" + NAMES[symbol] + r")\b", text, re.I))


def valid_url(url):
    if not isinstance(url, str):
        return False
    try:
        parts = urlsplit(url)
        return parts.scheme == "https" and parts.netloc in {"www.benzinga.com", "benzinga.com"}
    except ValueError:
        return False


def samples():
    # 固定コミットの JSON 例のみを行番号で切り出す。記事ページは開かない。
    lines = get(DOCS + "market-data/news.md", {}).splitlines()
    row = json.loads("\n".join(lines[108:140]))
    path = "api-references/market-data-api/news-data/historical.md"
    lines = get(DOCS + path, {}).splitlines()
    other = json.loads("\n".join(lines[53:72]))["news"][0]
    created, updated = timestamp(row["created_at"]), timestamp(row["updated_at"])
    if not (row["id"] == 24899683 and row["source"] == "benzinga"
            and created <= timestamp("2022-01-05T20:15:00Z") < updated <= timestamp("2022-01-05T20:30:00Z")
            and set(NAMES).issubset(row["symbols"])
            and [s for s in NAMES if mentions(row, s)] == ["BTCUSD", "SOLUSD"]
            and other["id"] == 24843171 and other["summary"] == ""):
        raise ValueError
    print("公式例のみを確認。実APIは未照会。")
    print(f"24899683 作成 {created.isoformat()} 更新 {updated.isoformat()}")
    print("20:15 UTC は更新後の版を除外。20:30 UTC は日時条件を満たすが当時の公開は未確認。")
    print("BTC・ETH・SOL タグあり。見出し・要旨に BTC・SOL の言及あり、ETH の主題性は確認できず。")
    print("24843171（株式記事）の要旨は空。")


def fetch(symbol, start, end, headers, order="desc"):
    params = dict(symbols=symbol, start=start.isoformat(), end=end.isoformat(),
                  sort=order, limit=50, include_content="false")
    rows, seen = [], set()
    for page in range(1, 6):
        data = json.loads(get(API + "?" + urlencode(params), headers))
        items = data["news"]
        if not isinstance(items, list) or not all(isinstance(row, dict) for row in items):
            raise ValueError
        rows.extend(items)
        if "next_page_token" not in data and len(items) >= params["limit"]:
            return rows, page, "一部取得・次ページ不明"
        token = data.get("next_page_token")
        if token is None:
            return rows, page, "最終ページ"
        if not isinstance(token, str) or not token.strip() or len(token) > 4096:
            raise ValueError
        if token in seen:
            return rows, page, "一部取得・トークン反復"
        params["page_token"] = token
        seen.add(token)
    return rows, page, "一部取得・5ページ上限"


def metrics(rows, symbol, start, end):
    """各率の分母は取得行数。重複も数え、該当行なしの場合は率を出さない。"""
    if not rows:
        return {"取得行数": 0}
    counts, ids, latest = Counter(), set(), None
    lower, upper = (start, ""), (end, "")
    for row in rows:
        created, updated = exact_time(row.get("created_at")), exact_time(row.get("updated_at"))
        tag = isinstance(row.get("symbols"), list) and symbol in row["symbols"]
        counts["タグ一致"] += tag
        counts["見出し・要旨での言及"] += mentions(row, symbol)
        counts["Benzinga"] += row.get("source") == "benzinga"
        for key in ("headline", "summary", "url"):
            counts[key + "欠損"] += not (isinstance(row.get(key), str) and row[key].strip())
        counts["URL欠損または対象外"] += not valid_url(row.get("url"))
        article_id = row.get("id")
        if type(article_id) is int:
            counts["ID重複"] += article_id in ids
            ids.add(article_id)
        else:
            counts["ID不明"] += 1
        counts["時刻不明"] += not (created and updated)
        if created and updated:
            counts["作成範囲外"] += not lower <= created <= upper
            counts["更新範囲外"] += not lower <= updated <= upper
            counts["更新が作成より前"] += updated < created
            if tag and row.get("source") == "benzinga" and lower <= created <= updated <= upper:
                latest = max(latest or created, created)
    return {"取得行数": len(rows), "比率%": {k: round(100 * v / len(rows), 2) for k, v in counts.items()},
            "検索末尾から最新作成までの分": round((end - latest[0]).total_seconds() / 60, 1) if latest else None}


def live():
    key, secret = os.getenv("APCA_API_KEY_ID"), os.getenv("APCA_API_SECRET_KEY")
    if not (key and key.strip() and secret and secret.strip()):
        print("実API未確認。APCA_API_KEY_ID / APCA_API_SECRET_KEY が揃わないため通信なし。")
        return 2
    headers = {"APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret}
    now = datetime.now(timezone.utc).replace(microsecond=0)
    print("直近の検索末尾は実行時刻の15分前。鮮度は記事の経過時間で配信遅延ではありません。")
    partial = False
    for end in (timestamp("2022-01-05T23:59:59Z"), timestamp("2024-01-11T23:59:59Z"),
                now - timedelta(minutes=15)):
        for symbol in NAMES:
            print(symbol, (end - DAY).isoformat(), end.isoformat(), flush=True)
            rows, pages, status = fetch(symbol, end - DAY, end, headers)
            partial |= status != "最終ページ"
            summary = metrics(rows, symbol, end - DAY, end) if rows or status == "最終ページ" else None
            print(status, pages, "ページ", json.dumps(summary, ensure_ascii=False))
    # 直近の観測方式と同じ条件でも明示的な終了時刻を試す。
    start = now - timedelta(hours=1)
    print("3銘柄一括・昇順・直近60分", start.isoformat(), now.isoformat(), flush=True)
    rows, pages, status = fetch(",".join(NAMES), start, now, headers, order="asc")
    partial |= status != "最終ページ"
    print(status, pages, "ページ", "取得行数", len(rows))
    for symbol in NAMES:
        tagged = [r for r in rows if isinstance(r.get("symbols"), list) and symbol in r["symbols"]]
        if tagged or status == "最終ページ":
            print(symbol, json.dumps(metrics(tagged, symbol, start, now), ensure_ascii=False))
    return 2 if partial else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="公式例の代わりに Alpaca News API のみを照会")
    args = parser.parse_args()
    print("収録の完全性、当時の版の公開、利用許諾はこの検証では証明できません。")
    try:
        return live() if args.live else samples()
    except HTTPError as error:
        print(f"未確認。HTTP {error.code} で中断。")
    except Exception as error:
        # 例外文にはリクエスト情報やレスポンス本文が含まれる可能性がある。
        print(f"未確認。{type(error).__name__} で中断。")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
