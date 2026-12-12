"""Run local SAM 3 in its own Conda environment."""
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Lock

import cv2
import numpy as np

LOCK = Lock()
LOG = logging.getLogger(__name__)


# 별도 SAM 환경에서 영상 프레임의 대상 마스크를 생성합니다
def segment_frames(frames, key, point, box=None):
    python = Path(os.environ.get("MOTION_SAM_PYTHON", "~/miniconda3/envs/sam/bin/python")).expanduser()
    checkpoint = Path(os.environ.get("MOTION_SAM_CHECKPOINT", "~/work/vision_ai/sam3/checkpoints/sam3.pt")).expanduser()
    if not python.is_file() or not checkpoint.is_file():
        return {}
    indices = sorted(set(range(0, len(frames), 3)) | {key, len(frames) - 1})
    with LOCK, TemporaryDirectory() as tmp:
        folder = Path(tmp) / "frames"
        folder.mkdir()
        for number, index in enumerate(indices):
            if not cv2.imwrite(str(folder / f"{number:05d}.jpg"), frames[index]):
                return {}
        output = Path(tmp) / "masks.npz"
        settings = json.dumps({"key": indices.index(key), "point": point, "box": box})
        try:
            subprocess.run([str(python), __file__, str(checkpoint), str(folder), str(output), settings],
                           check=True, timeout=240)
            with np.load(output) as data:
                return {indices[int(index)]: data[index].astype(bool) for index in data.files}
        except (OSError, ValueError, subprocess.SubprocessError):
            LOG.exception("SAM 3 failed; falling back to built-in tracking")
            return {}


# 클릭 또는 영역을 시작 조건으로 SAM 마스크를 앞뒤로 전파합니다
def run_worker(checkpoint, folder, output, settings):
    import torch
    from sam3.model_builder import build_sam3_video_model

    params = json.loads(settings)
    key = params["key"]
    with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
        model = build_sam3_video_model(checkpoint_path=checkpoint, load_from_HF=False)
        predictor = model.tracker
        predictor.backbone = model.detector.backbone
        state = predictor.init_state(video_path=folder, offload_video_to_cpu=True, offload_state_to_cpu=True)
        _, _, _, seed = predictor.add_new_points_or_box(
            state, key, 1, points=torch.tensor([params["point"]]), labels=torch.tensor([1], dtype=torch.int32),
            box=torch.tensor(params["box"]) if params["box"] is not None else None,
        )
        masks = {str(key): (seed[0, 0] > 0).cpu().numpy()}
        for reverse, count in ((False, state["num_frames"] - key - 1), (True, key)):
            if count <= 0:
                continue
            for index, _, _, scores, _ in predictor.propagate_in_video(
                state, start_frame_idx=key, max_frame_num_to_track=count,
                reverse=reverse, propagate_preflight=True,
            ):
                masks[str(index)] = (scores[0, 0] > 0).cpu().numpy()
        np.savez_compressed(output, **masks)


if __name__ == "__main__":
    run_worker(*sys.argv[1:])
