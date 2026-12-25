const $ = id => document.getElementById(id);
const CHUNK = 20; // videos removed per request
const DEFAULT_SIZE = 5; // random popular videos per channel, until the parent picks another number
const MAX_SIZE = 30; // half of the 60 popular videos we read, so a refresh can still find a whole new set
const info = new Map();
const selected = new Set();
let ids = [];
let profiles = [];
let loadedKid = null; // the profile the list on screen belongs to
let watched = null; // made-for-kids channels found in the watch history, most watched first
let refreshing = false;

// Saved in this browser for each profile:
//   channels: [{ id, name, size: how many videos it gets, picks: the last set added, skip: picks the parent removed by hand }]
//   size: how many videos a newly added channel gets
//   order: the list in the order shown here (YouTube returns it sorted by video ID, which says nothing)
//   pending: a refresh or channel add that has started but not finished: { remove, order, done, notes }
const emptyState = () => ({ channels: [], size: DEFAULT_SIZE, order: [], pending: null });
let state = emptyState();
const save = () => chrome.storage.local.set({ ['kid:' + loadedKid]: state });

let statusLine = 'status'; // where messages go; the history check has its own line under its button
function status(text, isError = false) {
  $(statusLine).textContent = text;
  $(statusLine).classList.toggle('error', isError);
}

// One operation at a time; everything is disabled while it runs.
async function run(message, work, line = 'status') {
  statusLine = line;
  const controls = () => document.querySelectorAll('button:not(.tab), select, input'); // tabs only look, so stay usable
  controls().forEach(c => (c.disabled = true));
  status(message);
  try {
    await work();
  } catch (e) {
    status(e.message === 'SIGNED_OUT'
      ? 'Sign in at families.youtube.com with your parent account, then press Reload.'
      : e.message, true);
  } finally {
    statusLine = 'status';
    controls().forEach(c => (c.disabled = false));
    updateBatch();
    $('refresh').textContent = state.pending ? 'Finish refresh' : 'Refresh videos';
  }
}

