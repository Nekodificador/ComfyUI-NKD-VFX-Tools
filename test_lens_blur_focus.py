"""Lens Blur focuses on the depth under the focus point, whatever the editor saved.

Needs ComfyUI importable (run with ComfyUI's venv):  python test_lens_blur_focus.py
"""
import importlib.util
import json
import sys
import types
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.modules.setdefault("server", types.SimpleNamespace(PromptServer=None))   # no server: nothing is pushed
spec = importlib.util.spec_from_file_location("lens_blur_node", HERE / "lens_blur_node.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def focus(**config):
    """The focal depth the blur is called with. Depth map: a ramp from 0 (left) to 1 (right)."""
    depth = torch.linspace(0, 1, 101)[None, None, :, None].expand(1, 10, 101, 3)
    node, seen = mod.NKDLensBlurNode(), []
    node._blur_gpu = lambda rgb, d, focal, *a: (seen.append(focal), rgb)[1]
    node.apply_lens_blur(torch.zeros(1, 10, 101, 3), depth, json.dumps(config))
    return round(seen[0], 3)


if __name__ == "__main__":
    assert focus(focusX=0.2, focusY=0.5) == 0.2
    assert focus(focusX=0.2, focusY=0.5, focalDepth=0.5) == 0.2, "the editor's guess must not win"
    assert focus(focusX=0.2, focusY=0.5, focalOffset=0.1, focalDepth=0.6) == 0.3
    assert focus(focalDepth=0.7) == 0.7, "workflows saved before the focus point keep their depth"
    assert focus() == 0.5
    print("ok")
