# Cloud Slicer backend

Standalone FastAPI service for actual PrusaSlicer G-code generation on an
Anycubic i3 Mega S with a 0.4 mm nozzle. The container is based on
`ghcr.io/raykholo/prusaslicer:version_2.9.5` and invokes its PrusaSlicer CLI.
The upstream PrusaSlicer project is licensed under **AGPL-3.0**; see the
[PrusaSlicer source repository](https://github.com/prusa3d/PrusaSlicer) and
the upstream license for provenance and source/license obligations. The
headless image is published by [raykholo](https://github.com/raykholo).

## Build and run

From this directory:

```sh
docker build -t cloud-slicer .
docker run --rm -p 8000:8000 \
  -e ALLOWED_ORIGINS=https://your-mobile-app.example \
  -e SLICER_API_KEY="$(openssl rand -hex 32)" \
  cloud-slicer
```

The API listens on `0.0.0.0:8000`. For local development, install the pinned
packages in `requirements.txt` and run:

```sh
uvicorn app:app --host 0.0.0.0 --port 8000
```

Set `SLICER_API_KEY` to require `Authorization: Bearer <key>` on all endpoints
except `GET /api/healthz`. Set `ALLOWED_ORIGINS` to a comma-separated list of
exact browser origins. Keep it restrictive and set an API key whenever this
service is exposed publicly. Also configure TLS and an upstream request/body
limit appropriate for the 200 MB model upload cap.

## API

- `GET /api/healthz`
- `POST /api/jobs` with multipart fields `file`, `material` (`PLA` or `PETG`),
  `layer_height` (`0.16`, `0.20`, or `0.28`), `infill` (`15`, `40`, or `80`),
  and `supports` (`true` or `false`); returns HTTP 202.
- `GET /api/jobs/{job_id}` and `GET /api/jobs/{job_id}/download`
- `POST /api/slice` with the same multipart fields for a synchronous G-code
  attachment.

The queue runs one slicer process at a time, with up to two waiting requests.
Set `SLICER_TIMEOUT_SECONDS` (default 900) and `JOB_TTL_SECONDS` (default
86400) to adjust runtime and retained-output cleanup. `SLICER_BIN` can select
the CLI executable and `SLICER_WORK_DIR` the temporary working directory.

The bundled machine profile uses a 210 x 210 x 205 mm build volume, 1.75 mm
filament, Marlin, and conservative PLA/PETG nozzle/bed temperatures. Bed
tramming, firmware behavior, and the selected material brand still require
user verification before printing.