// First click asks, second click (within 4 seconds) acts. Returns a function that cancels the question.
function confirmable(btn, label, question, act) {
  let timer;
  const reset = () => {
    clearTimeout(timer);
    btn.classList.remove('confirm');
    btn.textContent = label();
  };
  btn.onclick = () => {
    if (btn.classList.contains('confirm')) { reset(); return act(); }
    btn.classList.add('confirm');
    btn.textContent = question();
    timer = setTimeout(reset, 4000);
  };
  reset();
  return reset;
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const count = () => `${plural(ids.length, 'approved video')}.`;
const titleOf = id => `"${info.get(id)?.title || id}"`;

// ---- Approved videos ----

function link(href, text) {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = text;
  return a;
}

function row(id) {
  const li = document.createElement('li');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.value = id;
  box.checked = selected.has(id);
  box.onchange = () => { box.checked ? selected.add(id) : selected.delete(id); updateBatch(); };
  const thumb = link('https://www.youtube.com/watch?v=' + id, '');
  thumb.className = 'thumb';
  thumb.tabIndex = -1; // the title below is the same link
  thumb.setAttribute('aria-hidden', 'true');
  const img = document.createElement('img');
  img.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  img.alt = '';
  img.loading = 'lazy';
  thumb.append(img);
  const text = document.createElement('div');
  const title = link('https://www.youtube.com/watch?v=' + id, id);
  title.className = 'title';
  const channel = document.createElement('small');
  box.setAttribute('aria-label', 'Select ' + id);
  const fill = i => {
    title.textContent = title.title = i.title || `Title unavailable (${id})`;
    channel.textContent = i.channel || '';
    box.setAttribute('aria-label', 'Select ' + title.textContent);
  };
  if (info.has(id)) fill(info.get(id));
  text.append(title, channel);

  const btn = document.createElement('button');
  btn.type = 'button';
  confirmable(btn, () => 'Remove', () => 'Really remove?', () => removeVideo(id));
  li.append(thumb, box, text, btn);
  return { li, fill };
}

function updateBatch() {
  resetBatch();
  $('batch').hidden = !ids.length;
  $('tabVideos').textContent = `Videos (${ids.length})`;
  $('removeSelected').disabled = !selected.size;
  $('all').checked = ids.length > 0 && selected.size === ids.length;
  $('all').indeterminate = selected.size > 0 && selected.size < ids.length;
}

function render() {
  for (const id of selected) if (!ids.includes(id)) selected.delete(id);
  updateBatch();
  const rows = ids.map(id => ({ id, ...row(id) }));
  $('list').replaceChildren(...rows.map(r => r.li));
  renderChannels();
  renderWatched();
  const todo = rows.filter(r => !info.has(r.id));
  const worker = async () => {
    for (let r; (r = todo.shift());) { info.set(r.id, await getVideoInfo(r.id)); r.fill(info.get(r.id)); }
  };
  for (let i = 0; i < 6; i++) worker();
}

// Shows the list YouTube returned, in our saved order with anything new on top.
async function show(list) {
  const kept = state.order.filter(id => list.includes(id));
  ids = [...list.filter(id => !kept.includes(id)), ...kept];
  state.order = ids;
  await save();
  render();
}

async function load() {
  const kid = $('profile').value;
  loadedKid = null;
  ids = [];
  state = emptyState();
  selected.clear();
  render();
  $('wholeChannels').replaceChildren();
  countWhole(null);
  const p = profiles.find(x => x.id === kid);
  $('notice').hidden = p.approvedOnly;
  $('notice').textContent = p.approvedOnly ? '' : `${p.name}'s YouTube Kids is set to "${p.setting}", not approved content only, `
    + `so ${p.name} can watch more than this list. Change it in Family Center: ${p.name} > What they can watch > Content setting. Then press Reload.`;
  const list = await getVideoIds(kid);
  const key = 'kid:' + kid;
  state = { ...emptyState(), ...(await chrome.storage.local.get(key))[key] };
  for (const c of state.channels) c.size ??= DEFAULT_SIZE; // saved before channels had their own number
  loadedKid = kid;
  await show(list);
  await showWhole();
  status(state.pending
    ? `The last shuffle did not finish. Press "Finish refresh" to complete it. ${count()}`
    : count());
}

async function start() {
  profiles = await getProfiles();
  if (!profiles.length) throw new Error('No YouTube Kids profiles found on this account.');
  const previous = $('profile').value;
  $('profile').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
  if (profiles.some(p => p.id === previous)) $('profile').value = previous;
  await load();
}

// The parent took these out by hand, so an unfinished or later refresh must not bring them back.
function forget(removed) {
  for (const c of state.channels) c.skip.push(...c.picks.filter(id => removed.includes(id)));
  if (state.pending) dropFromPending(removed);
}

function dropFromPending(removed) {
  const p = state.pending;
  p.done = p.order.slice(0, p.done).filter(id => !removed.includes(id)).length;
  p.order = p.order.filter(id => !removed.includes(id));
}

function removeVideo(id) {
  const name = titleOf(id);
  return run(`Removing ${name}…`, async () => {
    const list = await changeVideos(loadedKid, [id], false);
    forget([id]);
    await show(list);
    status(`Removed ${name}. ${count()}`);
  });
}

function removeSelected() {
  const all = ids.filter(id => selected.has(id));
  return run('Removing…', async () => {
    let list = ids;
    try {
      for (let i = 0; i < all.length; i += CHUNK) {
        const part = all.slice(i, i + CHUNK);
        status(`Removing ${i + 1}–${i + part.length} of ${all.length}…`);
        list = await changeVideos(loadedKid, part, false);
      }
    } catch (e) {
      // Some may already be gone. Show the real list; whatever is left stays ticked.
      let reread = true;
      try { list = await getVideoIds(loadedKid); } catch { reread = false; /* keep the last list we read */ }
      const gone = all.filter(id => !list.includes(id));
      forget(gone);
      await show(list);
      if (!reread || e.message === 'SIGNED_OUT') throw e;
      throw new Error(`Removed ${gone.length} of ${all.length}. ${e.message}`);
    }
    forget(all);
    await show(list);
    status(`Removed ${plural(all.length, 'video')}. ${count()}`);
  });
}

const resetBatch = confirmable($('removeSelected'),
  () => (selected.size ? `Remove selected (${selected.size})` : 'Remove selected'),
  () => `Really remove ${selected.size}?`, removeSelected);
$('all').onchange = e => {
  selected.clear();
  if (e.target.checked) ids.forEach(id => selected.add(id));
  document.querySelectorAll('#list input').forEach(b => (b.checked = selected.has(b.value)));
  updateBatch();
};

// ---- Channels: each one puts its own number of random popular videos in the approved list ----

function channelRow(id, name, detail, action) {
  const li = document.createElement('li');
  const text = document.createElement('div');
  const small = document.createElement('small');
  small.textContent = detail;
  text.append(link('https://www.youtube.com/channel/' + id, name), small);
  li.append(text, action);
  return li;
}

function sizeSelect(select, size, onPick) {
  select.replaceChildren(...Array.from({ length: MAX_SIZE }, (_, i) => new Option(i + 1)));
  select.value = size;
  select.onchange = () => { onPick(Number(select.value)); if (loadedKid) save(); };
}

function renderChannels() {
  sizeSelect($('newSize'), state.size, n => { state.size = n; renderWatched(); });
  $('noChannels').hidden = state.channels.length > 0;
  $('channels').replaceChildren(...state.channels.map(c => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const here = c.picks.filter(id => ids.includes(id)).length;
    confirmable(btn, () => 'Remove', () => `Remove it and ${plural(here, 'video')}?`, () => removeChannel(c));
    const size = document.createElement('select');
    size.setAttribute('aria-label', `Number of videos from ${c.name}`);
    const detail = () => (c.size === c.picks.length
      ? `${plural(here, 'video')} in the approved list`
      : `${plural(here, 'video')} now, ${c.size} after the next refresh`);
    const li = channelRow(c.id, c.name, detail(), btn);
    sizeSelect(size, c.size, n => { c.size = n; li.querySelector('small').textContent = detail(); });
    btn.before(size);
    return li;
  }));
}

