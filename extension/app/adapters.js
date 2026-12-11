// What platform is this, which lecture is playing, and where are its words?
//
// Everything site-specific lives here, and every adapter answers the same two
// questions, so the rest of Margin never mentions a site by name:
//
//   lectureInfo()  -> {platform, course_id, course_title, section_title,
//                      section_index, lecture_id, lecture_title,
//                      lecture_index, duration_sec, url, author}
//   captions()     -> {cues: [{start, end, text}], source, language} or null
//
// When captions() returns null, Margin listens to the audio instead, so an
// adapter never has to be complete for Margin to work.

import { cuesFromStarts, parseVtt, pickCaption } from './util.js';

export function detectPlatform(loc = location) {
  const host = loc.hostname;
  if (/(^|\.)youtube\.com$/.test(host)) return 'youtube';
  if (/(^|\.)udemy\.com$/.test(host)) return 'udemy';
  if (/(^|\.)coursera\.org$/.test(host)) return 'coursera';
  if (/(^|\.)deeplearning\.ai$/.test(host)) return 'deeplearning';
  if (loc.protocol === 'file:') return 'local';
  return 'web';
}

/** The lecture's own <video>: the biggest one that is actually showing. */
export function findVideo(doc = document) {
  const videos = [...doc.querySelectorAll('video')];
  let best = null;
  let bestArea = 0;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (area > bestArea && r.width > 200) {
      best = v;
      bestArea = area;
    }
  }
  return best;
}

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

// --- YouTube -----------------------------------------------------------------

/**
 * The title of THIS video. Read too early, YouTube's page title is just
 * "YouTube", and after an in-page navigation the heading still shows the
 * previous video for a moment; either would name the note after the wrong
 * thing. So wait until the player says it is showing this video id, then
 * take the heading, with the tab title as a fallback.
 */
async function youtubeTitle(id) {
  const fromTab = () => clean(document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, ''));
  for (let i = 0; i < 40; i++) {
    const current = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
    if (current === id) {
      const heading = clean(document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent);
      if (heading) return heading;
      const tab = fromTab();
      if (tab && tab !== 'YouTube') return tab;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const tab = fromTab();
  return tab && tab !== 'YouTube' ? tab : `YouTube video ${id}`;
}

// --- Is this YouTube video a lecture? ------------------------------------------
//
// YouTube files every video under a category, and "Education" is the strong
// signal. The page's own category tag goes stale when you click from one video
// to the next (it still says "Music" on a lecture), so Margin reads it from the
// video's own page instead, once per video.

const NEVER_LECTURE = new Set(['Music', 'Gaming', 'Comedy', 'Entertainment', 'Sports', 'Film & Animation',
  'Pets & Animals', 'Autos & Vehicles', 'Travel & Events']);
const SOMETIMES_LECTURE = new Set(['Science & Technology', 'Howto & Style', 'People & Blogs',
  'News & Politics', 'Nonprofits & Activism']);
const LECTURE_WORDS = new RegExp('\\b(lectures?|lessons?|tutorials?|course|crash course|explained|explainer|'
  + 'introduction to|intro to|walkthrough|from scratch|for beginners|masterclass|bootcamp|derivation|'
  + 'proof|theorem|seminar|(lec|class|week|module|chapter|unit) \\d+|part \\d+ of)\\b', 'i');
const TOPIC_WORDS = new RegExp('\\b(math|maths|mathematics|calculus|algebra|geometry|statistics|probability|'
  + 'physics|chemistry|biology|economics|finance|algorithms?|data structures?|machine learning|deep learning|'
  + 'neural networks?|transformers?|llms?|reinforcement learning|computer science|programming|coding|python|'
  + 'c\\+\\+|javascript|rust|sql|operating systems?|compilers?|databases?|quantum)(?![\\w+])', 'i');

/** Category and tags of a video, from the HTML of its own watch page. */
export function parseWatchPage(html) {
  const category = html.match(/itemprop="genre" content="([^"]+)"/)?.[1]
    ?? html.match(/"category":"([^"]+)"/)?.[1] ?? null;
  let keywords = [];
  try { keywords = JSON.parse(`[${html.match(/"keywords":\[([^\]]*)\]/)?.[1] ?? ''}]`); } catch { /* none */ }
  return { category: category?.replace(/&amp;/g, '&') ?? null, keywords };
}

