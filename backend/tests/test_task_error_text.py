"""11-24 打磨：任务失败文案不再直接贴英文异常。"""

from sqlalchemy.exc import OperationalError

from app.services.tasks.error_text import DB_BUSY_TEXT, internal_error_text, is_db_busy
from app.services.tasks.handlers._shared import friendly_error


def test_db_locked_is_chinese_and_retryable():
    exc = OperationalError("UPDATE task_runs", {}, Exception("database is locked"))
    assert is_db_busy(exc)
    msg = friendly_error(exc)
    assert msg == DB_BUSY_TEXT
    assert msg.retryable is True


def test_db_busy_found_through_cause():
    inner = OperationalError("SELECT 1", {}, Exception("deadlock detected"))
    try:
        try:
            raise inner
        except OperationalError as e:
            raise RuntimeError("wrapped") from e
    except RuntimeError as outer:
        assert is_db_busy(outer)


def test_internal_english_error_hidden():
    msg = friendly_error(KeyError("x"))
    assert "KeyError" in msg and "程序内部错误" in msg
    assert "'x'" not in msg


def test_internal_chinese_error_kept():
    assert internal_error_text(ValueError("素材图缺失")) == "生成失败：素材图缺失"


def test_plain_lock_word_not_db_busy():
    assert not is_db_busy(ValueError("the user locked the door"))