// Random popular videos that are not approved already, not in the last set, and not removed by the parent.
function choose(channel, popular, taken) {
  const fresh = popular.filter(v => !taken.has(v.id) && !channel.picks.includes(v.id) && !channel.skip.includes(v.id));
  return shuffle(fresh).slice(0, channel.size).map(v => {
    taken.add(v.id);
    info.set(v.id, { title: v.title, channel: channel.name });
    return v.id;
  });
}

const shortOf = (c, picks) => `"${c.name}" only had ${plural(picks.length, 'new video')}.`;

function addChannel(getId) {
  if (!loadedKid) return status('The list has not loaded yet. Press Reload first.', true);
  return run('Looking up the channel…', async () => {
    const id = await getId();
    if (state.channels.some(c => c.id === id)) throw new Error('That channel is already added.');
    const { name, videos } = await getPopular(id);
    const channel = { id, name, size: state.size, picks: [], skip: [] };
    const approved = await getVideoIds(loadedKid);
    channel.picks = choose(channel, videos, new Set([...approved, ...(state.pending?.order || [])]));
    if (!channel.picks.length) throw new Error(`"${name}" has no popular videos that aren't already approved.`);
    state.channels.push(channel);
    // Mix the new videos in with everything else, or with whatever an unfinished shuffle still has to do.
    const p = state.pending;
    if (p) p.order = [...p.order.slice(0, p.done), ...shuffle([...p.order.slice(p.done), ...channel.picks])];
    else state.pending = { remove: [], order: shuffle([...approved, ...channel.picks]), done: 0, notes: [] };
    if (channel.picks.length < channel.size) state.pending.notes.push(shortOf(channel, channel.picks));
    await save();
    await applyPending(list => {
      const added = channel.picks.filter(v => list.includes(v)).length;
      if (added) {
        $('link').value = '';
        return `Added ${plural(added, 'video')} from "${name}" and shuffled the list.`;
      }
      state.channels = state.channels.filter(c => c !== channel);
      return `YouTube did not add any videos from "${name}".`;
    });
  });
}

function removeChannel(channel) {
  return run(`Removing "${channel.name}"…`, async () => {
    const here = channel.picks.filter(id => ids.includes(id));
    const list = here.length ? await changeVideos(loadedKid, here, false) : ids;
    if (state.pending) dropFromPending(channel.picks);
    state.channels = state.channels.filter(c => c !== channel);
    await show(list);
    status(`Removed "${channel.name}" and ${plural(here.length, 'video')}. ${count()}`);
  });
}

// ---- Whole channels: the channel itself is approved, like "+" in the YouTube Kids app ----

const channelInfos = new Map();

async function channelInfo(id) {
  if (!channelInfos.has(id)) {
    try {
      const meta = (await api('browse', { browseId: id }, { web: 'public' })).metadata?.channelMetadataRenderer;
      channelInfos.set(id, { name: meta?.title || id, avatar: meta?.avatar?.thumbnails?.[0]?.url || '' });
    } catch { return { name: id, avatar: '' }; }
  }
  return channelInfos.get(id);
}

function countWhole(n) {
  $('tabChannels').textContent = n === null ? 'Approved channels' : `Approved channels (${n})`;
  $('noWhole').hidden = n !== 0;
}

