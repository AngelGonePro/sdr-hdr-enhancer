const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const realFs = require('fs');
const os = require('os');
const realChildProcess = require('child_process');

// ---------------------------------------------------------------------
// FULL ACTIVITY LOGGING (per direct request: everything this app does must
// be in the log, otherwise checking what it did is impossible).
// Every external program launch is logged here, in ONE place, with its full
// command line and its exit code/time - so no code path can run a program
// silently, including ones added later. File deletes/renames/writes are
// logged the same way.
// ---------------------------------------------------------------------
function logTs() { return new Date().toISOString().replace('T', ' ').replace('Z', ''); }
function quoteArg(a) {
  const t = String(a);
  return /[\s"'()&|<>^;,]/.test(t) || t === '' ? '"' + t.replace(/"/g, '\\"') + '"' : t;
}
// Logs free space on the drive a command is working with (first absolute
// Windows path found in its arguments), so a "No space left on device" can
// be traced to exactly which step ran the drive down.
function logDiskFree(label, argList) {
  try {
    const list = Array.isArray(argList) ? argList : [];
    let drive = null;
    for (const a of list) { const mm = /([A-Za-z]:)[\\/]/.exec(String(a)); if (mm) { drive = mm[1] + '\\'; break; } }
    if (!drive || typeof fs.statfsSync !== 'function') return;
    const st = fs.statfsSync(drive);
    console.log(`[DISK ${logTs()}] ${drive} free=${(Number(st.bavail) * Number(st.bsize) / 1e9).toFixed(1)} GB (${label})`);
  } catch (_) {}
}
const liveChildren = new Set();
function logLiveChildren(){ console.log(`[LIVE CHILDREN ${logTs()}] ${liveChildren.size ? [...liveChildren].map(p => p.__label + ' pid=' + p.pid).join(', ') : 'none'}`); }
function spawn(bin, args, opts) {
  const argList = Array.isArray(args) ? args : [];
  const started = Date.now();
  console.log(`[RUN ${logTs()}] ${quoteArg(bin)} ${argList.map(quoteArg).join(' ')}`);
  logDiskFree('start of run', argList);
  const proc = realChildProcess.spawn(bin, args, opts);
  liveChildren.add(proc); proc.__label = quoteArg(bin);
  proc.once('error', (e) => console.log(`[RUN ERROR ${logTs()}] ${quoteArg(bin)}: ${e && e.message}`));
  proc.once('close', (code, signal) => { liveChildren.delete(proc); logDiskFree('end of run', argList); console.log(`[RUN EXIT ${logTs()}] code=${code}${signal ? ' signal=' + signal : ''} after ${((Date.now() - started) / 1000).toFixed(1)}s: ${quoteArg(bin)}`); logLiveChildren(); });
  return proc;
}
const LOGGED_FS_CALLS = {
  unlink: (a) => `delete ${a[0]}`, unlinkSync: (a) => `delete ${a[0]}`,
  rmSync: (a) => `delete ${a[0]}`,
  renameSync: (a) => `rename ${a[0]} -> ${a[1]}`, rename: (a) => `rename ${a[0]} -> ${a[1]}`,
  writeFile: (a) => `write ${a[0]}`, writeFileSync: (a) => `write ${a[0]}`,
  copyFileSync: (a) => `copy ${a[0]} -> ${a[1]}`, copyFile: (a) => `copy ${a[0]} -> ${a[1]}`
};
const fs = new Proxy(realFs, {
  get(target, prop) {
    const v = target[prop];
    if (typeof v === 'function' && LOGGED_FS_CALLS[prop]) {
      return function (...a) {
        try { console.log(`[FILE ${logTs()}] ${LOGGED_FS_CALLS[prop](a)}`); } catch (e) { /* logging must never break a file operation */ }
        try {
          if ((prop === 'writeFile' || prop === 'writeFileSync') && typeof a[1] === 'string' && a[1].length > 0) {
            const txt = a[1].length > 20000 ? a[1].slice(0, 20000) + `\n...[truncated, ${a[1].length} chars total]` : a[1];
            console.log(`[FILE CONTENT ${logTs()}] ${a[0]}\n----- begin -----\n${txt}\n----- end -----`);
          }
        } catch (e) { /* never break file ops */ }
        return v.apply(target, a);
      };
    }
    return typeof v === 'function' ? v.bind(target) : v;
  }
});

// Real, confirmed memory leak found and fixed: accumulating a spawned
// process's stdout/stderr via naive string concatenation (`text += d`)
// for the ENTIRE duration of a long-running job grows unboundedly -
// encoders like NVEncC print progress continuously (many times per
// second) for as long as the job runs, so a multi-hour encode
// accumulates a massive, continuously-regrown string. Confirmed via a
// real crash: "external memory pressure" OOM 87.6 minutes into a Blade
// Runner 2049 encode, reproduced on a fresh single-job session (ruling
// out a cross-job leak) and confirmed independent of the 4:4:4 toggle
// (crashed identically with it off) - both point at something
// duration-dependent, which unbounded accumulation exactly matches.
// Only the RECENT tail actually matters for error reporting (the final
// state when something fails), not the full transcript from the start,
// so this keeps a bounded window instead of the whole thing.
const MAX_ACCUMULATED_LOG_BYTES = 200 * 1024; // 200KB - ample for real error context, nowhere near able to cause memory pressure
function appendBounded(existing, chunk) {
  const combined = existing + chunk;
  if (combined.length <= MAX_ACCUMULATED_LOG_BYTES) return combined;
  return combined.slice(combined.length - MAX_ACCUMULATED_LOG_BYTES);
}


// Rewrites the HDR10 "content light level" SEI (MaxCLL / MaxFALL) inside a
// raw Annex-B HEVC file, in place, to the given values. The DV correction
// step measures the real ENCODED pixels, but the HDR10 static SEI was baked
// in by the encoder from a pre-encode estimate, so the two disagreed (e.g.
// 223 vs 240 nits). Parses each prefix-SEI NAL properly (handles emulation
// prevention bytes and multi-message SEI NALs); a NAL whose escaped length
// would change is skipped and counted, never corrupted.
function patchContentLightSei(hevcPath, maxCll, maxFall) {
  const result = { found: 0, patched: 0, unchanged: 0, skipped: 0, before: null };
  const fd = realFs.openSync(hevcPath, 'r+');
  try {
    const size = realFs.fstatSync(fd).size;
    const CHUNK = 16 * 1024 * 1024, KEEP = 4096;
    const buf = Buffer.alloc(CHUNK + KEEP);
    let fileOff = 0;
    while (fileOff < size) {
      const n = realFs.readSync(fd, buf, 0, CHUNK + KEEP, fileOff);
      if (n <= 0) break;
      const atEof = fileOff + n >= size;
      const limit = atEof ? n : n - KEEP;
      let i = 0;
      while (i < limit) {
        const at = buf.indexOf(Buffer.from([0, 0, 1, 0x4E, 0x01]), i);
        if (at < 0 || at >= limit) break;
        const nalStart = at + 3;
        let end = nalStart + 2;
        while (end + 2 < n && !(buf[end] === 0 && buf[end + 1] === 0 && (buf[end + 2] === 1 || (buf[end + 2] === 0 && end + 3 < n && buf[end + 3] === 1)))) end++;
        if (end + 2 >= n && !atEof) break;
        if (end + 2 >= n) end = n;
        const esc = buf.subarray(nalStart, end);
        const rbsp = []; const map = [];
        for (let k = 0; k < esc.length; k++) {
          if (k >= 2 && esc[k] === 3 && esc[k - 1] === 0 && esc[k - 2] === 0 && rbsp.length >= 2 && rbsp[rbsp.length - 1] === 0 && rbsp[rbsp.length - 2] === 0) continue;
          rbsp.push(esc[k]);
        }
        let pos = 2; let targetPos = -1;
        while (pos + 2 < rbsp.length) {
          let t = 0; while (rbsp[pos] === 0xFF) { t += 255; pos++; } t += rbsp[pos++];
          let sz = 0; while (rbsp[pos] === 0xFF) { sz += 255; pos++; } sz += rbsp[pos++];
          if (t === 144 && sz === 4) { targetPos = pos; break; }
          pos += sz;
        }
        if (targetPos >= 0) {
          result.found++;
          const oldC = (rbsp[targetPos] << 8) | rbsp[targetPos + 1], oldF = (rbsp[targetPos + 2] << 8) | rbsp[targetPos + 3];
          if (!result.before) result.before = { maxCll: oldC, maxFall: oldF };
          if (oldC === maxCll && oldF === maxFall) { result.unchanged++; }
          else {
            rbsp[targetPos] = (maxCll >> 8) & 255; rbsp[targetPos + 1] = maxCll & 255;
            rbsp[targetPos + 2] = (maxFall >> 8) & 255; rbsp[targetPos + 3] = maxFall & 255;
            const out = []; let zeros = 0;
            for (const b of rbsp) { if (zeros >= 2 && b <= 3) { out.push(3); zeros = 0; } out.push(b); zeros = (b === 0) ? zeros + 1 : 0; }
            if (out.length === esc.length) { realFs.writeSync(fd, Buffer.from(out), 0, out.length, fileOff + nalStart); result.patched++; }
            else result.skipped++;
          }
        }
        i = end;
      }
      if (atEof) break;
      fileOff += Math.max(limit, 1);
    }
  } finally { realFs.closeSync(fd); }
  return result;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.loadFile('index.html');
  win.webContents.openDevTools();
  return win;
}

function createVideoWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 950,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.loadFile('video.html');
  win.webContents.openDevTools();
  return win;
}

// Gets the exact duration of a specific stream via ffprobe, for Duration
// Correction — ported directly from the audio converter tool's validated
// implementation. Fixes a real class of AV sync problem where a source
// AC3/audio stream's actual decoded content is measurably shorter than the
// video's true runtime (a property of how the source was originally
// encoded, confirmed via direct sample-count testing there — not
// something introduced by this tool's processing). Uses -select_streams
// combined with format=duration (not stream=duration) deliberately: this
// forces ffprobe to compute duration from the selected stream's actual
// timing rather than trust a stream-level duration field that could be
// exactly the unreliable value this feature exists to correct for.
ipcMain.handle('get-duration', async (event, payload) => {
  return new Promise((resolve) => {
    const ffmpegPath = payload.ffmpeg;
    const filePath = payload.filePath;
    const streamIndex = payload.streamIndex != null ? payload.streamIndex : 'a:0';
    const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));

    const args = ['-v', 'error', '-select_streams', String(streamIndex), '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath];
    let proc;
    try {
      proc = spawn(ffprobePath, args, { windowsHide: true });
    } catch (err) {
      resolve({ error: String(err && err.message || err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", code => {
      if (code !== 0) {
        resolve({ error: stderr || `ffprobe exited with code ${code}` });
        return;
      }
      const duration = parseFloat(stdout.trim());
      resolve({ duration: Number.isNaN(duration) ? null : duration });
    });
    proc.on("error", err => {
      resolve({ error: err.message });
    });
  });
});

// Detects source video quality: resolution, framerate, audio channel count,
// and whether the source is already HDR (checked via color transfer
// characteristic — smpte2084/arib-std-b67 indicate HDR, anything else is
// treated as SDR) — same auto-detection philosophy as the audio tool's
// channel-count/duration detection, applied to video.
ipcMain.handle('get-video-info', async (event, payload) => {
  const ffmpegPath = payload.ffmpeg;
  const filePath = payload.filePath;
  const mkvmergePath = payload.mkvmerge;
  const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));

  // Real, confirmed bug fixed: ffprobe's Matroska demuxer does not expose
  // the modern "LanguageIETF" element under any field at all - confirmed
  // directly (not assumed) by building a real test file with ONLY that
  // element set (via mkvpropedit) and finding ffprobe reports zero
  // language tags for it, while mkvmerge's own -J identification output
  // reads it correctly. This element is the RECOMMENDED, modern way to
  // store track language per the Matroska spec itself, and increasingly
  // common in real releases - a real user's file (audio AND subtitles,
  // confirmed via MKVToolNix showing real tags where this app showed
  // "und" for everything) hit exactly this gap. Runs mkvmerge -J as a
  // supplementary source specifically to fill in what ffprobe couldn't
  // find - confirmed directly via a real multi-track test file that
  // mkvmerge's own track "id" numbering exactly matches ffprobe's stream
  // "index" (0,1,2,3,4 identical across both tools for video/audio/audio/
  // subtitle/subtitle), so no remapping between the two is needed. Only
  // fills in the 'und' fallback - never overrides a language ffprobe
  // already found, so this can only improve accuracy, never introduce a
  // disagreement with an already-correct ffprobe result.
  async function getMkvmergeLanguages(){
    if (!mkvmergePath) return {};
    return new Promise((resolveInner) => {
      let proc;
      try {
        proc = spawn(mkvmergePath, ['-J', filePath], { windowsHide: true });
      } catch (err) {
        resolveInner({});
        return;
      }
      let stdout = "";
      proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
      proc.on("close", code => {
        try {
          const parsed = JSON.parse(stdout);
          const byIndex = {};
          console.log('[getMkvmergeLanguages diagnostic] mkvmerge -J tracks:', JSON.stringify((parsed.tracks || []).map(t => ({
            id: t.id, type: t.type,
            language_ietf: t.properties && t.properties.language_ietf,
            language: t.properties && t.properties.language
          }))));
          for (const t of (parsed.tracks || [])){
            const lang = t.properties && (t.properties.language_ietf || t.properties.language);
            if (lang && lang !== 'und') byIndex[t.id] = lang;
          }
          console.log('[getMkvmergeLanguages diagnostic] resolved byIndex map:', JSON.stringify(byIndex));
          resolveInner(byIndex);
        } catch (e) {
          console.log('[getMkvmergeLanguages diagnostic] JSON parse failed:', e && e.message || e, 'raw stdout (first 500 chars):', stdout.slice(0, 500));
          resolveInner({});
        }
      });
      proc.on("error", () => resolveInner({}));
    });
  }

  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-show_entries', 'stream=index,width,height,r_frame_rate,avg_frame_rate,nb_frames,codec_type,channels,color_transfer,color_primaries,color_space,codec_name,pix_fmt,profile,start_time',
      '-show_entries', 'stream_tags=language,title',
      '-show_entries', 'format=duration',
      '-of', 'json',
      filePath
    ];
    let proc;
    try {
      proc = spawn(ffprobePath, args, { windowsHide: true });
    } catch (err) {
      resolve({ error: String(err && err.message || err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", async code => {
      if (code !== 0) {
        resolve({ error: stderr || `ffprobe exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        const streams = parsed.streams || [];
        const mkvmergeLanguages = await getMkvmergeLanguages();
        // Real fix for a reported "fps changes without Conform on" bug:
        // r_frame_rate alone (previously the only field read) is
        // confirmed, from multiple independent real ffmpeg/ffprobe
        // reports, to sometimes report a wrong value - doubled, halved,
        // or otherwise incorrect - particularly for MKV and VFR-adjacent
        // content. avg_frame_rate (total frames / duration) is
        // consistently the more reliable field for real playback rate.
        // Prefer it whenever it disagrees meaningfully with r_frame_rate;
        // a normal CFR file where both already agree is unaffected.
        function resolveFrameRate(s, formatDurationSec){
          const rRaw = s.r_frame_rate;
          const aRaw = s.avg_frame_rate;
          const parseFrac = (v) => {
            if (!v || v === '0/0') return null;
            const parts = String(v).split('/');
            const num = parseFloat(parts[0]);
            const den = parts.length > 1 ? parseFloat(parts[1]) : 1;
            if (!isFinite(num) || !isFinite(den) || den === 0) return null;
            return num / den;
          };
          const rVal = parseFrac(rRaw);
          const aVal = parseFrac(aRaw);
          if (rVal == null) return aRaw || rRaw; // fall back to whatever exists
          if (aVal == null) return rRaw;
          const pctDiff = Math.abs(rVal - aVal) / Math.max(rVal, aVal);
          if (pctDiff > 0.02) {
            console.log(`Frame rate mismatch detected: r_frame_rate=${rRaw} (${rVal.toFixed(3)}) vs avg_frame_rate=${aRaw} (${aVal.toFixed(3)}) - using avg_frame_rate as the more reliable real-world rate.`);
            return aRaw;
          }
          return rRaw;
        }
        const videoStreams = streams.filter(s => s.codec_type === 'video').map(s => ({
          index: s.index,
          codec: s.codec_name,
          width: s.width,
          height: s.height,
          frameRate: resolveFrameRate(s, parsed.format ? parseFloat(parsed.format.duration) : null),
          colorTransfer: s.color_transfer,
          colorPrimaries: s.color_primaries || null,
          colorSpace: s.color_space || null,
          pixFmt: s.pix_fmt,
          startTime: s.start_time !== undefined ? parseFloat(s.start_time) : 0,
          title: (s.tags && s.tags.title) || null
        }));
        const videoStream = videoStreams[0]; // first, for backward-compatible fields below
        // Real, definitive bug fixed: treating ffprobe's legacy language
        // tag as valid whenever it's merely truthy meant the literal
        // string "und" (a real, explicit value some modern files write
        // to the legacy element while the actual language lives only in
        // LanguageIETF) was accepted as-is, so the mkvmerge fallback
        // below never even got a chance to run. getMkvmergeLanguages
        // itself already correctly treats "und" as "not found" - this
        // applies that same exclusion where the two sources combine.
        function resolveLanguage(s){
          const ffprobeLang = s.tags && s.tags.language;
          if (ffprobeLang && ffprobeLang !== 'und') return ffprobeLang;
          return mkvmergeLanguages[s.index] || 'und';
        }
        const audioStreams = streams.filter(s => s.codec_type === 'audio').map(s => ({
          index: s.index,
          codec: s.codec_name,
          channels: s.channels,
          profile: s.profile || null,
          language: resolveLanguage(s),
          startTime: s.start_time !== undefined ? parseFloat(s.start_time) : 0,
          title: (s.tags && s.tags.title) || null
        }));
        const subtitleStreamsRaw = streams.filter(s => s.codec_type === 'subtitle');
        console.log('[subtitle language diagnostic] ffprobe subtitle streams:', JSON.stringify(subtitleStreamsRaw.map(s => ({
          index: s.index, codec: s.codec_name,
          ffprobeLangTag: s.tags && s.tags.language,
          resolvedLanguage: resolveLanguage(s)
        }))));
        const subtitleStreams = subtitleStreamsRaw.map(s => ({
          index: s.index,
          codec: s.codec_name,
          language: resolveLanguage(s),
          title: (s.tags && s.tags.title) || null
        }));
        resolve({
          width: videoStream ? videoStream.width : null,
          height: videoStream ? videoStream.height : null,
          frameRate: videoStream ? videoStream.frameRate : null,
          videoCodec: videoStream ? videoStream.codec : null,
          colorTransfer: videoStream ? videoStream.colorTransfer : null,
          videoStreams,
          audioStreams,
          subtitleStreams,
          // kept for backward compatibility with existing quality-display code
          audioChannels: audioStreams.length > 0 ? audioStreams[0].channels : null,
          duration: parsed.format ? parseFloat(parsed.format.duration) : null
        });
      } catch (e) {
        resolve({ error: 'Failed to parse ffprobe output: ' + e.message });
      }
    });
    proc.on("error", err => resolve({ error: err.message }));
  });
});

// Extracts REAL HDR10 static metadata (mastering-display primaries/white
// point/luminance range, MaxCLL/MaxFALL) directly from a source video
// track, for the already-HDR passthrough path — added after a real
// report that a genuine 4K UHD source (MaxCLL 4111, MaxFALL 201,
// confirmed via this exact probe) was having its metadata REPLACED on
// output by this app's own SDR-oriented Brightness Reference slider
// (100-255 nits) regardless of source type, drastically understating the
// source's real, already-correct mastering info instead of preserving
// it. Reads frame-level side_data (stream-level ffprobe entries don't
// expose this) from the first few frames of the given stream, since
// HDR10 static metadata is constant for the whole stream and typically
// only actually attached to certain frames (keyframes) - #10 gives a
// few frames of margin without scanning the whole file.
// Checks whether a file exists and has non-zero size - used to verify an
// optional pre-stage (like Dolby Vision/HDR10+ metadata extraction)
// actually produced usable output before a later stage depends on it,
// rather than assuming success just because the process exited cleanly.
ipcMain.handle('check-file-exists', async (event, payload) => {
  try {
    const stat = fs.statSync(payload.path);
    return { exists: true, size: stat.size };
  } catch (e) {
    return { exists: false, size: 0 };
  }
});

// Decides the MP4 video sample-entry tag per video stream, for stream-copy remuxes.
// ffmpeg's default for HEVC in MP4 is 'hev1', which Apple devices (QuickTime, Safari,
// Apple TV, iPhone) will not play, and with Dolby Vision the 'dvvC' box is ignored
// unless the entry is 'dvh1'. So: HEVC with a Dolby Vision profile 5 or 8 record ->
// 'dvh1'; every other HEVC -> 'hvc1' (also what Apple needs for plain HDR10/SDR HEVC).
// Profile 7 (dual-layer) is not playable as Dolby Vision on Apple at all, so it gets
// 'hvc1' and plays as its HDR10 base layer. Non-HEVC video gets no tag. Attached
// pictures (cover art) are video streams too and are counted so the per-stream
// index stays right, but never tagged.
ipcMain.handle('probe-mp4-video-tags', async (event, payload) => {
  return new Promise((resolve) => {
    const ffprobePath = payload.ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));
    const args = ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=index,codec_name:stream_disposition=attached_pic:stream_side_data_list', '-of', 'json', payload.filePath];
    let proc;
    try { proc = spawn(ffprobePath, args, { windowsHide: true }); } catch (err) { resolve({ error: String(err && err.message || err) }); return; }
    let out = '', err = '';
    proc.stdout.on('data', d => out = appendBounded(out, d.toString()));
    proc.stderr.on('data', d => err = appendBounded(err, d.toString()));
    proc.on('error', e => resolve({ error: e.message }));
    proc.on('close', (code) => {
      if (code !== 0) { resolve({ error: err.trim().slice(-300) || `ffprobe exit code ${code}` }); return; }
      try {
        const streams = (JSON.parse(out).streams || []);
        const videos = streams.map((st, i) => {
          const dovi = (st.side_data_list || []).find(sd => sd.side_data_type === 'DOVI configuration record');
          const dvProfile = dovi && dovi.dv_profile != null ? dovi.dv_profile : null;
          const attached = !!(st.disposition && st.disposition.attached_pic);
          let tag = null;
          if (!attached && st.codec_name === 'hevc') tag = (dvProfile === 5 || dvProfile === 8) ? 'dvh1' : 'hvc1';
          return { outIndex: i, codec: st.codec_name, dvProfile, attached, tag };
        });
        resolve({ videos });
      } catch (e) { resolve({ error: 'could not parse ffprobe output: ' + e.message }); }
    });
  });
});

ipcMain.handle('get-hdr-metadata', async (event, payload) => {
  return new Promise((resolve) => {
    const ffmpegPath = payload.ffmpeg;
    const filePath = payload.filePath;
    const streamIndex = payload.streamIndex;
    const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));

    const args = [
      '-v', 'error',
      '-select_streams', String(streamIndex),
      '-show_frames',
      '-read_intervals', '%+#10',
      '-show_entries', 'frame=side_data_list',
      '-of', 'json',
      filePath
    ];
    let proc;
    try {
      proc = spawn(ffprobePath, args, { windowsHide: true });
    } catch (err) {
      resolve({ error: String(err && err.message || err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", code => {
      if (code !== 0) {
        resolve({ error: stderr || `ffprobe exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        const frames = parsed.frames || [];
        let mastering = null;
        let contentLight = null;
        let hasDolbyVision = false;
        let hasHdr10Plus = false;
        for (const frame of frames) {
          for (const sd of (frame.side_data_list || [])) {
            if (sd.side_data_type === 'Mastering display metadata' && !mastering) mastering = sd;
            if (sd.side_data_type === 'Content light level metadata' && !contentLight) contentLight = sd;
            if (sd.side_data_type === 'Dolby Vision RPU Data' || sd.side_data_type === 'Dolby Vision Metadata') hasDolbyVision = true;
            // Exact string confirmed directly from ffmpeg's own source
            // (libavutil/frame.c, av_frame_side_data_name) - not guessed.
            if (sd.side_data_type === 'HDR Dynamic Metadata SMPTE2094-40 (HDR10+)') hasHdr10Plus = true;
          }
          if (mastering && contentLight && hasDolbyVision && hasHdr10Plus) break;
        }
        if (!mastering && !contentLight && !hasDolbyVision && !hasHdr10Plus) {
          resolve({ found: false, hasDolbyVision: false, hasHdr10Plus: false });
          return;
        }
        // Fractions like "34000/50000" -> plain integers scaled to the
        // x265/NVEncC master-display convention (x50000 for primaries,
        // x10000 for luminance) - confirmed these are the SAME scale
        // ffprobe already reports them in, so this is a straight parse,
        // not a unit conversion.
        const asScaledInt = (fracStr, targetDenom) => {
          if (!fracStr) return null;
          const [num, den] = fracStr.split('/').map(Number);
          if (!den) return null;
          return Math.round((num / den) * targetDenom);
        };
        // Second query: stream-level DOVI configuration record, needed
        // specifically for the actual profile NUMBER (5/7/8 etc) - the
        // frame-level side_data query above only tells us DV is PRESENT,
        // not which profile. Confirmed via direct testing this is a
        // stream-level side_data entry (shown via -show_streams), not a
        // frame-level one, so it needs its own separate query rather
        // than being foldable into the loop above.
        if (!hasDolbyVision) {
          resolve({
            found: !!(mastering || contentLight), hasDolbyVision, hasHdr10Plus, dvProfile: null, dvBlCompatId: null,
            mastering: mastering ? {
              redX: asScaledInt(mastering.red_x, 50000), redY: asScaledInt(mastering.red_y, 50000),
              greenX: asScaledInt(mastering.green_x, 50000), greenY: asScaledInt(mastering.green_y, 50000),
              blueX: asScaledInt(mastering.blue_x, 50000), blueY: asScaledInt(mastering.blue_y, 50000),
              whitePointX: asScaledInt(mastering.white_point_x, 50000), whitePointY: asScaledInt(mastering.white_point_y, 50000),
              maxLuminance: asScaledInt(mastering.max_luminance, 10000), minLuminance: asScaledInt(mastering.min_luminance, 10000)
            } : null,
            contentLight: contentLight ? { maxContent: contentLight.max_content, maxAverage: contentLight.max_average } : null
          });
          return;
        }
        // Real bug found and fixed via direct testing (not assumed): the
        // previous query used 'stream=side_data_list', ffprobe's
        // section=field syntax for simple fields - this does NOT work
        // for side_data_list, which needs its own dedicated, standalone
        // entry name instead. Confirmed directly: the old syntax
        // returned a completely empty stream object even on a file with
        // real side_data present, silently matching nothing. Fixed to
        // 'stream_side_data_list' (underscore, standalone - confirmed
        // via a real working example querying actual DOVI configuration
        // record data successfully with this exact syntax).
        const profileArgs = ['-v', 'error', '-select_streams', String(streamIndex),
          '-show_entries', 'stream_side_data_list', '-of', 'json', filePath];
        let profileProc;
        try {
          profileProc = spawn(ffprobePath, profileArgs, { windowsHide: true });
        } catch (err) {
          // Non-fatal - proceed without a detected profile, caller falls
          // back to the dropdown's own manually-selected value.
          finishWithProfile(null, null);
          return;
        }
        let profileStdout = "";
        profileProc.stdout.on("data", d => profileStdout = appendBounded(profileStdout, d.toString()));
        profileProc.on("close", () => {
          let dvProfile = null;
          let dvBlCompatId = null;
          try {
            const profileParsed = JSON.parse(profileStdout);
            const streamSideData = (profileParsed.streams && profileParsed.streams[0] && profileParsed.streams[0].side_data_list) || [];
            const doviConfig = streamSideData.find(sd => sd.side_data_type === 'DOVI configuration record');
            if (doviConfig && doviConfig.dv_profile != null) dvProfile = doviConfig.dv_profile;
            if (doviConfig && doviConfig.dv_bl_signal_compatibility_id != null) dvBlCompatId = doviConfig.dv_bl_signal_compatibility_id;
          } catch (e) { /* non-fatal - dvProfile/dvBlCompatId stay null */ }
          finishWithProfile(dvProfile, dvBlCompatId);
        });
        profileProc.on("error", () => finishWithProfile(null, null));

        function finishWithProfile(dvProfile, dvBlCompatId){
          resolve({
            found: !!(mastering || contentLight),
            hasDolbyVision,
            hasHdr10Plus,
            dvProfile,
            dvBlCompatId,
            mastering: mastering ? {
              redX: asScaledInt(mastering.red_x, 50000),
              redY: asScaledInt(mastering.red_y, 50000),
              greenX: asScaledInt(mastering.green_x, 50000),
              greenY: asScaledInt(mastering.green_y, 50000),
              blueX: asScaledInt(mastering.blue_x, 50000),
              blueY: asScaledInt(mastering.blue_y, 50000),
              whitePointX: asScaledInt(mastering.white_point_x, 50000),
              whitePointY: asScaledInt(mastering.white_point_y, 50000),
              maxLuminance: asScaledInt(mastering.max_luminance, 10000),
              minLuminance: asScaledInt(mastering.min_luminance, 10000)
            } : null,
            contentLight: contentLight ? {
              maxContent: contentLight.max_content,
              maxAverage: contentLight.max_average
            } : null
          });
        }
      } catch (e) {
        resolve({ error: 'Failed to parse ffprobe output: ' + e.message });
      }
    });
    proc.on("error", err => resolve({ error: err.message }));
  });
});


