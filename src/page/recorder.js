// R11: Talk's microphone. An offscreen document of the extension's own, so the permission is the extension's and no site is
// ever granted one. A page's tool reaches it over a port, once, right after the worker has said yes to that document.
// The worker keeps this document open from the browser's start. The microphone opens only for a port, never before.

const LEVEL_MS = 80;
const CHUNK_MS = 1000;
const allowed = new Set();

// Listing the devices opens none, and starts the part of the browser that does. The first press then need not wait for it.
navigator.mediaDevices.enumerateDevices().catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'recorder-allow' || sender.id !== chrome.runtime.id || sender.tab) return false;
  navigator.permissions.query({ name: 'microphone' }).then(({ state }) => {
    if (state === 'granted') allowed.add(message.documentId);
    respond({ ok: true, granted: state === 'granted' });
  });
  return true;
});

async function base64(blob) {
  const url = await new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result);
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(',') + 1);
}

/** 0 to 1, or null while the browser holds the audio clock still. */
function meter(stream) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read() {
      if (context.state !== 'running') return null;
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    },
    end: () => context.close(),
  };
}

chrome.runtime.onConnect.addListener(async (port) => {
  if (port.name !== 'recorder') return;
  if (port.sender.id !== chrome.runtime.id || !allowed.delete(port.sender.documentId)) {
    port.disconnect();
    return;
  }
  let open = true;
  let stream = null;
  let level = null;
  let beat = null;
  const say = (message) => { if (open) port.postMessage(message); };
  // Also when the page, its tab or its tool goes away.
  const end = () => {
    open = false;
    clearInterval(beat);
    level?.end();
    for (const track of stream?.getTracks() ?? []) track.stop();
  };
  port.onDisconnect.addListener(end);
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!open) {
      end();
      return;
    }
    const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 48_000 });
    let sending = Promise.resolve();
    recorder.ondataavailable = ({ data }) => {
      if (data.size) sending = sending.then(async () => say({ chunk: await base64(data) }));
    };
    recorder.onstart = () => say({ started: Date.now() });
    recorder.onstop = () => { sending = sending.then(() => say({ stopped: true })); };
    port.onMessage.addListener((message) => {
      if (message.do === 'stop' && recorder.state !== 'inactive') recorder.stop();
    });
    // At once: whoever pressed Talk is speaking by now, and the page's answer and the meter take time.
    recorder.start(CHUNK_MS);
    say({ ready: true, mime: recorder.mimeType });
    level = meter(stream);
    beat = setInterval(() => say({ level: level.read() }), LEVEL_MS);
  } catch (error) {
    say({ error: error.name === 'NotFoundError' ? 'no microphone was found' : 'the microphone could not be opened' });
    port.disconnect();
    end();
  }
});
