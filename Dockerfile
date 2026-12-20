# Python image used by the router and the mock inference nodes.
FROM python:3.11-slim

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY kv_router ./kv_router
COPY mock_node.py benchmark.py ./

EXPOSE 8000

CMD ["uvicorn", "kv_router.router:app", "--host", "0.0.0.0", "--port", "8000"]