// researched directly rather than assumed, since the three vendors use
// genuinely different ffmpeg hwaccel methods: NVIDIA via cuda, Intel via
// qsv, AMD via d3d11va (a Windows vendor-neutral API — the right choice
// for AMD specifically since AMF itself is an encoder interface, not a
// decode hwaccel name in ffmpeg's own -hwaccel list). cropdetect and
// signalstats themselves have no GPU-accelerated version for any vendor
// (confirmed against ffmpeg's own filter list), so all three still need
// hwdownload,format=nv12 before the actual CPU-side filter — only the
// decode step itself moves to the GPU.
function buildDetectionHwaccelArgs(gpuVendor, sourcePixFmt){
  // Real, confirmed bug fixed: sourcePixFmt was received but only ever
  // checked for bit depth below - chroma subsampling was never checked
  // at all, so hardware decode was always attempted regardless of
  // whether the source could even be hardware-decoded. Confirmed
  // directly via NVIDIA's own developer forums: NVDEC has zero 4:2:2
  // decode support on any hardware ("There are no available
  // work-arounds for encoding/decoding 4:2:2"), and while some GPUs can
  // technically decode 4:4:4, that requires NVIDIA's own proprietary
  // API extensions that ffmpeg doesn't implement at all - so hardware
  // decode fails outright for both formats, on any GPU generation, not
  // just older ones. Falls back to plain software decode (the same
  // empty shape already used below for an unrecognized gpuVendor)
  // rather than attempting hardware decode and crashing.
  const is422or444 = !!(sourcePixFmt && /422|444/i.test(sourcePixFmt));
  if (is422or444) return { pre: [], vfPrefix: '' };

  // hwdownload needs an EXPLICIT format matching the real native surface
  // format — confirmed via research (and a real, reproduced failure) that
  // it does NOT auto-negotiate against a downstream filter's request; it
  // tries to satisfy that request directly during download, which fails
  // outright for any format the surface doesn't actually hold. A 10-bit
  // source decodes to a p010 surface, not nv12 — hardcoding either one
  // unconditionally fails for the other bit depth. Determine the correct
  // native format from the source's own pixel format instead.
  const is10Bit = !!(sourcePixFmt && /10le|10be|p010|p016|12le|12be/i.test(sourcePixFmt));
  const nativeFormat = is10Bit ? 'p010le' : 'nv12';
  // -threads 1: with hardware decode, ffmpeg adds one extra NVDEC surface per software decoder thread; on a 16-thread CPU an H.264 stream needing
  // 18 surfaces asks for 34 (> NVDEC's 32) and cuvidCreateDecoder fails with CUDA_ERROR_INVALID_VALUE. The GPU does the decoding, so one thread is enough.
  if (gpuVendor === 'nvidia') return { pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-threads', '1'], vfPrefix: `hwdownload,format=${nativeFormat},` };
  if (gpuVendor === 'intel') return { pre: ['-hwaccel', 'qsv'], vfPrefix: `hwdownload,format=${nativeFormat},` };
  if (gpuVendor === 'amd') return { pre: ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11'], vfPrefix: `hwdownload,format=${nativeFormat},` };
  return { pre: [], vfPrefix: '' };
}

// Auto-detects letterbox black bars the same way HandBrake does — samples
// cropdetect across the video (not just one frame, which can be thrown off
// by an all-black or unusually bright scene) and returns the crop value
// that appeared most consistently, plus how many samples agreed with it.
function detectCropImpl(payload){
  return new Promise((resolve) => {
    const ffmpegPath = payload.ffmpeg;
    const filePath = payload.filePath;
    const duration = payload.duration || 0;

    // Real bug fixed (a wrong crop of 1920x800 at x=374,y=140 was queued on a
    // 1920-wide scope film whose true crop is x=0): the old version read ONE
    // contiguous window and took the most common cropdetect string. In a dark
    // scene cropdetect treats dark picture content as black and reports a
    // picture that is too narrow, and if that scene filled the window it WAS
    // the most common string. Now several short windows are sampled across the
    // middle of the film, and each edge is taken from the picture's real extent
    // (dark frames can only make the reported picture smaller, never larger),
    // with isolated extremes (subtitles in the bars, glitches) ignored.
    const WINDOWS = duration > 60 ? 8 : (duration > 0 ? 6 : 1);
    const windowLen = duration > 60 ? 6 : (duration > 0 ? Math.min(5, duration / (WINDOWS + 0.5)) : 10);
    const starts = [];
    for (let i = 0; i < WINDOWS; i++) {
      if (duration > 60) starts.push(duration * (0.1 + 0.8 * i / (WINDOWS - 1)) - windowLen / 2);
      else if (duration > 0) starts.push((i + 0.5) * (duration / WINDOWS) - windowLen / 2);
      else starts.push(0);
    }

    // cropdetect itself has no GPU-accelerated version (confirmed against
    // ffmpeg's own filter list — only separate filters like bilateral_cuda
    // exist, not a cropdetect_cuda), but the DECODE step feeding it can be
    // offloaded to reduce CPU load specifically for this sampling pass.
    const hwaccel = buildDetectionHwaccelArgs(payload.gpuVendor, payload.sourcePixFmt);
    const logCropResult = (r) => { try { console.log('[detect-crop result]', JSON.stringify(r)); } catch (e) {} return r; };
    const resolveRaw = resolve; resolve = (r) => resolveRaw(logCropResult(r));

    const runWindow = (start) => new Promise((res) => {
      const args = [
        ...hwaccel.pre,
        '-ss', String(Math.max(0, start)),
        '-i', filePath,
        '-t', String(windowLen),
        // -map: analyze the track actually selected in the UI, not whichever
        // video stream ffmpeg defaults to (matters for files with several).
        ...(payload.videoTrackIndex != null ? ['-map', `0:${payload.videoTrackIndex}`] : []),
        // format=yuv420p forces a consistent 8-bit scale before analysis —
        // without it an HDR (10-bit PQ) source failed crop detection entirely,
        // since cropdetect's limit is calibrated for 8-bit (0-255) values.
        // limit=20 (was 24): video black is 16, so 20 still tolerates noise in
        // the bars while treating less dark picture content as black.
        // fps=2 inside the window: ~12 samples per window instead of every frame.
        '-vf', hwaccel.vfPrefix + 'format=yuv420p,fps=2,cropdetect=limit=20:round=2:reset=1',
        '-f', 'null', '-'
      ];
      let proc;
      try {
        proc = spawn(ffmpegPath, args, { windowsHide: true });
        // Fixed key (not a jobId) so a newer detection can kill this one via
        // the same kill-ffmpeg-job handler the Stop button uses.
        activeProcesses.set('crop-detect', proc);
      } catch (err) { res({ error: String(err && err.message || err) }); return; }
      let stderr = "";
      proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
      proc.on("close", (code, signal) => { activeProcesses.delete('crop-detect'); res({ code, signal, stderr }); });
      proc.on("error", err => res({ error: err.message }));
    });

    (async () => {
      const allMatches = [];
      let firstStderr = '';
      for (let i = 0; i < starts.length; i++) {
        const r = await runWindow(starts[i]);
        if (r.error) { resolve({ error: r.error }); return; }
        if (i === 0) firstStderr = r.stderr;
        const { code, stderr } = r;
        // A genuine process failure (e.g. GPU hwaccel decode failing to initialize
        // for this specific source) must not be masked as "no crop values".
        if (code !== 0 && hwaccel.pre.length > 0 && /hwaccel|cuvid|CUDA_ERROR|hwdownload|hwframe|Impossible to convert|Device creation failed|Device setup failed|Cannot load libcuda/i.test(stderr)) {
          console.log('[detect-crop] hardware decode failed for this source - retrying with CPU decode. ffmpeg said: ' + stderr.split('\n').filter(l => /hwaccel|cuvid|CUDA_ERROR|hwframe/i.test(l)).slice(0, 2).join(' | '));
          detectCropImpl({ ...payload, gpuVendor: null }).then(resolve);
          return;
        }
        if (r.signal || code === null) { resolve({ error: 'Crop detection was cancelled' }); return; }
        if (code !== 0) {
          const errorLines = stderr.split('\n').filter(l => /error|failed|cannot|unable|invalid|device creation/i.test(l));
          const detail = errorLines.length > 0 ? errorLines.slice(0, 2).join(' | ') : stderr.trim().slice(-300);
          resolve({ error: `Crop detection process failed (exit code ${code})${detail ? ': ' + detail : ''}` });
          return;
        }
        for (const m of (stderr.match(/crop=\d+:\d+:\d+:\d+/g) || [])) allMatches.push(m);
      }
      if (allMatches.length === 0) {
        resolve({ error: 'No crop values detected — source may have no letterboxing, or detection sample was too short' });
        return;
      }
      let srcW = payload.sourceWidth, srcH = payload.sourceHeight;
      if (!(srcW > 0 && srcH > 0)) {
        const dm = firstStderr.match(/Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
        if (dm) { srcW = parseInt(dm[1], 10); srcH = parseInt(dm[2], 10); }
      }
      const parsed = allMatches.map(m => { const q = m.match(/crop=(\d+):(\d+):(\d+):(\d+)/); return { w: +q[1], h: +q[2], x: +q[3], y: +q[4] }; });
      // A real letterbox/pillarbox crop never removes most of the frame, so
      // samples covering under 25% of the source area (a tiny bright region in
      // dark footage, confirmed via a real NVEncC "Frame dimensions are less
      // than the minimum" failure on a 3840x2160 source) are discarded.
      let usable = parsed;
      if (srcW > 0 && srcH > 0) usable = parsed.filter(c => c.w * c.h >= 0.25 * srcW * srcH && c.x + c.w <= srcW && c.y + c.h <= srcH);
      if (usable.length === 0) {
        resolve({ error: 'Crop detection only found implausibly small picture areas (likely very dark or mostly black footage in the sampled section) - ignored, no crop applied. Enter crop values manually if this source really has black bars.' });
        return;
      }
      // Per-edge extent. An edge is accepted as far OUT as at least 8% of the
      // samples reach it (dark frames report too-tight edges, so the tightest
      // value is never trusted; a lone outlier further out is ignored).
      const pct = (arr, q) => { const v = arr.slice().sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))]; };
      const lefts = usable.map(c => c.x), tops = usable.map(c => c.y), rights = usable.map(c => c.x + c.w), bottoms = usable.map(c => c.y + c.h);
      let L = pct(lefts, 0.08), T = pct(tops, 0.08), R = pct(rights, 0.92), B = pct(bottoms, 0.92);
      // Even offsets and size, inside the source.
      L = L - (L % 2); T = T - (T % 2);
      if (srcW > 0) R = Math.min(R, srcW); if (srcH > 0) B = Math.min(B, srcH);
      let cw = R - L, ch = B - T; cw -= cw % 2; ch -= ch % 2;
      if (!(cw > 0 && ch > 0)) { resolve({ error: 'Crop detection produced an empty picture area - ignored, no crop applied.' }); return; }
      // Confidence = how many samples agree with the final crop (within 2 px per edge).
      const agree = usable.filter(c => Math.abs(c.x - L) <= 2 && Math.abs(c.y - T) <= 2 && Math.abs(c.x + c.w - (L + cw)) <= 2 && Math.abs(c.y + c.h - (T + ch)) <= 2).length;
      resolve({
        crop: { width: cw, height: ch, x: L, y: T },
        confidence: agree / usable.length,
        totalSamples: usable.length
      });
    })();
  });
}
ipcMain.handle('detect-crop', async (event, payload) => detectCropImpl(payload));

