#!/usr/bin/env python3
"""Hardware detection for the decision-model runner.

Looks for an NVIDIA GPU (nvidia-smi, no torch needed), then Apple silicon, and falls back to
CPU. The result decides which candidate models fit, and which Hugging Face Jobs flavor a remote
run needs. Nothing here installs anything or sends data anywhere.
"""
import json
import os
import platform
import shutil
import subprocess

# Hugging Face Jobs GPU flavors, smallest first, with the memory of one GPU in GB.
JOB_FLAVORS = [("t4-small", 16), ("l4x1", 24), ("a10g-small", 24), ("l40sx1", 48), ("a100-large", 80), ("h200", 141)]


def _ram_gb():
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemTotal"):
                    return round(int(line.split()[1]) / 1024 / 1024, 1)
    except OSError:
        pass
    return None


def detect():
    """Returns {kind: cuda|mps|cpu, gpu_name, vram_gb, gpu_count, cpu_cores, ram_gb, os}."""
    info = {"kind": "cpu", "gpu_name": None, "vram_gb": 0, "gpu_count": 0, "cpu_cores": len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count(), "ram_gb": _ram_gb(), "os": platform.system().lower()}
    if shutil.which("nvidia-smi"):
        try:
            out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10, check=True).stdout.strip().splitlines()
            if out:
                name, mem = [x.strip() for x in out[0].split(",")]
                info.update(kind="cuda", gpu_name=name, vram_gb=round(int(mem) / 1024, 1), gpu_count=len(out))
                return info
        except (subprocess.SubprocessError, ValueError, OSError):
            pass
    if info["os"] == "darwin" and platform.machine() == "arm64":
        info.update(kind="mps", gpu_name="Apple silicon", vram_gb=info["ram_gb"] or 0, gpu_count=1)
    return info


def fits(model, hw):
    """True when a model's GPU requirement is met. Every open decision model here needs CUDA."""
    return hw["kind"] == "cuda" and hw["vram_gb"] >= model["min_vram_gb"]


def job_flavor(model):
    """Smallest Hugging Face Jobs flavor with enough GPU memory for the model."""
    for name, gb in JOB_FLAVORS:
        if gb >= model["min_vram_gb"]:
            return name
    raise ValueError(f"No Jobs flavor has {model['min_vram_gb']} GB")


if __name__ == "__main__":
    hw = detect()
    print(json.dumps(hw, indent=1))
    reg = json.load(open(os.path.join(os.path.dirname(__file__), "models.json")))
    for m in reg["models"]:
        print(f"{m['id']}: {'fits here' if fits(m, hw) else 'does not fit here'}; Jobs flavor {job_flavor(m)}")
