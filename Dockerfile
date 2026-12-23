# Python image used by the router and the mock inference nodes.
FROM python:3.11-slim

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY kv_router ./kv_router
COPY mock_node.py benchmark.py ./
RUN useradd --system --create-home kvroute && mkdir -p /data && chown kvroute /data
USER kvroute

EXPOSE 8000

# --no-access-log: the router writes its own JSON access log with paths only;
# uvicorn's would include query strings (WebSocket tickets). --no-server-header
# drops the server banner.
CMD ["uvicorn", "kv_router.router:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--no-server-header"]