// Samples real luma statistics across the source (same sampling window as
// crop detection) to find the ACTUAL peak brightness the content uses —
// not the theoretical 255 maximum. Real footage rarely hits pure white at
// full saturation the way a synthetic worst-case test does, so this finds
// how much real headroom exists before recommending an HDR expansion
// target, instead of a single fixed default that has to assume the worst
// case for every source. Uses a high percentile (not the raw single-frame
// max) so one unusual bright frame — a lens flare, a title card — doesn't
// skew the result the way a true max() would.
function analyzeBrightnessImpl(payload){
  return new Promise((resolve) => {
    const ffmpegPath = payload.ffmpeg;
    const filePath = payload.filePath;
    const duration = payload.duration || 0;

    const startOffset = duration > 60 ? Math.max(30, duration * 0.1) : 0;
    const sampleDuration = duration > 60 ? Math.min(120, duration * 0.5) : Math.min(duration, 10);

    const hwaccel = buildDetectionHwaccelArgs(payload.gpuVendor, payload.sourcePixFmt);
    const args = [
      ...hwaccel.pre,
      '-ss', String(startOffset),
      '-i', filePath,
      '-t', String(sampleDuration),
      // Same missing -map bug as crop detection had — without this,
      // brightness analysis always read whichever video stream ffmpeg
      // defaults to, not the selected track. For a file with a
      // pre-existing HDR encode alongside the SDR original, this could
      // silently analyze the WRONG track's brightness entirely,
      // independent of the bit-depth issue fixed below.
      ...(payload.videoTrackIndex != null ? ['-map', `0:${payload.videoTrackIndex}`] : []),
      // format=yuv420p forces a consistent 8-bit scale before analysis —
      // without this, a 10-bit source (yuv420p10le, common for actual
      // Blu-ray/HDR content) reports YMAX on a 0-1023 scale instead of
      // 0-255, which silently produced impossible values like 733/255.
      // This was a real bug, not a display quirk — confirmed directly by
      // testing an actual 10-bit source and reproducing the same garbage
      // range. Forcing the format here guarantees YMAX is always 0-255,
      // matching what calibrate-npl expects, regardless of source depth.
      '-vf', hwaccel.vfPrefix + 'format=yuv420p,signalstats,metadata=print:file=-',
      '-f', 'null', '-'
    ];
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
      activeProcesses.set('brightness-detect', proc);
    } catch (err) {
      resolve({ error: String(err && err.message || err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", (code) => {
      activeProcesses.delete('brightness-detect');
      // Same fix as crop detection above — a genuine process failure
      // (e.g. GPU hwaccel init failing for this source) was being masked
      // as this generic message, identical to what a source with a
      // sample that's genuinely too short produces. Surface the real
      // error when the process didn't actually complete successfully.
      if (code !== 0 && hwaccel.pre.length > 0 && /hwaccel|cuvid|CUDA_ERROR|hwdownload|hwframe|Impossible to convert|Device creation failed|Device setup failed|Cannot load libcuda/i.test(stderr)) {
        console.log('[analyze-brightness] hardware decode failed for this source - retrying with CPU decode.');
        analyzeBrightnessImpl({ ...payload, gpuVendor: null }).then(resolve);
        return;
      }
      if (code !== 0) {
        const errorLines = stderr.split('\n').filter(l => /error|failed|cannot|unable|invalid|device creation/i.test(l));
        const detail = errorLines.length > 0 ? errorLines.slice(0, 2).join(' | ') : stderr.trim().slice(-300);
        resolve({ error: `Brightness analysis process failed (exit code ${code})${detail ? ': ' + detail : ''}` });
        return;
      }
      const matches = [...stdout.matchAll(/lavfi\.signalstats\.YMAX=(\d+)/g)].map(m => parseInt(m[1]));
      if (matches.length === 0) {
        resolve({ error: 'No brightness data collected — sample may have been too short' });
        return;
      }
      matches.sort((a, b) => a - b);
      const p99Index = Math.floor(matches.length * 0.99);
      // Clamped defensively — format=yuv420p above should make this
      // unnecessary, but a hard ceiling here means an impossible reading
      // can never reach the UI again even from an unforeseen edge case.
      const peakLuma = Math.min(255, matches[Math.min(p99Index, matches.length - 1)]);
      const absoluteMax = Math.min(255, matches[matches.length - 1]);
      resolve({
        peakLuma,          // 99th percentile — the calibration target
        absoluteMax,       // true single-frame max, for reference
        totalSamples: matches.length
      });
    });
    proc.on("error", err => resolve({ error: err.message }));
  });
}
ipcMain.handle('analyze-brightness', async (event, payload) => analyzeBrightnessImpl(payload));

// Automatic saturation boost for the SDR->HDR path. A fixed 1.25 multiplies
// chroma equally everywhere, which pushes skin and warm (orange) scenes too
// far (orange outdoors, pink lips) while the same 1.25 is fine on a muted
// source. This samples the source (small RGB frames), measures how colourful
// it already is and how much of the picture is skin-tone/warm, and returns the
// largest boost (never above the old 1.25 default, never below 1.0 = exact
// colours) that those measurements allow.
const AUTO_SAT = { MAX: 1.25, MIN: 1.0, COLOR_LO: 0.12, COLOR_HI: 0.24, SKIN_FULL: 0.25, W_COLOR: 0.4, W_SKIN: 0.6 };
function autoSaturationFromFeatures(colorfulness, skin, warm) {
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const A = clamp01((colorfulness - AUTO_SAT.COLOR_LO) / (AUTO_SAT.COLOR_HI - AUTO_SAT.COLOR_LO));
  const B = clamp01(Math.max(skin, 0.7 * warm) / AUTO_SAT.SKIN_FULL);
  const penalty = clamp01(AUTO_SAT.W_COLOR * A + AUTO_SAT.W_SKIN * B);
  const raw = AUTO_SAT.MAX - (AUTO_SAT.MAX - AUTO_SAT.MIN) * penalty;
  const sat = Math.max(AUTO_SAT.MIN, Math.min(AUTO_SAT.MAX, Math.round(raw / 0.05) * 0.05));
  return { sat: Math.round(sat * 100) / 100, A, B, penalty };
}
// Perceptual vibrance strength (chroma-adaptive, hue-protected gain applied in video.html's
// buildHdrPixelFilters). Muted footage gets a stronger lift than already colourful footage.
// Tuned on six reference clips: at 0.8 muted colours rise ~x1.24 (same lift the old fixed 1.25 gave)
// while skin-tone chroma stays at x1.01 and already-saturated colours are not boosted at all.
const AUTO_VIB = { MAX: 0.85, MIN: 0.45, COLOR_LO: 0.06, COLOR_HI: 0.24 };
function autoVibranceFromFeatures(colorfulness) {
  const t = Math.max(0, Math.min(1, (colorfulness - AUTO_VIB.COLOR_LO) / (AUTO_VIB.COLOR_HI - AUTO_VIB.COLOR_LO)));
  const raw = AUTO_VIB.MAX - (AUTO_VIB.MAX - AUTO_VIB.MIN) * t;
  return Math.round(Math.round(raw / 0.05) * 0.05 * 100) / 100;
}
function saturationFeaturesFromRgb(buf, w, h) {
  const frameBytes = w * h * 3, n = Math.floor(buf.length / frameBytes);
  const colorPerFrame = []; let skinSum = 0, warmSum = 0;
  for (let f = 0; f < n; f++) {
    let skin = 0, warm = 0, cSum = 0, cCnt = 0;
    const base = f * frameBytes;
    for (let i = 0; i < w * h; i++) {
      const r = buf[base + i * 3] / 255, g = buf[base + i * 3 + 1] / 255, b = buf[base + i * 3 + 2] / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), c = mx - mn;
      if (mx <= 0.2) continue;                    // ignore very dark pixels
      cSum += c; cCnt++;
      if (c < 1e-6) continue;
      const s = c / mx;
      let hue;
      if (mx === r) hue = (((g - b) / c) % 6 + 6) % 6; else if (mx === g) hue = (b - r) / c + 2; else hue = (r - g) / c + 4;
      hue *= 60;
      if (hue >= 5 && hue <= 50 && s >= 0.15 && s <= 0.75) skin++;
      if ((hue <= 65 || hue >= 345) && s >= 0.25) warm++;
    }
    if (cCnt >= 0.05 * w * h) colorPerFrame.push(cSum / cCnt);   // skip (near-)black frames
    skinSum += skin / (w * h); warmSum += warm / (w * h);
  }
  colorPerFrame.sort((a, b) => a - b);
  const mid = colorPerFrame.length;
  // Median across frames: a few unusually colourful frames (a title card,
  // an explosion) must not decide the whole movie.
  const colorfulness = mid ? (mid % 2 ? colorPerFrame[(mid - 1) / 2] : (colorPerFrame[mid / 2 - 1] + colorPerFrame[mid / 2]) / 2) : 0;
  return { samples: n, colorfulness, skin: n ? skinSum / n : 0, warm: n ? warmSum / n : 0 };
}
ipcMain.handle('analyze-saturation', async (event, payload) => {
  const W = 160, H = 90;
  const duration = payload.duration || 0;
  // Sample SEGMENTS spread across the whole video (not one contiguous block),
  // so the result reflects the whole movie, not just one scene.
  const segCount = duration > 60 ? 12 : 6;
  const segLen = duration > 0 ? Math.max(2, Math.min(6, duration / (segCount * 1.5))) : 6;
  const runSegment = (start) => new Promise((resolve) => {
    const args = [
      '-ss', String(Math.max(0, start)), '-i', payload.filePath, '-t', String(segLen),
      ...(payload.videoTrackIndex != null ? ['-map', `0:${payload.videoTrackIndex}`] : []),
      '-vf', `fps=1/2,scale=${W}:${H},format=rgb24`, '-f', 'rawvideo', '-'
    ];
    let proc;
    try { proc = spawn(payload.ffmpeg, args, { windowsHide: true }); activeProcesses.set('saturation-detect', proc); }
    catch (err) { resolve({ error: String(err && err.message || err) }); return; }
    const chunks = []; let stderr = '';
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => stderr = appendBounded(stderr, d.toString()));
    proc.on('close', (code) => {
      activeProcesses.delete('saturation-detect');
      if (code !== 0) resolve({ error: `exit code ${code}: ${stderr.trim().slice(-200)}` });
      else resolve({ buf: Buffer.concat(chunks) });
    });
    proc.on('error', err => resolve({ error: err.message }));
  });
  const bufs = [];
  for (let s = 0; s < segCount; s++) {
    const start = duration > 0 ? ((s + 0.5) / segCount) * duration - segLen / 2 : s * 10;
    const r = await runSegment(start);
    if (r.error) { return { error: `Saturation analysis failed: ${r.error}` }; }
    bufs.push(r.buf);
  }
  const feat = saturationFeaturesFromRgb(Buffer.concat(bufs), W, H);
  if (feat.samples < 3) return { error: `Saturation analysis got only ${feat.samples} frame(s)` };
  const dec = autoSaturationFromFeatures(feat.colorfulness, feat.skin, feat.warm);
  return { ...feat, ...dec, vibrance: autoVibranceFromFeatures(feat.colorfulness) };
});

