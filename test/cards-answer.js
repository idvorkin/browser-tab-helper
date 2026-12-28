// What the Cockpit answers for a page's thread of two questions, the first with a follow-up. Printed by its own
// page_cards.py and page_chat.py for these five messages, so that the shape of a card is the server's and not a guess.
const at = (minute) => `2026-12-28T09:0${minute}:00-08:00`;

export const CARDS_ANSWER = {
  ok: true,
  messages: [
    { id: 'pc-policy01', ts: at(1), who: 'igor', text: "What does this page's policy block?" },
    { id: 'a1b2c3d4e5f6', ts: at(2), who: 'larry', text: "Every script and style the page asks for.\n\nThe header says default-src 'none', so nothing loads unless a rule allows it." },
    { id: 'pc-policy02', ts: at(3), who: 'igor', text: 'Does it stop the extension too?' },
    { id: 'b2c3d4e5f6a1', ts: at(4), who: 'larry', text: "No. Extensions run outside the page's policy." },
    { id: 'pc-policy03', ts: at(5), who: 'igor', text: 'Who set it?' },
  ],
  receipts: {},
  cards: [
    {
      id: 'pc-policy01', title: "What does this page's policy block?", state: 'answered', says: 'Answered',
      rows: ['pc-policy01', 'a1b2c3d4e5f6', 'pc-policy02', 'b2c3d4e5f6a1'], answer: 'a1b2c3d4e5f6',
      more: [{ id: 'pc-policy02', words: 'Does it stop the extension too?' }, { id: 'b2c3d4e5f6a1', words: "No. Extensions run outside the page's policy." }],
    },
    { id: 'pc-policy03', title: 'Who set it?', state: 'sent', says: 'Sent', rows: ['pc-policy03'] },
  ],
};
