import express from 'express';
import helmet from 'helmet';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const tempDir = path.join(root, 'work');
await mkdir(tempDir, { recursive: true });
const app = express();
const jobs = new Map();
const ipHits = new Map();
const PORT = Number(process.env.PORT || 8080);
const MAX_MINUTES = Number(process.env.MAX_VIDEO_MINUTES || 420);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_JOBS || 2);
let activeJobs = 0;
const ytCommand = process.env.YT_DLP_BIN || process.env.PYTHON_BIN || 'C:\\Users\\rudra\\AppData\\Local\\Programs\\Python\\Python313\\python.exe';
const ytPrefix = process.env.YT_DLP_BIN ? [] : ['-m', 'yt_dlp'];
const ffmpegCommand = process.env.FFMPEG_BIN || 'ffmpeg';
const tesseractCommand = process.env.TESSERACT_BIN || 'tesseract';

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '16kb' }));
app.use(express.static(publicDir));

function allowedUrl(value) {
  try { const u = new URL(value); return (u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com') || u.hostname === 'youtu.be') && (u.protocol === 'https:' || u.protocol === 'http:'); } catch { return false; }
}
function rateLimit(req, res, next) {
  const now = Date.now(), key = req.ip, windowMs = 60 * 60 * 1000;
  const hits = (ipHits.get(key) || []).filter(t => now - t < windowMs);
  if (hits.length >= 10) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  hits.push(now); ipHits.set(key, hits); next();
}
function update(id, patch) { const job = jobs.get(id); if (job) jobs.set(id, { ...job, ...patch, updatedAt: new Date().toISOString() }); }
function run(command, args, cwd, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false }); let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Processing timed out after 5 minutes. Please retry with Fast preview or another public video.')); }, timeoutMs);
    child.stdout.on('data', b => out += b.toString()); child.stderr.on('data', b => err += b.toString());
    child.on('error', error => { clearTimeout(timer); reject(error); }); child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(err.slice(-1200) || `Process exited ${code}`)); });
  });
}
function safeText(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }
function parseVtt(vtt) {
  return vtt.split(/\n\s*\n/).map(block => {
    const time = block.match(/((?:\d{2}:)?\d{2}:\d{2})[\.,]\d{3}\s+-->\s+((?:\d{2}:)?\d{2}:\d{2})[\.,]\d{3}/); if (!time) return null;
    const text = safeText(block.replace(/WEBVTT[\s\S]*?\n/, '').replace(/.*-->.*\n/, '').replace(/<[^>]+>/g, ''));
    return text ? { start: timeToSeconds(time[1]), end: timeToSeconds(time[2]), text } : null;
  }).filter(Boolean);
}
function timeToSeconds(value) { const parts = value.split(':').map(Number); return parts.length === 2 ? parts[0]*60+parts[1] : parts[0]*3600+parts[1]*60+parts[2]; }
function formatTimestamp(seconds) { const total = Math.max(0, Math.floor(seconds)); return `${Math.floor(total/60)}:${String(total%60).padStart(2,'0')}`; }
function analyzeStudySignal(text) {
  const value = text.toLowerCase();
  const tags = [];
  if (/\b(defin|means|refers to|is called|concept)\b/.test(value)) tags.push('Definition');
  if (/\b(example|for instance|e\.g\.|suppose)\b/.test(value)) tags.push('Example');
  if (/\b(question|why|how|what if|exam|remember)\b/.test(value)) tags.push('Important question');
  if (/\b(formula|equation|therefore|equals|\+|=|theorem)\b/.test(value)) tags.push('Formula or result');
  if (/\b(first|second|third|step|then|finally|process|method)\b/.test(value)) tags.push('Process');
  return tags.length ? tags : ['Lecture content'];
}
function analyzeScreen(ocr, context) {
  const combined = safeText(`${ocr} ${context}`);
  const sentences = combined.split(/[.!?\n]+/).map(s => s.trim()).filter(Boolean);
  const ranked = sentences.map(sentence => {
    let score = Math.min(5, Math.ceil(sentence.length / 80));
    if (/\b(defin|important|key|formula|therefore|example|question|step|rule|must|remember)\b/i.test(sentence)) score += 3;
    if (/\d|=|%|\+|->/.test(sentence)) score += 2;
    return { sentence, score };
  }).sort((a,b) => b.score - a.score);
  const keyPoints = [...new Set(ranked.slice(0, 5).map(x => x.sentence))];
  const repeated = sentences.length > 2 && new Set(sentences.map(s => s.toLowerCase())).size < sentences.length * 0.6;
  return { keyPoints, repeated, signals: analyzeStudySignal(combined) };
}
function isLowInformationFrame(ocr, context, index, total) {
  if (safeText(ocr) || safeText(context)) return false;
  // Only omit isolated empty frames between useful frames; this avoids deleting
  // a diagram or formula that has no OCR but remains visually meaningful.
  return index > 0 && index < total - 1;
}
function planLecture(duration, transcriptSegments) {
  const words = transcriptSegments.reduce((sum, item) => sum + item.text.split(/\s+/).filter(Boolean).length, 0);
  const wordsPerMinute = duration ? Math.round(words / (duration / 60)) : 0;
  return {
    interval: 5,
    framesPerPage: 2,
    transcriptWords: words,
    wordsPerMinute,
    mode: words > 0 ? 'transcript-plus-visual-analysis' : 'visual-analysis-with-source-limitations'
  };
}
async function extractVisuals(id, url, dir, duration, transcriptSegments = [], plan = planLecture(duration, transcriptSegments)) {
  if (!duration) return [];
  update(id, { progress: 62, message: 'Downloading a low-resolution lecture copy for slide extraction…' });
  await run(ytCommand, [...ytPrefix, '-f', 'bv*[height<=480]+ba/b[height<=480]/b', '--merge-output-format', 'mp4', '--no-playlist', '--output', 'lecture.%(ext)s', '--no-warnings', url], dir, 1800000);
  const media = (await readdir(dir)).find(name => /\.(mp4|webm|mkv|mov)$/i.test(name));
  if (!media) return [];
  update(id, { progress: 70, message: 'Sampling timestamped lecture frames…' });
  const framesDir = path.join(dir, 'frames'); await mkdir(framesDir, { recursive: true });
  const interval = plan.interval;
  await run(ffmpegCommand, ['-hide_banner','-loglevel','error','-i',path.join(dir,media),'-vf',`fps=1/${interval},scale=1280:-1`,'-q:v','2',path.join(framesDir,'frame-%04d.jpg')], dir, 1800000);
  const files = (await readdir(framesDir)).filter(x => x.endsWith('.jpg')).sort();
  const selected = [];
  for (let i=0;i<files.length;i++) {
    const file = files[i];
    let ocr = '';
    try { ocr = safeText(await run(tesseractCommand, [path.join(framesDir,file), 'stdout', '--psm', '6'], framesDir, 30000)); } catch {}
    const timestamp = i * interval;
    const context = transcriptSegments.filter(s => s.start < timestamp + interval && s.end >= timestamp).map(s => s.text).join(' ');
    selected.push({ file: path.join(framesDir,file), timestamp, interval, ocr, context, ...analyzeScreen(ocr, context) });
  }
  return selected;
}
async function processJob(id, url, fast = false) {
  const dir = path.join(tempDir, id); await mkdir(dir, { recursive: true }); activeJobs++;
  try {
    update(id, { status: 'processing', progress: 12, message: 'Checking accessible video metadata…' });
    const args = fast ? ['--dump-single-json','--skip-download','--no-warnings',url] : ['--dump-single-json','--skip-download','--write-auto-subs','--write-subs','--sub-langs','en.*,en','--sub-format','vtt','--output','lecture.%(ext)s','--no-warnings',url];
    const raw = await run(ytCommand, [...ytPrefix, ...args], dir);
    const meta = JSON.parse(raw); const duration = Number(meta.duration || 0);
    if (duration && duration > MAX_MINUTES * 60) throw new Error(`This video is longer than the ${MAX_MINUTES}-minute limit.`);
    update(id, { progress: 28, message: 'Reading available captions and lecture structure…', title: safeText(meta.title) || 'Lecture notes' });
    let captions = '', transcriptSegments = [];
    try {
      const subtitleFile = (await readdir(dir)).find(name => name.endsWith('.vtt'));
      if (subtitleFile) {
        const vtt = await readFile(path.join(dir, subtitleFile), 'utf8');
        transcriptSegments = parseVtt(vtt);
        captions = transcriptSegments.length ? transcriptSegments.map(s => s.text).join(' ') : safeText(vtt.replace(/^WEBVTT[\s\S]*?\n/, '').replace(/<[^>]+>/g, ''));
      }
    } catch { captions = ''; }
    if (fast) captions = 'Fast preview selected: detailed captions, slide extraction, and cross-timestamp organization were skipped to reduce processing time.';
    update(id, { progress: 55, message: fast ? 'Creating fast preview…' : captions ? 'Organizing transcript content…' : 'Captions were not accessible; preparing a limitation-aware report…' });
    const plan = planLecture(duration, transcriptSegments);
    const visuals = fast ? [] : await extractVisuals(id, url, dir, duration, transcriptSegments, plan);
    const notes = captions ? captions : 'No accessible captions or transcript were available for this video. The PDF intentionally does not invent missing educational content.';
    const pdfPath = path.join(dir, 'study-notes.pdf');
    await new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 54 }); const stream = doc.pipe(createWriteStream(pdfPath));
      doc.fontSize(22).fillColor('#102a43').text(meta.title || 'Study notes');
      doc.moveDown().fontSize(10).fillColor('#486581').text(`Source: ${url}`);
      doc.text(`Generated: ${new Date().toLocaleString()}`); doc.moveDown();
      doc.fontSize(15).fillColor('#102a43').text('Accuracy notice'); doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#243b53').text('Original accessible content is separated from system notes. Missing visual or spoken information is flagged rather than guessed. Review the source lecture before relying on these notes.');
      if (meta.chapters?.length) {
        doc.moveDown(); doc.fontSize(15).fillColor('#102a43').text('Lecture sections and key points'); doc.moveDown(0.3);
        for (const chapter of meta.chapters) doc.fontSize(10).fillColor('#243b53').text(`• ${chapter.title} (${Math.floor(chapter.start_time/60)}:${String(Math.floor(chapter.start_time%60)).padStart(2,'0')})`);
      }
        doc.moveDown(); doc.fontSize(15).fillColor('#102a43').text('Compact study pointers by time'); doc.moveDown(0.3);
      if (transcriptSegments.length) {
        const blocks = new Map();
        for (const segment of transcriptSegments) { const key = Math.floor(segment.start / 300) * 5; if (!blocks.has(key)) blocks.set(key, []); blocks.get(key).push(segment.text); }
        for (const [minute, lines] of blocks) {
          doc.fontSize(11).fillColor('#102a43').text(`${minute}-${minute + 5} minutes`);
          for (const line of lines) doc.fontSize(9).fillColor('#243b53').text(`• ${line}`, { width: 480, lineGap: 1 });
          doc.moveDown(0.4);
        }
      } else doc.fontSize(9).fillColor('#9b2c2c').text('No readable timed transcript was available. Spoken explanations may be missing.');
      doc.addPage(); doc.fontSize(15).fillColor('#102a43').text('Processing quality report'); doc.moveDown(0.4);
      const report = [
        `Lecture duration: ${Math.round(duration / 60)} minutes`,
        `Timed transcript cues recovered: ${transcriptSegments.length}`,
        `Visual frames recovered: ${visuals.length}`,
        `Frame interval: ${fast ? 'Fast preview - visuals skipped' : '5 seconds'}`,
        `Analysis plan: ${fast ? 'Fast preview' : plan.mode} · ${plan.framesPerPage} frames per page`,
        `Transcript density: ${plan.wordsPerMinute || 'unknown'} words per minute`,
        `OCR status: ${visuals.some(v => v.ocr) ? 'Readable OCR found on some frames' : 'OCR unavailable or no readable slide text found'}`,
        `Source limitation: ${!transcriptSegments.length ? 'Transcript coverage is incomplete or unavailable.' : 'Review the original lecture for any inaccessible audio or visuals.'}`
      ];
      for (const line of report) doc.fontSize(10).fillColor('#243b53').text(`• ${line}`, { width: 480, lineGap: 4 });
      doc.moveDown(); doc.fontSize(15).fillColor('#102a43').text('Accessible lecture content'); doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#243b53').text(notes, { width: 480, lineGap: 3 });
      if (!fast) {
        doc.addPage(); doc.fontSize(15).fillColor('#102a43').text('Lecture visuals and slide evidence'); doc.moveDown(0.3);
        doc.fontSize(9).fillColor('#486581').text('Frames are sampled from accessible media and labeled by timestamp. OCR is included only when readable.'); doc.moveDown();
        for (let i = 0; i < visuals.length; i += plan.framesPerPage) {
          doc.addPage(); doc.fontSize(14).fillColor('#102a43').text('Lecture visuals and time-aligned context'); doc.moveDown(0.3);
          const batch = visuals.slice(i, i + plan.framesPerPage);
          const positions = [[54, 105], [54, 430]];
          batch.forEach((frame, index) => {
            const [x, y] = positions[index]; const stamp = formatTimestamp(frame.timestamp); const endStamp = formatTimestamp(frame.timestamp + frame.interval);
            doc.fontSize(8).fillColor('#243b53').text(`${stamp}-${endStamp}`, x, y, { width: 220 });
            doc.image(frame.file, { fit: [500, 275], align: 'center', valign: 'center', x, y: y + 14 });
            doc.fontSize(9).fillColor('#087f5b').text(frame.signals.slice(0, 3).join(' • '), x, y + 295, { width: 480 });
            const point = frame.keyPoints[0] || frame.context || frame.ocr || 'Source frame preserved.';
            doc.fontSize(9).fillColor('#486581').text(point.slice(0, 500), x, y + 312, { width: 480, height: 70, ellipsis: true });
          });
        }
      }
      doc.on('pageAdded', () => { doc.fontSize(8).fillColor('#829ab1').text('Lecture Notes PDF  •  Source-preserving study material', 54, 748, { width: 480, align: 'center' }); });
      doc.end(); stream.on('finish', resolve); stream.on('error', reject);
    });
    update(id, { status: 'complete', progress: 100, message: 'Your study PDF is ready.', download: `/api/jobs/${id}/download` });
  } catch (error) { update(id, { status: 'failed', progress: 100, message: `Processing failed: ${error.message}` }); }
  finally { activeJobs--; setTimeout(() => rm(dir, { recursive: true, force: true }).catch(() => {}), Number(process.env.JOB_TTL_HOURS || 6) * 3600000); }
}

