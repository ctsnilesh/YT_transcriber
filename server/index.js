const express = require('express');
const cors = require('cors');
const { YoutubeTranscript } = require('youtube-transcript');

const app = express();
const PORT = 3001;

app.use(cors());
app.use(express.json());

// ── Helpers ────────────────────────────────────────────────────

function extractVideoId(url) {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.replace('www.', '').replace('m.', '');

    if (host === 'youtube.com' && u.pathname === '/watch') return u.searchParams.get('v');
    if (host === 'youtu.be') return u.pathname.slice(1).split('?')[0] || null;
    if (host === 'youtube.com' && u.pathname.startsWith('/embed/'))
      return u.pathname.split('/embed/')[1].split('?')[0] || null;
    if (host === 'youtube.com' && u.pathname.startsWith('/shorts/'))
      return u.pathname.split('/shorts/')[1].split('?')[0] || null;
    return null;
  } catch {
    return null;
  }
}

async function getVideoTitle(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      return { title: data.title, author: data.author_name };
    }
  } catch {}
  return { title: `Video ${videoId}`, author: null };
}

function normalizeTranscript(items) {
  return items.map(item => ({
    text: (item.text || '').replace(/\n/g, ' ').trim(),
    // youtube-transcript returns offset/duration in ms
    offset: typeof item.offset === 'number' ? item.offset : (parseFloat(item.start) * 1000) || 0,
    duration: typeof item.duration === 'number' ? item.duration : (parseFloat(item.dur) * 1000) || 0,
  })).filter(item => item.text.length > 0);
}

function classifyError(message) {
  const m = (message || '').toLowerCase();
  if (m.includes('disabled') || m.includes('no transcript') || m.includes('could not find') || m.includes('not available'))
    return { status: 404, error: 'Transcript not available', detail: 'This video may have captions disabled, or no captions exist.' };
  if (m.includes('private') || m.includes('403') || m.includes('not accessible'))
    return { status: 403, error: 'Video is private or unavailable', detail: 'Cannot access captions for private or deleted videos.' };
  if (m.includes('too many requests') || m.includes('429'))
    return { status: 429, error: 'Rate limited by YouTube', detail: 'Too many requests. Please wait a moment and try again.' };
  return { status: 500, error: 'Failed to fetch transcript', detail: message };
}

// ── Playlist fetcher (reads ytInitialData directly from YT page) ──

const YT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cookie': 'SOCS=CAI; CONSENT=YES+',
};

function extractPlaylistId(url) {
  try {
    const u = new URL(url.trim());
    return u.searchParams.get('list') || null;
  } catch { return null; }
}

// Safe JSON extractor: finds a marker in HTML then counts braces properly
// (regex on huge YT pages causes catastrophic backtracking)
function extractJSONFromHTML(html, marker) {
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const jsonStart = start + marker.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = jsonStart; i < html.length; i++) {
    const c = html[i];
    if (escaped)        { escaped = false; continue; }
    if (c === '\\' && inString) { escaped = true; continue; }
    if (c === '"')      { inString = !inString; continue; }
    if (inString)       continue;
    if (c === '{')      depth++;
    else if (c === '}') { depth--; if (depth === 0) return html.slice(jsonStart, i + 1); }
  }
  return null;
}

// "1:27:41" / "12:05" / "0:42" → total seconds
function parseDurationText(text) {
  if (!text || !/^\d+(:\d{1,2})+$/.test(text)) return null;
  return text.split(':').reduce((acc, n) => acc * 60 + parseInt(n, 10), 0) || null;
}

