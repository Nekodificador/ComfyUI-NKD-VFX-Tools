"""A module that does not load takes only its own nodes with it, and its real error is logged.

Needs ComfyUI importable (run with ComfyUI's venv; COMFYUI_PATH if the pack is not inside it):
python test_pack_loading.py
"""
import importlib.util
import logging
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, os.environ.get("COMFYUI_PATH") or str(HERE.parents[1]))
sys.argv = [sys.argv[0], "--cpu"]
import comfy.options  # noqa: E402
comfy.options.enable_args_parsing()
import nodes  # noqa: E402,F401  (ComfyUI's, before the pack)


def load(name, broken=None):
    class Breaks:
        def find_spec(self, fullname, path=None, target=None):
            if broken and fullname == f"{name}.{broken}":
                raise ImportError("a piece this ComfyUI does not have")

    sys.meta_path.insert(0, Breaks())
    try:
        spec = importlib.util.spec_from_file_location(name, HERE / "__init__.py",
                                                      submodule_search_locations=[str(HERE)])
        mod = sys.modules[name] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    finally:
        sys.meta_path.pop(0)
    return mod


if __name__ == "__main__":
    whole = load("pack_whole")
    assert len(whole.NODE_CLASS_MAPPINGS) == 12, sorted(whole.NODE_CLASS_MAPPINGS)
    assert whole.NODE_CLASS_MAPPINGS.keys() == whole.NODE_DISPLAY_NAME_MAPPINGS.keys()

    records = []
    handler = logging.Handler()
    handler.emit = records.append
    logging.getLogger().addHandler(handler)
    for broken, lost in (("nkd_preview_3d", {"NKDPreview3D"}), ("nkd_fspy_camera", {"NKDfSpyCamera"})):
        part = load(f"pack_without_{broken}", broken)
        assert whole.NODE_CLASS_MAPPINGS.keys() - part.NODE_CLASS_MAPPINGS.keys() == lost, broken
    errors = [str(r.exc_info[1]) for r in records if r.exc_info]
    assert errors == ["a piece this ComfyUI does not have"] * 2, errors
    print("ok")