async function showWhole() {
  const approved = await getApprovedChannels(loadedKid);
  countWhole(approved.length);
  const rows = approved.map(id => {
    const btn = document.createElement('button');
    btn.type = 'button';
    confirmable(btn, () => 'Remove', () => 'Really remove?', () => removeWhole(id));
    const li = channelRow(id, id, 'Whole channel', btn);
    const img = document.createElement('img');
    img.alt = '';
    li.prepend(img);
    channelInfo(id).then(c => {
      li.querySelector('a').textContent = c.name;
      if (c.avatar) img.src = c.avatar;
    });
    return li;
  });
  $('wholeChannels').replaceChildren(...rows);
}

function showTab(channels) {
  $('channelPane').hidden = !channels;
  $('videoPane').hidden = channels;
  $('tabChannels').setAttribute('aria-pressed', String(channels));
  $('tabVideos').setAttribute('aria-pressed', String(!channels));
}
$('tabVideos').onclick = () => showTab(false);
$('tabChannels').onclick = () => showTab(true);

function removeWhole(id) {
  return run('Removing the channel…', async () => {
    await setChannelApproval(loadedKid, id, false);
    await showWhole();
    status('Removed the channel.');
  });
}

$('addWhole').onsubmit = e => {
  e.preventDefault();
  const url = parseChannel($('wholeLink').value);
  if (!loadedKid) return status('The list has not loaded yet. Press Reload first.', true);
  if (!url) return status("That doesn't look like a YouTube channel link.", true);
  run('Approving the channel…', async () => {
    const id = await findChannelId(url);
    if ((await getApprovedChannels(loadedKid)).includes(id)) throw new Error('That channel is already approved.');
    await setChannelApproval(loadedKid, id, true);
    $('wholeLink').value = '';
    await showWhole();
    showTab(true);
    status(`Approved "${(await channelInfo(id)).name}". Check it on your child's device (restart YouTube Kids first).`);
  });
};

// ---- Refresh videos ----

// Chooses everything before changing anything, then saves the plan so it can be resumed.
async function planRefresh() {
  const approved = await getVideoIds(loadedKid);
  const taken = new Set(approved);
  const remove = [];
  const notes = [];
  const sets = new Map();
  for (const c of state.channels) {
    status(`Choosing new videos from "${c.name}"…`);
    let picks = [];
    try {
      picks = choose(c, (await getPopular(c.id)).videos, taken);
    } catch (e) {
      if (e.message === 'SIGNED_OUT') throw e;
      notes.push(`Kept the old videos from "${c.name}" (${e.message}).`);
      continue;
    }
    if (!picks.length) { notes.push(`"${c.name}" has no new popular videos, so its old ones stay.`); continue; }
    if (picks.length < c.size) notes.push(shortOf(c, picks));
    remove.push(...c.picks);
    sets.set(c, picks);
  }
  const order = shuffle([...approved.filter(id => !remove.includes(id)), ...[...sets.values()].flat()]);
  if (!order.length) throw new Error('There is nothing to refresh yet. Add a channel or a video first.');
  for (const [c, picks] of sets) c.picks = picks;
  state.pending = { remove, order, done: 0, notes };
  await save();
}

// Takes each video out and adds it straight back in the new order, so the list is never empty.
async function finishRefresh(headline) {
  const p = state.pending;
  const now = new Set(await getVideoIds(loadedKid));
  const old = p.remove.filter(id => now.has(id));
  if (old.length) status(`Removing ${plural(old.length, 'old video')}…`);
  for (let i = 0; i < old.length; i += CHUNK) await sendChange(loadedKid, old.slice(i, i + CHUNK), false);

  while (p.done < p.order.length) {
    status(`Adding in the new order: ${p.done + 1} of ${p.order.length}. Keep this tab open…`);
    const id = p.order[p.done];
    if (now.has(id)) await sendChange(loadedKid, [id], false);
    await addOne(loadedKid, id);
    p.done++;
    await save();
  }

  status('Checking the list…');
  let list = await waitForList(loadedKid, p.order, p.remove);
  const missing = p.order.filter(id => !list.includes(id));
  const extra = p.remove.filter(id => list.includes(id));
  if (missing.length || extra.length) { // one more try
    for (const id of missing) await addOne(loadedKid, id);
    if (extra.length) await sendChange(loadedKid, extra, false);
    list = await waitForList(loadedKid, p.order, p.remove);
  }
  const lost = p.order.filter(id => !list.includes(id));
  const stuck = p.remove.filter(id => list.includes(id));
  const notes = [...p.notes];
  if (lost.length) notes.push(`YouTube did not add back: ${lost.map(titleOf).join(', ')}.`);
  if (stuck.length) notes.push(`Still listed: ${stuck.map(titleOf).join(', ')}.`);
  state.order = p.order;
  state.pending = null;
  const first = headline(list);
  await show(list);
  status([first, count(), ...notes].join(' '), lost.length + stuck.length > 0);
}

