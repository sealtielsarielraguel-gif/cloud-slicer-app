"""Cloud Slicer API backed by the PrusaSlicer command-line interface."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask


BASE_DIR = Path(__file__).resolve().parent
PROFILE_PATH = BASE_DIR / "profiles" / "anycubic_i3_mega_s.ini"
WORK_DIR = Path(os.environ.get("SLICER_WORK_DIR", "/tmp/cloud-slicer")).resolve()
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
JOB_TTL_SECONDS = max(3600, int(os.environ.get("JOB_TTL_SECONDS", "86400")))
SLICER_TIMEOUT_SECONDS = max(60, int(os.environ.get("SLICER_TIMEOUT_SECONDS", "900")))
PRINTER_MODEL = "Anycubic i3 Mega S"
NOZZLE_DIAMETER = 0.4
PETG_PROFILE_OVERRIDES = {
    "filament_type": "PETG",
    "temperature": "235",
    "first_layer_temperature": "235",
    "bed_temperature": "75",
    "first_layer_bed_temperature": "75",
    "cooling": "1",
    "fan_always_on": "1",
    "min_fan_speed": "20",
    "max_fan_speed": "35",
    "bridge_fan_speed": "60",
    "disable_fan_first_layers": "3",
    "fan_below_layer_time": "60",
    "slowdown_below_layer_time": "15",
    "min_print_speed": "10",
}

Material = Literal["PLA", "PETG"]
LayerHeight = Literal["0.16", "0.20", "0.28"]
Infill = Literal[15, 40, 80]


@dataclass
class Job:
    job_id: str
    status: str
    progress: int
    phase: str
    message: str
    file_name: str
    error: str | None
    directory: Path
    input_path: Path
    output_path: Path
    material: str
    layer_height: str
    infill: int
    supports: bool
    created_at: float

    def response(self) -> dict[str, Any]:
        value: dict[str, Any] = {
            "job_id": self.job_id,
            "status": self.status,
            "progress": self.progress,
            "phase": self.phase,
            "message": self.message,
        }
        if self.file_name:
            value["file_name"] = self.file_name
        if self.error:
            value["error"] = self.error
        return value


@dataclass
class WorkItem:
    job: Job
    completion: asyncio.Future[Job] | None = None


jobs: dict[str, Job] = {}
work_queue: asyncio.Queue[WorkItem] | None = None
admission_slots: asyncio.Semaphore | None = None
slicer_binary: str | None = None
slicer_version = "unknown"


def _allowed_origins() -> list[str]:
    return [origin.strip() for origin in os.environ.get("ALLOWED_ORIGINS", "").split(",") if origin.strip()]


def _api_key_dependency(authorization: str | None = Header(default=None)) -> None:
    configured_key = os.environ.get("SLICER_API_KEY")
    if not configured_key:
        return
    expected = f"Bearer {configured_key}"
    if authorization is None or not _constant_time_equal(authorization, expected):
        raise HTTPException(status_code=401, detail="A valid bearer API key is required.")


def _constant_time_equal(left: str, right: str) -> bool:
    # Compare encoded bytes without exposing whether the key prefix matched.
    import hmac

    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def _get_slicer_binary() -> str:
    configured = os.environ.get("SLICER_BIN")
    if configured:
        return configured
    for candidate in ("prusa-slicer", "PrusaSlicer"):
        found = shutil.which(candidate)
        if found:
            return found
    return "prusa-slicer"


def _read_slicer_version(binary: str) -> str:
    try:
        result = subprocess.run(
            [binary, "--version"],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    output = (result.stdout or result.stderr).strip()
    match = re.search(r"PrusaSlicer[-\s]+([0-9][\w.+-]*)", output, re.IGNORECASE)
    return match.group(1) if result.returncode == 0 and match else "unknown"


async def _save_upload(upload: UploadFile, directory: Path) -> tuple[Path, str]:
    original_name = Path(upload.filename or "").name
    suffix = Path(original_name).suffix.lower()
    if suffix not in {".stl", ".3mf"}:
        raise HTTPException(status_code=400, detail="Upload must be an .stl or .3mf model.")
    if not original_name or original_name in {".", ".."}:
        raise HTTPException(status_code=400, detail="A valid model filename is required.")
    input_path = directory / f"model{suffix}"
    total = 0
    try:
        with input_path.open("xb") as destination:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Model exceeds the 200 MB upload limit.")
                destination.write(chunk)
    except BaseException:
        input_path.unlink(missing_ok=True)
        raise
    if total == 0:
        input_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded model is empty.")
    return input_path, original_name


async def _new_job(
    upload: UploadFile,
    material: str,
    layer_height: str,
    infill: int,
    supports: bool,
) -> Job:
    job_id = uuid.uuid4().hex
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix=f"{job_id}-", dir=WORK_DIR)).resolve()
    try:
        input_path, original_name = await _save_upload(upload, directory)
    except BaseException:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    original_stem = Path(original_name).stem.strip() or "model"
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", original_stem)[:100].strip("._-") or "model"
    output_path = directory / "output.gcode"
    return Job(
        job_id=job_id,
        status="queued",
        progress=0,
        phase="queued",
        message="Model accepted and waiting for the slicer.",
        file_name=f"{safe_stem}.gcode",
        error=None,
        directory=directory,
        input_path=input_path,
        output_path=output_path,
        material=material,
        layer_height=layer_height,
        infill=infill,
        supports=supports,
        created_at=time.time(),
    )


def _write_job_profile(job: Job) -> Path:
    """Create an isolated profile that preserves the machine settings per job."""
    if not PROFILE_PATH.is_file():
        raise RuntimeError("The bundled Anycubic printer profile is unavailable.")
    try:
        profile_text = PROFILE_PATH.read_text(encoding="utf-8")
        if job.material == "PETG":
            for key, value in PETG_PROFILE_OVERRIDES.items():
                setting = re.compile(rf"^{re.escape(key)}\s*=.*$", re.MULTILINE)
                replacement = f"{key} = {value}"
                if setting.search(profile_text):
                    profile_text = setting.sub(lambda _: replacement, profile_text, count=1)
                else:
                    profile_text += f"\n{replacement}"
        profile_path = job.directory / "job-profile.ini"
        with profile_path.open("x", encoding="utf-8") as profile_file:
            profile_file.write(profile_text)
    except OSError as exc:
        raise RuntimeError("The material-specific slicer profile could not be prepared.") from exc
    return profile_path


async def _run_slicer(job: Job) -> None:
    job.status = "slicing"
    job.progress = 10
    job.phase = "preparing"
    job.message = "Preparing the model and slicer settings."
    profile_path = _write_job_profile(job)
    binary = slicer_binary or _get_slicer_binary()
    command = [
        binary,
        "--load",
        str(profile_path),
        "--layer-height",
        job.layer_height,
        "--fill-density",
        f"{job.infill}%",
        "--export-gcode",
        "--output",
        str(job.output_path),
    ]
    if job.supports:
        command.append("--support-material")
    command.append(str(job.input_path))
    job.phase = "slicing"
    job.progress = 20
    job.message = "PrusaSlicer is processing the model."
    process: asyncio.subprocess.Process | None = None
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        return_code = await asyncio.wait_for(process.wait(), timeout=SLICER_TIMEOUT_SECONDS)
    except asyncio.TimeoutError as exc:
        if process and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()
        raise TimeoutError("Slicing exceeded the configured time limit.") from exc
    except asyncio.CancelledError:
        if process and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()
        raise
    except OSError as exc:
        raise RuntimeError("The PrusaSlicer executable could not be started.") from exc
    if return_code != 0:
        raise RuntimeError("PrusaSlicer could not slice this model with the selected settings.")
    if not job.output_path.is_file() or job.output_path.stat().st_size == 0:
        raise RuntimeError("PrusaSlicer did not produce a valid G-code file.")
    job.status = "completed"
    job.progress = 100
    job.phase = "completed"
    job.message = "G-code is ready to download."


async def _worker() -> None:
    assert work_queue is not None
    while True:
        item = await work_queue.get()
        try:
            try:
                await _run_slicer(item.job)
            except TimeoutError as exc:
                item.job.status = "failed"
                item.job.progress = 20
                item.job.phase = "failed"
                item.job.message = "Slicing timed out."
                item.job.error = str(exc)
                item.job.output_path.unlink(missing_ok=True)
            except Exception as exc:
                item.job.status = "failed"
                item.job.progress = 20 if item.job.phase == "slicing" else 10
                item.job.phase = "failed"
                item.job.message = "Slicing failed."
                item.job.error = str(exc) if isinstance(exc, RuntimeError) else (
                    "An internal slicing error occurred."
                )
                item.job.output_path.unlink(missing_ok=True)
            if item.completion and not item.completion.done():
                item.completion.set_result(item.job)
        finally:
            work_queue.task_done()
            assert admission_slots is not None
            admission_slots.release()


async def _cleanup_expired() -> None:
    while True:
        await asyncio.sleep(300)
        cutoff = time.time() - JOB_TTL_SECONDS
        for job_id, job in list(jobs.items()):
            if job.created_at < cutoff and job.status in {"completed", "failed"}:
                shutil.rmtree(job.directory, ignore_errors=True)
                jobs.pop(job_id, None)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global work_queue, admission_slots, slicer_binary, slicer_version
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    slicer_binary = _get_slicer_binary()
    slicer_version = await asyncio.to_thread(_read_slicer_version, slicer_binary)
    work_queue = asyncio.Queue(maxsize=2)
    admission_slots = asyncio.Semaphore(3)
    worker_task = asyncio.create_task(_worker())
    cleanup_task = asyncio.create_task(_cleanup_expired())
    try:
        yield
    finally:
        worker_task.cancel()
        cleanup_task.cancel()
        await asyncio.gather(worker_task, cleanup_task, return_exceptions=True)
        work_queue = None
        admission_slots = None


async def _reserve_capacity() -> None:
    assert admission_slots is not None
    try:
        await asyncio.wait_for(admission_slots.acquire(), timeout=0.1)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=503, detail="Slicer queue is full; retry later.") from exc


app = FastAPI(title="Cloud Slicer", version="1.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.get("/api/healthz")
async def healthz() -> dict[str, Any]:
    return {
        "status": "ok",
        "slicer_version": slicer_version,
        "printer_model": PRINTER_MODEL,
        "nozzle_diameter": NOZZLE_DIAMETER,
        "auth_required": bool(os.environ.get("SLICER_API_KEY")),
    }


async def _queue_job(job: Job, completion: asyncio.Future[Job] | None = None) -> None:
    assert work_queue is not None
    try:
        work_queue.put_nowait(WorkItem(job=job, completion=completion))
    except asyncio.QueueFull as exc:
        shutil.rmtree(job.directory, ignore_errors=True)
        jobs.pop(job.job_id, None)
        raise HTTPException(status_code=503, detail="Slicer queue is full; retry later.") from exc


@app.post("/api/jobs", status_code=202, dependencies=[Depends(_api_key_dependency)])
async def create_job(
    file: UploadFile = File(...),
    material: Material = Form(...),
    layer_height: LayerHeight = Form(...),
    infill: Infill = Form(...),
    supports: bool = Form(...),
) -> dict[str, Any]:
    await _reserve_capacity()
    try:
        job = await _new_job(file, material, layer_height, infill, supports)
        jobs[job.job_id] = job
        await _queue_job(job)
        return job.response()
    except BaseException:
        assert admission_slots is not None
        admission_slots.release()
        raise


@app.get("/api/jobs/{job_id}", dependencies=[Depends(_api_key_dependency)])
async def get_job(job_id: str) -> dict[str, Any]:
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    return job.response()


@app.get("/api/jobs/{job_id}/download", dependencies=[Depends(_api_key_dependency)])
async def download_job(job_id: str) -> FileResponse:
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status != "completed":
        raise HTTPException(status_code=409, detail="G-code is not ready; check the job status.")
    if not job.output_path.is_file():
        raise HTTPException(status_code=404, detail="The generated G-code is no longer available.")
    return FileResponse(
        path=job.output_path,
        media_type="text/x-gcode",
        filename=job.file_name,
    )


@app.post("/api/slice", dependencies=[Depends(_api_key_dependency)])
async def slice_sync(
    file: UploadFile = File(...),
    material: Material = Form(...),
    layer_height: LayerHeight = Form(...),
    infill: Infill = Form(...),
    supports: bool = Form(...),
) -> FileResponse:
    await _reserve_capacity()
    try:
        job = await _new_job(file, material, layer_height, infill, supports)
        completion: asyncio.Future[Job] = asyncio.get_running_loop().create_future()
        await _queue_job(job, completion)
    except BaseException:
        assert admission_slots is not None
        admission_slots.release()
        raise
    try:
        completed = await completion
    except asyncio.CancelledError:
        shutil.rmtree(job.directory, ignore_errors=True)
        raise
    if completed.status != "completed":
        shutil.rmtree(job.directory, ignore_errors=True)
        status_code = 504 if "timed out" in (completed.error or "").lower() else 400
        detail = completed.error or "Unable to slice this model."
        raise HTTPException(status_code=status_code, detail=detail)
    return FileResponse(
        path=completed.output_path,
        media_type="text/x-gcode",
        filename=completed.file_name,
        background=BackgroundTask(shutil.rmtree, completed.directory, ignore_errors=True),
    )
