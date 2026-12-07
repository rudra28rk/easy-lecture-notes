# Easy Lecture Notes

Generate detailed, timestamped study PDFs from permitted public YouTube lectures. The app preserves accessible transcript content, samples lecture visuals, runs OCR when available, highlights study signals, and produces a readable PDF with progress and download status.

## Project links

- Public repository: https://github.com/rudra28rk/easy-lecture-notes
- Local demo: http://localhost:8110

The local demo works only on the computer running the server. A public student-facing website requires deploying the Docker container to an HTTPS host; this README does not pretend that localhost is public.

## Features

- YouTube URL validation
- Fast preview mode
- Full mode with 5-second visual sampling
- Transcript pointers aligned to lecture time ranges
- OCR and slide-text extraction when available
- Larger two-frame-per-page PDF layout
- Key-point, formula, example, question, and process signals
- Progress percentage, elapsed time, and estimated remaining time
- PDF download and quality report
- Seven-hour default duration limit

## Run locally

1. Install Node.js 20+, Python 3, FFmpeg, Tesseract OCR, and yt-dlp.
2. Run `npm install`.
3. Copy `.env.example` to `.env`.
4. Run `npm start`.
5. Open `http://localhost:8080`.

## Docker deployment

The included Dockerfile installs Node, Python, FFmpeg, Tesseract, and yt-dlp in the backend so students do not need developer tools. Deploy the container to Render, Railway, Fly.io, or another HTTPS host. Set environment variables from `.env.example`.

## Important limitations

The app only processes permitted public YouTube content and does not bypass DRM, authentication, paywalls, or access restrictions. Caption, OCR, and visual quality depend on what the source makes accessible. Missing content is flagged rather than invented. For production scale, replace the in-memory queue with Redis/BullMQ and use durable object storage.

## License

MIT License. See [LICENSE](LICENSE).
