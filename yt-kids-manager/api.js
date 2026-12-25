// Runs inside the signed-in families.youtube.com page (MAIN world). Must be self-contained.
// The Google session stays in that page; only the API response comes back here.
// opts.web: 'public' asks as a signed-out youtube.com visitor, 'me' as the signed-in parent on youtube.com.
// Without it the call goes out as Family Center, which is what the approved list needs.
async function callInPage(path, body, opts) {
  try {
    const cfg = window.ytcfg;
    if (!cfg || !cfg.get || !cfg.get('LOGGED_IN') || !cfg.get('INNERTUBE_CONTEXT')) {
      return { error: 'SIGNED_OUT' };
    }
    const headers = { 'Content-Type': 'application/json' };
    if (opts.mask) headers['X-Goog-FieldMask'] = opts.mask; // only send back this part of the response

    const cookie = n => {
      const m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'));
      return m && m[1];
    };
    if (opts.web !== 'public') {
      const sid = cookie('SAPISID') || cookie('__Secure-3PAPISID');
      if (!sid) return { error: 'SIGNED_OUT' };
      const ts = Math.floor(Date.now() / 1000);
      const digest = await crypto.subtle.digest('SHA-1',
        new TextEncoder().encode(`${ts} ${sid} ${location.origin}`));
      const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      headers['Authorization'] = `SAPISIDHASH ${ts}_${hash}`;
      headers['X-Origin'] = location.origin;
      headers['X-Goog-AuthUser'] = String(cfg.get('SESSION_INDEX') || 0);
    }

    let context;
    if (opts.web) {
      const day = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      context = { client: { clientName: 'WEB', clientVersion: `2.${day}.00.00`, hl: 'en', gl: 'US' } };
    } else {
      context = JSON.parse(JSON.stringify(cfg.get('INNERTUBE_CONTEXT')));
      context.client.hl = 'en'; // we read some labels, so always ask for them in English
      // Sent the way Family Center does. Without these the server answered 200 but the list did not change.
      context.client.kidsAppInfo = {
        ...(context.client.kidsAppInfo || {}),
        parentCurationMode: 'KIDS_PARENT_CURATION_MODE_CURATING'
      };
      if (opts.jars && opts.jars.length) {
        context.request = { ...(context.request || {}), consistencyTokenJars: opts.jars };
      }
    }
    const res = await fetch('/youtubei/v1/' + path + '?prettyPrint=false', {
      method: 'POST',
      credentials: opts.web === 'public' ? 'omit' : 'include',
      headers,
      body: JSON.stringify({ context, ...body })
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { error: `HTTP ${res.status}: ${(json && json.error && json.error.message) || 'request failed'}` };
    }
    if (!json) return { error: 'YouTube sent an unreadable response.' };
    return { json };
  } catch (e) {
    return { error: String(e) };
  }
}

const FAMILIES = 'https://families.youtube.com/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let jars = [];
let familyTabId = null;
let findingTab = null;

// Parallel calls share one lookup, so they never open more than one tab.
function getFamilyTab() {
  return (findingTab ||= lookUpFamilyTab().finally(() => { findingTab = null; }));
}

async function lookUpFamilyTab() {
  if (familyTabId !== null) {
    try { await chrome.tabs.get(familyTabId); return familyTabId; } catch { familyTabId = null; }
  }
  const open = (await chrome.tabs.query({ url: FAMILIES + '*' })).find(t => !t.discarded);
  const tab = open || await chrome.tabs.create({ url: FAMILIES, active: false, pinned: true });
  for (let i = 0; i < 40; i++) {
    const t = await chrome.tabs.get(tab.id);
    if (t.status === 'complete') {
      // After a sign-in redirect the URL is on another host, so it isn't visible to us.
      if (!t.url || !t.url.startsWith(FAMILIES)) throw new Error('SIGNED_OUT');
      familyTabId = tab.id;
      return familyTabId;
    }
    await sleep(500);
  }
  throw new Error('Family Center took too long to load.');
}

async function api(path, body = {}, opts = {}) {
  const tabId = await getFamilyTab();
  let result;
  try {
    [{ result }] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: callInPage, args: [path, body, { ...opts, jars }]
    });
  } catch (e) {
    familyTabId = null;
    throw new Error('Could not reach the Family Center tab. ' + e.message);
  }
  if (!result || result.error) {
    if (result && result.error === 'SIGNED_OUT') familyTabId = null;
    throw new Error(result ? result.error : 'No response from Family Center.');
  }
  const jar = result.json.responseContext && result.json.responseContext.consistencyTokenJar;
  if (jar && !opts.web) jars = [jar];
  return result.json;
}

