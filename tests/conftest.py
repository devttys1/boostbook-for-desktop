"""Shared test setup: the pages' update check (/api/update) never asks GitHub during tests."""

import os
import tempfile

os.environ.setdefault("BOOSTBOOK_NO_UPDATE_CHECK", "1")
# Copies saved before an erase go to a temporary folder, not the user's app data.
os.environ.setdefault("BOOSTBOOK_BACKUP_DIR", tempfile.mkdtemp(prefix="boostbook-backups-"))
# Head-unit reads likewise.
os.environ.setdefault("BOOSTBOOK_READS_DIR", tempfile.mkdtemp(prefix="boostbook-reads-"))
