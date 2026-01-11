# PDF Editor v10.2.2 (Render all-in-one)

Este proyecto sirve **Landing + Editor + Backend** desde un único servicio en Render.

## Deploy en Render (FastAPI)

- **Build Command**
  ```bash
  pip install -r requirements.txt
  ```
- **Start Command**
  ```bash
  uvicorn main:app --host 0.0.0.0 --port $PORT
  ```

## Rutas
- `/` Landing
- `/editor/` Editor
- `/api/*` API

## Notas
- Los PDFs se guardan en `/tmp/pdf_editor_docs` (storage efímero del contenedor).
- En tiers free, Render puede “dormir” el servicio y tardar en la primera acción.
