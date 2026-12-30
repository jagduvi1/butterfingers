'use strict';
/* The first page: whose bottles are on the shelf, and the way to put your own there. */
(() => {
  const $ = (id) => document.getElementById(id);

  function show({ line, start, connect = false, connected = false }) {
    $('whose').textContent = line;
    $('start').textContent = start;
    $('start').className = connect ? 'other' : 'go';
    $('start').hidden = false;
    $('connect').hidden = $('own').hidden = !connect;
    $('disconnect').hidden = $('fine').hidden = !connected;
  }

  const madeUp = (line, connect) => {
    Butterfingers.use(window.MADE_UP_BOTTLES);
    show({ line, connect, start: connect ? 'Try it with made-up ones' : 'Start' });
  };

  async function load() {
    let status = 0;
    let answer = {};
    try {
      const response = await fetch('/api/bottles');
      status = response.status;
      answer = await response.json();
    } catch { /* no server, as when the page is opened from a folder */ }

    if (status === 200 && answer.bottles.length) {
      Butterfingers.use(answer.bottles);
      const many = answer.total === 1 ? 'Your only bottle is' : `Your ${answer.total.toLocaleString()} bottles are`;
      show({ line: `${many} on the shelf.`, start: 'Start', connected: true });
    } else if (status === 200) {
      madeUp('Your cellar is empty, and the cat is bored. These bottles are made up.', false);
      $('disconnect').hidden = false;
    } else if (status === 401 && answer.canConnect) {
      const failed = new URLSearchParams(location.search).get('connect') === 'failed';
      madeUp(failed ? 'That did not work. Please try to connect again.' : 'It can be your own bottles, from Cellarion. Tick the prices too, and you see what the cat costs you.', true);
    } else if (answer.code === 'cellar_too_large') {
      madeUp('Your cellar is larger than the cat can carry. These bottles are made up.', false);
      $('disconnect').hidden = false;
    } else {
      const why = { 502: 'Cellarion does not answer right now. ', 503: 'The cat is busy. Try again in a moment. ', 429: 'That was a lot of asking. Try again in a few minutes. ' }[status] || '';
      madeUp(`${why}These bottles are made up.`, false);
    }
    if (location.search) history.replaceState(null, '', '/');
  }

  $('disconnect').addEventListener('click', async () => {
    const response = await fetch('/disconnect', { method: 'POST' }).catch(() => null);
    if (response?.ok) load();
    else $('whose').textContent = 'That did not work. Please try again.';
  });

  load();
})();
