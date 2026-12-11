# The Graphiti service of the context graph (app.py). The embedding model is fetched at build time, so the
# service needs no network at run time for a write or a search.
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
ENV EMBEDDING_DIM=384 GRAPHITI_TELEMETRY_ENABLED=false
RUN python -c "from fastembed import TextEmbedding; TextEmbedding('BAAI/bge-small-en-v1.5')"
COPY app.py .
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8765", "--no-access-log"]
