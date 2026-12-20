"""Bootstrap entry point for Piano2Score FastAPI sidecar.

Works identically with Conda, venv, system Python, and Windows Embeddable Python
(where ._pth files ignore PYTHONPATH).
"""

from __future__ import annotations

import sys
from pathlib import Path

_PKG_ROOT = str(Path(__file__).resolve().parents[1])
if _PKG_ROOT not in sys.path:
    sys.path.insert(0, _PKG_ROOT)

from backend.server import main  # noqa: E402


if __name__ == "__main__":
    main()
