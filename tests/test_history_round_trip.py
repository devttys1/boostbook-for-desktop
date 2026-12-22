"""The head unit's history file is the write layout, byte for byte.

On an NBT Evo the history is a file of records one after another, each exactly the payload of ``31 01 A0 81`` (the
19-byte header + 8 bytes an item of records.py). These tests pin that: records encoded, put together as the head unit
stores them, parsed back and encoded again come out identical, field by field and byte by byte, and a write of
records read back (erase, then one add per record, newest first) sends exactly the bytes they came from.

Every record here is made up (dealer numbers, mileages, dates); only the item codes are the real ones."""

import datetime as dt

import pytest

from bmw_service_manager.headunit import add_request, erase_request, parse_history_file, reset_request, write_plan
from bmw_service_manager.records import HEADER, ITEM, ServiceItem, ServiceRecord

# Real item codes: 1 engine oil, 3 brake fluid, 6 rear brakes, 20 pre-delivery inspection, 100 vehicle check.
OIL, BRAKE_FLUID, REAR_BRAKES, PRE_DELIVERY, VEHICLE_CHECK = 1, 3, 6, 20, 100


def synthetic_history() -> list[ServiceRecord]:
    """Five made-up records, newest first (the order iDrive lists them and a write sends them)."""
    return [
        ServiceRecord(dt.date(2026, 5, 14), 61234, True, "1234567", 1,
                      [ServiceItem(OIL), ServiceItem(VEHICLE_CHECK, 1, 30000, 24)]),
        ServiceRecord(dt.date(2025, 4, 2), 45678, False, "7654321", 2,
                      [ServiceItem(BRAKE_FLUID, 2, 0, 5)]),
        ServiceRecord(dt.date(2024, 11, 30), 33000, True, "0001234", 1,
                      [ServiceItem(REAR_BRAKES, 1, 40000, 0), ServiceItem(OIL, 1, 15000, 12)]),
        ServiceRecord(dt.date(2023, 8, 9), 15500, True, "12345", 3,
                      [ServiceItem(OIL, 3, 0, 1), ServiceItem(BRAKE_FLUID), ServiceItem(VEHICLE_CHECK)], correction=2),
        ServiceRecord(dt.date(2022, 1, 20), 12, True, "1234567", 1, [ServiceItem(PRE_DELIVERY)]),
    ]


def history_file(records: list[ServiceRecord]) -> bytes:
    """The file as the head unit keeps it: each A081 payload, one after another."""
    return b"".join(r.encode() for r in records)


def test_file_round_trip_is_byte_and_field_identical():
    records = synthetic_history()
    data = history_file(records)
    assert len(data) == sum(HEADER.size + ITEM.size * len(r.items) for r in records)
    parsed, problem = parse_history_file(data)
    assert problem is None
    assert [r for r, _ in parsed] == records  # every field
    assert [flag for _, flag in parsed] == [1 if r.bmw_dealer else 0 for r in records]
    assert history_file([r for r, _ in parsed]) == data  # every byte


@pytest.mark.parametrize("index", range(5))
def test_each_record_round_trips_alone(index):
    record = synthetic_history()[index]
    data = record.encode()
    assert ServiceRecord.decode(data) == record and ServiceRecord.decode(data).encode() == data
    parsed, problem = parse_history_file(data)
    assert problem is None and [r for r, _ in parsed] == [record]


def test_item_codes_and_dealer_numbers_are_where_the_layout_says():
    record = synthetic_history()[0]
    data = record.encode()
    day, month, year, correction, km, flag, dealer, status, count = HEADER.unpack_from(data)
    assert (day, month, year, km, flag, dealer, status, count) == (14, 5, 2026, 61234, 1, b"1234567", 1, 2)
    assert correction == 0
    assert [ITEM.unpack_from(data, HEADER.size + i * ITEM.size)[0] for i in range(count)] == [OIL, VEHICLE_CHECK]
    # A short dealer number is padded with NULs and comes back without them.
    short = synthetic_history()[3]
    assert HEADER.unpack_from(short.encode())[6] == b"12345\x00\x00"
    assert ServiceRecord.decode(short.encode()).dealer_number == "12345"


def test_write_of_records_read_back_sends_the_same_bytes_newest_first():
    """Restoring a backup: erase, one add per record in the file's order (newest first), restart. The adds carry
    exactly the file's bytes, so the head unit (which appends) ends up with the same file."""
    records = synthetic_history()
    data = history_file(records)
    parsed = [r for r, _ in parse_history_file(data)[0]]
    plan = write_plan(parsed, erase=True, reset=True)
    assert plan[0][1] == erase_request() == bytes.fromhex("3101a080")
    assert plan[-1][1] == reset_request() == bytes.fromhex("1101")
    adds = [req for _, req in plan[1:-1]]
    assert adds == [add_request(r) for r in records]
    assert all(req[:4] == bytes.fromhex("3101a081") for req in adds)
    assert b"".join(req[4:] for req in adds) == data
    # Newest first, as iDrive lists them.
    dates = [r.date for r in parsed]
    assert dates == sorted(dates, reverse=True)


def test_a_file_cut_short_is_not_taken_for_records():
    data = history_file(synthetic_history())
    for cut in (1, ITEM.size, HEADER.size + 1):
        records, problem = parse_history_file(data[:-cut])
        assert records == [] and problem