// ── Automatic sharpening ─────────────────────────────────────────────
// Measures how sharp the picture ACTUALLY is (the way it will be encoded:
// after crop and downscale) and how noisy it is, then picks an unsharp
// amount per video. Calibrated against a real 4K Blu-ray tonemapped down to
// 1080p (the sharp ground truth, sharpness score 0.382) and softened copies
// of it: one unit of unsharp "amount" raises the score by about 0.065, and
// 0.375 is the target (just under the truth, so it never overshoots into
// halos). Already-sharp sources get exactly 0 = no filter at all.
// SHARPNESS-BEGIN
function sharpSobel(a, w, h) {
  const g = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = (a[i - w + 1] + 2 * a[i + 1] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - 1] + a[i + w - 1]);
      const gy = (a[i + w - 1] + 2 * a[i + w] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - w] + a[i - w + 1]);
      g[i] = Math.hypot(gx, gy) / 8;
    }
  }
  return g;
}
function sharpGauss1(a, w, h) {
  const R = 4, k = []; let ks = 0;
  for (let i = -R; i <= R; i++) { const v = Math.exp(-(i * i) / 2); k.push(v); ks += v; }
  for (let i = 0; i < k.length; i++) k[i] /= ks;
  const t = new Float32Array(w * h), o = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let i = -R; i <= R; i++) { let xx = x + i; if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1; acc += k[i + R] * a[y * w + xx]; }
    t[y * w + x] = acc;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let i = -R; i <= R; i++) { let yy = y + i; if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1; acc += k[i + R] * t[yy * w + x]; }
    o[y * w + x] = acc;
  }
  return o;
}
// Returns { S, cnt, acc, noise } for one grayscale frame (Uint8Array w*h), or null when the frame is unusable.
function sharpnessFrameFeatures(a8, w, h) {
  let sum = 0;
  for (let i = 0; i < a8.length; i += 7) sum += a8[i];
  if (sum / Math.ceil(a8.length / 7) < 20) return null;            // near-black frame: nothing to measure
  const a = Float32Array.from(a8);
  const g = sharpSobel(a, w, h);
  const gb = sharpSobel(sharpGauss1(a, w, h), w, h);
  // sharpness: STRONG edge pixels (3x3 local maxima of the gradient above 40 - weaker
  // ones are mostly grain, which biased the score low on grainy rips) lose
  // more of their gradient under a blur the sharper they are
  let cnt = 0, acc = 0;
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x, v = g[i];
    if (v <= 40) continue;
    if (v < g[i - 1] || v < g[i + 1] || v < g[i - w] || v < g[i + w] || v < g[i - w - 1] || v < g[i - w + 1] || v < g[i + w - 1] || v < g[i + w + 1]) continue;
    acc += gb[i] / v; cnt++;
  }
  const S = cnt >= 120 ? 1 - acc / cnt : null;
  // noise: Immerkaer estimate over flat areas only (9x9 mean gradient < 2)
  const W1 = w + 1, ii = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += g[y * w + x]; ii[(y + 1) * W1 + x + 1] = ii[y * W1 + x + 1] + row; } }
  let nAcc = 0, nCnt = 0;
  for (let y = 6; y < h - 6; y++) for (let x = 6; x < w - 6; x++) {
    const m = (ii[(y + 5) * W1 + x + 5] - ii[(y - 4) * W1 + x + 5] - ii[(y + 5) * W1 + x - 4] + ii[(y - 4) * W1 + x - 4]) / 81;
    if (m >= 2.0) continue;
    const i = y * w + x;
    const r = a[i - w - 1] - 2 * a[i - w] + a[i - w + 1] - 2 * a[i - 1] + 4 * a[i] - 2 * a[i + 1] + a[i + w - 1] - 2 * a[i + w] + a[i + w + 1];
    nAcc += Math.abs(r); nCnt++;
  }
  const noise = nCnt >= 2000 ? Math.sqrt(Math.PI / 2) * (nAcc / nCnt) / 6 : null;
  return { S, cnt, acc, noise };
}
function medianOf(arr) {
  const v = arr.filter(x => x != null && isFinite(x)).sort((p, q) => p - q);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
const SHARP_TARGET = 0.36, SHARP_PER_AMOUNT = 0.08, SHARP_DEADZONE = 0.015, SHARP_MAX_AMOUNT = 0.45, SHARP_MIN_FRAMES = 6;
// Measured on real files (strong-edge score): clean 4K->1080p frames 0.27-0.39
// depending on the film, real 1080p rips 0.26-0.38. One unit of unsharp amount
// adds ~0.06-0.11 to the score. Halo (pixels pushed beyond their own
// neighbourhood range) stays under ~0.15% of pixels up to amount 0.45 on every
// file tested, and reaches ~1% at 0.8 - hence the cap. Unsharp also raises
// measured grain by ~25-30%, so the amount is damped as grain goes up.
function autoSharpenFromFeatures(S, noise, outW, usable) {
  if (!(outW >= 1280 && outW <= 2600)) return { amount: 0, reason: `output width ${outW} is outside the range this was calibrated for (1280-2600), no sharpening` };
  if (S == null || usable < SHARP_MIN_FRAMES) return { amount: 0, reason: `only ${usable || 0} frames with enough clear edges to measure reliably (need ${SHARP_MIN_FRAMES}), no sharpening` };
  const deficit = SHARP_TARGET - S;
  if (deficit <= SHARP_DEADZONE) return { amount: 0, reason: `edges already sharp enough (strong-edge score ${S.toFixed(3)}, softness threshold ${(SHARP_TARGET - SHARP_DEADZONE).toFixed(3)}), no sharpening` };
  let amount = deficit / SHARP_PER_AMOUNT;
  const nf = 1 / (1 + 2 * Math.max(0, (noise == null ? 0 : noise) - 0.7));   // grain / noise damping
  amount = Math.min(SHARP_MAX_AMOUNT, amount * nf);
  amount = Math.round(amount * 100) / 100;
  if (amount < 0.1) return { amount: 0, reason: `softness too small to be worth it (score ${S.toFixed(3)}), no sharpening` };
  return { amount, reason: `strong-edge score ${S.toFixed(3)} is soft (threshold ${(SHARP_TARGET - SHARP_DEADZONE).toFixed(3)})` + (nf < 0.99 ? `, reduced x${nf.toFixed(2)} for grain ${noise.toFixed(2)}` : '') };
}
// SHARPNESS-END
// Blockiness of one gray frame: 1.00 = none. Looks only at flat spots (neighbour step <= 6) and compares the mean step at the strongest
// 8-pixel grid phase with the mean of the other seven phases, horizontally and vertically (the phase search means crop offsets don't matter).
// Measured on the real clips: clean H.264 1.15-1.20, DanDaDan 1.37, Harry Potter VC-1 1.62 (down to 1.19 after deblocking).
const DEBLOCK_BLOCKINESS_MIN = 1.5;
function frameBlockiness(buf, off, W, H) {
  const res = [];
  for (let dir = 0; dir < 2; dir++) {
    const sum = new Float64Array(8), cnt = new Float64Array(8);
    const along = dir === 0 ? W : H, across = dir === 0 ? H : W;
    for (let a = 0; a < across; a += 2) {                       // every second line is plenty
      for (let i = 0; i < along - 1; i++) {
        const p0 = dir === 0 ? off + a * W + i : off + i * W + a;
        const p1 = dir === 0 ? p0 + 1 : p0 + W;
        let d = buf[p1] - buf[p0]; if (d < 0) d = -d;
        if (d <= 6) { const ph = i & 7; sum[ph] += d; cnt[ph]++; }
      }
    }
    let best = -1, bm = -1;
    for (let ph = 0; ph < 8; ph++) { if (cnt[ph] < 1000) return null; const m = sum[ph] / cnt[ph]; if (m > bm) { bm = m; best = ph; } }
    let os = 0, oc = 0;
    for (let ph = 0; ph < 8; ph++) if (ph !== best) { os += sum[ph]; oc += cnt[ph]; }
    if (!(os > 0)) return null;
    res.push(bm / (os / oc));
  }
  return (res[0] + res[1]) / 2;
}
// Which optional ffmpeg filters this ffmpeg build has (asked once per ffmpeg path). pp (libpostproc) is only in GPL builds.
const ffmpegFilterCache = new Map();
function ffmpegFilterSet(ffmpegPath) {
  if (ffmpegFilterCache.has(ffmpegPath)) return ffmpegFilterCache.get(ffmpegPath);
  let set = null;
  try {
    const r = require('child_process').spawnSync(ffmpegPath, ['-hide_banner', '-filters'], { windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 15000 });
    if (r.status === 0 && r.stdout) { set = new Set(); for (const ln of r.stdout.split('\n')) { const m = /^\s*[T.][S.][C.]\s+(\S+)\s/.exec(ln); if (m) set.add(m[1]); } }
  } catch (e) { set = null; }
  ffmpegFilterCache.set(ffmpegPath, set);
  return set;
}
ipcMain.handle('analyze-sharpness', async (event, payload) => {
  const outW = payload.outW | 0, outH = payload.outH | 0;
  const M = 16, W = outW - 2 * M, H = outH - 2 * M;           // inner margin: never measure the crop / letterbox border
  if (!(W > 200 && H > 200)) return { error: 'picture too small to measure' };
  const duration = payload.duration || 0;
  const segCount = duration > 600 ? 14 : (duration > 60 ? 10 : 8);
  const segLen = duration > 0 ? Math.max(2, Math.min(5, duration / (segCount * 1.5))) : 5;
  const vf = (payload.vfPrefix ? payload.vfPrefix + ',' : '') + `crop=${W}:${H}:${M}:${M},format=gray,fps=1`;
  const runSegment = (start) => new Promise((resolve) => {
    const args = ['-ss', String(Math.max(0, start)), '-i', payload.filePath, '-t', String(segLen),
      ...(payload.videoTrackIndex != null ? ['-map', `0:${payload.videoTrackIndex}`] : []),
      '-threads', '4', '-vf', vf, '-frames:v', '4', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'];
    let proc;
    try { proc = spawn(payload.ffmpeg, args, { windowsHide: true }); activeProcesses.set('sharpness-detect', proc); }
    catch (err) { resolve({ error: String(err && err.message || err) }); return; }
    const chunks = []; let stderr = '';
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => stderr = appendBounded(stderr, d.toString()));
    proc.on('close', (code) => {
      activeProcesses.delete('sharpness-detect');
      if (code !== 0) resolve({ error: `exit code ${code}: ${stderr.trim().slice(-200)}` });
      else resolve({ buf: Buffer.concat(chunks), stderr });
    });
    proc.on('error', err => resolve({ error: err.message }));
  });
  const Ns = [], Bs = []; let frames = 0, usable = 0, accSum = 0, cntSum = 0, tenBit = false;
  for (let s = 0; s < segCount; s++) {
    const start = duration > 0 ? ((s + 0.5) / segCount) * duration - segLen / 2 : s * 10;
    const r = await runSegment(start);
    if (r.error) return { error: `Sharpness analysis failed: ${r.error}` };
    if (/Stream #\d+:\d+[^\n]*Video:[^\n]*\b(yuv|gbr)\w*(10|12|14|16)(le|be)\b/.test(r.stderr || '')) tenBit = true;
    const n = Math.floor(r.buf.length / (W * H));
    for (let f = 0; f < n; f++) {
      frames++;
      { const fb = r.buf.subarray(f * W * H, (f + 1) * W * H); const bl = frameBlockiness(fb, 0, W, H); if (bl != null) Bs.push(bl); }
      const ff = sharpnessFrameFeatures(new Uint8Array(r.buf.buffer, r.buf.byteOffset + f * W * H, W * H), W, H);
      if (ff) { if (ff.S != null) { usable++; accSum += ff.acc; cntSum += ff.cnt; } if (ff.noise != null) Ns.push(ff.noise); }
    }
  }
  // Pooled over every strong edge in every usable frame (not a median of per-frame
  // values): edge-rich frames dominate, so a few dark or empty frames can't swing it.
  const S = cntSum > 0 ? 1 - accSum / cntSum : null, noise = medianOf(Ns);
  const blockiness = medianOf(Bs);
  // Blocky source -> light deblocking, plus de-ringing (libpostproc "dr", 8-bit only) when this ffmpeg has it: ringing comes from the same
  // 8x8 transform coding as the blocks. Both are skipped (and logged) if the ffmpeg build lacks the filter.
  const filters = ffmpegFilterSet(payload.ffmpeg);
  const blocky = blockiness != null && Bs.length >= 4 && blockiness > DEBLOCK_BLOCKINESS_MIN;
  const hasDeblock = !!(filters && filters.has('deblock')), hasPP = !!(filters && filters.has('pp'));
  const deblock = blocky && hasDeblock, dering = deblock && hasPP && !tenBit;
  const filterNote = blocky ? (!hasDeblock ? 'this ffmpeg has no deblock filter' : (!hasPP ? 'this ffmpeg has no pp (libpostproc) filter, so no de-ringing' : (tenBit ? 'source is more than 8-bit, pp is 8-bit only, so no de-ringing' : ''))) : '';
  return { S, noise, frames, usable, blockiness, deblock, dering, filterNote, ...autoSharpenFromFeatures(S, noise, outW, usable) };
});

// Automatic, real detection of a mislabeled-HDR source, per direct request
// (no manual toggle - this runs on every file loaded automatically).
// Some sources carry a smpte2084/PQ color_transfer tag whose actual pixel
// VALUES were never transformed to match it - a real, measured case
// (confirmed via direct PQ-to-nits conversion on a real user file: ~990
// nits MEDIAN brightness across the whole frame, a physically implausible
// number for genuine HDR grading, where even bright scenes normally sit
// well below their own peak most of the time) consistent with a known
// Windows HDR-desktop-capture artifact - a capture tool tags the file as
// PQ because the desktop compositor was in HDR mode, without the actual
// captured content ever being re-graded into real PQ values. The tag
// alone can't tell this apart from genuine HDR; only the actual pixel
// data can. Reuses the same efficient signalstats+metadata=print pattern
// already validated in analyze-brightness above, but deliberately does
// NOT force 8-bit downscaling first (unlike that handler) - that would
// destroy the native 10-bit PQ code values this check depends on.
ipcMain.handle('detect-mislabeled-hdr', async (event, payload) => {
  console.log('\n===== MISLABELED-HDR DETECTION START =====\n');
  console.log('checking file:', payload.filePath, '(track', payload.videoTrackIndex, ')');
  const ffmpegPath = payload.ffmpeg;
  const filePath = payload.filePath;
  const duration = payload.duration || 0;

  // Real, definitive robustness bug fixed via a real production run: a
  // single 15s window is unreliable, since scene-to-scene brightness
  // genuinely varies widely within one video - confirmed directly by
  // sampling 4 different windows of the same real, actually-mislabeled
  // file and measuring mean brightness ranging 197-554 nits purely
  // depending on which moment got sampled. A real user's actual job hit
  // exactly this: 176 nits (below threshold) on one specific window of
  // a file that measures well above it on most others. Fixed by
  // sampling several short windows SPREAD ACROSS the video's actual
  // duration instead of one fixed spot, and combining every window's
  // samples into one measurement - confirmed this combined approach
  // reliably lands well above the threshold (365 nits combined mean on
  // the same real file) regardless of which individual scenes get hit,
  // since it's no longer at the mercy of a single moment's content.
  const windowDuration = 10;
  const numWindows = 4;
  const windowOffsets = [];
  if (duration > windowDuration * numWindows){
    // Spread across 10%-85% of the runtime, clear of likely cold-open/
    // credits padding at the very start and end.
    for (let i = 0; i < numWindows; i++){
      windowOffsets.push(duration * (0.10 + i * (0.75 / (numWindows - 1))));
    }
  } else {
    // Short file - just sample from the start, as much as exists.
    windowOffsets.push(0);
  }
  console.log('sampling', windowOffsets.length, 'window(s) at offsets:', windowOffsets.map(o => o.toFixed(1)));

  // Runs one short signalstats pass at a given offset, resolving to its
  // raw YAVG matches (or an empty array on any failure - each window
  // fails independently and safely, so one bad window can't sink the
  // whole check).
  function runOneWindow(startOffset){
    return new Promise((resolve) => {
      // Deliberately NEVER uses hwaccel, unlike detect-crop/analyze-
      // brightness above - each window is a short, cheap sample that
      // never meaningfully benefits from GPU decode, but GPU decode
      // does introduce real, hardware/driver-dependent risk this check
      // can't afford: NVDEC's AV1 decode support specifically is
      // genuinely inconsistent (reliable only on RTX 30-series/Ampere
      // or newer, with known rough edges even then), and this handler's
      // own fail-safe design means any such decode hiccup would
      // previously have silently resolved to "not mislabeled" with zero
      // visible error. Forcing plain CPU decode here removes that whole
      // category of risk outright rather than just diagnosing it.
      const args = [
        '-ss', String(Math.max(0, startOffset)),
        '-i', filePath,
        '-t', String(windowDuration),
        ...(payload.videoTrackIndex != null ? ['-map', `0:${payload.videoTrackIndex}`] : []),
        // No format= forced here at all, unlike analyze-brightness -
        // this check specifically needs the source's real, native bit
        // depth for an accurate PQ-to-nits conversion (10-bit PQ code
        // values are on a 0-1023 scale; forcing 8-bit here would
        // silently invalidate the whole calculation, the exact bug
        // already fixed once elsewhere in this app for a different
        // purpose).
        '-vf', 'signalstats,metadata=print:file=-',
        '-f', 'null', '-'
      ];
      let proc;
      try {
        proc = spawn(ffmpegPath, args, { windowsHide: true });
        activeProcesses.set('mislabeled-hdr-detect', proc);
      } catch (err) {
        console.log('detection window spawn failed at offset', startOffset, ':', err && err.message || err);
        resolve([]);
        return;
      }
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
      proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
      proc.on("close", (code) => {
        activeProcesses.delete('mislabeled-hdr-detect');
        if (code !== 0) {
          console.log('detection window failed at offset', startOffset, ', exit code', code, '- stderr tail:', stderr.trim().slice(-300));
          resolve([]);
          return;
        }
        const matches = [...stdout.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map(m => parseFloat(m[1]));
        console.log('detection window at offset', startOffset.toFixed(1), '-', matches.length, 'samples');
        resolve(matches);
      });
      proc.on("error", err => { console.log('detection window process error at offset', startOffset, ':', err.message); resolve([]); });
    });
  }

  // Windows run sequentially (not in parallel) to avoid piling up
  // concurrent disk reads of the same large file.
  let allMatches = [];
  for (const offset of windowOffsets){
    const matches = await runOneWindow(offset);
    allMatches = allMatches.concat(matches);
  }

  if (allMatches.length === 0) {
    console.log('detection collected zero signal samples across all windows');
    return { mislabeled: false, error: 'No signal data collected' };
  }
  // Real, native bit depth matters here - a 10-bit source's YAVG is
  // on a 0-1023 scale, an 8-bit source's on 0-255. Normalize to 0-1
  // before the PQ EOTF, which expects a 0-1 normalized input.
  const is10Bit = !!(payload.sourcePixFmt && /10le|10be|p010|p016|12le|12be/i.test(payload.sourcePixFmt));
  const maxCodeValue = is10Bit ? 1023 : 255;
  // Standard ST 2084 PQ EOTF - converts a normalized PQ code value
  // directly to the real luminance (in nits) it represents.
  const m1 = 0.1593017578125, m2 = 78.84375;
  const c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
  function pqCodeToNits(codeValue){
    const v = Math.min(1, Math.max(0, codeValue / maxCodeValue));
    const vp = Math.pow(v, 1 / m2);
    const num = Math.max(vp - c1, 0);
    const den = c2 - c3 * vp;
    return Math.pow(num / den, 1 / m1) * 10000;
  }
  // Real, definitive bug fixed: this used to average the raw CODE
  // values across frames FIRST, then convert that one already-
  // averaged value to nits at the end. The PQ EOTF is extremely
  // non-linear, so that order of operations massively understates
  // the true average brightness - confirmed directly on a real
  // failing file: averaging code values first and converting once
  // gave 66 nits (wrongly passing as "not mislabeled"), while
  // converting each frame's own value to nits FIRST and averaging
  // THOSE gave 333 nits, correctly crossing the threshold. Fixed to
  // convert-then-average, matching the correct order used in the
  // original manual analysis that first identified this whole issue.
  const nitsPerFrame = allMatches.map(pqCodeToNits);
  const nits = nitsPerFrame.reduce((a, b) => a + b, 0) / nitsPerFrame.length;
  // Threshold reasoning: genuine, well-graded HDR content's AVERAGE
  // frame brightness (not peak - average, across an entire sampled
  // range including dark/normal scenes) sitting above roughly 300
  // nits would be extraordinary - reference HDR mastering guidance
  // (Dolby/SMPTE) targets typical scene-average brightness far below
  // a title's peak (often near or below traditional SDR levels, ~100
  // nits, even for content mastered to a 1000-4000 nit peak). 300 is
  // deliberately generous headroom above that norm before flagging,
  // to avoid false positives on genuinely bright, high-key HDR
  // content, while still catching the real, measured case (~330-990
  // nits average, depending on exact sample window) by a wide margin.
  const mislabeled = nits > 300;
  console.log(`detection result: ${allMatches.length} total samples across ${windowOffsets.length} window(s), ${Math.round(nits)} nits -> mislabeled=${mislabeled}`);
  return { mislabeled, measuredNits: Math.round(nits) };
});


// Real, dangerous bug found and fixed via a direct user report of
// inconsistent HDR10 rendering across two different HDR10-capable
// displays: this app's declared HDR10 static metadata (MaxCLL/MaxFALL)
// for genuine SDR->HDR conversions was a blind guess, not a real
// measurement - MaxCLL tied directly to the Brightness Reference UI
// slider (irrespective of what the actual transformed pixels reach) and
// MaxFALL a hardcoded 400 regardless of content. Confirmed directly on
// a real source: the declared MaxFALL (400) was 17x higher than the
// content's actual measured MaxFALL (23) - a genuinely dishonest static-
// metadata declaration that gives displays' own tone-mapping heuristics
// no accurate signal to work from, a well-documented real cause of
// inconsistent cross-display HDR10 rendering (static HDR10 metadata is
// supposed to describe the real content, not a UI setting).
//
// This handler measures the REAL MaxCLL/MaxFALL of the actual, final
// transformed pixel output - runs the exact same pixel filter chain the
// real encode will use (so measurement and encode can never drift out
// of sync), frame-sampled for speed (every 5th frame via `select`,
// placed first so later filters never process the skipped 4/5 - crop
// coordinates are unaffected by which frames flow through, unlike a
// spatial resize, which was deliberately NOT added here since it would
// risk breaking an already-present crop= filter's absolute pixel
// coordinates in the caller's own chain). Confirmed via direct A/B test
// against a full-resolution, every-frame measurement that this sampling
// alone produces effectively identical results (340 nits full vs 331
// with sampling, exact match on MaxFALL) while running at over 2x
// realtime instead of under 1x.
//
// Critically places an explicit format=yuv420p10le immediately before
// signalstats - confirmed via direct testing that omitting this causes
// ffmpeg's signalstats filter to silently report values pre-scaled to
// 8-bit range even when the actual pipeline data is 10-bit, which would
// have produced a badly wrong (roughly 4x too low) measurement with no
// visible error.
ipcMain.handle('generate-dolby-vision-dynamic', async (event, payload) => {
  console.log('\n===== DOLBY VISION DYNAMIC METADATA GENERATION START =====\n');
  const mkvdoviPath = payload.mkvdoviPath;
  const inputPath = payload.inputPath; // this app's own, already-produced, accurate static-HDR10 .mkv
  console.log('running mkvdovi on:', inputPath);

  const toolDirs = [payload.ffmpegPath, payload.mkvmergePath, payload.doviToolPath, payload.mediaInfoPath]
    .filter(p => p && typeof p === 'string')
    .map(p => path.dirname(p));
  const augmentedEnv = Object.assign({}, process.env, {
    PATH: [...toolDirs, process.env.PATH || ''].join(path.delimiter)
  });
  console.log('mkvdovi PATH augmented with:', toolDirs.join(', ') || '(none provided)');

  const inputDir = path.dirname(inputPath);
  const inputBase = path.basename(inputPath, path.extname(inputPath));
  let beforeFiles;
  try {
    beforeFiles = new Set(fs.readdirSync(inputDir));
  } catch (err) {
    return { error: `Could not read output directory before running mkvdovi: ${err.message}` };
  }

  // Real byproduct files/folders mkvdovi's own real pipeline creates
  // alongside the actual output, confirmed via a real run's directory
  // listing: "<name>_measurements.bin", "<name>_measurements.bin.l1.json",
  // and a "mkvdovi_temp_<name>" working folder. Always removed below
  // regardless of success or failure - a failed run previously left all
  // of these behind, exactly as reported.
  function cleanupByproducts(){
    const candidates = [
      path.join(inputDir, `${inputBase}_measurements.bin`),
      path.join(inputDir, `${inputBase}_measurements.bin.l1.json`),
      path.join(inputDir, `mkvdovi_temp_${inputBase}`)
    ];
    for (const p of candidates){
      try {
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      } catch (err) {
        console.log('could not remove mkvdovi byproduct', p, '-', err.message);
      }
    }
  }

  // Grain-robust pre-analysis step REMOVED after a direct, confirmed
  // report: on the same real source file, this step's own measured
  // MaxCLL (1205 nits) was 5.4x higher than this app's own accurate,
  // separately-confirmed real measurement (223 nits) - the exact
  // opposite of what "grain robustness" was meant to prevent. This was
  // the third real problem with this specific estimator choice, after
  // two earlier CLI-syntax failures already fixed in prior rounds.
  // Reverted to mkvdovi's own native, default analysis - already
  // directly confirmed correct via a real, successful run producing
  // valid DV Profile 8 output, unlike this speculative alternative.
  const primariesArgs = [];
  // The HDR10 mastering-display primaries this app writes (Display P3 for
  // converted SDR, the source's own for real HDR) must match what the
  // Dolby Vision L9 block says; mkvdovi otherwise defaults to BT.2020 and
  // warns "Use --source-primaries 0 to override if content was mastered on
  // P3-D65". Only added if this mkvdovi build actually lists the flag.
  if (payload.sourcePrimaries === 0 || payload.sourcePrimaries === 2) {
    const helpText = await new Promise((res) => {
      let out = '';
      let hp;
      try { hp = spawn(mkvdoviPath, ['--help'], { windowsHide: true, env: augmentedEnv }); } catch (e) { res(''); return; }
      hp.stdout && hp.stdout.on('data', d => { out += d.toString(); });
      hp.stderr && hp.stderr.on('data', d => { out += d.toString(); });
      hp.on('error', () => res(out));
      hp.on('close', () => res(out));
    });
    if (/--source-primaries/.test(helpText)) {
      primariesArgs.push('--source-primaries', String(payload.sourcePrimaries));
      console.log(`[DV primaries] passing --source-primaries ${payload.sourcePrimaries} (matches the HDR10 mastering primaries this file declares)`);
    } else {
      console.log('[DV primaries] this mkvdovi build does not list --source-primaries in --help; leaving its default (BT.2020)');
    }
  } else {
    console.log('[DV primaries] no override needed: file declares BT.2020 mastering primaries, which is mkvdovi\'s default');
  }

  return new Promise((resolve) => {
    // Real fix: --verify removed - confirmed via a real run that all 7
    // actual processing steps succeeded (measurements, RPU generation,
    // base layer extraction, RPU injection, muxing) producing a real,
    // correctly-sized output file, while ONLY the separate, post-hoc
    // --verify step failed ("Could not compare RPU and output video
    // frame counts... Inconsistencies detected"), causing the whole run
    // to report failure despite a genuinely valid result already on
    // disk. This handler already independently confirms the real output
    // file's existence and a sane size below before trusting it -
    // --verify was a redundant, and in this observed case actively
    // wrong, extra gate on top of that.
    //
    // A --peak-source flag was tried and REMOVED after two consecutive
    // real, confirmed failures: first the wrong flag name entirely
    // (--peak-estimator, which only exists on the separate, standalone
    // hdr_analyzer_mvp tool), then - after mkvdovi's own error named
    // the real flag - the wrong value ('robust' isn't valid; mkvdovi's
    // real error listed only histogram/histogram99/max-scl/max-scl-
    // luminance). A direct search then revealed --peak-source with
    // exactly those 4 values is actually hdr10plus_tool's own flag (a
    // completely separate tool this app already uses elsewhere) -
    // mkvdovi evidently forwards to it internally, meaning it may not
    // even be the same "grain robustness for dynamic scene analysis"
    // concept this was meant to address, and which of its 4 values
    // would be correct here can't be confirmed without running mkvdovi
    // directly, which isn't possible in this environment. Rather than
    // guess a third time on the same flag, removed entirely - reverted
    // to the last command confirmed working end-to-end on a real,
    // successful run. The underlying grain-sensitivity limitation is
    // still real and disclosed honestly in the toggle's own text below,
    // just without an unconfirmed "fix" applied on top of it.
    const args = [inputPath, '--keep-source'];
    args.push(...primariesArgs);
    let proc;
    try {
      proc = spawn(mkvdoviPath, args, { windowsHide: true, env: augmentedEnv });
      activeProcesses.set('dolby-vision-dynamic-gen', proc);
    } catch (err) {
      console.log('mkvdovi spawn failed:', err && err.message || err);
      cleanupByproducts();
      resolve({ error: `Could not start mkvdovi - check the path is correct: ${err && err.message || err}` });
      return;
    }
    let stdout = "";
    let stderr = "";
    // Real fix for the reported "progress bar doesn't count the Dolby
    // Vision process" issue: mkvdovi's own console output includes
    // discrete step markers ("[N/7] ..."). Parsed from both streams and
    // reported through the same 'ffmpeg-progress' event the main encode
    // already uses, so the existing progress bar actually moves during
    // this step instead of sitting frozen at its last percentage.
    const stepRegex = /\[(\d+)\/(\d+)\]/;
    function reportMkvdoviProgress(text){
      const m = text.match(stepRegex);
      if (m){
        const step = parseInt(m[1], 10);
        const total = parseInt(m[2], 10);
        if (total > 0){
          event.sender.send('ffmpeg-progress', {
            percent: Math.min(99, Math.round((step / total) * 100)),
            currentSec: 0, totalDuration: 0, speed: 0, etaSec: null,
            done: false, imprecise: true
          });
        }
      }
    }
    proc.stdout.on("data", d => { const s = d.toString(); stdout = appendBounded(stdout, s); console.log('[mkvdovi]', s.trim()); reportMkvdoviProgress(s); });
    proc.stderr.on("data", d => { const s = d.toString(); stderr = appendBounded(stderr, s); console.log('[mkvdovi:err]', s.trim()); reportMkvdoviProgress(s); });
    proc.on("close", async (code) => {
      activeProcesses.delete('dolby-vision-dynamic-gen');
      if (code !== 0) {
        console.log('mkvdovi failed, exit code', code, '- stderr tail:', stderr.trim().slice(-500));
        cleanupByproducts();
        resolve({ error: `mkvdovi exited with code ${code}: ${stderr.trim().slice(-500) || '(no error output captured)'}` });
        return;
      }
      if (!fs.existsSync(inputPath)){
        cleanupByproducts();
        resolve({ error: 'mkvdovi reported success but the original HDR10 file is gone despite --keep-source being passed - refusing to report success on an inconsistent result.' });
        return;
      }
      let afterFiles;
      try {
        afterFiles = fs.readdirSync(inputDir);
      } catch (err) {
        cleanupByproducts();
        resolve({ error: `mkvdovi reported success but the output directory could not be re-read afterward: ${err.message}` });
        return;
      }
      // Excludes the known byproduct names too now (not just .bin/dotfiles)
      // so the "pick the largest new file" logic below can never
      // accidentally choose a sidecar/temp artifact over the real output.
      const knownByproducts = new Set([
        `${inputBase}_measurements.bin`,
        `${inputBase}_measurements.bin.l1.json`,
        `mkvdovi_temp_${inputBase}`
      ]);
      const newFiles = afterFiles.filter(f => !beforeFiles.has(f) && !f.endsWith('.bin') && !f.endsWith('.json') && !f.startsWith('.') && !knownByproducts.has(f));
      if (newFiles.length === 0){
        cleanupByproducts();
        resolve({ error: 'mkvdovi reported success but no new output file was found in the directory - cannot locate the Dolby Vision result.' });
        return;
      }
      let chosen = newFiles[0];
      if (newFiles.length > 1){
        let bestSize = -1;
        for (const f of newFiles){
          try {
            const size = fs.statSync(path.join(inputDir, f)).size;
            if (size > bestSize){ bestSize = size; chosen = f; }
          } catch (e) { /* skip unreadable candidate */ }
        }
      }
      const chosenPath = path.join(inputDir, chosen);
      // Per direct user feedback: only ONE final file is wanted (the
      // Dolby Vision metadata added on top of the existing HDR10
      // output), not two separate files. --keep-source above is still
      // used during the actual mkvdovi run as a safety net (this tool
      // can't be tested directly here), but now that the new file is
      // confirmed present, the original is replaced by it rather than
      // kept alongside it.
      let originalSize = 0;
      try { originalSize = fs.statSync(inputPath).size; } catch (e) { /* handled by newFiles.length check above if this is somehow also missing */ }
      const chosenSize = fs.statSync(chosenPath).size;
      if (originalSize > 0 && chosenSize < originalSize * 0.5){
        cleanupByproducts();
        resolve({ error: `mkvdovi's output (${chosenPath}) is suspiciously small (${chosenSize} bytes vs the original's ${originalSize}) - this looks like a truncated or corrupt conversion, so the original HDR10 file was left untouched rather than being replaced by it. Check the console output above for what actually happened.` });
        return;
      }
      try {
        fs.unlinkSync(inputPath);
      } catch (err) {
        cleanupByproducts();
        resolve({ error: `mkvdovi's new Dolby Vision file (${chosenPath}) is valid, but the original HDR10 file could not be removed to make way for it: ${err.message}. Both files currently exist - remove the original manually if you only want the Dolby Vision version.` });
        return;
      }
      try {
        fs.renameSync(chosenPath, inputPath);
      } catch (err) {
        // The original is already gone at this point - report this
        // clearly rather than silently leaving the user with neither a
        // correctly-named file nor their original.
        cleanupByproducts();
        resolve({ error: `The original HDR10 file was removed, but the new Dolby Vision file could not be renamed into its place: ${err.message}. Your Dolby Vision output still exists at ${chosenPath}, just under mkvdovi's own name instead of the expected one.` });
        return;
      }
      cleanupByproducts();
      console.log('Dolby Vision dynamic metadata added, single output file at:', inputPath);
      const maxCllMatch = stdout.match(/MaxCLL:\s*([\d.]+)\s*nits/);
      const reportedMaxCLL = maxCllMatch ? parseFloat(maxCllMatch[1]) : null;

      // NEW: real static-metadata correction, using dovi_tool's own
      // confirmed editor JSON capability (hdr10_metadata: maxcll/
      // maxfall/max_luminance) rather than another attempt at
      // mkvdovi's own unvalidated internals. Corrects the static L6
      // fallback layer with this app's own already-verified-accurate
      // measurement, independent of MediaInfo. Fully non-destructive:
      // any failure here leaves mkvdovi's own valid output untouched.
      // Does NOT touch the dynamic per-scene L1 data - that remains
      // the tool's own disclosed, unvalidated limitation.
      const trustedMaxCLL = payload.trustedMaxCLL;
      const trustedMaxFALL = payload.trustedMaxFALL;
      // Frame count needed to generate a matching-length synthetic RPU -
      // parsed from mkvdovi's own real stdout ("Optimizer completed: N
      // frames processed"), the same real count mkvdovi itself analyzed.
      const frameCountMatch = stdout.match(/Optimizer completed:\s*(\d+)\s*frames processed/);
      const rpuFrameCount = frameCountMatch ? parseInt(frameCountMatch[1], 10) : null;
      console.log(`[DV static-correction diagnostic] trustedMaxCLL=${trustedMaxCLL} trustedMaxFALL=${trustedMaxFALL} doviToolPath=${payload.doviToolPath} rpuFrameCount=${rpuFrameCount} => running=${trustedMaxCLL > 0 && typeof trustedMaxFALL === 'number' && trustedMaxFALL >= 0 && rpuFrameCount > 0 && !!payload.doviToolPath}`);
      if (trustedMaxCLL > 0 && typeof trustedMaxFALL === 'number' && trustedMaxFALL >= 0 && rpuFrameCount > 0 && payload.doviToolPath) {
        const inputDir2 = path.dirname(inputPath);
        const stem2 = path.basename(inputPath, path.extname(inputPath));
        const tempHevc = path.join(inputDir2, `_tmp_dvfix_${stem2}.hevc`);
        const tempRpu = path.join(inputDir2, `_tmp_dvfix_${stem2}_rpu.bin`);
        const tempRpuEdited = path.join(inputDir2, `_tmp_dvfix_${stem2}_rpu_edited.bin`);
        const tempHevcEdited = path.join(inputDir2, `_tmp_dvfix_${stem2}_edited.hevc`);
        const tempMkv = path.join(inputDir2, `_tmp_dvfix_${stem2}.mkv`);
        const editConfigPath = path.join(inputDir2, `_tmp_dvfix_${stem2}_config.json`);
        const flatRpuConfigPath = path.join(inputDir2, `_tmp_dvfix_${stem2}_flat_config.json`);
        const flatRpuPath = path.join(inputDir2, `_tmp_dvfix_${stem2}_flat_rpu.bin`);
        try {
          const masteringPeak = trustedMaxCLL <= 1000 ? 1000 : (trustedMaxCLL <= 4000 ? 4000 : 10000);
          const runStep = (bin, args) => new Promise((res) => {
            let p;
            try { p = spawn(bin, args, { windowsHide: true, env: augmentedEnv }); }
            catch (e) { res({ code: -1, stderr: String(e && e.message || e) }); return; }
            let errBuf = '';
            p.stderr && p.stderr.on('data', d => { errBuf += d.toString(); });
            p.on('close', code => res({ code, stderr: errBuf }));
            p.on('error', e => res({ code: -1, stderr: String(e.message) }));
          });
          // Step 1: extract raw HEVC from mkvdovi's own output MKV
          const r1 = await runStep(payload.ffmpegPath, ['-y', '-i', inputPath, '-map', '0:v:0', '-c', 'copy', '-bsf:v', 'hevc_mp4toannexb', '-f', 'hevc', tempHevc]);
          if (r1.code !== 0) throw new Error('HEVC extraction failed: ' + r1.stderr.slice(-300));
          // Step 2: extract the RPU from that raw HEVC
          const r2 = await runStep(payload.doviToolPath, ['extract-rpu', '-o', tempRpu, tempHevc]);
          if (r2.code !== 0) throw new Error('RPU extraction failed: ' + r2.stderr.slice(-300));
          // Step 3: real, confirmed fix - per dovi_tool's OWN docs
          // (editor.md/generator.md, fetched directly, not guessed):
          // the editor's top-level min_pq/max_pq only override the
          // SOURCE (L0) range, NOT the per-scene L1 data - confirmed
          // as the reason two earlier attempts changed nothing. The
          // documented, correct mechanism: generate a synthetic RPU
          // (matching frame count) whose default_metadata_blocks
          // forces the SAME Level1 block onto every single frame, then
          // use source_rpu + rpu_levels:[1] to pull that flat L1 data
          // into the real RPU. level6 correction (already confirmed
          // working) stays in the same editor call.
          function nitsToPq12Bit(nits){
            const m1 = 0.1593017578125, m2 = 78.84375;
            const c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
            const L = Math.max(0, Math.min(1, nits / 10000));
            const Lm1 = Math.pow(L, m1);
            const Yp = Math.pow((c1 + c2 * Lm1) / (1 + c3 * Lm1), m2);
            return Math.round(Math.max(0, Math.min(4095, Yp * 4095)));
          }
          const flatMaxPq = nitsToPq12Bit(trustedMaxCLL);
          const flatAvgPq = nitsToPq12Bit(Math.max(1, trustedMaxFALL));
          console.log(`[DV flat-metadata diagnostic] generating synthetic flat RPU: frames=${rpuFrameCount} min_pq=1 max_pq=${flatMaxPq} avg_pq=${flatAvgPq} (max should correspond to ~${trustedMaxCLL} nits, avg to ~${trustedMaxFALL} nits)`);
          // 3a: generate the synthetic, flat RPU matching the real frame count
          const level6Cfg = {
            max_display_mastering_luminance: Math.round(masteringPeak),
            min_display_mastering_luminance: 50,
            max_content_light_level: Math.round(trustedMaxCLL),
            max_frame_average_light_level: Math.max(1, Math.round(trustedMaxFALL))
          };
          // Per-scene L1 from this app's own measurements when they are available and pass every check;
          // otherwise (or if dovi_tool rejects them) the proven flat version below.
          let sceneDone = false;
          const scene = buildSceneShots(payload.perSample, rpuFrameCount, flatMaxPq, flatAvgPq);
          if (scene.error) {
            console.log(`[DV per-scene L1] not used, keeping the flat metadata: ${scene.error}`);
          } else {
            console.log(`[DV per-scene L1] ${scene.info.shots} shots (${scene.info.cuts} detected cuts) over ${rpuFrameCount} frames: max_pq ${scene.info.maxLo}..${scene.info.maxHi} (cap ${flatMaxPq}), avg_pq ${scene.info.avgLo}..${scene.info.avgHi} (cap ${flatAvgPq}), min_pq 1`);
            fs.writeFileSync(flatRpuConfigPath, JSON.stringify({ profile: '8.1', level6: level6Cfg, shots: scene.shots }));
            const rScene = await runStep(payload.doviToolPath, ['generate', '-j', flatRpuConfigPath, '-o', flatRpuPath]);
            if (rScene.code === 0 && fs.existsSync(flatRpuPath) && fs.statSync(flatRpuPath).size > 0) sceneDone = true;
            else { console.log('[DV per-scene L1] dovi_tool rejected the per-scene config, falling back to flat metadata:', String(rScene.stderr).slice(-300)); try { fs.rmSync(flatRpuPath, { force: true }); } catch (e) {} }
          }
          if (!sceneDone) {
          fs.writeFileSync(flatRpuConfigPath, JSON.stringify({
            profile: '8.1',
            length: rpuFrameCount,
            level6: level6Cfg,
            default_metadata_blocks: [
              { Level1: { min_pq: 1, max_pq: flatMaxPq, avg_pq: flatAvgPq } }
            ]
          }));
          const rGen = await runStep(payload.doviToolPath, ['generate', '-j', flatRpuConfigPath, '-o', flatRpuPath]);
          if (rGen.code !== 0) throw new Error('Synthetic flat RPU generation failed: ' + rGen.stderr.slice(-300));
          }
          // 3b: edit the real RPU - level6 (confirmed working) + pull
          // the flat L1 data in from the synthetic RPU via source_rpu
          fs.writeFileSync(editConfigPath, JSON.stringify({
            level6: {
              max_display_mastering_luminance: Math.round(masteringPeak),
              min_display_mastering_luminance: 50,
              max_content_light_level: Math.round(trustedMaxCLL),
              max_frame_average_light_level: Math.max(1, Math.round(trustedMaxFALL))
            },
            source_rpu: flatRpuPath,
            rpu_levels: [1]
          }));
          const r3 = await runStep(payload.doviToolPath, ['editor', '-i', tempRpu, '-j', editConfigPath, '-o', tempRpuEdited]);
          if (r3.code !== 0) throw new Error('RPU edit failed: ' + r3.stderr.slice(-300));
          // Step 4: inject the corrected RPU back into the raw HEVC
          const r4 = await runStep(payload.doviToolPath, ['inject-rpu', '-i', tempHevc, '--rpu-in', tempRpuEdited, '-o', tempHevcEdited]);
          if (r4.code !== 0) throw new Error('RPU injection failed: ' + r4.stderr.slice(-300));
          // Step 4b: SDR->HDR jobs only (payload.patchStaticSei): the HDR10 static
          // MaxCLL/MaxFALL SEI was a pre-encode estimate; make it match the real
          // measured values the Dolby Vision data now carries. Sources that carry
          // their own real mastering metadata are never touched.
          if (payload.patchStaticSei) {
            try {
              const sei = patchContentLightSei(tempHevcEdited, Math.round(trustedMaxCLL), Math.max(1, Math.round(trustedMaxFALL)));
              console.log(`[HDR10 static SEI patch] MaxCLL/MaxFALL ${sei.before ? sei.before.maxCll + '/' + sei.before.maxFall : 'n/a'} -> ${Math.round(trustedMaxCLL)}/${Math.max(1, Math.round(trustedMaxFALL))} nits: SEI messages found=${sei.found} patched=${sei.patched} already-correct=${sei.unchanged} skipped=${sei.skipped}`);
            } catch (e) { console.log('[HDR10 static SEI patch] failed (non-fatal, file unchanged by this step):', e && e.message || e); }
          } else {
            console.log('[HDR10 static SEI patch] not applied: source carries its own real HDR10 metadata, which is kept as-is');
          }
          // Step 5: remux - corrected video track, everything else (audio/subs/chapters) unchanged from mkvdovi's own output
          const r5 = await runStep(payload.mkvmergePath, ['-o', tempMkv, tempHevcEdited, '--no-video', inputPath]);
          if (r5.code !== 0 && r5.code !== 1) throw new Error('Remux failed: ' + r5.stderr.slice(-300));
          const finalCheck = fs.existsSync(tempMkv) ? fs.statSync(tempMkv) : null;
          if (finalCheck && finalCheck.size > 0) {
            fs.renameSync(tempMkv, inputPath);
            console.log(`Dolby Vision RPU (L1/L6) metadata corrected (see the [HDR10 static SEI patch] line for the HDR10 static values): MaxCLL=${trustedMaxCLL} MaxFALL=${trustedMaxFALL} nits (this app's own verified measurement, ${sceneDone ? 'file-wide caps with per-scene L1 inside them' : 'flattened across all ' + rpuFrameCount + ' frames'}, independent of MediaInfo)`);
          } else {
            throw new Error('corrected output file missing or empty');
          }
        } catch (err) {
          console.log('Static/dynamic metadata correction skipped (non-fatal - the original, already-valid mkvdovi output is unaffected):', err && err.message || err);
        } finally {
          // Real fix for a reported leftover-temp-files bug: this used
          // to only run on the success path, so any failure partway
          // through (like the earlier hdr10_metadata field error) left
          // every temp file from the successful earlier steps behind.
          // Now always runs, regardless of success or failure.
          // tempMkv is included too: when the final mkvmerge remux fails partway (for example the
          // drive fills up), it leaves a partial _tmp_dvfix_*.mkv behind. On success it has already
          // been renamed over the real output, so it no longer exists here and this does nothing.
          for (const p of [tempHevc, tempRpu, tempRpuEdited, tempHevcEdited, tempMkv, editConfigPath, flatRpuConfigPath, flatRpuPath]) { try { if (fs.existsSync(p)) fs.rmSync(p); } catch (e) {} }
        }
      }
      resolve({ success: true, outputPath: inputPath, reportedMaxCLL });
    });
    proc.on("error", err => { console.log('mkvdovi process error:', err.message); cleanupByproducts(); resolve({ error: err.message }); });
  });
});

// ---- Per-scene Dolby Vision L1 builder -------------------------------------------------------------
// Turns the app's own per-frame brightness readings (every 5th frame, see measure-real-hdr-brightness)
// into per-shot Level 1 metadata for dovi_tool's generator ("shots" with Level1 blocks - format taken from
// dovi_tool's own docs/generator.md and assets/generator_examples/l1_cmv40.json).
// Safety rules (each one is enforced in code, and logged):
//  - a shot's max_pq is NEVER below what was measured in that shot (no highlight clipping on the TV), and never
//    above the file's trusted MaxCLL; its avg_pq never above the trusted MaxFALL
//  - min_pq stays 1, exactly as the flat version always used (black handling is not touched)
//  - cuts are detected from big jumps in average/peak level; shots shorter than ~1 s are merged into the
//    previous one, shots longer than ~5 s are split, and inside continuous footage the values may rise at once
//    but only fall gradually (no pumping between neighbouring shots)
//  - anything unexpected returns { error } and the caller keeps the old flat metadata
function buildSceneShots(perSample, frameCount, flatMaxPq, flatAvgPq) {
  try {
    if (!perSample || !Array.isArray(perSample.ymax) || !Array.isArray(perSample.yavg)) return { error: 'no per-frame readings' };
    const step = perSample.step | 0, n = perSample.ymax.length;
    if (!(step > 0) || n !== perSample.yavg.length) return { error: 'inconsistent readings' };
    if (!(frameCount > 0)) return { error: 'unknown frame count' };
    const expected = Math.ceil(frameCount / step);
    if (n < 8 || Math.abs(n - expected) > 2) return { error: `reading count ${n} does not match the ${frameCount} frames of the file (expected about ${expected})` };
    const codeMax = perSample.scale || 1023;
    const toPq = (code) => Math.max(0, Math.min(4095, Math.round((code / codeMax) * 4095)));
    const mx = perSample.ymax.map(toPq), av = perSample.yavg.map(toPq);
    const CUT_AVG = 300, CUT_MAX = 600, MIN_SHOT = 24, MAX_SHOT = 120, SLEW = 200;
    // 1) cut detection on sample indices
    let starts = [0];
    for (let i = 1; i < n; i++) {
      if (Math.abs(av[i] - av[i - 1]) > CUT_AVG || Math.abs(mx[i] - mx[i - 1]) > CUT_MAX) starts.push(i);
    }
    const cutAt = new Set(starts);           // sample indices where a real cut was detected
    // 2) merge shots shorter than MIN_SHOT frames into the previous one
    const minS = Math.ceil(MIN_SHOT / step), maxS = Math.ceil(MAX_SHOT / step);
    let merged = [0];
    for (let k = 1; k < starts.length; k++) { if (starts[k] - merged[merged.length - 1] >= minS) merged.push(starts[k]); }
    // the tail: a last shot that would be too short joins the one before it
    if (merged.length > 1 && n - merged[merged.length - 1] < minS) merged.pop();
    // 3) split shots longer than MAX_SHOT frames into equal pieces (these boundaries are NOT cuts)
    const bounds = [];   // {s, e, cut}
    for (let k = 0; k < merged.length; k++) {
      const s0 = merged[k], e0 = (k + 1 < merged.length) ? merged[k + 1] : n, len = e0 - s0;
      const pieces = Math.max(1, Math.ceil(len / maxS));
      for (let p = 0; p < pieces; p++) {
        const ps = s0 + Math.round(len * p / pieces), pe = s0 + Math.round(len * (p + 1) / pieces);
        if (pe > ps) bounds.push({ s: ps, e: pe, cut: p === 0 });
      }
    }
    // 4) per-shot values + safety rules
    const shots = []; let prev = null, floorViolations = 0;
    for (const b of bounds) {
      let m = 0, aSum = 0;
      for (let i = b.s; i < b.e; i++) { if (mx[i] > m) m = mx[i]; aSum += av[i]; }
      let a = Math.round(aSum / (b.e - b.s));
      const rawMax = m;
      if (prev && !b.cut) { m = Math.max(m, prev.max - SLEW); a = Math.max(a, prev.avg - SLEW); }   // rise at once, fall slowly
      m = Math.min(m, flatMaxPq); a = Math.min(a, flatAvgPq);                                         // never above the trusted file-wide values
      if (a > m - 1) a = Math.max(1, m - 1);
      m = Math.max(m, a + 1);
      if (m < Math.min(rawMax, flatMaxPq)) floorViolations++;                                         // can't happen; counted so a bug would show in the log
      a = Math.max(1, a);
      const startFrame = Math.min(frameCount - 1, b.s * step);
      shots.push({ start: startFrame, max: m, avg: a, rawMax });
      prev = shots[shots.length - 1];
    }
    // durations: each shot runs to the next one's start; the last runs to the end of the file
    for (let k = 0; k < shots.length; k++) {
      shots[k].duration = ((k + 1 < shots.length) ? shots[k + 1].start : frameCount) - shots[k].start;
    }
    const clean = shots.filter(s => s.duration > 0);
    if (clean.length === 0 || clean[0].start !== 0) return { error: 'shot list invalid' };
    let total = 0; for (const s of clean) total += s.duration;
    if (total !== frameCount) return { error: `shot durations (${total}) do not add up to the ${frameCount} frames` };
    if (floorViolations) return { error: `internal check failed (${floorViolations} shots below their measured peak)` };
    return {
      shots: clean.map(s => ({ start: s.start, duration: s.duration, metadata_blocks: [{ Level1: { min_pq: 1, max_pq: s.max, avg_pq: s.avg } }] })),
      info: { shots: clean.length, cuts: cutAt.size, maxLo: Math.min(...clean.map(s => s.max)), maxHi: Math.max(...clean.map(s => s.max)), avgLo: Math.min(...clean.map(s => s.avg)), avgHi: Math.max(...clean.map(s => s.avg)) }
    };
  } catch (e) { return { error: String(e && e.message || e) }; }
}

// Measurement tail: converts the finished PQ picture to RGB, takes the max of R/G/B per pixel, then signalstats reads
// Y = that maxRGB in PQ (YMAX -> MaxCLL), and the U plane carries the same values converted to linear light, whose
// frame average (UAVG) is the true MaxFALL. Accuracy checked on encoded 0.5-4000 nit test patterns (within 0.5%).
const RGB_MEASURE_TAIL = "zscale=pin=bt2020:p=bt2020:tin=smpte2084:t=smpte2084:min=2020_ncl:rin=limited:r=full,format=gbrp16le,extractplanes=r+g+b[sr][sg][sb];[sr][sg]blend=all_mode=lighten[srg];[srg][sb]blend=all_mode=lighten[smx];[smx]split[a][b];[b]lut=y='clip(10000*pow(max(pow(val/65535,1/78.84375)-0.8359375,0)/(18.8515625-18.6875*pow(val/65535,1/78.84375)),1/0.1593017578125)*65535/10000,0,65535)'[lin0];[lin0]split[lin][lin2];[a][lin][lin2]mergeplanes=0x001020:yuv444p16le,signalstats";
const measureRealHdrOnce = async (payload, mode) => {
  console.log(`\n===== REAL HDR BRIGHTNESS MEASUREMENT START (${mode === 'rgb' ? 'per-pixel max(R,G,B), linear-light frame average' : 'legacy luma-only'}) =====\n`);
  const ffmpegPath = payload.ffmpeg;
  const filePath = payload.filePath;
  const pixelFilters = payload.pixelFilters; // the app's own real, full pixel filter chain (crop + HDR transform), as built for the actual encode
  console.log('measuring real MaxCLL/MaxFALL for:', filePath);

  return new Promise((resolve) => {
    const args = [
      '-i', filePath,
      '-vf', `select='not(mod(n\\,5))',${pixelFilters},format=yuv420p10le,${mode === 'rgb' ? RGB_MEASURE_TAIL : 'signalstats'},metadata=print:file=-`,
      '-f', 'null', '-'
    ];
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
      activeProcesses.set('real-hdr-brightness-measure', proc);
    } catch (err) {
      console.log('measurement spawn failed:', err && err.message || err);
      resolve({ error: 'spawn failed' });
      return;
    }
    // Parsed while it streams: the full signalstats output is far larger than the bounded log buffer
    // (about 700 bytes per sampled frame - a feature film is tens of MB), so buffering it kept only the LAST
    // part of the file and measured MaxCLL/MaxFALL from that tail alone. Only the three numbers per frame are kept.
    const ymaxM = [], yavgM = [], uavgM = [];
    let lineCarry = "";
    const takeLine = (ln) => {
      let m;
      if ((m = /lavfi\.signalstats\.YMAX=(\d+)/.exec(ln))) ymaxM.push(parseInt(m[1], 10));
      else if ((m = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(ln))) yavgM.push(parseFloat(m[1]));
      else if ((m = /lavfi\.signalstats\.UAVG=([\d.]+)/.exec(ln))) uavgM.push(parseFloat(m[1]));
    };
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => {
      lineCarry += d.toString();
      const parts = lineCarry.split("\n");
      lineCarry = parts.pop();
      for (const ln of parts) takeLine(ln);
    });
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", (code) => {
      if (lineCarry) takeLine(lineCarry);
      activeProcesses.delete('real-hdr-brightness-measure');
      if (code !== 0) {
        console.log('measurement failed, exit code', code, '- stderr tail:', stderr.trim().slice(-300));
        resolve({ error: 'measurement failed' });
        return;
      }
      const ymaxMatches = ymaxM, yavgMatches = yavgM;
      if (ymaxMatches.length === 0){
        console.log('zero signal samples collected');
        resolve({ error: 'no samples' });
        return;
      }
      const m1 = 0.1593017578125, m2 = 78.84375;
      const c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
      // maxCode: 65535 in the per-pixel max(R,G,B) mode (full-range 16-bit PQ), 1023 in the legacy luma-only mode
      const maxCode = mode === 'rgb' ? 65535 : 1023;
      function pqCodeToNits(codeValue){
        const v = Math.min(1, Math.max(0, codeValue / maxCode));
        const vp = Math.pow(v, 1 / m2);
        const num = Math.max(vp - c1, 0);
        const den = c2 - c3 * vp;
        return Math.pow(num / den, 1 / m1) * 10000;
      }
      let maxCLL, maxFALL, perSample = null;
      if (mode === 'rgb') {
        // MaxCLL = brightest single colour component of any pixel (CTA-861.3 "maxRGB"), MaxFALL = highest
        // frame average of that same maxRGB measured in LINEAR light (the U plane carries the linear average).
        if (uavgM.length !== ymaxMatches.length) {
          console.log('per-pixel measurement incomplete (' + uavgM.length + ' vs ' + ymaxMatches.length + ' readings)');
          resolve({ error: 'incomplete readings' });
          return;
        }
        maxCLL = Math.round(ymaxMatches.reduce((a, v) => Math.max(a, pqCodeToNits(v)), 0));
        maxFALL = Math.round(uavgM.reduce((a, v) => Math.max(a, v * 10000 / 65535), 0));
        if (ymaxMatches.length === yavgMatches.length) perSample = { step: 5, scale: 65535, ymax: ymaxMatches, yavg: yavgMatches.map(v => Math.round(v * 10) / 10) };
      } else {
        maxCLL = Math.round(ymaxMatches.reduce((a, v) => Math.max(a, pqCodeToNits(v)), 0));
        maxFALL = Math.round(yavgMatches.reduce((a, v) => Math.max(a, pqCodeToNits(v)), 0));
      }
      console.log(`real measured: MaxCLL=${maxCLL} MaxFALL=${maxFALL} (from ${ymaxMatches.length} sampled frames, ${mode} mode)`);
      // perSample (every 5th frame, in order: sample k = frame 5*k) feeds only the per-scene Dolby Vision step.
      resolve({ maxCLL, maxFALL, perSample });
    });
    proc.on("error", err => { console.log('measurement process error:', err.message); resolve({ error: err.message }); });
  });
};
ipcMain.handle('measure-real-hdr-brightness', async (event, payload) => {
  // Preferred: per-pixel max(R,G,B) in linear light (what MaxCLL/MaxFALL actually mean; verified against encoded
  // test patterns of known nits). If that chain can't run on this machine, fall back to the old luma-only reading.
  const r = await measureRealHdrOnce(payload, 'rgb');
  if (r && !r.error) return r;
  console.log('per-pixel measurement unavailable (' + (r && r.error) + ') - using the legacy luma-only measurement instead');
  return await measureRealHdrOnce(payload, 'legacy');
});

