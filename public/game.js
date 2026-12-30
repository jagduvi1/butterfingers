'use strict';
/*
 * Butterfingers: a cat pushes wine bottles off a shelf and you catch them.
 *
 * A bottle is { producer, name, vintage, type, price, currency, picture }. Vintage, type,
 * price and picture may be missing. `Butterfingers.use(bottles)` puts them on the shelf,
 * and `Butterfingers.start()` plays one round.
 * Nothing here writes anywhere: a broken bottle is only broken on the screen.
 */
(() => {
  const W = 400; // The world is 400 wide; its height follows the screen.
  const INK = '#17130f';
  const WALL = '#ffd23f';
  const FLOOR = '#1d8a7a';
  const SLOTS = 7;
  const PER_ROUND = 40;
  const CATCH = 43; // How far from the middle of the basket a bottle still lands in it.
  const SIZE = 1.25; // How much larger than drawn a bottle is on the shelf and in the air.
  const EDGE = 53; // How near the wall the middle of the basket comes.
  const FONT = 'ui-rounded, "Arial Rounded MT Bold", "Trebuchet MS", system-ui, sans-serif';

  const LOOKS = {
    red: { glass: '#2f4a32', wine: '#8c1535', foil: '#c22a3a' },
    white: { glass: '#a9c46c', wine: '#f5e795', foil: '#f3eed8' },
    'rosé': { glass: '#ffb3b8', wine: '#ff93a2', foil: '#ffffff' },
    sparkling: { glass: '#3e6b4a', wine: '#fbeeb4', foil: '#e0a92e' },
    orange: { glass: '#e79a4a', wine: '#ef8d33', foil: '#ffffff' },
    dessert: { glass: '#e3b23c', wine: '#e09c22', foil: '#17130f' },
    fortified: { glass: '#4a2b25', wine: '#651c1c', foil: '#d9d2c4' },
  };
  const lookOf = (bottle) => LOOKS[bottle.type] || LOOKS.red;

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');
  const canvas = $('game');
  const c = canvas.getContext('2d');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const random = (a, b) => a + Math.random() * (b - a);
  const slotX = (i) => 41 + i * 53;
  const cut = (text, most) => (text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text);
  const nameOf = (b, most = 48) => cut([b.vintage, b.producer, b.name].filter(Boolean).join(' '), most);

  function shuffled(list) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  const money = (amount, currency) => {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
    } catch {
      return `${Math.round(amount)} ${currency || ''}`.trim();
    }
  };

  const priceOf = ({ price, currency }) => (price > 0 ? money(price, currency) : '');

  /** What the bottles cost together, one sum for each currency. Empty when none has a price. */
  function worthOf(bottles) {
    const sums = new Map();
    for (const { price, currency } of bottles) if (price > 0) sums.set(currency, (sums.get(currency) || 0) + price);
    return [...sums].map(([currency, sum]) => money(sum, currency)).join(' + ');
  }

  /* ---------- Sound ---------- */

  let audio = null;
  let muted = false;
  try { muted = localStorage.getItem('butterfingers-muted') === '1'; } catch { /* storage is blocked: sound stays on */ }

  function tone(from, to, seconds, { type = 'sine', volume = 0.15, delay = 0 } = {}) {
    if (!audio || muted) return;
    const at = audio.currentTime + delay;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.exponentialRampToValueAtTime(to, at + seconds);
    gain.gain.setValueAtTime(volume, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + seconds);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + seconds);
  }

  function crash() {
    if (!audio || muted) return;
    const length = Math.floor(audio.sampleRate * 0.3);
    const buffer = audio.createBuffer(1, length, audio.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3;
    const noise = audio.createBufferSource();
    const filter = audio.createBiquadFilter();
    const gain = audio.createGain();
    noise.buffer = buffer;
    filter.type = 'highpass';
    filter.frequency.value = 1800;
    gain.gain.value = 0.35;
    noise.connect(filter).connect(gain).connect(audio.destination);
    noise.start();
    for (let i = 0; i < 4; i++) tone(random(2200, 5200), random(1800, 4000), 0.18, { volume: 0.05, delay: i * 0.035 });
  }

  const plonk = () => tone(330, 520, 0.09, { type: 'triangle', volume: 0.2 });
  function meow() {
    tone(480, 760, 0.16, { type: 'sawtooth', volume: 0.06 });
    tone(760, 400, 0.38, { type: 'sawtooth', volume: 0.06, delay: 0.15 });
  }

  /* ---------- The round ---------- */

  let H = 680;
  const shelfY = () => Math.round(H * 0.3);
  const rimY = () => H - 128;
  const floorY = () => H - 82;

  const basket = { x: W / 2, target: W / 2, squash: 0 };
  const keys = { left: false, right: false };
  let s = null;

  /** The bottle the cat keeps for last: one of the dearest, or one of the oldest when there are no prices. */
  function pickPrecious(bottles) {
    const priced = bottles.filter((b) => b.price > 0);
    const best = priced.length
      ? priced.sort((a, b) => b.price - a.price)
      : bottles.filter((b) => Number(b.vintage)).sort((a, b) => a.vintage - b.vintage);
    const top = best.slice(0, Math.max(1, Math.min(4, Math.floor(best.length / 5))));
    return top[Math.floor(Math.random() * top.length)] || bottles[0];
  }

  /** The bottles of one round. Their pictures start to load, so that they are there when it begins. */
  function pickRound(bottles) {
    const precious = pickPrecious([...bottles]);
    const rest = shuffled(bottles.filter((b) => b !== precious)).slice(0, PER_ROUND - 1);
    for (const { picture } of [...rest, precious]) if (picture) loadPicture(picture);
    return { precious, rest };
  }

  function newRound({ precious, rest }, mode) {
    return {
      mode, // 'title' | 'play' | 'over'
      time: 0,
      total: rest.length + 1,
      queue: [...rest],
      precious,
      slots: Array.from({ length: SLOTS }, () => ({ bottle: null, born: 0, freeAt: 0 })),
      pushed: 0,
      zoomiesAt: [Math.round(rest.length * 0.35), Math.round(rest.length * 0.72)],
      falling: [], shards: [], puddles: [], words: [],
      caught: [], broken: [],
      banner: null,
      inDanger: null, // the bottle the cat is after: its name is on the wall
      shake: 0,
      cat: { x: -60, dir: 1, step: 0, stare: false, paw: null },
      turn: { kind: 'think', until: 0.9 },
      lastSlot: 3,
      endAt: null,
    };
  }

  const isFilled = (slot) => slot.bottle && s.time - slot.born > 0.25;
  const say = (text, seconds) => { s.banner = { text, until: s.time + seconds }; };

  function push(index, { seconds, drift }) {
    const slot = s.slots[index];
    const y = shelfY() - 31 * SIZE;
    s.falling.push({
      bottle: slot.bottle, x: slotX(index), y,
      vx: clamp(slotX(index) + drift, 34, W - 34) / seconds - slotX(index) / seconds,
      vy: 0, gravity: (2 * (rimY() - y)) / seconds ** 2,
      angle: 0, spin: random(1.5, 5) * (Math.random() < 0.5 ? -1 : 1), missed: false,
    });
    slot.bottle = null;
    slot.freeAt = s.time + 0.6;
    s.pushed += 1;
    s.lastSlot = index;
    tone(190, 130, 0.07, { type: 'triangle', volume: 0.12 });
  }

  const progress = () => s.pushed / s.total;
  const usualFall = () => ({ seconds: lerp(1.05, 0.78, progress()), drift: random(-26, 26) });
  const walkTo = (x, seconds, next) => ({ kind: 'walk', from: s.cat.x, to: x, start: s.time, seconds, next });

  /** What the cat does next. */
  function decide() {
    const filled = s.slots.map((slot, i) => (isFilled(slot) ? i : -1)).filter((i) => i >= 0);

    if (s.zoomiesAt.length && s.pushed >= s.zoomiesAt[0] && filled.length >= 5) {
      if (s.falling.length) return { kind: 'think', until: s.time + 0.05 };
      s.zoomiesAt.shift();
      const fromLeft = s.cat.x < W / 2;
      say('ZOOMIES!', 2);
      s.inDanger = null;
      meow();
      return walkTo(fromLeft ? -20 : W + 20, 1, { kind: 'zoom', dir: fromLeft ? 1 : -1, speed: s.zoomiesAt.length ? 250 : 310 });
    }

    if (filled.length) {
      const reach = lerp(4, SLOTS, progress());
      const near = filled.filter((i) => i !== s.lastSlot && Math.abs(i - s.lastSlot) <= reach);
      const choice = near.length ? near : filled;
      const index = choice[Math.floor(Math.random() * choice.length)];
      s.inDanger = s.slots[index].bottle;
      return walkTo(slotX(index), lerp(0.5, 0.27, progress()), { kind: 'push', index, seconds: 0.13 });
    }

    const allGone = !s.queue.length && !s.falling.length && s.slots.every((slot) => !slot.bottle);
    if (allGone && s.pushed === s.total - 1) {
      const middle = (SLOTS - 1) / 2;
      Object.assign(s.slots[middle], { bottle: s.precious, born: s.time });
      s.inDanger = s.precious;
      return walkTo(slotX(middle) - 30, 1.4, { kind: 'stare', index: middle, seconds: 2.6 });
    }
    return { kind: 'think', until: s.time + 0.1 };
  }

  function updateCat(dt) {
    const { cat, turn } = s;
    cat.paw = null;
    if (turn.kind === 'think') {
      if (s.time >= turn.until && s.mode === 'play' && !(turn.landed && s.falling.length)) s.turn = decide();
      return;
    }
    if (turn.kind === 'walk') {
      const t = (s.time - turn.start) / turn.seconds;
      const x = lerp(turn.from, turn.to, t * t * (3 - 2 * t));
      if (Math.abs(turn.to - turn.from) > 2) cat.dir = Math.sign(turn.to - turn.from);
      cat.step += Math.abs(x - cat.x) * 0.09;
      cat.x = x;
      if (t >= 1) {
        s.turn = { ...turn.next, start: s.time };
        if (turn.next.kind === 'stare') {
          cat.dir = 1;
          meow();
          say('Not that one.', 2.4);
        }
      }
      return;
    }
    if (turn.kind === 'zoom') {
      cat.dir = turn.dir;
      const from = cat.x;
      cat.x += turn.dir * turn.speed * dt;
      cat.step += turn.speed * dt * 0.09;
      // Only what it passes now: a bottle that was put back behind the cat stays.
      s.slots.forEach((slot, i) => {
        const passed = (from - slotX(i)) * turn.dir <= 0 && (cat.x - slotX(i)) * turn.dir > 0;
        if (passed && isFilled(slot)) push(i, { seconds: 1.3, drift: 0 });
      });
      if (cat.x < -20 || cat.x > W + 20) s.turn = { kind: 'think', until: s.time + 0.1, landed: true };
      return;
    }
    // 'push' and 'stare': a paw on the bottle. In the stare it goes back twice first.
    const t = (s.time - turn.start) / turn.seconds;
    const last = turn.kind === 'stare';
    cat.stare = last;
    cat.paw = { index: turn.index, lean: last ? (t < 0.85 ? Math.max(0, Math.sin(t * 15)) * 0.35 : 1) : t };
    if (t >= 1) {
      push(turn.index, last ? { seconds: 0.95, drift: random(70, 135) * (Math.random() < 0.5 ? -1 : 1) } : usualFall());
      s.turn = { kind: 'think', until: s.time + 0.02 };
    }
  }

  function smash(f) {
    const look = lookOf(f.bottle);
    const y = floorY() + random(16, 58);
    s.broken.push(f.bottle);
    s.puddles.push({ x: f.x, y, r: random(20, 31), color: look.wine });
    for (let i = 0; i < 16; i++) {
      s.shards.push({ x: f.x, y, floor: y + random(-6, 8), vx: random(-170, 170), vy: random(-330, -80), size: random(3, 8), angle: random(0, 6), color: i % 3 ? look.glass : look.wine });
    }
    const dear = f.bottle === s.precious;
    s.words.push({ text: nameOf(f.bottle, 34), price: priceOf(f.bottle), color: '#ffffff', x: f.x, y: y - 58 - (s.words.length % 4) * 32, age: 0, life: dear ? 2.4 : 1.3 });
    s.shake = calm.matches ? 0 : (dear ? 14 : 6);
    crash();
    navigator.vibrate?.(dear ? 200 : 40);
  }

  function update(dt) {
    s.time += dt;
    for (const slot of s.slots) {
      if (!slot.bottle && s.queue.length && s.time > slot.freeAt) Object.assign(slot, { bottle: s.queue.shift(), born: s.time });
    }

    if (keys.left || keys.right) basket.target = clamp(basket.target + (keys.right - keys.left) * 620 * dt, EDGE, W - EDGE);
    basket.x += (basket.target - basket.x) * Math.min(1, dt * 18);
    basket.squash = Math.max(0, basket.squash - dt * 5);
    s.shake = Math.max(0, s.shake - dt * 30);

    updateCat(dt);

    s.falling = s.falling.filter((f) => {
      const before = f.y;
      f.vy += f.gravity * dt;
      f.x += f.vx * dt;
      f.y += f.vy * dt;
      f.angle += f.spin * dt;
      if (before < rimY() && f.y >= rimY() && Math.abs(f.x - basket.x) < CATCH) {
        s.caught.push(f.bottle);
        basket.squash = 1;
        s.words.push({ text: nameOf(f.bottle, 34), price: '', color: '#d8f05a', x: basket.x, y: rimY() - 34 - (s.caught.length % 3) * 20, age: 0, life: 1 });
        plonk();
        return false;
      }
      if (f.y < floorY() + 18) return true;
      smash(f);
      return false;
    });

    for (const p of s.shards) {
      if (p.y >= p.floor && p.vy > 0) continue;
      p.vy += 1100 * dt;
      p.x += p.vx * dt;
      p.y = Math.min(p.floor, p.y + p.vy * dt);
      p.angle += dt * 8;
    }
    for (const word of s.words) word.age += dt;
    s.words = s.words.filter((word) => word.age < word.life);

    if (s.mode === 'play' && s.caught.length + s.broken.length === s.total) {
      s.endAt ??= s.time + 1.8;
      if (s.time >= s.endAt) finish();
    }
  }

  /* ---------- Drawing ---------- */

  function shape(fill, width = 2.5) {
    if (fill) { c.fillStyle = fill; c.fill(); }
    if (width) { c.lineWidth = width; c.strokeStyle = INK; c.stroke(); }
  }

  const PICTURE_HEIGHT = 220;
  const pictures = new Map(); // address → a canvas with the bottle cut out, or null: then it is drawn

  /**
   * The bottle in a picture, without the empty space around it and with the ink line that
   * everything here has. Null when it does not look like one bottle on nothing: a photo
   * with its background, or a label alone, would fall as a rectangle.
   */
  function cutOut(image) {
    const sheet = document.createElement('canvas');
    const height = Math.min(400, image.naturalHeight);
    sheet.height = height;
    sheet.width = Math.max(1, Math.round((image.naturalWidth * height) / image.naturalHeight));
    const s2d = sheet.getContext('2d', { willReadFrequently: true });
    s2d.drawImage(image, 0, 0, sheet.width, height);
    const { data } = s2d.getImageData(0, 0, sheet.width, height);
    const isThere = (x, y) => data[(y * sheet.width + x) * 4 + 3] > 60;
    let [left, top, right, bottom] = [sheet.width, height, -1, -1];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < sheet.width; x++) {
        if (!isThere(x, y)) continue;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
    const [w, h] = [right - left + 1, bottom - top + 1];
    if (h < 40 || h / w < 2.2 || h / w > 6.5 || isThere(left, top) || isThere(right, top)) return null;

    const line = 6;
    const out = document.createElement('canvas');
    out.height = PICTURE_HEIGHT;
    const inner = PICTURE_HEIGHT - 2 * line;
    const width = (w * inner) / h;
    out.width = Math.round(width + 2 * line);
    const o = out.getContext('2d');
    const put = (dx, dy) => o.drawImage(sheet, left, top, w, h, line + dx, line + dy, width, inner);
    for (let i = 0; i < 16; i++) put(Math.cos((i * Math.PI) / 8) * line, Math.sin((i * Math.PI) / 8) * line);
    o.globalCompositeOperation = 'source-in';
    o.fillStyle = INK;
    o.fillRect(0, 0, out.width, out.height);
    o.globalCompositeOperation = 'source-over';
    put(0, 0);
    return out;
  }

  function loadPicture(address) {
    if (pictures.has(address)) return;
    pictures.set(address, null);
    const image = new Image();
    image.onload = () => pictures.set(address, cutOut(image));
    image.src = address;
  }

  function drawBottle(bottle, x, y, angle = 0, size = 1) {
    const look = lookOf(bottle);
    const picture = bottle.picture && pictures.get(bottle.picture);
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.scale(size, size);
    if (picture) {
      const width = (picture.width * 64) / PICTURE_HEIGHT;
      c.drawImage(picture, -width / 2, -32, width, 64);
      c.restore();
      return;
    }
    c.beginPath();
    c.moveTo(-9, 31);
    c.lineTo(-9, -3);
    c.quadraticCurveTo(-9, -11, -4, -15);
    c.lineTo(-4, -31);
    c.lineTo(4, -31);
    c.lineTo(4, -15);
    c.quadraticCurveTo(9, -11, 9, -3);
    c.lineTo(9, 31);
    c.closePath();
    shape(look.glass);
    c.beginPath();
    c.rect(-4, -31, 8, 12);
    shape(look.foil, 2);
    c.beginPath();
    c.rect(-9, 4, 18, 16);
    shape('#fffdf4', 1.5);
    c.fillStyle = look.foil === '#ffffff' ? look.wine : look.foil;
    c.fillRect(-5, 9, 10, 3);
    c.restore();
  }

  function drawCat() {
    const { x, dir, step, stare, paw } = s.cat;
    const y = shelfY();
    const swing = Math.sin(step) * 9;
    c.save();
    c.translate(x, y);
    c.scale(dir, 1);
    c.strokeStyle = c.fillStyle = INK;
    c.lineCap = 'round';
    c.lineWidth = 9;
    for (const [at, move] of [[-24, swing], [-15, -swing], [17, -swing], [26, swing]]) {
      c.beginPath();
      c.moveTo(at, -44);
      c.lineTo(at + move, -4);
      c.stroke();
    }
    c.lineWidth = 8;
    c.beginPath();
    c.moveTo(-32, -54);
    c.bezierCurveTo(-58, -56, -44, -92, -58 + Math.sin(s.time * 3) * 9, -106);
    c.stroke();
    c.beginPath();
    c.ellipse(0, -52, 38, 19, 0, 0, 7);
    c.fill();
    const headX = stare ? 26 : 36;
    c.beginPath();
    c.arc(headX, -78, 19, 0, 7);
    c.fill();
    for (const side of [-1, 1]) {
      c.beginPath();
      c.moveTo(headX + side * 18, -84);
      c.lineTo(headX + side * 15, -108);
      c.lineTo(headX + side * 2, -94);
      c.fill();
    }
    // It looks where it goes, and at you before it pushes the last one.
    const eyes = stare ? [[-8, 6.5], [8, 6.5]] : [[-1, 5], [11, 5]];
    for (const [at, r] of eyes) {
      c.fillStyle = '#d8f05a';
      c.beginPath();
      c.arc(headX + at, -80, r, 0, 7);
      c.fill();
      c.fillStyle = INK;
      c.beginPath();
      c.ellipse(headX + at + (stare ? 0 : 1.5), -80, stare ? 1.6 : 2.2, r - 1, 0, 0, 7);
      c.fill();
    }
    c.restore();
    if (paw) {
      c.strokeStyle = INK;
      c.lineWidth = 10;
      c.lineCap = 'round';
      c.beginPath();
      c.moveTo(x + dir * 18, y - 56);
      c.lineTo(slotX(paw.index) + paw.lean * 6, y - 60);
      c.stroke();
    }
  }

  function drawBasket() {
    const y = rimY();
    c.save();
    c.translate(basket.x, y + basket.squash * 5);
    c.scale(1 + basket.squash * 0.08, 1 - basket.squash * 0.12);
    s.caught.slice(-5).forEach((bottle, i) => drawBottle(bottle, -26 + i * 13, 8, (i - 2) * 0.14, 0.8));
    c.beginPath();
    c.moveTo(-46, 0);
    c.lineTo(-36, 40);
    c.lineTo(36, 40);
    c.lineTo(46, 0);
    c.closePath();
    shape('#fff3d1', 3);
    c.save();
    c.clip();
    c.beginPath();
    for (let i = -100; i < 100; i += 15) {
      c.moveTo(i, 0); c.lineTo(i + 40, 40);
      c.moveTo(i + 40, 0); c.lineTo(i, 40);
    }
    shape(null, 1.5);
    c.restore();
    c.beginPath();
    c.roundRect(-50, -6, 100, 12, 6);
    shape('#ffffff', 3);
    c.restore();
  }

  function write(text, x, y, size, { align = 'center', color = INK, edge = null } = {}) {
    c.font = `900 ${size}px ${FONT}`;
    c.textAlign = align;
    if (edge) {
      c.lineWidth = size / 3.5;
      c.lineJoin = 'round';
      c.strokeStyle = edge;
      c.strokeText(text, x, y);
    }
    c.fillStyle = color;
    c.fillText(text, x, y);
  }

  /** The year of each bottle, on a tag at the edge of the shelf as in a shop. */
  function drawTags() {
    s.slots.forEach(({ bottle }, i) => {
      if (!bottle?.vintage) return;
      c.beginPath();
      c.roundRect(slotX(i) - 20, shelfY() + 5, 40, 19, 3);
      shape('#fffdf4', 2);
      write(String(bottle.vintage).slice(0, 4), slotX(i), shelfY() + 19.5, 14);
    });
  }

  /** Whose bottle is about to go: large on the wall, behind what falls. */
  function drawName(bottle) {
    const y = H * 0.5;
    const fitted = (text, size) => {
      c.font = `900 ${size}px ${FONT}`;
      return Math.min(size, (size * (W - 36)) / c.measureText(text).width);
    };
    const title = cut(bottle.producer || bottle.name || '', 40);
    const below = [bottle.producer && cut(bottle.name || '', 34), priceOf(bottle)].filter(Boolean).join('  ·  ');
    const color = '#7d5200';
    if (bottle.vintage) write(String(bottle.vintage), W / 2, y, 24, { color });
    write(title, W / 2, y + 36, fitted(title, 36), { color });
    if (below) write(below, W / 2, y + 62, fitted(below, 18), { color });
  }

  function draw() {
    const ratio = canvas.width / W;
    const jolt = s.shake ? [random(-s.shake, s.shake) / 2, random(-s.shake, s.shake) / 2] : [0, 0];
    c.setTransform(ratio, 0, 0, ratio, jolt[0] * ratio, jolt[1] * ratio);
    c.fillStyle = WALL;
    c.fillRect(-20, -20, W + 40, H + 40);
    c.fillStyle = FLOOR;
    c.fillRect(-20, floorY(), W + 40, 200);
    c.fillStyle = INK;
    c.fillRect(-20, floorY(), W + 40, 3);

    for (const p of s.puddles) {
      c.fillStyle = p.color;
      c.beginPath();
      c.ellipse(p.x, p.y, p.r, p.r * 0.36, 0, 0, 7);
      c.ellipse(p.x + p.r * 0.8, p.y + 4, p.r * 0.45, p.r * 0.18, 0, 0, 7);
      c.fill();
    }

    drawCat();
    const y = shelfY();
    s.slots.forEach((slot, i) => {
      if (!slot.bottle) return;
      const grown = clamp((s.time - slot.born) / 0.2, 0, 1);
      const lean = s.cat.paw?.index === i ? s.cat.paw.lean * 0.3 : 0;
      drawBottle(slot.bottle, slotX(i), y - 31 * SIZE * grown, lean, SIZE * grown || 0.01);
      if (slot.bottle === s.precious) write('★', slotX(i) + 26, y - 58 + Math.sin(s.time * 6) * 4, 20, { color: '#ffffff', edge: INK });
    });
    c.beginPath();
    c.rect(-10, y, W + 20, 14);
    shape('#c4743a', 3);
    for (const x of [62, W - 62]) {
      c.beginPath();
      c.moveTo(x - 10, y + 14);
      c.lineTo(x + 10, y + 14);
      c.lineTo(x, y + 36);
      c.closePath();
      shape('#c4743a', 3);
    }

    drawTags();
    if (s.inDanger) drawName(s.inDanger);

    for (const p of s.shards) {
      c.save();
      c.translate(p.x, p.y);
      c.rotate(p.angle);
      c.fillStyle = p.color;
      c.beginPath();
      c.moveTo(-p.size / 2, p.size / 2);
      c.lineTo(p.size / 2, p.size / 3);
      c.lineTo(0, -p.size / 2);
      c.fill();
      c.restore();
    }

    if (s.mode === 'play') drawBasket();
    for (const f of s.falling) drawBottle(f.bottle, f.x, f.y, f.angle, SIZE);

    for (const word of s.words) {
      c.font = `900 14px ${FONT}`;
      const half = Math.min(W / 2 - 8, c.measureText(word.text).width / 2 + 4);
      const x = clamp(word.x, half + 4, W - half - 4);
      c.globalAlpha = clamp((word.life - word.age) * 4, 0, 1);
      write(word.text, x, word.y - word.age * 26, 14, { color: word.color, edge: INK });
      if (word.price) write(word.price, x, word.y + 15 - word.age * 26, 13, { color: WALL, edge: INK });
      c.globalAlpha = 1;
    }

    if (s.mode === 'play') {
      write(`Saved ${s.caught.length}`, 14, 30, 19, { align: 'left' });
      write(`Broken ${s.broken.length}`, W - 14, 30, 19, { align: 'right' });
      const lost = worthOf(s.broken);
      if (lost) write(lost, W - 14, 50, 15, { align: 'right' });
      write(`${s.total - s.pushed} to go`, 14, 50, 15, { align: 'left' });
    }
    if (s.banner && s.time < s.banner.until) write(s.banner.text, W / 2, H * 0.43, 42, { color: '#ffffff', edge: INK });
  }

  /* ---------- Screens ---------- */

  function verdict(broken, total) {
    const part = broken / total;
    if (!broken) return 'Not a single one. The cat is furious.';
    if (part < 0.15) return 'The cat expected more of itself.';
    if (part < 0.35) return 'The cat is not sorry.';
    if (part < 0.6) return 'The cat is very pleased with you.';
    return 'The cat thinks you work well together.';
  }

  function finish() {
    s.mode = 'over';
    s.inDanger = null;
    s.cat.stare = true;
    const { broken, total, precious } = s;
    const rows = [...broken].sort((a, b) => (b.price || 0) - (a.price || 0));
    const worth = worthOf(broken);
    if (total === 1) $('headline').textContent = broken.length ? 'You broke your only bottle' : 'You saved your only bottle';
    else $('headline').textContent = broken.length ? `You broke ${broken.length} of ${total} bottles` : `You saved all ${total} bottles`;
    $('worth').textContent = worth && `Worth ${worth}`;
    $('precious').textContent = broken.includes(precious)
      ? `Among them the ${nameOf(precious)}, the one you were saving.`
      : `But you saved the ${nameOf(precious)}. The cat will remember that.`;
    $('verdict').textContent = verdict(broken.length, total);
    const shown = rows.filter((b) => b !== precious).slice(0, 4);
    const left = rows.length - shown.length - (broken.includes(precious) ? 1 : 0);
    const lines = shown.map((b) => [nameOf(b), priceOf(b)]);
    if (left > 0) lines.push([`and ${left} more`, '']);
    $('broken').replaceChildren(...lines.map((cells) => {
      const row = document.createElement('li');
      row.append(...cells.map((text) => Object.assign(document.createElement('span'), { textContent: text })));
      return row;
    }));
    $('result').hidden = false;
    $('mute').hidden = true;
    $('headline').focus();
    next = pickRound(playing);
  }

  let playing = window.MADE_UP_BOTTLES;
  let next = null; // the bottles of the round to come

  /** Put these bottles on the shelf, on the first page too. */
  function use(bottles) {
    playing = bottles;
    next = pickRound(playing);
    if (s?.mode === 'play') return;
    s = newRound(next, 'title');
    s.turn = walkTo(W / 2 + 40, 2.5, { kind: 'think', until: 0 });
  }

  function start() {
    try { audio ??= new AudioContext(); audio.resume(); } catch { /* no sound on this device */ }
    $('title').hidden = $('result').hidden = true;
    $('mute').hidden = false;
    document.activeElement?.blur();
    s = newRound(next, 'play');
  }

  function fit() {
    const width = Math.min(innerWidth, (innerHeight * W) / 620);
    H = clamp((innerHeight * W) / width, 620, 860);
    const height = (width * H) / W;
    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    const ratio = Math.min(devicePixelRatio || 1, 2.5);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    document.body.style.setProperty('--floor-y', `${(innerHeight - height) / 2 + (floorY() * width) / W}px`);
  }

  const showMute = () => {
    $('mute').textContent = muted ? 'Sound off' : 'Sound on';
    $('mute').setAttribute('aria-pressed', String(muted));
  };
  $('mute').addEventListener('click', () => {
    muted = !muted;
    try { localStorage.setItem('butterfingers-muted', muted ? '1' : '0'); } catch { /* not remembered then */ }
    showMute();
    $('mute').blur();
  });
  $('start').addEventListener('click', () => start());
  $('again').addEventListener('click', () => start());

  const follow = (event) => {
    const box = stage.getBoundingClientRect();
    basket.target = clamp(((event.clientX - box.left) / box.width) * W, EDGE, W - EDGE);
  };
  addEventListener('pointermove', follow);
  addEventListener('pointerdown', follow);
  const press = (down) => (event) => {
    if (event.key === 'ArrowLeft') keys.left = down;
    else if (event.key === 'ArrowRight') keys.right = down;
    else return;
    event.preventDefault();
  };
  addEventListener('keydown', press(true));
  addEventListener('keyup', press(false));
  addEventListener('blur', () => { keys.left = keys.right = false; });
  addEventListener('resize', fit);

  let before = performance.now();
  function frame(now) {
    // A hidden tab gets no frames, so the round waits; the cap keeps it from jumping afterwards.
    update(Math.min((now - before) / 1000, 1 / 30));
    before = now;
    draw();
    requestAnimationFrame(frame);
  }

  fit();
  showMute();
  use(playing);
  requestAnimationFrame(frame);

  window.Butterfingers = { use, start, get round() { return s; }, get catchLine() { return rimY(); } };
})();