app.get('/api/health', (_, res) => res.json({ ok: true, activeJobs, queuedJobs: [...jobs.values()].filter(j => j.status === 'queued').length }));
app.post('/api/jobs', rateLimit, (req, res) => {
  const parsed = z.object({ url: z.string().min(1).max(2048), fast: z.boolean().optional() }).safeParse(req.body);
  if (!parsed.success || !allowedUrl(parsed.data.url)) return res.status(400).json({ error: 'Enter a valid public YouTube URL.' });
  if (activeJobs >= MAX_CONCURRENT) return res.status(503).json({ error: 'The service is busy. Please retry in a moment.' });
  const id = randomUUID(); jobs.set(id, { id, status: 'queued', progress: 2, message: 'Queued for processing…', createdAt: new Date().toISOString() });
  processJob(id, parsed.data.url, parsed.data.fast === true); res.status(202).json({ id });
});
app.get('/api/jobs/:id', (req, res) => { const job = jobs.get(req.params.id); if (!job) return res.status(404).json({ error: 'Job not found or expired.' }); res.json(job); });
app.get('/api/jobs/:id/download', async (req, res) => { const file = path.join(tempDir, req.params.id, 'study-notes.pdf'); try { await stat(file); res.download(file, 'study-notes.pdf'); } catch { res.status(404).json({ error: 'PDF is not ready or has expired.' }); } });
setInterval(() => { const cutoff = Date.now() - 24 * 3600000; for (const [id, job] of jobs) if (Date.parse(job.createdAt) < cutoff) jobs.delete(id); }, 3600000).unref();
app.listen(PORT, () => console.log(`Lecture PDF app listening on http://localhost:${PORT}`));

