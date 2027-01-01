"""What the server needs before it can start: a suitable Mac, disk space and the model files."""

from __future__ import annotations

import hashlib
import logging
import platform
import shutil
import subprocess
import urllib.request
from collections.abc import Callable, Iterable
from pathlib import Path

log = logging.getLogger("translator")

HERE = Path(__file__).parent
# Run from a git checkout, models and glossary stay in server/; installed, they live in the user's library.
CHECKOUT = HERE.parent if (HERE.parent / "pyproject.toml").exists() else None
DATA_DIR = CHECKOUT or Path.home() / "Library/Application Support/live-translator"
MODELS_DIR = DATA_DIR / "models"
USER_GLOSSARY = DATA_DIR / ("glossary.local.tsv" if CHECKOUT else "glossary.tsv")
ART_GLOSSARY = HERE / "glossary-art.tsv"

GB = 1e9
MIN_MEMORY = 16 * 2**30

# name -> (url, bytes, sha256)
KOKORO = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {
    "silero_vad.onnx": (
        "https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx",
        2_327_524, "2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f"),
    "voices-v1.0.bin": (
        KOKORO + "voices-v1.0.bin",
        28_214_398, "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"),
    "kokoro-v1.0.onnx": (
        KOKORO + "kokoro-v1.0.onnx",
        325_532_387, "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5"),
}
VOICE_FILES = ["voices-v1.0.bin", "kokoro-v1.0.onnx"]  # both modes
LIVE_FILES = ["silero_vad.onnx"]  # live translation only
LIVE_INSTALL = ("uv sync --extra live" if CHECKOUT else
                'uv tool install --python 3.12 "live-translator[live] @ '
                'git+https://github.com/Crontis/live-translator#subdirectory=server"')
# Approximate download sizes of the default Hugging Face models, for the disk space check.
REPO_SIZES = {
    "mlx-community/Qwen3-ASR-0.6B-8bit": 1.0 * GB,
    "mlx-community/Qwen3-8B-4bit": 4.6 * GB,
}


class SetupError(Exception):
    """Something the user has to fix; shown without a traceback."""


def check_mac(local_llm: bool):
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SetupError("Live translation needs a Mac with Apple Silicon (M1 or newer), and a native "
                         "(not Rosetta) Python.")
    memory = int(subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"]))
    if local_llm and memory < MIN_MEMORY:
        log.warning("This Mac has %d GB of memory. The models need about 7 GB, so 16 GB or more is "
                    "recommended; expect long delays.", memory // 2**30)


def cached(repo: str) -> bool:
    """True if a Hugging Face model is a local folder or already (at least partly) downloaded."""
    from huggingface_hub import try_to_load_from_cache

    return Path(repo).exists() or isinstance(try_to_load_from_cache(repo, "config.json"), str)


def check_disk(models_dir: Path, names: Iterable[str], repos: list[str]):
    hub = models_dir
    if repos:
        from huggingface_hub.constants import HF_HUB_CACHE
        hub = Path(HF_HUB_CACHE)

    def free(path: Path) -> int:
        while not path.exists():
            path = path.parent
        return shutil.disk_usage(path).free

    files = sum(FILES[name][1] for name in names if not (models_dir / name).exists())
    models = sum(REPO_SIZES.get(r, 0) for r in repos if not cached(r))
    # Both folders are normally on the same disk, so each has to fit the whole download.
    if files + models and min(free(models_dir), free(hub)) < files + models + GB:
        raise SetupError(f"Not enough disk space: the models need {(files + models) / GB:.1f} GB "
                         "plus 1 GB to spare.")


def fetch_files(models_dir: Path, names: Iterable[str], report: Callable[[str], None]):
    """Downloads the missing voice and speech detection files. A file only gets its final name
    once its checksum is right, so an interrupted download is simply repeated."""
    models_dir.mkdir(parents=True, exist_ok=True)
    for name in names:
        url, size, sha256 = FILES[name]
        path = models_dir / name
        if path.exists():
            continue
        part = path.with_name(name + ".part")
        digest, done, shown = hashlib.sha256(), 0, -10
        try:
            with urllib.request.urlopen(url, timeout=30) as src, part.open("wb") as dst:
                while chunk := src.read(1 << 20):
                    dst.write(chunk)
                    digest.update(chunk)
                    done += len(chunk)
                    percent = min(100, done * 100 // size)
                    if percent >= shown + 10:
                        shown = percent
                        report(f"Downloading {name} ({size / 1e6:.0f} MB): {percent} %")
            if digest.hexdigest() != sha256:
                raise SetupError(f"The download of {name} is damaged or incomplete. Start the server again to retry.")
            part.replace(path)
        except OSError as e:
            raise SetupError(f"Could not download {name}: {e}. Check your internet connection and "
                             "start the server again.") from e
        finally:
            part.unlink(missing_ok=True)
