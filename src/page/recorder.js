// R11: Talk's microphone. An offscreen document of the extension's own, so the permission is the extension's and no site is
// ever granted one. A page's tool reaches it over a port, once, right after the worker has said yes to that document.

const LINGER_MS = 10_000;
const LEVEL_MS = 80;
const CHUNK_MS = 1000;
const allowed = new Set();
const ports = new Set();
let closing = null;

// The worker takes a document that is there for a working one, so this never closes with a yes just given.
function closeLater() {
  clearTimeout(closing);
  closing = setTimeout(() => { if (!ports.size) window.close(); }, LINGER_MS);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'recorder-allow' || sender.id !== chrome.runtime.id || sender.tab) return false;
  navigator.permissions.query({ name: 'microphone' }).then(({ state }) => {
    if (state === 'granted') allowed.add(message.documentId);
    closeLater();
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
  ports.add(port);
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
    ports.delete(port);
    closeLater();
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
      if (message.do === 'start' && recorder.state === 'inactive') recorder.start(CHUNK_MS);
      if (message.do === 'stop' && recorder.state !== 'inactive') recorder.stop();
    });
    level = meter(stream);
    beat = setInterval(() => say({ level: level.read() }), LEVEL_MS);
    say({ ready: true, mime: recorder.mimeType });
  } catch (error) {
    say({ error: error.name === 'NotFoundError' ? 'no microphone was found' : 'the microphone could not be opened' });
    port.disconnect();
    end();
  }
});
