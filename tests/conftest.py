"""Shared test setup: the pages' update check (/api/update) never asks GitHub during tests."""

import os
import tempfile

os.environ.setdefault("BOOSTBOOK_NO_UPDATE_CHECK", "1")
# Copies saved before an erase go to a temporary folder, not the user's app data.
os.environ.setdefault("BOOSTBOOK_BACKUP_DIR", tempfile.mkdtemp(prefix="boostbook-backups-"))
# Head-unit reads likewise.
os.environ.setdefault("BOOSTBOOK_READS_DIR", tempfile.mkdtemp(prefix="boostbook-reads-"))

# every /api/ request carries the per-start secret the page is served with. The tests' clients send it by
# default (as the page does); a test that checks the refusal removes it from client.environ_base.
import flask  # noqa: E402

_test_client = flask.Flask.test_client


def _test_client_with_token(self, *args, **kwargs):
    client = _test_client(self, *args, **kwargs)
    token = self.config.get("API_TOKEN")
    if token:
        client.environ_base["HTTP_X_BOOSTBOOK_TOKEN"] = token
    return client


flask.Flask.test_client = _test_client_with_token
