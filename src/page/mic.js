// R11: asks for the microphone once, for the extension. The recorder cannot: a document nobody sees gets no question.
const $ = (id) => document.getElementById(id);

async function ask() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    $('title').textContent = 'The microphone is ready';
    $('text').textContent = 'Go back to your page and press Talk. It records only from then until you press Stop.';
    $('ask').hidden = true;
  } catch (error) {
    $('title').textContent = 'No microphone yet';
    $('text').textContent = error.name === 'NotFoundError'
      ? 'The browser found no microphone. Connect one, then ask again.'
      : 'The browser said no. Allow the microphone for this page, from the icon beside the address or in your Mac\'s Privacy settings, then ask again.';
  }
}

$('ask').addEventListener('click', ask);
ask();
