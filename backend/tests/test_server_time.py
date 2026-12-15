from datetime import datetime

from app.api._ser import _iso


def test_naive_server_time_is_serialized_as_utc():
    assert _iso(datetime(2026, 10, 24, 13, 0, 0)) == "2026-10-24T13:00:00Z"