/**
 * True when a video looks like a lecture: in the Education category, part of an
 * official course, or titled like a lesson. Music, games and the like never are.
 */
export function looksLikeLecture({ category, title, channel, keywords = [], course = false }) {
  if (course) return true;
  if (category === 'Education') return true;
  if (NEVER_LECTURE.has(category)) return false;
  const words = `${title || ''} ${channel || ''}`;
  if (LECTURE_WORDS.test(words)) return true;
  return SOMETIMES_LECTURE.has(category) && TOPIC_WORDS.test(`${words} ${keywords.join(' ')}`);
}

const youtubeFacts = new Map(); // video id -> Promise<{category, keywords}>

function youtubePageFacts(id) {
  if (!youtubeFacts.has(id)) {
    youtubeFacts.set(id, fetch(`/watch?v=${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? r.text() : ''))
      .then(parseWatchPage)
      .catch(() => ({ category: null, keywords: [] })));
  }
  return youtubeFacts.get(id);
}

const youtube = {
  lectureKey: () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null),

  // Ads play in the lecture's own <video> element. While one is on, nothing
  // it shows or says belongs in the notes, and its time is not lecture time.
  isAd: () => Boolean(document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting')),

  async lectureInfo(video) {
    const params = new URLSearchParams(location.search);
    const id = params.get('v');
    const title = await youtubeTitle(id);
    // A playlist someone made (PL) or an official course (OL) is a course: its
    // videos share a folder, numbering, an index and a notebook. A Mix (RD),
    // Watch later (WL) or your Liked videos (LL) are not.
    const listId = params.get('list');
    const isCourse = /^(PL|OL)[\w-]+$/.test(listId || '');
    let playlist = null;
    // The playlist panel draws after the video; read too early, one video
    // would be filed once as standalone and once as part of the course.
    for (let i = 0; isCourse && !playlist && i < 20; i++) {
      playlist = clean(document.querySelector('ytd-playlist-panel-renderer #header-description h3 a, '
        + 'ytd-playlist-panel-renderer .title')?.textContent) || null;
      if (!playlist) await new Promise((r) => setTimeout(r, 200));
    }
    const items = [...document.querySelectorAll('ytd-playlist-panel-renderer ytd-playlist-panel-video-renderer')];
    const position = items.findIndex((el) => el.hasAttribute('selected')) + 1;
    // The panel's selected row, not the URL: YouTube rewrites `index=` ahead of
    // the video actually playing (index=2 while the first one plays).
    const index = position || Number(params.get('index')) || null;
    return {
      platform: 'youtube',
      course_id: playlist ? `yt-${listId}` : null,
      course_title: playlist,
      lecture_id: id,
      lecture_title: title,
      lecture_index: playlist ? index : null,
      duration_sec: video && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
      url: `https://www.youtube.com/watch?v=${id}${playlist ? `&list=${listId}` : ''}`,
      author: clean(document.querySelector('#channel-name a')?.textContent) || null,
    };
  },

  /** Whether to capture this video without being asked (see looksLikeLecture). */
  async isLecture(meta) {
    const facts = await youtubePageFacts(meta.lecture_id);
    return looksLikeLecture({
      ...facts,
      title: meta.lecture_title,
      channel: meta.author,
      course: /^OL[\w-]+$/.test(new URLSearchParams(location.search).get('list') || ''), // an official course
    });
  },

  async captions(meta, bridge) {
    // YouTube's timedtext needs a proof-of-origin token from a page, so the
    // sidecar fetches it with youtube_transcript_api instead (see v1 notes).
    const res = await bridge.api('GET', `/transcript?video_id=${encodeURIComponent(meta.lecture_id)}`);
    if (!res.ok || !res.data?.cues?.length) return null;
    return { cues: cuesFromStarts(res.data.cues), source: 'youtube-captions', language: res.data.language };
  },
};

// --- Udemy -------------------------------------------------------------------

const udemyCurriculum = new Map(); // courseId -> Promise<{title, lectures: Map}>

function udemyCourseId() {
  try {
    const args = document.querySelector('[data-module-id="course-taking"]')?.dataset?.moduleArgs;
    const id = args ? JSON.parse(args).courseId : null;
    if (id) return String(id);
  } catch { /* fall through */ }
  return null;
}

async function udemyJson(path) {
  const r = await fetch(path, { credentials: 'include' });
  if (!r.ok) throw new Error(`Udemy API ${r.status}`);
  return r.json();
}

/** Links and files a lecture lists under Resources (a course repo, slides). */
function udemyResources(item) {
  return (item.supplementary_assets || []).map((a) => ({
    title: clean(a.title || a.filename || ''),
    url: a.asset_type === 'ExternalLink' && /^https?:\/\//.test(a.external_url || '') ? a.external_url : null,
    kind: a.asset_type === 'ExternalLink' ? 'link' : 'file',
  })).filter((r) => r.title);
}

function loadUdemyCourse(courseId) {
  if (!udemyCurriculum.has(courseId)) {
    udemyCurriculum.set(courseId, (async () => {
      const items = [];
      let next = `/api-2.0/courses/${courseId}/subscriber-curriculum-items/?page_size=1400`
        + '&fields[lecture]=title,object_index,supplementary_assets,asset&fields[chapter]=title,object_index'
        + '&fields[quiz]=title,object_index&fields[practice]=title,object_index'
        + '&fields[asset]=title,filename,asset_type,external_url,time_estimation';
      const coursePromise = udemyJson(`/api-2.0/courses/${courseId}/?fields[course]=title`);
      // One page holds most courses; the biggest run past it.
      for (let page = 0; next && page < 10; page++) {
        const cur = await udemyJson(next);
        items.push(...(cur.results || []));
        next = cur.next ? new URL(cur.next).pathname + new URL(cur.next).search : null;
      }
      const course = await coursePromise;
      const lectures = new Map();
      const courseLinks = [];
      let chapter = null;
      for (const item of items) {
        if (item._class === 'chapter') chapter = item;
        if (item._class === 'lecture') {
          const resources = udemyResources(item);
          lectures.set(String(item.id), {
            title: item.title, index: item.object_index,
            section: chapter?.title ?? null, sectionIndex: chapter?.object_index ?? null,
            resources,
            duration: item.asset?.time_estimation ?? null,
            video: item.asset?.asset_type === 'Video',
          });
          for (const r of resources) {
            if (r.url && !courseLinks.some((c) => c.url === r.url)) courseLinks.push(r);
          }
        }
      }
      return { title: course.title, lectures, links: courseLinks.slice(0, 8) };
    })().catch((e) => {
      udemyCurriculum.delete(courseId); // retry next time rather than caching a failure
      throw e;
    }));
  }
  return udemyCurriculum.get(courseId);
}

// Which lectures you have completed changes slowly; the Course tab refreshes
// often while notes are being written. Asked at most every two minutes.
const udemyProgressCache = new Map(); // courseId -> { at, promise }
function udemyProgress(courseId) {
  const hit = udemyProgressCache.get(courseId);
  if (hit && Date.now() - hit.at < 120000) return hit.promise;
  const promise = udemyJson(`/api-2.0/users/me/subscribed-courses/${courseId}/progress/?fields[course]=completed_lecture_ids`);
  promise.catch(() => udemyProgressCache.delete(courseId));
  udemyProgressCache.set(courseId, { at: Date.now(), promise });
  return promise;
}

/** What a note needs about one lecture of a loaded course. */
function udemyLectureMeta(courseId, course, lectureId, lec) {
  const slug = location.pathname.match(/\/course\/([^/]+)/)?.[1];
  return {
    platform: 'udemy', course_id: courseId, lecture_id: String(lectureId),
    url: slug ? `${location.origin}/course/${slug}/learn/lecture/${lectureId}` : location.href.split('#')[0],
    duration_sec: lec?.duration ?? null,
    course_title: course.title,
    lecture_title: lec?.title ?? null,
    lecture_index: lec?.index ?? null,
    section_title: lec?.section ?? null,
    section_index: lec?.sectionIndex ?? null,
    resources: lec?.resources ?? [],
    // A course repo is often attached to the first lecture only, yet every
    // lecture's "open the notebook in the repo" means it.
    course_links: course.links,
  };
}

const udemy = {
  lectureKey: () => location.pathname.match(/\/learn\/lecture\/(\d+)/)?.[1] ?? null,

  /**
   * Video lectures you have marked complete on Udemy, in course order: the
   * ones you watched, perhaps before Margin, and can have notes for from
   * their captions.
   */
  async finishedLectures() {
    const courseId = udemyCourseId();
    if (!courseId) return [];
    const [course, progress] = await Promise.all([loadUdemyCourse(courseId), udemyProgress(courseId)]);
    const done = new Set((progress.completed_lecture_ids || []).map(String));
    return [...course.lectures.entries()]
      .filter(([id, lec]) => done.has(id) && lec.video)
      .map(([id, lec]) => udemyLectureMeta(courseId, course, id, lec))
      .sort((a, b) => (a.lecture_index ?? 1e9) - (b.lecture_index ?? 1e9));
  },

  async lectureInfo(video) {
    const lectureId = udemy.lectureKey();
    const courseId = udemyCourseId();
    const base = {
      platform: 'udemy', course_id: courseId, lecture_id: lectureId,
      url: location.href.split('#')[0].split('?')[0],
      duration_sec: video && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
    };
    if (!courseId || !lectureId) return { ...base, lecture_title: clean(document.title) };
    try {
      const course = await loadUdemyCourse(courseId);
      const meta = udemyLectureMeta(courseId, course, lectureId, course.lectures.get(lectureId));
      return { ...meta, url: base.url, duration_sec: base.duration_sec ?? meta.duration_sec };
    } catch {
      return { ...base, lecture_title: clean(document.title) };
    }
  },

  async captions(meta, bridge) {
    if (!meta.course_id || !meta.lecture_id) return null;
    const lec = await udemyJson(`/api-2.0/users/me/subscribed-courses/${meta.course_id}/lectures/`
      + `${meta.lecture_id}/?fields[lecture]=title,asset&fields[asset]=captions,time_estimation`);
    const tracks = (lec.asset?.captions || []).map((c) => ({
      locale: c.locale_id, source: c.source, url: c.url, label: c.video_label,
    }));
    const pick = pickCaption(tracks);
    if (!pick?.url) return null;
    let text;
    try {
      const r = await fetch(pick.url);
      text = r.ok ? await r.text() : null;
    } catch { text = null; }
    if (!text) {
      const res = await bridge.send({ type: 'fetch-text', url: pick.url });
      text = res?.ok ? res.text : null;
    }
    const cues = text ? parseVtt(text) : [];
    if (!cues.length) return null;
    return {
      cues,
      source: pick.source === 'auto' ? 'udemy-auto-captions' : 'udemy-captions',
      language: pick.locale,
    };
  },
};

// --- DeepLearning.AI -----------------------------------------------------------
//
// Lessons live at learn.deeplearning.ai/courses/<course>/lesson/<lesson>/<name>,
// and the long specializations (Deep Learning, Machine Learning, ...) at
// learn.deeplearning.ai/specializations/<specialization>/lesson/<lesson>/<name>,
// where the lesson belongs to one of the specialization's courses.
// The site's own API (the tRPC calls its pages make) gives the course with its
// modules and lessons, and each video's caption files. The page only has the
// course as it was when it loaded, and it moves between lessons without
// reloading, so Margin asks the API rather than reading the page.

const dlaiCourses = new Map(); // course slug -> Promise<course>

async function dlaiApi(name, input) {
  const query = encodeURIComponent(JSON.stringify({ json: input }));
  const r = await fetch(`/api/trpc/${name}?input=${query}`, { credentials: 'include' });
  if (!r.ok) throw new Error(`DeepLearning.AI API ${r.status}`);
  return (await r.json())?.result?.data?.json ?? null;
}

function loadDlaiCourse(slug) {
  if (!dlaiCourses.has(slug)) {
    dlaiCourses.set(slug, dlaiApi('course.getCourseBySlug', { courseSlug: slug }).catch((e) => {
      dlaiCourses.delete(slug); // retry next time rather than caching a failure
      throw e;
    }));
  }
  return dlaiCourses.get(slug);
}

const dlaiSpecs = new Map(); // specialization slug -> Promise<specialization>

function loadDlaiSpec(slug) {
  if (!dlaiSpecs.has(slug)) {
    dlaiSpecs.set(slug, dlaiApi('course.getSpecialization', { specializationSlug: slug }).catch((e) => {
      dlaiSpecs.delete(slug);
      throw e;
    }));
  }
  return dlaiSpecs.get(slug);
}

export function dlaiPath(pathname) {
  const m = pathname.match(/^\/courses\/([^/]+)\/lesson\/([^/]+)/);
  if (m) return { course: m[1], lesson: m[2] };
  const s = pathname.match(/^\/specializations\/([^/]+)\/lesson\/([^/]+)/);
  return s ? { spec: s[1], lesson: s[2] } : null;
}

/** The specialization course a lesson is in (a specialization is several courses). */
export function dlaiCourseInSpec(spec, lessonSlug) {
  return (spec?.courses || []).find((c) => c?.lessons?.[lessonSlug]) || null;
}

/** The course this address is about, and its slug: { course, slug, base } or null. */
async function dlaiResolve(at) {
  if (!at) return null;
  if (at.course) return { course: await loadDlaiCourse(at.course), slug: at.course, base: `courses/${at.course}` };
  const course = dlaiCourseInSpec(await loadDlaiSpec(at.spec), at.lesson);
  if (!course?.slug) return null;
  dlaiCourses.set(course.slug, Promise.resolve(course)); // captions look it up by its own slug
  return { course, slug: course.slug, base: `specializations/${at.spec}` };
}

// Videos, and videos with a notebook beside them; not notebooks, quizzes or readings.
const isDlaiVideo = (lesson) => /video/.test(lesson?.type || '');

export function dlaiLessonMeta(course, courseSlug, lessonSlug, base = `courses/${courseSlug}`) {
  const lesson = course?.lessons?.[lessonSlug];
  const modules = course?.listing || [];
  const at = modules.findIndex((m) => (m.content || []).some((c) => c.key === lessonSlug));
  // A short course is one module: no section, as there is nothing to divide.
  const mod = modules.length > 1 && at >= 0 ? modules[at] : null;
  // Any last part works in the address; the site uses the name, lowercased.
  const name = (lesson?.name || 'lesson').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const partners = (course?.wpData?.coursePartner || []).map((p) => p.title).filter(Boolean);
  return {
    platform: 'deeplearning', course_id: courseSlug, lecture_id: lessonSlug,
    course_title: course?.name ?? null,
    lecture_title: lesson?.name ?? null,
    lecture_index: lesson?.index ?? null,
    section_title: mod ? (mod.name || mod.moduleLabel || null) : null,
    section_index: mod ? at + 1 : null,
    duration_sec: lesson?.time ?? null,
    url: `https://learn.deeplearning.ai/${base}/lesson/${lessonSlug}/${name}`,
    author: partners.join(', ') || null,
  };
}

/** Videos the site counts as finished (progress 100), in course order. */
export function dlaiFinished(course, courseSlug, base) {
  return Object.values(course?.lessons || {})
    .filter((l) => isDlaiVideo(l) && l.progress === 100)
    .sort((a, b) => a.index - b.index)
    .map((l) => dlaiLessonMeta(course, courseSlug, l.slug, base));
}

/** A video's caption files: its `subtitle` is JSON, {"en-us": {"URI", "NAME"}, ...}. */
export function dlaiTracks(subtitle) {
  let subs;
  try {
    subs = typeof subtitle === 'string' ? JSON.parse(subtitle) : subtitle;
  } catch {
    return [];
  }
  return Object.entries(subs || {})
    .map(([locale, t]) => ({ locale, source: 'manual', url: t?.URI, label: t?.NAME }))
    .filter((t) => /^https:\/\//.test(t.url || ''));
}

const deeplearning = {
  lectureKey: () => {
    const at = dlaiPath(location.pathname);
    return at ? `${at.course || at.spec}/${at.lesson}` : null;
  },

  async finishedLectures() {
    const found = await dlaiResolve(dlaiPath(location.pathname));
    return found ? dlaiFinished(found.course, found.slug, found.base) : [];
  },

  async lectureInfo(video) {
    const at = dlaiPath(location.pathname);
    const base = {
      platform: 'deeplearning', course_id: at?.course ?? at?.spec ?? null, lecture_id: at?.lesson ?? null,
      url: location.href.split('#')[0].split('?')[0],
      duration_sec: video && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
    };
    const fallback = { ...base, lecture_title: clean(document.title.replace(/ - DeepLearning\.AI$/, '')) };
    if (!at) return fallback;
    try {
      const found = await dlaiResolve(at);
      if (!found) return fallback;
      const meta = dlaiLessonMeta(found.course, found.slug, at.lesson, found.base);
      return { ...meta, url: base.url, duration_sec: base.duration_sec ?? meta.duration_sec };
    } catch {
      return fallback;
    }
  },

  async captions(meta, bridge) {
    const course = await loadDlaiCourse(meta.course_id);
    const videoId = course?.lessons?.[meta.lecture_id]?.videoId;
    if (!videoId) return null;
    const video = (await dlaiApi('course.getLessonVideo', { videoId }))?.video;
    const pick = pickCaption(dlaiTracks(video?.subtitle));
    if (pick) {
      let text = null;
      try {
        const r = await fetch(pick.url);
        text = r.ok ? await r.text() : null;
      } catch { /* the background worker tries below */ }
      if (!text) {
        const res = await bridge.send({ type: 'fetch-text', url: pick.url });
        text = res?.ok ? res.text : null;
      }
      const cues = text ? parseVtt(text) : [];
      if (cues.length) return { cues, source: 'deeplearning-captions', language: pick.locale };
    }
    // No caption file: the site's own transcript, timed to the whole second.
    const subs = await dlaiApi('course.getLessonVideoSubtitle', { videoId });
    const cues = (subs?.captions || [])
      .map((c) => ({ start: c.startInSeconds, end: c.endInSeconds, text: clean(c.text) }))
      .filter((c) => c.text && Number.isFinite(c.start));
    return cues.length ? { cues, source: 'deeplearning-captions', language: 'en' } : null;
  },
};

// --- Anything else with a <video> ---------------------------------------------

/** Cues from the player's own <track> elements (Coursera, most HTML5 players). */
async function textTrackCues(video) {
  if (!video || !video.textTracks?.length) return null;
  const tracks = [...video.textTracks].filter((t) => t.kind === 'subtitles' || t.kind === 'captions');
  if (!tracks.length) return null;
  const pick = pickCaption(tracks.map((t, i) => ({ locale: t.language, source: 'manual', url: i })));
  const track = tracks[pick.url];
  const previous = track.mode;
  if (track.mode === 'disabled') track.mode = 'hidden'; // loads cues without showing them
  for (let i = 0; i < 30 && !(track.cues?.length); i++) await new Promise((r) => setTimeout(r, 100));
  const cues = [...(track.cues || [])].map((c) => ({
    start: c.startTime, end: c.endTime, text: clean(c.text?.replace(/<[^>]+>/g, '') ?? ''),
  })).filter((c) => c.text);
  if (previous === 'disabled') track.mode = 'disabled';
  return cues.length ? { cues, source: 'page-captions', language: track.language || null } : null;
}

const generic = {
  lectureKey: () => location.pathname + location.search,

  async lectureInfo(video) {
    const og = (p) => document.querySelector(`meta[property="${p}"]`)?.content;
    const title = clean(og('og:title')) || clean(document.querySelector('h1')?.textContent) || clean(document.title);
    const platform = detectPlatform();
    const src = platform === 'local' ? decodeURIComponent(location.pathname.split('/').pop() || '') : '';
    return {
      platform,
      lecture_id: platform === 'local' ? location.pathname : `${location.host}${location.pathname}`,
      lecture_title: src ? src.replace(/\.[a-z0-9]+$/i, '') : title,
      duration_sec: video && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
      url: location.href.split('#')[0],
    };
  },

  async captions(_meta, _bridge, video) {
    return textTrackCues(video);
  },
};

export function adapterFor(platform) {
  if (platform === 'youtube') return youtube;
  if (platform === 'udemy') return udemy;
  if (platform === 'deeplearning') return deeplearning;
  return generic;
}