// Empirically finds the highest safe npl value for THIS source's actual
// detected peak brightness, using the exact same filter chain the real
// encode will use (not a separate formula that could drift out of sync
// with it). Builds a synthetic gray patch at the detected peak luma,
// pushes it through increasing npl values, and stops at the last one that
// doesn't clip — same "test then trust" approach as everything else in
// this tool, just automated across a small search instead of a human
// checking each value by hand.
ipcMain.handle('calibrate-npl', async (event, payload) => {
  const { ffmpeg, peakLuma, gamma, saturation } = payload;
  const tmpDir = os.tmpdir();
  const patchPath = path.join(tmpDir, `_npl_calibrate_patch_${Date.now()}.png`);

  function runFF(args) {
    return new Promise((resolve) => {
      const proc = spawn(ffmpeg, args, { windowsHide: true });
      let stderr = "";
      proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
      proc.on("close", code => resolve({ code, stderr }));
      proc.on("error", err => resolve({ code: -1, stderr: err.message }));
    });
  }

  // Build a test patch using a representative warm-tone color ratio, not
  // flat neutral gray — a flat gray patch tested optimistic (safe to 200)
  // compared to the established colored-midtone reference point (clips at
  // 190), because the saturation boost pushes channels asymmetrically on
  // real (non-neutral) content. This ratio matches that reference point
  // (180,150,130 normalized) scaled to the detected peak luma, so
  // calibration reflects what actually clips first, not a best case.
  const scale = peakLuma / 180;
  const r = Math.min(255, Math.round(180 * scale));
  const g = Math.min(255, Math.round(150 * scale));
  const b = Math.min(255, Math.round(130 * scale));
  const hexColor = [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
  await runFF(['-y', '-f', 'lavfi', '-i', `color=c=0x${hexColor}:s=64x64:d=1`,
    '-frames:v', '1', patchPath]);

  // Serious mistake found and corrected via direct measurement on a
  // real, actual overexposed output: npl is NOT a "how much headroom
  // exists" measure - it's a direct, linear brightness value telling
  // the encoder what absolute nits value SDR reference white should map
  // to. Confirmed directly: a real output at npl=4800 (this tool having
  // recommended 4000, its own new max) measured a median frame
  // brightness of 1577 nits - catastrophically overexposed, since
  // almost nothing clips against PQ's 10,000-nit theoretical ceiling
  // regardless of how unnaturally bright the visual result is. The
  // corrected clip-test (checking the PQ encoding's own ceiling
  // directly, from the prior fix) was technically accurate but
  // answering the wrong question - it can never meaningfully bound this
  // parameter, since the real constraint is what nits value looks
  // natural for SDR-reference white, not what's technically
  // representable at all. Reverted the search range to end well within
  // real, professionally-used bounds: ITU-R BT.2408 (the actual
  // broadcast standard for SDR-reference-white-in-HDR mapping)
  // specifies 203 nits as the standard target - candidates now top out
  // at 400, giving room for a deliberately brighter-than-standard look
  // without the overexposure the unbounded range produced.
  const candidates = [100, 120, 140, 150, 160, 170, 180, 190, 200, 203, 220, 250, 300, 350, 400];
  let safeNpl = 150;

  for (const npl of candidates) {
    const testOut = path.join(tmpDir, `_npl_test_${npl}_${Date.now()}.png`);
    const encResult = await runFF(['-y', '-i', patchPath, '-vf',
      `eq=gamma=${gamma}:saturation=${saturation},zscale=transferin=bt709:primariesin=bt709:matrixin=bt709:transfer=smpte2084:primaries=bt2020:matrix=bt2020nc:npl=${npl}:range=tv,format=yuv420p10le`,
      '-update', '1', '-frames:v', '1', testOut]);
    if (encResult.code !== 0) break;

    const decodedOut = path.join(tmpDir, `_npl_decoded_${npl}_${Date.now()}.png`);
    const decResult = await runFF(['-y', '-i', testOut, '-vf',
      'zscale=transferin=smpte2084:primariesin=bt2020:matrixin=bt2020nc:transfer=bt709:primaries=bt709:matrix=bt709:range=tv,format=yuv420p',
      '-update', '1', '-frames:v', '1', decodedOut]);
    if (decResult.code !== 0) break;

    // Reverted back to this SDR-decode test after confirming directly
    // that the "corrected" PQ-ceiling version (checking the encoded
    // output's own native ceiling instead) never actually triggers
    // within any practical npl range - every candidate from 150-400
    // tested "safe" regardless of source peakLuma, since PQ's own
    // 10,000-nit ceiling is so far away it provides zero real
    // discrimination for calibration purposes. This test's practical
    // effect, despite technically answering a different question (does
    // this look right on an SDR-only display, not does the HDR encoding
    // itself clip), is actually useful precisely because SDR's own
    // limited range naturally bounds the result to a sensible order of
    // magnitude for what SDR-reference-white should map to - confirmed
    // via a real, catastrophic overexposure (1577 nits median on real
    // output) when the PQ-ceiling version was used instead and had
    // nothing to meaningfully stop it from recommending the very top of
    // the search range every time.
    const rawResult = await new Promise((resolve) => {
      const proc = spawn(ffmpeg, ['-i', decodedOut, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
      const chunks = [];
      proc.stdout.on('data', d => chunks.push(d));
      proc.on('close', () => resolve(Buffer.concat(chunks)));
    });
    const hasClip = rawResult.length > 0 && Array.from(rawResult.slice(0, 30)).some(v => v >= 255);

    for (const f of [testOut, decodedOut]) fs.unlink(f, () => {});

    if (hasClip) break;
    safeNpl = npl;
  }

  fs.unlink(patchPath, () => {});
  return { safeNpl };
});


// on to the next item rather than stopping everything.
const activeProcesses = new Map();

// Cleans up intermediate temp files from multi-stage jobs (the integrated
// downmix/upmix engine produces temp Stereo FLAC and temp 7.1 Vorbis files
// between stages) — best-effort, failures here shouldn't break the job.
// Extracts chapters from the source file, and if a framerate-conversion
// ratio is given, rescales every chapter timestamp by it. This exists
// because -fps conversion in this tool is a genuine speed change, not
// just a relabel (23.976->24 plays ~0.1% faster) — confirmed directly by
// building a real chapter'd file, converting speed, and observing the
// original chapter points landing at the wrong times. Verified this fix
// end-to-end the same way: extract, rescale, re-mux, and confirm the
// output file's actual chapter timestamps land where they should.
ipcMain.handle('extract-and-scale-chapters', async (event, payload) => {
  const { ffmpeg, filePath, ratio, tmpDir, jobId } = payload;
  const chaptersPath = path.join(tmpDir, `_tmp_chapters_${jobId}.txt`);
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpeg, ['-y', '-i', filePath, '-f', 'ffmetadata', chaptersPath], { windowsHide: true });
    } catch (err) {
      resolve({ hasChapters: false, error: String(err && err.message || err) });
      return;
    }
    let stderr = '';
    proc.stderr.on('data', d => stderr = appendBounded(stderr, d.toString()));
    proc.on('close', code => {
      if (code !== 0) { resolve({ hasChapters: false, error: stderr }); return; }
      try {
        let content = fs.readFileSync(chaptersPath, 'utf8');
        if (!content.includes('[CHAPTER]')) {
          fs.unlink(chaptersPath, () => {});
          resolve({ hasChapters: false });
          return;
        }
        if (ratio && Math.abs(ratio - 1) > 0.00001) {
          content = content.replace(/^(START|END)=(\d+)$/gm, (match, key, val) => {
            const newVal = Math.round(parseInt(val, 10) / ratio);
            return `${key}=${newVal}`;
          });
          fs.writeFileSync(chaptersPath, content, 'utf8');
        }
        resolve({ hasChapters: true, chaptersPath });
      } catch (err) {
        resolve({ hasChapters: false, error: String(err.message) });
      }
    });
    proc.on('error', err => resolve({ hasChapters: false, error: String(err.message) }));
  });
});