// Every family member who has YouTube Kids, whether Family Center calls them a "YouTube Kids profile" or a
// "Kid Account" (a child with their own Google Account). Those already on approved content only come first.
async function getProfiles() {
  const dash = await api('kids/parent_tools_dashboard');
  const items = dash?.accounts?.listViewModel?.listItems || [];
  const found = await Promise.all(items.map(async i => {
    const id = [...find(i, 'kidGaiaId')][0];
    if (!id) return null;
    const row = i.listItemViewModel;
    let setting = null;
    try { setting = await getContentSetting(id); } catch (e) {
      if (e.message === 'SIGNED_OUT') throw e;
    }
    if (!setting && row?.subtitle?.content !== 'YouTube Kids profile') return null;
    return { id, name: row?.title?.content || 'Profile', setting, approvedOnly: !setting || /^Approved content only/i.test(setting) };
  }));
  return found.filter(Boolean).sort((a, b) => b.approvedOnly - a.approvedOnly);
}

// The YouTube Kids "Content setting" line on the "What they can watch" page, or null if they don't have YouTube Kids.
async function getContentSetting(kidGaiaId) {
  const path = 'kids/get_kids_settings_for_parent';
  const menu = await api(path, { kidGaiaId });
  const open = [...find(menu, 'parentToolsUserSettingsCommand')].find(c => /VIEWING_PERMISSIONS$/.test(c.pageUiType || ''));
  if (!open) return null;
  const page = await api(path, { kidGaiaId, params: open.params });
  const row = [...find(page, 'listItemViewModel')].find(v => JSON.stringify(v).includes('_EDIT_CORPUS_PREFERENCES'));
  return row?.subtitle?.content || null;
}

async function getVideoIds(kidGaiaId) {
  const r = await api('kids/get_parent_approved_content', { kidGaiaId });
  // An empty list may come back with the field missing.
  return (r.approvedContentItems || []).map(x => x.encryptedVideoId).filter(Boolean);
}

// Channels approved as a whole. The list records one as {"externalChannelId": "UC..."}.
async function getApprovedChannels(kidGaiaId) {
  const r = await api('kids/get_parent_approved_content', { kidGaiaId });
  return (r.approvedContentItems || []).map(x => x.externalChannelId).filter(Boolean);
}

async function setChannelApproval(kidGaiaId, channelId, approved) {
  await api('kids/update_parent_approved_content',
    { kidGaiaId, [approved ? 'addedItems' : 'removedItems']: [{ externalChannelId: channelId }] });
  // A 200 does not prove the change was applied, so re-read.
  for (let i = 0; i < 10; i++) {
    await sleep(1500);
    if ((await getApprovedChannels(kidGaiaId)).includes(channelId) === approved) return;
  }
  throw new Error('YouTube accepted the request, but the list did not change.');
}

// Sends the change without checking that it was applied.
function sendChange(kidGaiaId, videoIds, adding) {
  const item = videoIds.map(encryptedVideoId => ({ encryptedVideoId }));
  return api('kids/update_parent_approved_content',
    { kidGaiaId, ...(adding ? { addedItems: item } : { removedItems: item }) });
}

// Adds one video. False means YouTube refused this video; any other problem is thrown.
async function addOne(kidGaiaId, videoId) {
  try { await sendChange(kidGaiaId, [videoId], true); return true; } catch (e) {
    if (/^HTTP (400|403|404):/.test(e.message)) return false;
    throw e;
  }
}

// Re-reads the list until every video in `present` is there and every one in `absent` is gone, or gives up.
async function waitForList(kidGaiaId, present, absent, tries = 10) {
  let ids;
  for (let i = 0; i < tries; i++) {
    await sleep(1500);
    ids = await getVideoIds(kidGaiaId);
    if (present.every(id => ids.includes(id)) && !absent.some(id => ids.includes(id))) break;
  }
  return ids;
}

async function changeVideos(kidGaiaId, videoIds, adding) {
  await sendChange(kidGaiaId, videoIds, adding);
  // A 200 does not prove the change was applied, and it can take several seconds, so re-read.
  const ids = await waitForList(kidGaiaId, adding ? videoIds : [], adding ? [] : videoIds);
  if (videoIds.every(id => ids.includes(id) === adding)) return ids;
  throw new Error('YouTube accepted the request, but not every change showed up. Try Reload in a minute.');
}

function parseVideoId(text) {
  const ok = id => (/^[\w-]{11}$/.test(id || '') ? id : null);
  const raw = text.trim();
  if (ok(raw)) return raw;
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') return ok(u.pathname.split('/')[1]);
  if (host !== 'youtube.com' && host !== 'youtubekids.com') return null;
  const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/]+)/);
  return ok(m ? m[2] : u.searchParams.get('v'));
}

async function getVideoInfo(id) {
  const url = 'https://www.youtube.com/oembed?format=json&url=' +
    encodeURIComponent('https://www.youtube.com/watch?v=' + id);
  try {
    const r = await fetch(url, { credentials: 'omit' });
    if (r.status === 404 || r.status === 400) return { missing: true };
    if (!r.ok) return {};
    const j = await r.json();
    return { title: j.title, channel: j.author_name };
  } catch { return {}; }
}

