"""What the nodes send their editors in `ui`, and which render Preview 3D agrees to export.

Needs ComfyUI importable (run with ComfyUI's venv; COMFYUI_PATH if the pack is not inside it):
python test_editor_output.py
"""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path[:0] = [os.environ.get("COMFYUI_PATH") or str(HERE.parents[1]), str(HERE)]
sys.argv = [sys.argv[0], "--cpu"]
import comfy.options  # noqa: E402
comfy.options.enable_args_parsing()
import folder_paths  # noqa: E402
import nodes  # noqa: E402,F401
import numpy as np  # noqa: E402
import torch  # noqa: E402
from comfy_execution.graph_utils import ExecutionBlocker  # noqa: E402
from PIL import Image  # noqa: E402

import nkd_preview_3d as p3d  # noqa: E402
from nkd_fspy_camera import NKDfSpyCamera  # noqa: E402
from nkd_lens_distort import NKDLensDistort  # noqa: E402

RENDERS = (0, 1, 2, 3, 4, 5, 6, 9, 10)   # every output that comes from the viewport


def read(ref):
    return np.array(Image.open(os.path.join(folder_paths.get_temp_directory(), ref["filename"])))


def source_images():
    image = torch.rand(1, 512, 2048, 3)
    for out in (NKDfSpyCamera.execute(image, ""),
                NKDLensDistort.execute(image, "undistort", -0.1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 2, "black")):
        ref = out.ui["nkd_source"][0]
        assert ref["type"] == "temp" and read(ref).shape == (256, 1024, 3), ref
    grey = NKDfSpyCamera.execute(torch.full((1, 8, 8, 1), 0.5), "").ui["nkd_source"][0]
    assert (read(grey) == 127).all(), "a one channel image is a grey photo"


class Server:
    def __init__(self, connected, answer=None):
        self.client_id, self.sockets = "me", {"me": 1} if connected else {}
        self.answer, self.sent = answer, []

    def send_sync(self, event, payload, sid):
        self.sent.append(payload)
        loop, fut = p3d._PENDING_CAPTURES[payload["capture_token"]]
        loop.call_soon(fut.set_result, self.answer(payload) if self.answer else "")


def run(viewport, server, bg, consumed=True, **kw):
    p3d.PromptServer = SimpleNamespace(instance=server)
    prompt = {"1": {"inputs": {}}, **({"2": {"inputs": {"images": ["1", 0]}}} if consumed else {})}
    p3d.NKDPreview3D.hidden = SimpleNamespace(unique_id="1", prompt=prompt)
    return asyncio.run(p3d.NKDPreview3D.execute("", 8, 8, viewport, bg_image=bg, **kw))


def blocked(out):
    return all(isinstance(out.args[i], ExecutionBlocker) for i in RENDERS)


def capture(scene, **extra):
    """A render as the viewport uploads it."""
    name = os.path.join(folder_paths.get_temp_directory(), "shot.png")
    Image.new("RGBA", (8, 8), (255, 0, 0, 255)).save(name)
    ref = "shot.png [temp]"
    return json.dumps({"image": ref, "object": ref, "depth": ref, "scene": scene, **extra})


def preview_3d():
    plate, other = torch.zeros(1, 8, 8, 3), torch.ones(1, 8, 8, 3)

    # The browser cannot answer: never wait, hand over the scene, export on the next run.
    server = Server(True)
    first = run("", server, plate)
    scene = first.ui["nkd_scene"][0]["scene_id"]
    assert blocked(first) and not server.sent and read(first.ui["nkd_bg"][0]).shape == (8, 8, 3)
    assert not blocked(run(capture(scene), server, plate)) and not server.sent

    # A render of an older scene is never exported, whatever changed.
    assert blocked(run(capture(scene), server, other))
    assert blocked(run(capture(scene), server, plate, scene_depth=other))
    assert blocked(run(capture(scene), server, plate, camera_info={"fov": 30.0}))

    # Files that are not on this server ask for another run too, they do not fail the node.
    lost = json.dumps({"image": "gone.png [temp]", "object": "", "depth": "", "scene": scene})
    assert blocked(run(lost, server, plate, consumed=False))

    # The browser answers: one run is enough, even from an older render or none.
    server = Server(True, lambda p: capture(p["output"]["nkd_scene"][0]["scene_id"], live=True))
    for viewport in ('{"live":true}', capture("older", live=True)):
        out = run(viewport, server, other)
        assert not blocked(out) and out.args[0][0, 0, 0, 0] == 1.0
    assert len(server.sent) == 2

    # Nobody there to run it again: an API run that needs the render fails with the reason.
    alone = Server(False)
    for viewport in ("", capture(scene, live=True)):
        try:
            run(viewport, alone, other)
            raise AssertionError("an old render went out")
        except RuntimeError as e:
            assert "run it again" in str(e)
    assert blocked(run("", alone, other, consumed=False))
    # Saved before renders named their scene: an API run exports it as before.
    old = json.loads(capture(None)); del old["scene"]
    assert not blocked(run(json.dumps(old), alone, plate))
    # With a browser there the render is named, so an unnamed one may be of another model.
    assert blocked(run(json.dumps(old), Server(True), other))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as td:
        folder_paths.set_temp_directory(td)
        source_images()
        preview_3d()
    print("ok")
