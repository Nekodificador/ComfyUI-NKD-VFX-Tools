"""
ComfyUI NKD VFX Tools
Relighting, depth-guided lens blur, mask scheduling, fSpy camera and
perspective dewarp nodes
"""

import importlib
import logging

# module -> {node id (also the class name): display name}
_NODES = {
    "relighting_node":        {"RelightingNode":       "😺NKD Relight"},
    "lens_blur_node":         {"NKDLensBlurNode":      "😺NKD Lens Blur"},
    "mask_scheduler_node":    {"NKDMaskScheduler":     "😺NKD Mask Scheduler"},
    "nkd_fspy_camera":        {"NKDfSpyCamera":        "😺NKD fSpy Camera"},
    "nkd_preview_3d":         {"NKDPreview3D":         "😺NKD Preview 3D"},
    "nkd_perspective_dewarp": {"NKDPerspectiveUnwarp": "😺NKD Perspective Unwarp",
                               "NKDPerspectiveRewarp": "😺NKD Perspective Rewarp"},
    "nkd_lens_distort":       {"NKDLensDistort":       "😺NKD Lens Distort"},
    "nkd_camera_delta":       {"NKDCameraDeltaPrompt": "😺NKD Camera Delta Prompt"},
    "nkd_normal_detail":      {"NKDNormalDetail":      "😺NKD Normal Detail"},
    "nkd_texture_project":    {"NKDProjectionPass":    "😺NKD Projection Pass",
                               "NKDBakeProjection":    "😺NKD Bake Projection"},
}

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

# One at a time: a module that does not load takes only its own nodes with it.
for _module, _names in _NODES.items():
    try:
        _loaded = importlib.import_module(f".{_module}", __name__)
        _classes = {_id: getattr(_loaded, _id) for _id in _names}
    except Exception:
        logging.exception("[NKD VFX Tools] could not load %s", ", ".join(_names.values()))
        continue
    NODE_CLASS_MAPPINGS.update(_classes)
    NODE_DISPLAY_NAME_MAPPINGS.update(_names)

WEB_DIRECTORY = "./web/js"

__all__ = ['NODE_CLASS_MAPPINGS', 'NODE_DISPLAY_NAME_MAPPINGS', 'WEB_DIRECTORY']
