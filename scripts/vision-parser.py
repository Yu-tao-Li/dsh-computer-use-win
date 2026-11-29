"""Compatibility entry point for the original issue 107 offline setup command."""
from pathlib import Path
import runpy


if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).with_name("visual-controls.py")), run_name="__main__")
