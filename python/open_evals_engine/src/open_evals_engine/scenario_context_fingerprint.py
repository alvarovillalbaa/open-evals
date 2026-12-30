"""Stable fingerprints for scenario and context evaluation identities."""

from __future__ import annotations

import hashlib
import json
from typing import Any


def scenario_context_fingerprint(payload: Any) -> str:
    """Keep the existing scenario/context digest encoding stable."""
    encoded = json.dumps(payload, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]
