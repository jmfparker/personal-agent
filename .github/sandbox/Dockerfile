FROM python:3.12-slim
RUN pip install --no-cache-dir numpy==2.2.6 pandas==2.2.3
RUN useradd --uid 65534 --no-create-home --shell /usr/sbin/nologin sandbox
WORKDIR /sandbox
USER 65534:65534