// Every value stored under `key`, anywhere in a response.
function* find(o, key) {
  if (Array.isArray(o)) for (const v of o) yield* find(v, key);
  else if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      if (k === key) yield v;
      yield* find(v, key);
    }
  }
}
const nextPage = r => [...find([...find(r, 'continuationItemRenderer')], 'token')][0];

// The youtube.com address of a pasted channel link, @handle or channel ID, or null.
function parseChannel(text) {
  const raw = text.trim();
  if (/^UC[\w-]{22}$/.test(raw)) return 'https://www.youtube.com/channel/' + raw;
  if (/^@[^\s/?#]+$/.test(raw)) return 'https://www.youtube.com/' + raw;
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { return null; }
  if (!/^((www|m)\.)?youtube(kids)?\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(@[^/]+|(?:channel|c|user)\/[^/]+)/);
  return m && 'https://www.youtube.com/' + m[1];
}

async function findChannelId(url) {
  for (let hop = 0; hop < 2; hop++) {
    let r;
    try { r = await api('navigation/resolve_url', { url }, { web: 'public' }); } catch (e) {
      if (/^HTTP (400|404):/.test(e.message)) break;
      throw e;
    }
    const id = r.endpoint?.browseEndpoint?.browseId;
    if (/^UC/.test(id || '')) return id;
    url = r.endpoint?.urlEndpoint?.url; // some old addresses redirect
    if (!url) break;
  }
  throw new Error('YouTube could not find that channel.');
}

// The channel's name and its most popular normal videos (the Videos tab, so no Shorts or live streams).
async function getPopular(channelId, want = 60) {
  const first = await api('browse', { browseId: channelId, params: 'EgZ2aWRlb3PyBgQKAjoA' }, { web: 'public' });
  const name = first.metadata?.channelMetadataRenderer?.title || 'Channel';
  const tab = [...find(first, 'tabRenderer')].find(t => t.selected);
  if (tab?.title !== 'Videos') throw new Error(`"${name}" has no normal videos.`);
  // Channels with only a few videos have no sort buttons; then the tab itself is the whole choice.
  const popular = [...find(tab, 'chipViewModel')].find(c => c.text === 'Popular');
  const token = popular && [...find(popular, 'token')][0];
  let page = token ? await api('browse', { continuation: token }, { web: 'public' }) : tab;
  const videos = new Map();
  for (let i = 0; i < 4; i++) {
    for (const v of find(page, 'lockupViewModel')) {
      if (v.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') continue;
      const badges = [...find(v, 'thumbnailBadgeViewModel')];
      if (!badges.some(b => /^\d+(:\d\d)+$/.test(b.text || ''))) continue; // no length: live or not out yet
      if (/BADGE_MEMBERS_ONLY|"Members only"/.test(JSON.stringify(v))) continue;
      videos.set(v.contentId, v.metadata?.lockupMetadataViewModel?.title?.content || '');
    }
    const more = nextPage(page);
    if (videos.size >= want || !more) break;
    page = await api('browse', { continuation: more }, { web: 'public' });
  }
  return { name, videos: [...videos].slice(0, want).map(([id, title]) => ({ id, title })) };
}

// The parent's own last `limit` watched videos, newest first, without Shorts.
async function getHistory(limit, progress) {
  const out = [];
  let token;
  while (out.length < limit) {
    const r = await api('browse', token ? { continuation: token } : { browseId: 'FEhistory' }, { web: 'me' });
    for (const v of find(r, 'lockupViewModel')) {
      if (v.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') continue;
      const meta = v.metadata?.lockupMetadataViewModel;
      // When several channels share a video, the first one listed is the one it is counted under.
      const channelId = [...find(meta?.image, 'browseId')].find(id => id.startsWith('UC'));
      const name = [...find(meta?.metadata, 'metadataParts')][0]?.[0]?.text?.content;
      if (channelId) out.push({ id: v.contentId, channelId, name: name || 'Channel' });
    }
    progress(Math.min(out.length, limit));
    token = nextPage(r);
    if (!token) break;
  }
  return out.slice(0, limit);
}

// YouTube shows a YouTube Kids promo under videos that are made for kids, and only those.
// Asked signed out, so it has nothing to do with the parent's account.
const madeForKids = new Map();
async function isMadeForKids(id) {
  if (!madeForKids.has(id)) {
    const r = await api('next', { videoId: id }, {
      web: 'public',
      mask: 'contents.twoColumnWatchNextResults.results.results.contents.itemSectionRenderer.contents.videoMetadataCarouselViewModel'
    });
    madeForKids.set(id, /youtube_kids_\d+dp|ytkids\.app\.goo\.gl/.test(JSON.stringify(r)));
  }
  return madeForKids.get(id);
}