// Runs the saved plan. If it stops partway, the plan stays saved and the button becomes "Finish refresh".
async function applyPending(headline) {
  refreshing = true;
  try {
    await finishRefresh(headline);
  } catch (e) {
    if (!state.pending) throw e;
    try { await show(await getVideoIds(loadedKid)); } catch { /* keep what is on screen */ }
    throw e.message === 'SIGNED_OUT' ? e
      : new Error(`Stopped partway through the list. Press "Finish refresh" to continue. (${e.message})`);
  } finally {
    refreshing = false;
  }
}

$('refresh').onclick = () => {
  if (!loadedKid) return status('The list has not loaded yet. Press Reload first.', true);
  run('Refreshing…', async () => {
    const resuming = !!state.pending;
    if (!resuming) await planRefresh();
    await applyPending(() => (resuming ? 'Finished shuffling.' : 'Refreshed and shuffled.'));
  });
};
window.addEventListener('beforeunload', e => { if (refreshing) e.preventDefault(); });

// ---- Kids' channels in the parent's own watch history ----

function renderWatched() {
  $('watched').replaceChildren(...(watched || []).slice(0, 20).map(c => {
    let action;
    if (state.channels.some(x => x.id === c.id)) {
      action = document.createElement('small');
      action.textContent = 'Added';
    } else {
      action = document.createElement('button');
      action.type = 'button';
      action.textContent = `Add ${plural(state.size, 'video')}`;
      action.onclick = () => addChannel(async () => c.id);
    }
    return channelRow(c.id, c.name, `Watched ${plural(c.plays, 'time')}, ${plural(c.videos.size, 'different video')}`, action);
  }));
}

$('history').onclick = () => run('Reading your watch history…', async () => {
  const limit = Number($('historySize').value);
  const entries = await getHistory(limit, n => status(`Reading your watch history: ${n} videos…`));
  if (!entries.length) throw new Error('Your watch history is empty or turned off.');
  const unique = [...new Set(entries.map(e => e.id))];
  const todo = [...unique];
  const kids = new Set();
  let checked = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let id; (id = todo.shift());) {
      try { if (await isMadeForKids(id)) kids.add(id); } catch (e) {
        if (e.message === 'SIGNED_OUT') throw e;
        failed++;
      }
      status(`Finding videos made for kids: ${++checked} of ${unique.length}…`);
    }
  }));
  if (failed > unique.length / 4) throw new Error('YouTube stopped answering partway through. Try again in a few minutes.');

  const channels = new Map();
  for (const e of entries) {
    if (!kids.has(e.id)) continue;
    const c = channels.get(e.channelId) || { id: e.channelId, name: e.name, plays: 0, videos: new Set() };
    c.plays++;
    c.videos.add(e.id);
    channels.set(e.channelId, c);
  }
  watched = [...channels.values()].sort((a, b) => b.plays - a.plays || b.videos.size - a.videos.size);
  renderWatched();
  status(`${kids.size} of your last ${plural(unique.length, 'video')} were made for kids, from ${plural(watched.length, 'channel')}.`
    + (failed ? ` ${plural(failed, 'video')} could not be checked.` : ''));
}, 'historyStatus');

// ---- Adding by link ----

$('add').onsubmit = e => {
  e.preventDefault();
  const text = $('link').value;
  const channel = parseChannel(text);
  if (channel) return addChannel(() => findChannelId(channel));
  const id = parseVideoId(text);
  if (!id) return status("That doesn't look like a YouTube video or channel link.", true);
  if (!loadedKid) return status('The list has not loaded yet. Press Reload first.', true);
  if (ids.includes(id)) return status('That video is already approved.', true);
  run('Adding…', async () => {
    const i = await getVideoInfo(id);
    if (i.missing) throw new Error('YouTube could not find that video.');
    info.set(id, i);
    await show(await changeVideos(loadedKid, [id], true));
    $('link').value = '';
    status(`Added ${titleOf(id)}. ${count()}`);
  });
};
$('reload').onclick = () => run('Loading…', start);
$('profile').onchange = () => run('Loading…', load);
run('Loading…', start);