async function fetchPlaylistData(url) {
  const playlistId = extractPlaylistId(url);
  if (!playlistId) throw new Error('Invalid playlist URL — no list parameter found');

  const pageUrl = `https://www.youtube.com/playlist?list=${playlistId}`;
  const res = await fetch(pageUrl, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(15000),
    redirect: 'follow',
  });

  if (res.status === 404) throw new Error('PLAYLIST_NOT_FOUND');
  if (res.status === 403) throw new Error('PLAYLIST_PRIVATE');
  if (!res.ok) throw new Error(`YouTube returned HTTP ${res.status}`);

  const html = await res.text();

  // Try multiple markers YouTube uses across versions
  const markers = [
    'var ytInitialData = ',
    'window["ytInitialData"] = ',
    'ytInitialData = ',
  ];
  let rawJson = null;
  for (const marker of markers) {
    rawJson = extractJSONFromHTML(html, marker);
    if (rawJson) break;
  }
  if (!rawJson) throw new Error('Could not parse YouTube page — structure may have changed');

  let data;
  try { data = JSON.parse(rawJson); } catch { throw new Error('Failed to parse YouTube page data'); }

  // Walk the JSON tree to find the playlist video list
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  const tabContent = tabs?.[0]?.tabRenderer?.content;

  // Flatten item nodes across all sections. YouTube ships two layouts:
  //  • legacy: itemSectionRenderer → playlistVideoListRenderer → playlistVideoRenderer
  //  • current (2026): itemSectionRenderer → lockupViewModel (videoId in contentId)
  const sections =
    tabContent?.sectionListRenderer?.contents ||
    (tabContent?.richGridRenderer?.contents ? [{ itemSectionRenderer: { contents: tabContent.richGridRenderer.contents } }] : []);

  const items = [];
  for (const section of sections) {
    const contents = section?.itemSectionRenderer?.contents || [];
    for (const c of contents) {
      if (c?.playlistVideoListRenderer?.contents) items.push(...c.playlistVideoListRenderer.contents);
      else items.push(c);
    }
  }

  if (!items || items.length === 0) {
    // Could be empty or private — check for alerts
    const alerts = data?.alerts;
    if (alerts?.some(a => a?.alertRenderer?.type === 'ERROR')) {
      throw new Error('PLAYLIST_PRIVATE');
    }
    throw new Error('PLAYLIST_EMPTY');
  }

  const videos = items
    .map(item => {
      // Legacy layout
      const v = item?.playlistVideoRenderer;
      if (v?.videoId) {
        return {
          videoId: v.videoId,
          title: v.title?.runs?.[0]?.text || v.title?.simpleText || 'Untitled',
          index: parseInt(v.index?.simpleText) || null,
          durationSec: parseInt(v.lengthSeconds) || null,
        };
      }
      // Current layout (lockupViewModel)
      const lvm = item?.lockupViewModel;
      if (lvm?.contentId && (lvm.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' || !lvm.contentType)) {
        const badgeText = (lvm.contentImage?.thumbnailViewModel?.overlays || [])
          .flatMap(o => o?.thumbnailBottomOverlayViewModel?.badges || [])
          .map(b => b?.thumbnailBadgeViewModel?.text)
          .find(t => /^\d+(:\d{1,2})+$/.test(t || ''));
        return {
          videoId: lvm.contentId,
          title: lvm.metadata?.lockupMetadataViewModel?.title?.content || 'Untitled',
          index: null,
          durationSec: parseDurationText(badgeText),
        };
      }
      return null;
    })
    .filter(Boolean);

  if (videos.length === 0) throw new Error('PLAYLIST_EMPTY');

  // Metadata
  const meta = data?.metadata?.playlistMetadataRenderer;
  const header = data?.header?.playlistHeaderRenderer;
  const title =
    meta?.title ||
    header?.title?.simpleText ||
    header?.title?.runs?.[0]?.text ||
    data?.header?.pageHeaderRenderer?.pageTitle ||
    'YouTube Playlist';
  const author =
    header?.ownerText?.runs?.[0]?.text ||
    header?.subtitle?.runs?.[0]?.text ||
    null;

  return { playlistId, title, author, videoCount: videos.length, videos };
}

// ── Routes ─────────────────────────────────────────────────────

// POST /api/transcript  { url: string }
app.post('/api/transcript', async (req, res) => {
  const url = (req.body.url || '').trim();
  if (!url) return res.status(400).json({ error: 'url is required' });

  const videoId = extractVideoId(url);
  if (!videoId) return res.status(400).json({ error: 'Invalid YouTube video URL' });

  try {
    const [transcriptData, meta] = await Promise.all([
      YoutubeTranscript.fetchTranscript(videoId),
      getVideoTitle(videoId),
    ]);

    if (!transcriptData || transcriptData.length === 0) {
      return res.status(404).json({ error: 'Transcript not available', detail: 'No caption data found for this video.' });
    }

    const transcript = normalizeTranscript(transcriptData);
    const lang = transcriptData[0]?.lang || null;

    res.json({
      videoId,
      title: meta.title,
      author: meta.author,
      language: lang,
      languageCode: lang,
      isAutoGenerated: lang ? lang.toLowerCase().startsWith('a.') : null,
      segments: transcript.length,
      transcript,
    });
  } catch (err) {
    const { status, error, detail } = classifyError(err.message);
    res.status(status).json({ error, detail });
  }
});

// POST /api/playlist  { url: string }
app.post('/api/playlist', async (req, res) => {
  const url = (req.body.url || '').trim();
  if (!url) return res.status(400).json({ error: 'url is required' });

  try {
    const data = await fetchPlaylistData(url);
    res.json(data);
  } catch (err) {
    const m = err.message || '';
    if (m === 'PLAYLIST_NOT_FOUND' || m.includes('not found') || m.includes('404'))
      return res.status(404).json({ error: 'Playlist not found', detail: 'Check the URL and try again.' });
    if (m === 'PLAYLIST_PRIVATE' || m.includes('private'))
      return res.status(403).json({ error: 'Playlist is private', detail: 'Cannot access private playlists.' });
    if (m === 'PLAYLIST_EMPTY')
      return res.status(404).json({ error: 'Playlist is empty', detail: 'This playlist has no accessible videos.' });
    console.error('Playlist error:', m);
    res.status(500).json({ error: 'Failed to fetch playlist', detail: m });
  }
});

// Health check
app.get('/api/health', (_, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`\n  YT Transcriber API  →  http://localhost:${PORT}\n`);
});
