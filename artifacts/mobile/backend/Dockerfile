FROM ghcr.io/raykholo/prusaslicer:version_2.9.5

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SLICER_WORK_DIR=/tmp/cloud-slicer

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv

ENV PATH="/opt/venv/bin:${PATH}"
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r /app/requirements.txt

COPY app.py /app/app.py
COPY profiles /app/profiles

RUN useradd --system --uid 10001 --create-home slicer \
    && mkdir -p /tmp/cloud-slicer \
    && chown -R slicer:slicer /app /tmp/cloud-slicer

USER slicer
EXPOSE 8000
ENTRYPOINT []
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