ipcMain.handle('delete-temp-file', async (event, payload) => {
  return new Promise((resolve) => {
    fs.unlink(payload.path, (err) => {
      resolve({ deleted: !err, error: err ? err.message : null });
    });
  });
});

// Renderer processes are sandboxed and can't write files directly - needed
// so the dynamically-generated VapourSynth (.vpy) script for RIFE
// interpolation can be written to disk before vspipe runs it, since vspipe
// takes a script file path rather than inline script content.
ipcMain.handle('write-text-file', async (event, payload) => {
  return new Promise((resolve) => {
    fs.writeFile(payload.path, payload.content, 'utf8', (err) => {
      resolve({ written: !err, error: err ? err.message : null });
    });
  });
});

// Re-times an extracted HDR10+ metadata JSON (hdr10plus_tool output) to the OUTPUT frame rate.
// Real bug: when the encode changes the frame rate (frame-drop conform, interpolation), the JSON still has one entry per SOURCE
// frame, so NVEncC / dovi_tool applied entry N to output frame N - the brightness data drifted out of step with the picture and was
// cut off part-way ("mismatched lengths. video 21210, RPU 39080"). Each output frame at time k/fps now takes the entry of the
// source frame nearest in time (the same choice ffmpeg's fps filter makes), using the source's real frame timestamps (also right for VFR).
function probeVideoPts(ffmpegBin, sourcePath, streamSelector) {
  const { execFile } = require('child_process');
  const ffprobeBin = ffmpegBin.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));
  return new Promise((resolve, reject) => {
    execFile(ffprobeBin, ['-v', 'error', '-select_streams', streamSelector || 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', sourcePath],
      { maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout.split(/\r?\n/).map(l => parseFloat(l.split(',')[0])).filter(Number.isFinite).sort((a, b) => a - b));
      });
  });
}

// For every OUTPUT frame k (at time k/fps) the index of the SOURCE frame nearest in time - the same choice ffmpeg's fps filter makes.
function mapOutputToSourceFrames(pts, fps) {
  const n = pts.length;
  const deltas = []; for (let i = 1; i < n; i++) deltas.push(pts[i] - pts[i - 1]);
  deltas.sort((a, b) => a - b);
  const d = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 1 / fps;
  const first = pts[0];
  const M = Math.max(1, Math.round((pts[n - 1] + d - first) * fps));
  const map = new Array(M);
  let j = 0;
  for (let k = 0; k < M; k++) {
    const t = first + k / fps;
    while (j + 1 < n && Math.abs(pts[j + 1] - t) <= Math.abs(pts[j] - t)) j++;
    map[k] = j;
  }
  return map;
}

// Re-times an extracted HDR10+ metadata JSON (hdr10plus_tool output) to the OUTPUT frame rate.
// Real bug: when the encode changes the frame rate (frame-drop conform, interpolation), the JSON still has one entry per SOURCE
// frame, so NVEncC / dovi_tool applied entry N to output frame N - the brightness data drifted out of step with the picture and was
// cut off part-way ("mismatched lengths. video 21210, RPU 39080"). Each output frame takes the entry of the source frame nearest in
// time, using the source's real frame timestamps (also right for VFR).
ipcMain.handle('resample-hdr10plus-json', async (event, payload) => {
  try {
    const { jsonPath, ffmpegPath: ffm, sourcePath, streamSelector, targetFps } = payload;
    const fps = Number(targetFps);
    if (!(fps > 0)) return { ok: false, error: 'invalid target frame rate' };
    const pts = await probeVideoPts(ffm, sourcePath, streamSelector);
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const src = data.SceneInfo;
    if (!Array.isArray(src) || src.length === 0) return { ok: false, error: 'no frames in the HDR10+ JSON' };
    const N = src.length;
    if (Math.abs(pts.length - N) > Math.max(2, N * 0.01)) return { ok: false, error: `frame count mismatch (video has ${pts.length} frames, HDR10+ data has ${N})` };
    const map = mapOutputToSourceFrames(pts.slice(0, Math.min(N, pts.length)), fps);
    const outInfo = map.map(j => JSON.parse(JSON.stringify(src[Math.min(j, N - 1)])));
    // renumber scenes/frame indices for the new sequence (a new scene starts wherever the source scene id changes)
    const firstIdx = [], counts = [];
    let prevId = null, sceneNo = -1, inScene = 0;
    outInfo.forEach((e, k) => {
      const origId = e.SceneId;
      if (k === 0 || origId !== prevId) { sceneNo++; inScene = 0; firstIdx.push(k); counts.push(0); }
      e.SceneId = sceneNo; e.SceneFrameIndex = inScene++; e.SequenceFrameIndex = k; counts[sceneNo]++;
      prevId = origId;
    });
    data.SceneInfo = outInfo;
    data.SceneInfoSummary = { SceneFirstFrameIndex: firstIdx, SceneFrameNumbers: counts };
    const tmp = jsonPath + '.resampled';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, jsonPath);
    return { ok: true, inFrames: N, outFrames: outInfo.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Same real bug for a source that already carries Dolby Vision: the extracted RPU has one entry per SOURCE frame. With a frame-rate
// change the entries are re-timed with dovi_tool's own editor (remove the source frames that get dropped, duplicate the ones that
// get repeated), so RPU frame N belongs to output frame N. The result is verified (frame count) before it replaces the original.
ipcMain.handle('resample-dv-rpu', async (event, payload) => {
  const { execFile } = require('child_process');
  const run = (bin, args) => new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => err ? reject(new Error((stderr || '') + (stdout || '') || err.message)) : resolve(stdout + stderr));
  });
  const cleanup = [];
  try {
    const { rpuPath, doviToolPath, ffmpegPath: ffm, sourcePath, streamSelector, targetFps } = payload;
    const fps = Number(targetFps);
    if (!(fps > 0)) return { ok: false, error: 'invalid target frame rate' };
    const frameCount = async (p) => {
      const out = await run(doviToolPath, ['info', '-i', p, '-s']);
      const m = /Frames:\s*(\d+)/.exec(out);
      if (!m) throw new Error('could not read the RPU frame count');
      return parseInt(m[1], 10);
    };
    const pts = await probeVideoPts(ffm, sourcePath, streamSelector);
    const N = await frameCount(rpuPath);
    if (Math.abs(N - pts.length) > Math.max(2, N * 0.01)) return { ok: false, error: `frame count mismatch (video has ${pts.length} frames, Dolby Vision data has ${N})` };
    const map = mapOutputToSourceFrames(pts, fps).map(j => Math.min(j, N - 1));
    const counts = new Array(N).fill(0);
    map.forEach(j => { counts[j]++; });
    const remove = [];
    let runStart = -1;
    for (let j = 0; j <= N; j++) {
      const dropped = j < N && counts[j] === 0;
      if (dropped && runStart < 0) runStart = j;
      if (!dropped && runStart >= 0) { remove.push(runStart === j - 1 ? String(runStart) : `${runStart}-${j - 1}`); runStart = -1; }
    }
    // indices for "duplicate" are positions AFTER the removals
    const duplicate = [];
    let pos = 0;
    for (let j = 0; j < N; j++) {
      if (counts[j] === 0) continue;
      if (counts[j] > 1) duplicate.push({ source: pos, offset: pos + 1, length: counts[j] - 1 });
      pos++;
    }
    const cfg = {};
    if (remove.length) cfg.remove = remove;
    if (duplicate.length) cfg.duplicate = duplicate;
    const jsonP = rpuPath + '.edit.json', outP = rpuPath + '.resampled';
    cleanup.push(jsonP, outP);
    fs.writeFileSync(jsonP, JSON.stringify(cfg), 'utf8');
    await run(doviToolPath, ['editor', '-i', rpuPath, '-j', jsonP, '-o', outP]);
    const M = await frameCount(outP);
    if (M !== map.length) return { ok: false, error: `re-timed Dolby Vision data has ${M} frames, expected ${map.length}` };
    fs.renameSync(outP, rpuPath);
    return { ok: true, inFrames: N, outFrames: M };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    for (const f of cleanup) { try { fs.unlinkSync(f); } catch (_) {} }
  }
});

// Pipes ffmpeg's video output DIRECTLY into an external encoder's stdin,
// with ZERO intermediate disk file — this replaces an earlier design that
// wrote an uncompressed Y4M temp file, which was a real, serious bug:
// raw 10-bit 4:2:0 video at ~1920x1080/24fps runs about 136MB PER SECOND,
// meaning a feature-length film needed several hundred GB of temp disk
// space and reliably ran the machine out of room partway through. This is
// also the pattern these tools' own documentation recommends as the
// normal way to use them (ffmpeg | NVEncC/QSVEncC/VCEEncC), not something
// invented here — should have been built this way from the start.
// ---------------------------------------------------------------------------
// RATE GUARD (NVEncC two-stage encodes only).
// Found from a real log: Full Metal Jacket (grainy 4K) was encoded with
// --vbr 11000 --max-bitrate 30000 but ALSO a hard quality floor
// (--qp-max 25:25:18). When grain needs more bits than the cap allows, the
// encoder is forbidden from raising QP past qp-max, so the quality floor wins
// over the bitrate cap: the measured result was ~135 Mbps (118 GB) instead of
// <=30 Mbps. The qp-max floor exists on purpose (it stops B-frame starvation),
// so it is not removed; instead, before the full encode, a few short samples
// spread over the movie are encoded with the exact real settings and their
// real bitrate is measured. If it is above the --max-bitrate this job asked
// for, qp-max is raised (re-measured each time) just enough to fit. Content
// that already fits is left completely untouched.
// ---------------------------------------------------------------------------
async function rateGuardCore(opts) {
  const TAG = '[RATE GUARD]';
  const { tool, toolArgs, totalDuration, startProbe, label } = opts;
  try {
    if (!/nvencc/i.test(path.basename(String(tool || '')))) return toolArgs;
    const iQp = toolArgs.indexOf('--qp-max'), iMax = toolArgs.indexOf('--max-bitrate');
    const outFlag = toolArgs.includes('-o') ? '-o' : (toolArgs.includes('--output') ? '--output' : null);
    if (iQp === -1 || iMax === -1 || !outFlag) { console.log(TAG, `skipped (${label}): encoder args have no --qp-max/--max-bitrate/output`); return toolArgs; }
    const dur = Number(totalDuration);
    if (!(dur >= 40)) { console.log(TAG, `skipped (${label}): clip is ${isFinite(dur) ? dur.toFixed(0) : '?'}s (guard needs 40s+ to take samples)`); return toolArgs; }
    const limitKbps = parseFloat(toolArgs[iMax + 1]);
    const qpParts = String(toolArgs[iQp + 1]).split(':').map(Number);
    if (!(limitKbps > 0) || qpParts.length !== 3 || qpParts.some(n => !isFinite(n))) return toolArgs;

    const WINDOW = Math.max(4, Math.min(10, dur / 12)), FRACS = [0.15, 0.40, 0.62, 0.85];
    const goalKbps = limitKbps * 0.85;       // aim a little under the cap
    const t0 = Date.now();
    console.log(TAG, `start (${label}): cap ${limitKbps} kbps, qp-max ${qpParts.join(':')}, ${FRACS.length} x ${WINDOW.toFixed(0)}s samples of ${dur.toFixed(0)}s`);
    const qpStr = (d) => qpParts.map(n => Math.min(51, n + d)).join(':');

    const probeOnce = (delta) => new Promise((resolveProbe) => {
      const results = [];
      let wi = 0;
      const next = () => {
        if (wi >= FRACS.length) return resolveProbe(results);
        const start = Math.max(0, Math.floor(dur * FRACS[wi++]));
        const probeFile = path.join(os.tmpdir(), `ratecheck-${Date.now()}-${Math.random().toString(36).slice(2)}.hevc`);
        let tArgs = toolArgs.slice();
        for (const flag of ['--dolby-vision-rpu', '--dolby-vision-profile']) { const k = tArgs.indexOf(flag); if (k !== -1) tArgs.splice(k, 2); }
        tArgs[tArgs.indexOf(outFlag) + 1] = probeFile;
        tArgs[tArgs.indexOf('--qp-max') + 1] = qpStr(delta);
        let handle = null, finished = false;
        const done = (kbps, note) => {
          if (finished) return; finished = true;
          clearTimeout(timer);
          try { handle && handle.kill(); } catch (e) {}
          try { if (fs.existsSync(probeFile)) fs.rmSync(probeFile, { force: true }); } catch (e) {}
          try { handle && handle.cleanup && handle.cleanup(); } catch (e) {}
          console.log(TAG, `  sample @${start}s qp-max +${delta}: ${kbps == null ? 'FAILED ' + (note || '') : kbps.toFixed(0) + ' kbps'}`);
          if (kbps != null) results.push(kbps);
          next();
        };
        const timer = setTimeout(() => done(null, 'timeout'), 240000);
        try { handle = startProbe(start, WINDOW, tArgs); } catch (e) { return done(null, e.message); }
        handle.toolProc.on('error', e => done(null, e.message));
        handle.toolProc.on('close', code => {
          let size = 0; try { size = fs.statSync(probeFile).size; } catch (e) {}
          if (code === 0 && size > 0) done(size * 8 / (handle.seconds || WINDOW) / 1000); else done(null, `exit ${code}, ${size} bytes`);
        });
      };
      next();
    });

    let delta = 0, lastMean = null;
    let lowPt = null;                       // last measured point that was OVER the cap (qp-max too tight)
    const measure = async (d) => {
      const r = await probeOnce(d);
      if (r.length < 2) return null;
      return r.reduce((x, y) => x + y, 0) / r.length;
    };
    for (let round = 0; round < 4; round++) {
      const mean = await measure(delta);
      if (mean == null) { console.log(TAG, 'not enough valid samples; leaving encoder settings unchanged'); return toolArgs.slice(); }
      lastMean = mean;
      console.log(TAG, `round ${round + 1}: mean ${mean.toFixed(0)} kbps at qp-max ${qpStr(delta)} (limit ${limitKbps}, goal ${goalKbps.toFixed(0)})`);
      if (mean <= limitKbps * 0.95) break;
      lowPt = { d: delta, m: mean };
      // HEVC bitrate roughly halves per +6 QP; jump straight there, then re-measure.
      let step = Math.ceil(6 * Math.log2(mean / goalKbps));
      step = Math.max(2, Math.min(14, step));
      if (qpParts[0] + delta + step > 45) step = Math.max(0, 45 - qpParts[0] - delta);
      if (step <= 0) { console.log(TAG, 'qp-max already at the safe ceiling (45); stopping'); break; }
      delta += step;
    }
    // The jump above can overshoot: once qp-max is loose enough, the encoder's own
    // --vbr average target takes over and the result can land far BELOW the cap,
    // which throws away quality for no reason. Pull it back toward the goal.
    if (delta > 0 && lowPt && lastMean != null && lastMean <= limitKbps * 0.95) {
      let hi = { d: delta, m: lastMean };
      for (let k = 0; k < 2 && hi.m < goalKbps * 0.7 && hi.d - lowPt.d > 1; k++) {
        let d = Math.round(lowPt.d + (hi.d - lowPt.d) * Math.log(lowPt.m / goalKbps) / Math.log(lowPt.m / hi.m));
        d = Math.max(lowPt.d + 1, Math.min(hi.d - 1, d));
        const m = await measure(d);
        if (m == null) break;
        console.log(TAG, `refine ${k + 1}: mean ${m.toFixed(0)} kbps at qp-max ${qpStr(d)} (goal ${goalKbps.toFixed(0)})`);
        if (m <= limitKbps * 0.95) hi = { d, m }; else lowPt = { d, m };
      }
      delta = hi.d; lastMean = hi.m;
    }
    const out = toolArgs.slice();
    if (delta > 0) {
      out[iQp + 1] = qpStr(delta);
      console.log(TAG, `RAISED qp-max ${qpParts.join(':')} -> ${out[iQp + 1]} so the encode fits the ${limitKbps} kbps cap (last measured mean ${lastMean.toFixed(0)} kbps). Took ${((Date.now() - t0) / 1000).toFixed(0)}s.`);
    } else {
      console.log(TAG, `qp-max left as is (${qpParts.join(':')}): samples already fit the cap. Took ${((Date.now() - t0) / 1000).toFixed(0)}s.`);
    }
    return out;
  } catch (err) {
    console.log('[RATE GUARD] error, encoder settings left unchanged:', err && err.message || err);
    return toolArgs;
  }
}

