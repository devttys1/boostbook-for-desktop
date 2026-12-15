"""the pages send a Content-Security-Policy without 'unsafe-eval', and Playwright's own in-page polling for
wait_for_function evaluates its predicate with eval, which that policy refuses (EvalError). The tests poll from
here instead: page.evaluate goes through the DevTools protocol, which a page's CSP doesn't apply to."""

import time

import pytest

try:
    from playwright.sync_api import Error, Page
except ImportError:  # no "ui" extra (CI's slim image): the test modules skip themselves
    Page = None


def _poll(self: Page, expression: str, arg=None, timeout: float | None = None, polling=None):
    body = expression.strip()
    looks_like_function = body.startswith(("function", "async")) or "=>" in body.split("\n", 1)[0][:60]
    fn = body if looks_like_function else f"() => !!({body})"  # a boolean, not the object over the wire
    deadline = time.monotonic() + (30000 if timeout is None else timeout) / 1000
    while True:
        try:
            value = self.evaluate(fn, arg) if arg is not None else self.evaluate(fn)
        except Error as e:
            if "Execution context was destroyed" not in str(e):
                raise
            value = None
        if value:
            return value
        if time.monotonic() > deadline:
            raise TimeoutError(f"wait_for_function: {expression[:80]} still false after {timeout} ms")
        time.sleep(0.05)


@pytest.fixture(autouse=True)
def _poll_without_eval(monkeypatch):
    if Page is not None:
        monkeypatch.setattr(Page, "wait_for_function", _poll)
