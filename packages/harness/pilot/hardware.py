#!/usr/bin/env python3
"""Hardware detection for the decision-model runner.

Looks for an NVIDIA GPU (nvidia-smi, no torch needed), then Apple silicon, and falls back to
CPU. The runner records the result next to each set of predictions, so a latency figure always
says what it ran on. Nothing here installs anything or sends data anywhere.
"""
import json
import os
import platform
import shutil
import subprocess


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
                name, mem = [x.strip() for x in out[0].rsplit(",", 1)]
                info.update(kind="cuda", gpu_name=name, vram_gb=round(int(mem) / 1024, 1), gpu_count=len(out))
                return info
        except (subprocess.SubprocessError, ValueError, OSError):
            pass
    if info["os"] == "darwin" and platform.machine() == "arm64":
        info.update(kind="mps", gpu_name="Apple silicon", vram_gb=info["ram_gb"] or 0, gpu_count=1)
    return info


if __name__ == "__main__":
    hw = detect()
    print(json.dumps(hw, indent=1))