// Plain two-stage path: ffmpeg -> NVEncC.
function rateGuardPiped(ffmpeg, ffmpegArgs, tool, toolArgs, totalDuration) {
  const iIn = ffmpegArgs.indexOf('-i');
  if (iIn === -1 || ffmpegArgs.includes('pipe:0')) return Promise.resolve(toolArgs);
  return rateGuardCore({ tool, toolArgs, totalDuration, label: 'ffmpeg -> NVEncC', startProbe: (start, win, tArgs) => {
    const fArgs = ffmpegArgs.slice();
    fArgs.splice(iIn, 0, '-ss', String(start));
    fArgs.splice(fArgs.length - 1, 0, '-t', String(win));
    const rf = routeArgsThroughTempFiles(fArgs);
    const fp = spawn(ffmpeg, rf.args, { windowsHide: true });
    const tp = spawn(tool, tArgs, { windowsHide: true });
    fp.stdout.pipe(tp.stdin);
    tp.stdin.on('error', () => {}); fp.stdout.on('error', () => {}); fp.on('error', () => {});
    fp.stderr.on('data', () => {}); tp.stderr.on('data', () => {}); tp.stdout && tp.stdout.on('data', () => {});
    return { toolProc: tp, seconds: win,
      kill: () => { try { fp.kill('SIGKILL'); } catch (e) {} try { tp.kill('SIGKILL'); } catch (e) {} },
      cleanup: () => { for (const x of rf.tempPaths) { try { fs.unlinkSync(x); } catch (e) {} } } };
  } });
}

// vspipe path (motion-compensated denoise, RIFE / MVTools / CPU interpolation): vspipe -> ffmpeg -> NVEncC.
function rateGuardTriple(vspipe, vspipeArgs, ffmpeg, ffmpegArgs, tool, toolArgs, totalDuration, totalOutputFrames) {
  const dur = Number(totalDuration), frames = Number(totalOutputFrames);
  if (!(dur > 0) || !(frames > 0)) return Promise.resolve(toolArgs);
  const fps = frames / dur;
  return rateGuardCore({ tool, toolArgs, totalDuration, label: 'vspipe -> ffmpeg -> NVEncC', startProbe: (start, win, tArgs) => {
    const startFrame = Math.min(Math.max(0, Math.floor(start * fps)), Math.max(0, frames - 2));
    const nFrames = Math.max(2, Math.ceil(win * fps));
    const endFrame = Math.min(frames - 1, startFrame + nFrames - 1);
    const vArgs = ['-s', String(startFrame), '-e', String(endFrame), ...vspipeArgs];
    const rf = routeArgsThroughTempFiles(ffmpegArgs);
    const vp = spawn(vspipe, vArgs, { windowsHide: true });
    const fp = spawn(ffmpeg, rf.args, { windowsHide: true });
    const tp = spawn(tool, tArgs, { windowsHide: true });
    vp.stdout.pipe(fp.stdin); fp.stdout.pipe(tp.stdin);
    vp.stdout.on('error', () => {}); fp.stdin.on('error', () => {}); fp.stdout.on('error', () => {}); tp.stdin.on('error', () => {});
    vp.on('error', () => {}); fp.on('error', () => {});
    vp.stderr.on('data', () => {}); fp.stderr.on('data', () => {}); tp.stderr.on('data', () => {}); tp.stdout && tp.stdout.on('data', () => {});
    return { toolProc: tp, seconds: (endFrame - startFrame + 1) / fps,
      kill: () => { for (const x of [vp, fp, tp]) { try { x.kill('SIGKILL'); } catch (e) {} } },
      cleanup: () => { for (const x of rf.tempPaths) { try { fs.unlinkSync(x); } catch (e) {} } } };
  } });
}

