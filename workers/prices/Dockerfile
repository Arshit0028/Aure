FROM mcr.microsoft.com/playwright/python:v1.52.0-noble
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py .
USER pwuser
CMD ["uvicorn","service:app","--host","0.0.0.0","--port","8000"]