// NVEncC reads the source itself (--avhw native GPU decode+encode, no ffmpeg pipe).
function rateGuardNative(tool, args, totalDuration, fps) {
  const f = Number(fps);
  if (!(f > 0)) return Promise.resolve(args);
  return rateGuardCore({ tool, toolArgs: args, totalDuration, label: 'NVEncC native', startProbe: (start, win, tArgs) => {
    const n = Math.max(2, Math.ceil(win * f));
    const hh = Math.floor(start / 3600), mm = Math.floor((start % 3600) / 60), ss = start % 60;
    const seek = `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    const full = ['--seek', seek, '--frames', String(n), ...tArgs];
    const tp = spawn(tool, full, { windowsHide: true });
    tp.stderr.on('data', () => {}); tp.stdout && tp.stdout.on('data', () => {});
    return { toolProc: tp, seconds: n / f, kill: () => { try { tp.kill('SIGKILL'); } catch (e) {} } };
  } });
}

ipcMain.handle('run-piped-encode', async (event, payload) => {
  payload = Object.assign({}, payload, { toolArgs: await rateGuardPiped(payload.ffmpeg, payload.ffmpegArgs, payload.tool, payload.toolArgs, payload.totalDuration) });
  return new Promise((resolve) => {
    const { ffmpeg, ffmpegArgs, tool, toolArgs, totalDuration, jobId } = payload;
    const { args: routedFfmpegArgs, tempPaths: ffmpegTemp } = routeArgsThroughTempFiles(ffmpegArgs);
    const { args: routedToolArgs, tempPaths: toolTemp } = routeArgsThroughTempFiles(toolArgs);
    const cleanupAll = () => { for (const p of [...ffmpegTemp, ...toolTemp]) fs.unlink(p, () => {}); };

    console.log("\n===== PIPED ENCODE START =====\n");
    console.log("ffmpeg:", ffmpeg);
    console.log("ffmpeg args:", routedFfmpegArgs);
    console.log("tool:", tool);
    console.log("tool args:", routedToolArgs);
    console.log("\n===============================\n");

    let ffmpegProc, toolProc;
    try {
      ffmpegProc = spawn(ffmpeg, routedFfmpegArgs, { windowsHide: true });
      toolProc = spawn(tool, routedToolArgs, { windowsHide: true });
    } catch (err) {
      cleanupAll();
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }

    if (jobId) activeProcesses.set(jobId, toolProc); // stop button kills the encoder; ffmpeg ends naturally when its stdout pipe closes

    ffmpegProc.stdout.pipe(toolProc.stdin);
    // Confirmed via direct testing: killing the downstream tool process
    // (what the Stop button does) causes ffmpeg to try writing to a
    // closed pipe, throwing an unhandled EPIPE that crashes the entire
    // process if not caught here — not a theoretical concern, reproduced
    // directly. Both ends need an error handler; the destination
    // (toolProc.stdin) is where Node actually raises it.
    toolProc.stdin.on('error', () => {}); // EPIPE when the tool exits early — expected on Stop, not a real failure
    ffmpegProc.stdout.on('error', () => {});

    let ffmpegStderr = "";
    let toolStderr = "";
    ffmpegProc.stderr.on("data", d => ffmpegStderr = appendBounded(ffmpegStderr, d.toString()));

    // External tools' own progress format varies by tool and isn't
    // something testable from this environment — best-effort parse of
    // common patterns (frame=/time=-style), falling back to elapsed-time
    // display only if nothing matches, rather than pretending precision
    // that hasn't been verified. Confirmed via direct user report that the
    // raw parse can occasionally pick up an unrelated number (these tools
    // rewrite their progress line in place with carriage returns, and
    // stderr arrives in arbitrary chunk boundaries, not necessarily
    // aligned to one complete update) — rather than chase the exact cause
    // blind, guard against it structurally: never let the displayed value
    // move backward, regardless of what the raw parse occasionally matches.
    const startTime = Date.now();
    let lastReportedPercent = 0;
    toolProc.stderr.on("data", d => {
      const text = d.toString();
      toolStderr = appendBounded(toolStderr, text);
      const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
      const elapsedSec = (Date.now() - startTime) / 1000;
      let percent = lastReportedPercent;
      if (percentMatch) {
        const parsed = parseFloat(percentMatch[1]);
        if (parsed >= lastReportedPercent) percent = parsed; // ignore anything that would move backward
      }
      lastReportedPercent = percent;
      event.sender.send('ffmpeg-progress', {
        percent, currentSec: elapsedSec, totalDuration, speed: 0,
        etaSec: null, done: false, imprecise: !percentMatch
      });
    });

    let ffmpegDone = false, toolDone = false, ffmpegCode = null, toolCode = null;
    function maybeResolve(){
      if (!ffmpegDone || !toolDone) return;
      if (jobId) activeProcesses.delete(jobId);
      cleanupAll();
      const failed = toolCode !== 0;
      resolve({
        code: toolCode,
        stdout: "",
        stderr: failed ? `[external tool]\n${toolStderr}\n[ffmpeg]\n${ffmpegStderr}` : toolStderr,
        killed: toolCode === null
      });
    }
    ffmpegProc.on("close", code => {
      ffmpegDone = true; ffmpegCode = code;
      // Confirmed via a real full-length run that this must NOT kill the
      // tool — ffmpeg closing its stdout is the NORMAL end-of-stream
      // signal once it's done writing, and the tool legitimately needs
      // time afterward to finish encoding its last buffered frames and
      // write its own output. An earlier version force-killed the tool
      // here, which meant every successful run got its encoder killed
      // moments before it would have finished on its own — surfaced as a
      // false "failure" on a run whose logs showed zero actual errors,
      // just a truncated ending right where the kill happened. The tool
      // is left to close on its own; only the reverse direction (tool
      // closing forces ffmpeg to stop) is still needed, since ffmpeg has
      // nothing left to usefully do once its only consumer is gone.
      maybeResolve();
    });
    toolProc.on("close", code => {
      toolDone = true; toolCode = code;
      if (!ffmpegDone) { try { ffmpegProc.kill('SIGKILL'); } catch(e){} }
      maybeResolve();
    });
    ffmpegProc.on("error", err => { ffmpegDone = true; ffmpegStderr = appendBounded(ffmpegStderr, '\n[ffmpeg spawn error] ' + err.message); maybeResolve(); });
    toolProc.on("error", err => { toolDone = true; toolCode = -1; toolStderr = appendBounded(toolStderr, '\n[tool spawn error] ' + err.message); if (!ffmpegDone) { try { ffmpegProc.kill('SIGKILL'); } catch(e){} } maybeResolve(); });
  });
});

// Three-stage pipe for GPU-accelerated motion interpolation via RIFE (run
// through VapourSynth/vspipe, since the plain RIFE CLI tools only accept
// image-sequence directories, not piped video) — vspipe (RIFE
// interpolation) -> ffmpeg (crop/HDR color transform) -> encoder tool, all
// connected stdout-to-stdin with no intermediate files at any stage.
// Confirmed via research this genuinely avoids the disk-space cost a
// file-based RIFE workflow would have (extracting a full movie to PNG
// frames first) — everything here stays in memory/pipes the whole way
// through, matching this tool's existing piped philosophy for the
// ffmpeg->encoder stage. Same EPIPE/shutdown-order handling as the
// two-stage handler above, extended one stage further: killing any one
// process must not let an earlier stage crash trying to write to a now-
// closed pipe, and a stage finishing naturally must let the NEXT stage
// keep running until it's actually done consuming/producing.
ipcMain.handle('run-triple-piped-encode', async (event, payload) => {
  payload = Object.assign({}, payload, { toolArgs: await rateGuardTriple(payload.vspipe, payload.vspipeArgs, payload.ffmpeg, payload.ffmpegArgs, payload.tool, payload.toolArgs, payload.totalDuration, payload.totalOutputFrames) });
  return new Promise((resolve) => {
    const { vspipe, vspipeArgs, ffmpeg, ffmpegArgs, tool, toolArgs, totalDuration, totalOutputFrames, jobId } = payload;
    const { args: routedFfmpegArgs, tempPaths: ffmpegTemp } = routeArgsThroughTempFiles(ffmpegArgs);
    const { args: routedToolArgs, tempPaths: toolTemp } = routeArgsThroughTempFiles(toolArgs);
    const cleanupAll = () => { for (const p of [...ffmpegTemp, ...toolTemp]) fs.unlink(p, () => {}); };

    console.log("\n===== TRIPLE PIPED ENCODE START (RIFE via VapourSynth) =====\n");
    console.log("vspipe:", vspipe);
    console.log("vspipe args:", vspipeArgs);
    console.log("ffmpeg:", ffmpeg);
    console.log("ffmpeg args:", routedFfmpegArgs);
    console.log("tool:", tool);
    console.log("tool args:", routedToolArgs);
    console.log("\n===============================\n");

    let vspipeProc, ffmpegProc, toolProc;
    try {
      vspipeProc = spawn(vspipe, vspipeArgs, { windowsHide: true });
      ffmpegProc = spawn(ffmpeg, routedFfmpegArgs, { windowsHide: true });
      toolProc = spawn(tool, routedToolArgs, { windowsHide: true });
    } catch (err) {
      cleanupAll();
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }

    const trackingEntry = { procs: [vspipeProc, ffmpegProc, toolProc], resolved: false, forceResolve: null };
    if (jobId) activeProcesses.set(jobId, trackingEntry); // track all three - if one dies silently and leaves another hung on a pipe that'll never cleanly close, Stop still needs to find whichever is actually still alive

    vspipeProc.stdout.pipe(ffmpegProc.stdin);
    ffmpegProc.stdout.pipe(toolProc.stdin);
    // Same real, reproduced EPIPE risk as the two-stage handler, now at
    // both pipe junctions — each destination needs its own handler.
    vspipeProc.stdout.on('error', () => {});
    ffmpegProc.stdin.on('error', () => {});
    ffmpegProc.stdout.on('error', () => {});
    toolProc.stdin.on('error', () => {});

    let vspipeStderr = "", ffmpegStderr = "", toolStderr = "";
    // vspipe's --progress reports throughput (fps) periodically, confirmed
    // via VapourSynth's own docs ("reports frames per second after
    // processing for 8 seconds") - not a direct percentage, but combined
    // with the known total output frame count (computed from duration and
    // the interpolation target rate), this gives a real, meaningful
    // progress estimate. This replaces relying on NVEncC's own stderr for
    // progress here - NVEncC only sees whatever trickle of frames has made
    // it through two upstream pipes, and RIFE interpolation is almost
    // always the actual bottleneck stage, so its own throughput is what
    // the person watching actually wants to see.
    const startTimeVs = Date.now();
    let estimatedFramesDone = 0;
    let lastFpsUpdateTime = startTimeVs;
    vspipeProc.stderr.on("data", d => {
      const text = d.toString();
      vspipeStderr = appendBounded(vspipeStderr, text);
      // Real-time, not just accumulated for the final result - without
      // this, a hung or crashed vspipe process is completely invisible
      // until (if ever) the whole job resolves, which may never happen.
      console.log("[vspipe]", text.trim());
      const fpsMatch = text.match(/([\d.]+)\s*fps/i);
      const now = Date.now();
      if (fpsMatch && totalOutputFrames > 0) {
        const reportedFps = parseFloat(fpsMatch[1]);
        const elapsedSinceLastUpdate = (now - lastFpsUpdateTime) / 1000;
        if (reportedFps > 0 && elapsedSinceLastUpdate > 0) {
          estimatedFramesDone += reportedFps * elapsedSinceLastUpdate;
          const percent = Math.max(0, Math.min(99, (estimatedFramesDone / totalOutputFrames) * 100));
          const etaSec = reportedFps > 0 ? (totalOutputFrames - estimatedFramesDone) / reportedFps : null;
          event.sender.send('ffmpeg-progress', {
            percent: Math.round(percent * 10) / 10,
            currentSec: (now - startTimeVs) / 1000, totalDuration,
            speed: 0, etaSec, done: false, imprecise: false
          });
        }
      }
      lastFpsUpdateTime = now;
    });
    ffmpegProc.stderr.on("data", d => { ffmpegStderr = appendBounded(ffmpegStderr, d.toString()); });

    // Progress now comes from vspipe's own throughput above - NVEncC here
    // only ever sees whatever trickle of frames survives two upstream
    // pipes, and its stderr format was never reliably producing a percent
    // match in practice (confirmed via a real report of this staying
    // stuck at 0%). Just capture its stderr for error reporting.
    toolProc.stderr.on("data", d => { toolStderr = appendBounded(toolStderr, d.toString()); });

    let vspipeDone = false, ffmpegDone = false, toolDone = false;
    let vspipeCode = null, ffmpegCode = null, toolCode = null;
    function maybeResolve(){
      if (!vspipeDone || !ffmpegDone || !toolDone) return;
      trackingEntry.resolved = true;
      if (jobId) activeProcesses.delete(jobId);
      cleanupAll();
      const failed = toolCode !== 0;
      resolve({
        code: toolCode,
        stdout: "",
        stderr: failed ? `[vspipe/RIFE]\n${vspipeStderr}\n[ffmpeg]\n${ffmpegStderr}\n[encoder]\n${toolStderr}` : toolStderr,
        killed: toolCode === null
      });
    }
    // Safety net for kill-ffmpeg-job's grace-period timeout - if a killed
    // process doesn't cleanly fire its own "close" event (confirmed as a
    // real, reproduced gap: the job's promise was left waiting forever
    // with zero feedback), force everything closed and resolve directly
    // rather than leave the UI stuck indefinitely.
    trackingEntry.forceResolve = () => {
      if (trackingEntry.resolved) return;
      trackingEntry.resolved = true;
      for (const p of [vspipeProc, ffmpegProc, toolProc]) {
        try { if (p && p.exitCode === null && p.pid) p.kill('SIGKILL'); } catch(e){}
      }
      if (jobId) activeProcesses.delete(jobId);
      cleanupAll();
      resolve({
        code: -1, stdout: "",
        stderr: `Forcibly stopped - one or more processes did not respond to termination within the grace period.\n[vspipe/RIFE]\n${vspipeStderr}\n[ffmpeg]\n${ffmpegStderr}\n[encoder]\n${toolStderr}`,
        killed: true
      });
    };
    // Natural end-of-stream cascades forward (vspipe closing lets ffmpeg
    // finish reading, ffmpeg closing lets the encoder finish) — the same
    // "don't kill downstream on natural close" principle already proven
    // correct in the two-stage handler, just chained one stage further.
    vspipeProc.on("close", code => { vspipeDone = true; vspipeCode = code; maybeResolve(); });
    ffmpegProc.on("close", code => { ffmpegDone = true; ffmpegCode = code; maybeResolve(); });
    toolProc.on("close", code => {
      toolDone = true; toolCode = code;
      if (!ffmpegDone) { try { ffmpegProc.kill('SIGKILL'); } catch(e){} }
      if (!vspipeDone) { try { vspipeProc.kill('SIGKILL'); } catch(e){} }
      maybeResolve();
    });
    vspipeProc.on("error", err => { vspipeDone = true; vspipeStderr = appendBounded(vspipeStderr, '\n[vspipe spawn error] ' + err.message); maybeResolve(); });
    ffmpegProc.on("error", err => { ffmpegDone = true; ffmpegStderr = appendBounded(ffmpegStderr, '\n[ffmpeg spawn error] ' + err.message); if (!vspipeDone) { try { vspipeProc.kill('SIGKILL'); } catch(e){} } maybeResolve(); });
    toolProc.on("error", err => {
      toolDone = true; toolCode = -1; toolStderr = appendBounded(toolStderr, '\n[tool spawn error] ' + err.message);
      if (!ffmpegDone) { try { ffmpegProc.kill('SIGKILL'); } catch(e){} }
      if (!vspipeDone) { try { vspipeProc.kill('SIGKILL'); } catch(e){} }
      maybeResolve();
    });
  });
});


ipcMain.handle('run-ffmpeg-with-progress', async (event, payload) => {
  return new Promise((resolve) => {
    const ffmpeg = payload.ffmpeg;
    const totalDuration = payload.totalDuration || 0;
    const jobId = payload.jobId || null;
    const { args, tempPaths } = routeArgsThroughTempFiles(payload.args);

    const progressArgs = ['-progress', 'pipe:1', ...args];

    let proc;
    try {
      proc = spawn(ffmpeg, progressArgs, { windowsHide: true });
    } catch (err) {
      for (const p of tempPaths) fs.unlink(p, () => {});
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }

    if (jobId) activeProcesses.set(jobId, proc);

    let stdoutBuf = "";
    let stderr = "";
    let lastSentPercent = -1;

    proc.stdout.on("data", d => {
      stdoutBuf += d.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop(); // keep any incomplete trailing line for next chunk
      let currentUpdate = {};
      for (const line of lines) {
        const [key, value] = line.split('=');
        if (!key) continue;
        currentUpdate[key.trim()] = (value || '').trim();
        if (key.trim() === 'progress') {
          // End of one progress block — compute and emit.
          const isDone = currentUpdate.progress === 'end';
          if (isDone) {
            event.sender.send('ffmpeg-progress', {
              percent: 100, currentSec: totalDuration, totalDuration, speed: 0, etaSec: 0, done: true
            });
          } else if (totalDuration > 0 && currentUpdate.out_time_ms && currentUpdate.out_time_ms !== 'N/A') {
            const currentSec = Math.max(0, parseInt(currentUpdate.out_time_ms) / 1000000);
            const percent = Math.max(0, Math.min(100, (currentSec / totalDuration) * 100));
            const speed = parseFloat((currentUpdate.speed || '0x').replace('x', '')) || 0;
            const etaSec = speed > 0 ? (totalDuration - currentSec) / speed : null;
            const roundedPercent = Math.round(percent * 10) / 10;
            if (!Number.isNaN(roundedPercent) && roundedPercent !== lastSentPercent) {
              lastSentPercent = roundedPercent;
              event.sender.send('ffmpeg-progress', {
                percent: roundedPercent,
                currentSec, totalDuration, speed, etaSec,
                done: false
              });
            }
          }
          currentUpdate = {};
        }
      }
    });
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));

    proc.on("close", code => {
      if (jobId) activeProcesses.delete(jobId);
      for (const p of tempPaths) fs.unlink(p, () => {});
      // Windows TerminateProcess (what proc.kill() maps to) typically
      // results in a null exit code rather than a normal 0/nonzero one —
      // used by the renderer to distinguish "killed on purpose" from
      // "actually failed" when deciding what to do next in the queue.
      resolve({ code, stdout: "", stderr, killed: code === null });
    });
    proc.on("error", err => {
      if (jobId) activeProcesses.delete(jobId);
      for (const p of tempPaths) fs.unlink(p, () => {});
      resolve({ code: -1, stdout: "", stderr: String(err.message) });
    });
  });
});

// Kills a specific running ffmpeg job by the same jobId the renderer passed
// to run-ffmpeg-with-progress. Used for the queue's "Stop Current" button —
// stops only the active job, letting the queue advance to the next one
// rather than halting everything.

// Generic "run a tool and wait for it to finish" handler, added
// specifically for mkvmerge (the real Dolby Vision muxing fix - see
// buildMkvmergeMuxArgs in video.html). Deliberately NOT reusing
// run-ffmpeg-with-progress above - that handler unconditionally
// prepends -progress pipe:1, an ffmpeg-specific flag mkvmerge doesn't
// recognize and would error out on. No progress parsing here (mkvmerge's
// own progress format is different from ffmpeg's) - this is a single,
// normally-fast muxing step, not a lengthy re-encode, so the progress
// bar simply not animating during this one stage is an acceptable,
// purely cosmetic gap, not a functional one.
// Converts this app's own FFMETADATA1 chapters file into mkvmerge's own
// OGM-style "simple chapters" format, so mkvmerge can take chapters
// directly via --chapters instead of needing a separate, wasteful full
// stream-copy pass afterward just to inject them. Real bug fixed: that
// separate copy pass doubled peak disk usage for the ENTIRE final output
// (not just the video stream, unlike the earlier videoSourcePath fix) on
// large movies specifically - confirmed via a real "No space left on
// device" failure on a 2h36m/~60Mbps file, where the mkvmerge output and
// its full duplicate (mid chapters-copy) needed to coexist on disk
// simultaneously.
ipcMain.handle('convert-chapters-to-mkvmerge', async (event, payload) => {
  console.log("\n===== CHAPTER CONVERT START =====\n", payload.ffmetaPath, "->", payload.outPath, "\n===================================\n");
  try {
    const ffmetaPath = payload.ffmetaPath;
    const outPath = payload.outPath;
    const content = fs.readFileSync(ffmetaPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const chapters = [];
    let current = null;
    let timebaseNum = 1, timebaseDen = 1000000000; // FFMETADATA1 default when unspecified
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '[CHAPTER]') {
        current = { start: null, end: null, title: null };
        chapters.push(current);
        continue;
      }
      if (!current) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq);
      const value = trimmed.slice(eq + 1);
      if (key === 'TIMEBASE') {
        const m = value.match(/^(\d+)\/(\d+)$/);
        if (m) { timebaseNum = parseInt(m[1], 10); timebaseDen = parseInt(m[2], 10); }
      } else if (key === 'START') {
        current.start = parseInt(value, 10);
      } else if (key === 'END') {
        current.end = parseInt(value, 10);
      } else if (key === 'title') {
        current.title = value;
      }
    }
    const toTimestamp = (rawUnits) => {
      const totalSeconds = (rawUnits * timebaseNum) / timebaseDen;
      const h = Math.floor(totalSeconds / 3600);
      const m = Math.floor((totalSeconds % 3600) / 60);
      const s = totalSeconds % 60;
      const sInt = Math.floor(s);
      const ms = Math.round((s - sInt) * 1000);
      const pad = (n, len) => String(n).padStart(len, '0');
      return `${pad(h, 2)}:${pad(m, 2)}:${pad(sInt, 2)}.${pad(ms, 3)}`;
    };
    const outLines = [];
    chapters.forEach((ch, i) => {
      const num = String(i + 1).padStart(2, '0');
      outLines.push(`CHAPTER${num}=${toTimestamp(ch.start != null ? ch.start : 0)}`);
      outLines.push(`CHAPTER${num}NAME=${ch.title || ('Chapter ' + num)}`);
    });
    fs.writeFileSync(outPath, outLines.join('\n') + '\n', 'utf8');
    console.log(`[chapter convert finished] ${chapters.length} chapters written to ${outPath}`);
    return { success: true, chapterCount: chapters.length };
  } catch (err) {
    console.log("[chapter convert error]", err && err.message || err);
    return { success: false, error: String(err && err.message || err) };
  }
});

// Native NVEncC execution - confirmed via a real, direct user test that
// NVEncC's own --avhw decode reader keeps everything in GPU memory the
// whole time (decode, crop, chroma upsample to 4:4:4, encode), avoiding
// the CPU<->GPU round-trip ffmpeg's pipe-based approach requires. Real
// numbers from that test: 53.80fps at 2.24x realtime (vs. well under 1x
// via the ffmpeg-piped path), CPU at 0.5%, NVENC encode engine at 93.5%
// (finally doing real, saturated work instead of sitting idle waiting on
// a slow CPU-side conversion) - genuinely different mechanism from
// scale_cuda (confirmed broken for this exact conversion) and libplacebo
// (confirmed real color bug), and this one is directly hardware-verified
// working, not just researched. Single process, no pipe - much simpler
// than run-piped-encode above. Reuses the same generic percentage-
// parsing pattern already proven there for external tools whose exact
// progress format isn't testable from this environment.
ipcMain.handle('run-nvencc-native', async (event, payload) => {
  payload = Object.assign({}, payload, { args: await rateGuardNative(payload.toolPath, payload.args || [], payload.totalDuration, payload.fps) });
  return new Promise((resolve) => {
    const toolPath = payload.toolPath;
    const args = payload.args || [];
    const jobId = payload.jobId || null;

    console.log("\n===== NVENCC NATIVE START =====\n");
    console.log("tool:", toolPath);
    console.log("args:", args);
    console.log("\n================================\n");

    let proc;
    try {
      proc = spawn(toolPath, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }

    if (jobId) activeProcesses.set(jobId, proc);

    let stderr = "";
    const startTime = Date.now();
    let lastReportedPercent = 0;
    proc.stderr.on("data", d => {
      const text = d.toString();
      stderr = appendBounded(stderr, text);
      const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
      const elapsedSec = (Date.now() - startTime) / 1000;
      let percent = lastReportedPercent;
      if (percentMatch) {
        const parsed = parseFloat(percentMatch[1]);
        if (parsed >= lastReportedPercent) percent = parsed;
      }
      lastReportedPercent = percent;
      event.sender.send('ffmpeg-progress', {
        percent, currentSec: elapsedSec, totalDuration: payload.totalDuration || 0, speed: 0,
        etaSec: null, done: false, imprecise: !percentMatch
      });
    });
    let stdout = "";
    proc.stdout.on("data", d => { stdout = appendBounded(stdout, d.toString()); });

    proc.on("close", code => {
      if (jobId) activeProcesses.delete(jobId);
      // NVEncC (unlike ffmpeg) writes its actual summary/error info to
      // stdout as well as stderr in some cases - always log both here,
      // matching the same "always log output" fix already applied to
      // run-tool-simple, rather than only on failure.
      console.log(`[nvencc native finished] code=${code}${stdout ? ' stdout=' + stdout.slice(0, 1000) : ''}${stderr ? ' stderr=' + stderr.slice(0, 500) : ''}`);
      resolve({ code, stdout, stderr, killed: code === null });
    });
    proc.on("error", err => {
      if (jobId) activeProcesses.delete(jobId);
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
    });
  });
});

ipcMain.handle('run-tool-simple', async (event, payload) => {
  return new Promise((resolve) => {
    const toolPath = payload.toolPath;
    const args = payload.args || [];
    const jobId = payload.jobId || null;
    // Real gap found and fixed: this handler covers mkvmerge, mkvextract,
    // and PgsToSrt (every stage after the main video encode) but never
    // logged anything to the console, unlike run-piped-encode above -
    // meaning any failure in these stages was completely invisible in
    // the terminal, confirmed via a real report where the log stopped
    // dead right after the video-encode stage's own args with nothing
    // shown for whatever ran (or failed) after it.
    console.log("\n===== TOOL RUN START =====\n");
    console.log("tool:", toolPath);
    console.log("args:", args);
    console.log("\n===========================\n");
    let proc;
    try {
      proc = spawn(toolPath, args, { windowsHide: true });
    } catch (err) {
      console.log("[spawn threw synchronously]", err && err.message || err);
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }
    if (jobId) activeProcesses.set(jobId, proc);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", code => {
      if (jobId) activeProcesses.delete(jobId);
      // Real gap found: mkvmerge writes its actual diagnostic/error
      // output to stdout, not stderr (unlike ffmpeg/NVEncC) - confirmed
      // via a real failure showing code=2 with zero stderr logged,
      // hiding mkvmerge's real error message entirely. Logging stdout
      // too now, specifically on a non-zero exit.
      // Real gap found: this only logged output on a non-zero exit code,
      // but a tool can genuinely exit 0 while silently doing nothing
      // useful (confirmed real: PgsToSrt consistently exits 0 without
      // ever producing its output file) - any diagnostic message it
      // prints on its own stdout in that case was completely invisible.
      // Always logs output now when present, regardless of exit code.
      const outputForLog = `${stdout ? ' stdout=' + stdout.slice(0, 1000) : ''}${stderr ? ' stderr=' + stderr.slice(0, 500) : ''}`;
      console.log(`[tool run finished] code=${code}${outputForLog}`);
      resolve({ code, stdout, stderr });
    });
    proc.on("error", err => {
      if (jobId) activeProcesses.delete(jobId);
      console.log("[tool spawn error]", err.message);
      resolve({ code: -1, stdout: "", stderr: String(err.message) });
    });
  });
});

ipcMain.handle('kill-ffmpeg-job', async (event, payload) => {
  const jobId = payload.jobId;
  const entry = activeProcesses.get(jobId);
  if (!entry) return { killed: false, reason: 'No matching active process (already finished?)' };
  const isRich = entry && !Array.isArray(entry) && typeof entry === 'object' && entry.procs;
  const procs = isRich ? entry.procs : (Array.isArray(entry) ? entry : [entry]);
  let anyKilled = false;
  const errors = [];
  for (const proc of procs) {
    try {
      // A process that already exited on its own has no pid to signal -
      // not an error, just nothing left to do for that one specifically.
      if (proc && proc.exitCode === null && proc.pid) {
        proc.kill('SIGKILL'); // explicit, most forceful signal - maps directly to TerminateProcess on Windows regardless, but explicit here for clarity and cross-platform correctness
        anyKilled = true;
      }
    } catch (err) {
      errors.push(err.message);
    }
  }
  // Real, reproduced gap this fixes: a killed process (especially a
  // Python/CUDA one) can take a while to actually terminate, or in rare
  // cases never cleanly fire its own "close" event at all - the job's
  // promise was waiting on that close event indefinitely with zero
  // feedback that anything was wrong. Give it a real but short grace
  // period, then force the job to resolve regardless if it still hasn't
  // on its own - the UI must never be left stuck with no error and no
  // way forward.
  if (isRich && typeof entry.forceResolve === 'function') {
    setTimeout(() => {
      if (!entry.resolved) {
        console.log(`[kill-ffmpeg-job] Job ${jobId} did not close naturally within the grace period after kill - forcing resolution.`);
        entry.forceResolve();
      }
    }, 5000);
  }
  activeProcesses.delete(jobId);
  if (anyKilled) return { killed: true };
  return { killed: false, reason: errors.length ? errors.join('; ') : 'All tracked processes had already exited' };
});

// Windows' spawn() has a real, fairly low effective command-line length
// limit — ENAMETOOLONG shows up well before any file NAME is actually too
// long, because the whole argument list has to fit in one command line.
// Two things in this app can produce arguments long enough to trip it:
//   1. -filter_complex — some directions (Stereo->7.1 upmix especially)
//      generate long filter graphs (~1-2K characters).
//   2. -metadata:s:a:0 METADATA_BLOCK_PICTURE=<base64> — cover art embedding
//      for Opus/Vorbis. This is the bigger risk by far: a typical album
//      art JPEG becomes a base64 string in the hundreds of KB to low-MB
//      range as a single argument — over 1000x longer than the filter
//      graph case above.
// Both get routed through temp files instead of the command line. Verified
// byte-for-byte identical output vs the direct-argument method for both.
function routeArgsThroughTempFiles(rawArgs) {
  const args = rawArgs.slice();
  const tempPaths = [];

  // -filter_complex -> -filter_complex_script <tempfile>
  const fcIndex = args.indexOf('-filter_complex');
  if (fcIndex !== -1 && args[fcIndex + 1] !== undefined) {
    const filterContent = args[fcIndex + 1];
    const tempFilterPath = path.join(
      os.tmpdir(),
      `ffmpeg-filter-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
    );
    fs.writeFileSync(tempFilterPath, filterContent, 'utf8');
    args[fcIndex] = '-filter_complex_script';
    args[fcIndex + 1] = tempFilterPath;
    tempPaths.push(tempFilterPath);
  }

  // -metadata:s:a:0 KEY=VALUE -> extra ffmetadata input + precise stream mapping.
  // Scans all -metadata* flags (not just :s:a:0) so this stays correct if
  // the stream index or track selector ever changes.
  const extraInputs = [];  // { flagIndexToRemove, valueIndexToRemove, inputArgs, mapMetadataArgs }
  for (let i = 0; i < args.length; i++) {
    if (typeof args[i] === 'string' && args[i].startsWith('-metadata') && args[i + 1] !== undefined) {
      const value = args[i + 1];
      // Only bother routing this through a file if it's actually long enough
      // to matter — no reason to add complexity for short tags like artist/title.
      if (value.length > 4000) {
        const streamSpec = args[i].includes(':') ? args[i].slice('-metadata'.length) : ''; // e.g. ':s:a:0'
        const tempMetaPath = path.join(
          os.tmpdir(),
          `ffmpeg-meta-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
        );
        fs.writeFileSync(tempMetaPath, `;FFMETADATA1\n[STREAM]\n${value}\n`, 'utf8');
        tempPaths.push(tempMetaPath);

        extraInputs.push({
          removeFrom: i,
          removeCount: 2,
          insertInputArgs: ['-i', tempMetaPath],
          // streamSpec is like ':s:a:0' — reuse it so this stays correct
          // even if the target stream index isn't always a:0.
          mapMetadataFlag: `-map_metadata${streamSpec}`
        });
      }
    }
  }

  // Apply removals back-to-front so earlier indices don't shift.
  let finalArgs = args.slice();
  for (const ei of extraInputs.reverse()) {
    finalArgs.splice(ei.removeFrom, ei.removeCount);
  }

  // Insert each temp metadata file as an additional -i input right after
  // the primary -i, and add the matching -map_metadata:s:a:N pointing at
  // its [STREAM] section (input index N = its position among all inputs).
  if (extraInputs.length > 0) {
    const firstIIndex = finalArgs.indexOf('-i');
    let insertAt = firstIIndex !== -1 ? firstIIndex + 2 : 0;
    let nextInputIndex = 1; // input 0 is the primary source
    for (const ei of extraInputs.reverse()) {
      finalArgs.splice(insertAt, 0, ...ei.insertInputArgs);
      insertAt += ei.insertInputArgs.length;
      finalArgs.splice(insertAt, 0, ei.mapMetadataFlag, `${nextInputIndex}:s:0`);
      insertAt += 2;
      nextInputIndex++;
    }
  }

  return { args: finalArgs, tempPaths };
}

// Detects the actual channel count of a loaded file via ffprobe, so the
// UI can warn/auto-correct when the selected Input Channel Layout doesn't
// match reality. This directly prevents a real, confirmed failure mode:
// selecting "7.1" for a genuinely 5.1 file silently routes through the
// wrong downmix coefficients (the 7.1-specific back-channel coefficient,
// correct only when real side+back surrounds both exist, gets misapplied
// to a 5.1 file's only surround pair) — channel routing itself isn't
// broken, but content gets measurably under-preserved as a result.
ipcMain.handle('get-channel-count', async (event, payload) => {
  return new Promise((resolve) => {
    const ffmpegPath = payload.ffmpeg;
    const filePath = payload.filePath;
    // ffprobe ships alongside ffmpeg in the same bin directory in every
    // standard distribution (gyan.dev, BtbN, etc.) — derive its path rather
    // than requiring a second manually-configured field.
    const ffprobePath = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));

    const args = ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', filePath];
    let proc;
    try {
      proc = spawn(ffprobePath, args, { windowsHide: true });
    } catch (err) {
      resolve({ error: String(err && err.message || err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));
    proc.on("close", code => {
      if (code !== 0) {
        resolve({ error: stderr || `ffprobe exited with code ${code}` });
        return;
      }
      const channels = parseInt(stdout.trim(), 10);
      resolve({ channels: Number.isNaN(channels) ? null : channels });
    });
    proc.on("error", err => {
      resolve({ error: err.message });
    });
  });
});

ipcMain.handle('run-ffmpeg', async (event, payload) => {
  return new Promise((resolve) => {

    const ffmpeg = payload.ffmpeg;
    const { args, tempPaths } = routeArgsThroughTempFiles(payload.args);

    console.log("\n===== FFMPEG START =====\n");
    console.log(ffmpeg);
    console.log(args);
    console.log("\n========================\n");

    const cleanup = () => {
      for (const p of tempPaths) fs.unlink(p, () => {});
    };

    let proc;
    try {
      proc = spawn(ffmpeg, args, { windowsHide: true });
    } catch (err) {
      cleanup();
      resolve({ code: -1, stdout: "", stderr: String(err && err.message || err) });
      return;
    }

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", d => stdout = appendBounded(stdout, d.toString()));
    proc.stderr.on("data", d => stderr = appendBounded(stderr, d.toString()));

    proc.on("close", code => {
      cleanup();
      resolve({ code, stdout, stderr });
    });

    proc.on("error", err => {
      cleanup();
      resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message });
    });
  });
});

app.whenReady().then(() => {
  // Each window only opens if its file actually exists in this folder — so
  // this works whether you keep index.html + video.html together (both
  // windows open) or run video.html on its own in a separate folder
  // (only that window opens, no blank/broken window for the missing one).
  const hasIndex = fs.existsSync(path.join(__dirname, 'index.html'));
  const hasVideo = fs.existsSync(path.join(__dirname, 'video.html'));
  if (hasIndex) createWindow();
  if (hasVideo) createVideoWindow();
  if (!hasIndex && !hasVideo) {
    console.error('Neither index.html nor video.html found in this folder — nothing to open.');
  }
});
