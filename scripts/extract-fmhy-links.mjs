#!/usr/bin/env node

import { Buffer } from 'node:buffer';
import { writeFile } from 'node:fs/promises';

const BASE_URL = 'https://fmhy.net';
const REPO_API = 'https://api.github.com/repos/fmhy/edit';
const RAW_SHARED = 'https://raw.githubusercontent.com/fmhy/edit/main/docs/.vitepress/shared.ts';
const OUT_HTML = 'fmhy-links.html';
const OUT_AUDIT = 'fmhy-links-audit.json';

const INCLUDED_GROUPS = new Set(['Wiki', 'Tools', 'More']);
const INCLUDED_TOP_LINKS = new Set(['/beginners-guide']);
const INCLUDED_MORE_LINKS = new Set(['/unsafe', '/recently-removed', '/storage']);
const EXCLUDED_LINKS = new Set([
  '/posts',
  '/other/contributing',
  'https://rentry.org/NSFW-Checkpoint'
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'FMHY link exporter (+local archival script)'
    }
  });
  if (!res.ok) throw new Error(`Fetch failed ${res.status} ${res.statusText}: ${url}`);
  return res.text();
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      'accept': 'application/vnd.github+json',
      'user-agent': 'FMHY link exporter (+local archival script)'
    }
  });
  if (!res.ok) throw new Error(`Fetch failed ${res.status} ${res.statusText}: ${url}`);
  return res.json();
}

function decodeHtml(value = '') {
  const named = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: ' ',
    quot: '"',
    '#39': "'"
  };

  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number.parseInt(num, 10)))
    .replace(/&([a-zA-Z0-9#]+);/g, (match, key) => named[key] ?? match);
}

function stripTags(html = '') {
  return decodeHtml(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*\balt=["']([^"']+)["'][^>]*>/gi, ' $1 ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\u200b|\u2060/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match ? decodeHtml(match[2]) : '';
}

function absoluteUrl(href, pageUrl) {
  return new URL(decodeHtml(href), pageUrl).href;
}

function cleanTitle(text) {
  return stripTags(text)
    .replace(/^:+|:+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugFromUrl(url) {
  const parsed = new URL(url, BASE_URL);
  return parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/$/, '');
}

function idFromRoute(route) {
  return route === '/' ? 'home' : route.replace(/^\//, '').replace(/[^\w-]+/g, '-');
}

function extractBetweenMain(html) {
  const start = html.search(/<main\b[^>]*class=["'][^"']*\bmain\b[^"']*["'][^>]*>/i);
  if (start < 0) return '';
  const openEnd = html.indexOf('>', start) + 1;
  const end = html.indexOf('</main>', openEnd);
  return end < 0 ? '' : html.slice(openEnd, end);
}

function sliceMainForRoute(mainHtml, route) {
  const hash = new URL(route, BASE_URL).hash.slice(1);
  if (!hash) return mainHtml;

  const headingRe = /<h([1-4])\b([^>]*)>/gi;
  for (const match of mainHtml.matchAll(headingRe)) {
    const level = Number(match[1]);
    if (attr(match[0], 'id') !== hash) continue;

    const start = match.index ?? 0;
    const after = start + match[0].length;
    const nextSameOrHigher = new RegExp(`<h([1-${level}])\\b`, 'i');
    const rest = mainHtml.slice(after);
    const next = rest.search(nextSameOrHigher);
    return next < 0 ? mainHtml.slice(start) : mainHtml.slice(start, after + next);
  }

  return mainHtml;
}

function extractVpSiteData(html) {
  const match = html.match(/window\.__VP_SITE_DATA__=deserializeFunctions\(JSON\.parse\("([\s\S]*?)"\)\);<\/script>/);
  if (!match) throw new Error('Could not find VitePress site data on the page');
  return JSON.parse(JSON.parse(`"${match[1]}"`));
}

function flattenSidebar(sidebar) {
  const pages = [];

  for (const item of sidebar) {
    if (item.link && INCLUDED_TOP_LINKS.has(item.link)) {
      pages.push({ group: 'Intro', title: cleanTitle(item.text), route: item.link });
    }

    if (!item.items || !INCLUDED_GROUPS.has(item.text)) continue;

    for (const child of item.items) {
      if (!child.link || EXCLUDED_LINKS.has(child.link)) continue;
      if (item.text === 'More' && !INCLUDED_MORE_LINKS.has(child.link)) continue;
      pages.push({ group: item.text, title: cleanTitle(child.text), route: child.link });
    }
  }

  return pages.filter((page) => page.route.startsWith('/'));
}

function repoRoutesFromShared(sharedTs) {
  return [...sharedTs.matchAll(/\blink:\s*'([^']+)'/g)]
    .map(([, route]) => route)
    .filter((route) => route.startsWith('/'));
}

function extractSitemapUrls(xml) {
  return [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, loc]) => decodeHtml(loc));
}

function extractCommit(html) {
  const match = html.match(/github\.com\/fmhy\/edit\/commit\/([a-f0-9]{8,40})/i);
  return match ? match[1] : null;
}

function previousHeadingBefore(mainHtml, position) {
  const before = mainHtml.slice(0, position);
  const headings = [...before.matchAll(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
  const headingState = { h1: '', h2: '', h3: '', h4: '' };
  for (const [, level, inner] of headings) {
    const key = `h${level}`;
    headingState[key] = cleanTitle(inner.replace(/<a\b[^>]*class=["'][^"']*header-anchor[^"']*["'][\s\S]*?<\/a>/gi, ''));
    if (level === '1') {
      headingState.h2 = '';
      headingState.h3 = '';
      headingState.h4 = '';
    }
    if (level === '2') {
      headingState.h3 = '';
      headingState.h4 = '';
    }
    if (level === '3') headingState.h4 = '';
  }
  return headingState;
}

function enclosingFragment(mainHtml, position, tagName) {
  const lower = mainHtml.toLowerCase();
  const open = lower.lastIndexOf(`<${tagName}`, position);
  if (open < 0) return null;
  const close = lower.indexOf(`</${tagName}>`, position);
  const nextOpen = lower.indexOf(`<${tagName}`, open + 1);
  if (close < 0 || (nextOpen >= 0 && nextOpen < position)) return null;
  return mainHtml.slice(open, close + tagName.length + 3);
}

function linkText(anchorInner, anchorTag, href) {
  const alt = attr(anchorInner, 'alt') || attr(anchorTag, 'aria-label') || attr(anchorTag, 'title');
  const text = stripTags(anchorInner) || alt;
  if (text) return text;
  try {
    return new URL(href).hostname;
  } catch {
    return href;
  }
}

function decodePossibleBase64(text) {
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(text)) return null;
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function extractBase64Codes(mainHtml) {
  return [...mainHtml.matchAll(/<button\b[^>]*class=["'][^"']*\bbase64\b[^"']*["'][\s\S]*?<code>([\s\S]*?)<\/code>[\s\S]*?<\/button>/gi)]
    .map(([, code]) => {
      const encoded = stripTags(code);
      return { encoded, decoded: decodePossibleBase64(encoded) };
    });
}

function extractPage(page, html, sitemapSet) {
  const pageUrl = new URL(page.route, BASE_URL).href;
  const basePageUrl = new URL(new URL(page.route, BASE_URL).pathname, BASE_URL).href;
  const fullMainHtml = extractBetweenMain(html);
  const mainHtml = sliceMainForRoute(fullMainHtml, page.route);
  if (!fullMainHtml) throw new Error(`Could not find main content on ${pageUrl}`);

  const pageTitle =
    cleanTitle(mainHtml.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '') || page.title;
  const description = cleanTitle(mainHtml.match(/<h1\b[\s\S]*?<\/h1>\s*<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '');
  const links = [];
  const emptyTextLinks = [];

  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of mainHtml.matchAll(anchorRe)) {
    const [full, attrs, inner] = match;
    const pos = match.index ?? 0;
    const hrefRaw = attr(full, 'href');
    const cls = attr(full, 'class');
    if (!hrefRaw) continue;
    if (cls.includes('header-anchor')) continue;

    const href = absoluteUrl(hrefRaw, pageUrl);
    const text = linkText(inner, full, href);
    const heading = previousHeadingBefore(mainHtml, pos);
    const li = enclosingFragment(mainHtml, pos, 'li');
    const para = li || enclosingFragment(mainHtml, pos, 'p') || '';
    const context = stripTags(para).replace(/\s*​\s*/g, ' ').trim();
    const liOpen = li?.match(/^<li\b[^>]*>/i)?.[0] || '';
    const hostname = new URL(href).hostname.replace(/^www\./, '');
    const isInternal = hostname === 'fmhy.net';
    const isMirror = /^\d+$/.test(text) || /^beta site$/i.test(text) || /^frontend$/i.test(text);
    const decoded = decodePossibleBase64(text);
    const badges = [
      isInternal ? 'internal' : 'external',
      isMirror ? 'mirror' : '',
      /\bstarred\b/i.test(liOpen) || /⭐|starred/i.test(liOpen) ? 'starred' : '',
      decoded ? 'base64' : ''
    ].filter(Boolean);

    if (!stripTags(inner)) emptyTextLinks.push({ href, fallbackText: text, context });

    links.push({
      page: pageTitle,
      group: page.group,
      route: page.route,
      source: pageUrl,
      section: heading.h2 || pageTitle,
      subsection: heading.h3 || '',
      subsubsection: heading.h4 || '',
      text,
      href,
      decodedHref: decoded,
      context,
      badges
    });
  }

  const renderedCount = links.length;
  return {
    page: { ...page, title: pageTitle, description, source: pageUrl },
    links,
    audit: {
      route: page.route,
      source: pageUrl,
      title: pageTitle,
      description,
      inSitemap: sitemapSet.has(basePageUrl),
      renderedMainLinkCount: renderedCount,
      exportedLinkCount: links.length,
      emptyTextLinks,
      base64Codes: extractBase64Codes(mainHtml)
    }
  };
}

function duplicateUrls(links) {
  const map = new Map();
  for (const link of links) {
    const entry = map.get(link.href) || { href: link.href, count: 0, appearances: [] };
    entry.count += 1;
    if (entry.appearances.length < 12) {
      entry.appearances.push({
        page: link.page,
        section: link.section,
        text: link.text
      });
    }
    map.set(link.href, entry);
  }
  return [...map.values()].filter((entry) => entry.count > 1).sort((a, b) => b.count - a.count);
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(value, fallback = 'item') {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

function uniqueId(base, seen) {
  let id = base;
  let index = 2;
  while (seen.has(id)) {
    id = `${base}-${index}`;
    index += 1;
  }
  seen.add(id);
  return id;
}

function jsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

const ES_GROUPS = {
  Intro: 'Inicio',
  Wiki: 'Wiki',
  Tools: 'Herramientas',
  More: 'Mas'
};

const ES_TITLES = {
  'Beginners Guide': 'Guia para principiantes',
  'Adblocking / Privacy': 'Bloqueo de anuncios / Privacidad',
  'Artificial Intelligence': 'Inteligencia artificial',
  'Movies / TV / Anime': 'Peliculas / TV / Anime',
  'Music / Podcasts / Radio': 'Musica / Podcasts / Radio',
  'Gaming / Emulation': 'Juegos / Emulacion',
  'Books / Comics / Manga': 'Libros / Comics / Manga',
  Downloading: 'Descargas',
  Torrenting: 'Torrents',
  Educational: 'Educacion',
  'Android / iOS': 'Android / iOS',
  'Linux / macOS': 'Linux / macOS',
  'Non-English': 'No ingles',
  Miscellaneous: 'Miscelanea',
  'System Tools': 'Herramientas del sistema',
  'File Tools': 'Herramientas de archivos',
  'Internet Tools': 'Herramientas de internet',
  'Social Media Tools': 'Herramientas de redes sociales',
  'Text Tools': 'Herramientas de texto',
  'Gaming Tools': 'Herramientas para juegos',
  'Image Tools': 'Herramientas de imagen',
  'Video Tools': 'Herramientas de video',
  'Audio Tools': 'Herramientas de audio',
  'Educational Tools': 'Herramientas educativas',
  'Developer Tools': 'Herramientas para desarrollo',
  'Unsafe Sites': 'Sitios no seguros',
  'Recently Removed Sites': 'Sitios eliminados recientemente',
  Storage: 'Almacen'
};

const ES_DESCRIPTIONS = {
  'A Guide for Beginners + FAQs': 'Guia para principiantes y preguntas frecuentes',
  'Adblocking, Privacy, VPNs, Proxies, Antiviruses': 'Bloqueo de anuncios, privacidad, VPN, proxies y antivirus',
  'Chatbots, Text Generators, Image Generators, Chatbot Tools': 'Chatbots, generadores de texto, generadores de imagen y herramientas de chatbots',
  'Stream Videos, Download Videos, Torrent Videos': 'Ver videos en streaming, descargar videos y usar torrents de video',
  'Stream Audio, Download Audio, Torrent Audio': 'Escuchar audio en streaming, descargar audio y usar torrents de audio',
  'Download Games, ROMs, Gaming Tools': 'Descargar juegos, ROMs y herramientas para juegos',
  'Books, Comics, Magazines, Newspapers': 'Libros, comics, revistas y periodicos',
  'Download Sites, Software Sites, Open Directories': 'Sitios de descarga, sitios de software y directorios abiertos',
  'Torrent Clients, Torrent Sites, Trackers': 'Clientes torrent, sitios torrent y trackers',
  'Courses, Documentaries, Learning Resources': 'Cursos, documentales y recursos de aprendizaje',
  'Apps, Jailbreaking, Android Emulators': 'Apps, jailbreak y emuladores de Android',
  'Apps, Software Sites, Gaming': 'Apps, sitios de software y juegos',
  'International Piracy Sites': 'Sitios internacionales',
  'Extensions, Indexes, News, Health, Food, Fun': 'Extensiones, indices, noticias, salud, comida y ocio',
  'Potentially Unsafe Sites': 'Sitios potencialmente no seguros',
  'Removed / Dead Sites': 'Sitios eliminados o caidos'
};

const ES_TERMS = {
  Adblocking: 'Bloqueo de anuncios',
  Privacy: 'Privacidad',
  'Artificial Intelligence': 'Inteligencia artificial',
  Movies: 'Peliculas',
  TV: 'TV',
  Anime: 'Anime',
  Music: 'Musica',
  Podcasts: 'Podcasts',
  Radio: 'Radio',
  Gaming: 'Juegos',
  Emulation: 'Emulacion',
  Books: 'Libros',
  Comics: 'Comics',
  Manga: 'Manga',
  Downloading: 'Descargas',
  Torrenting: 'Torrents',
  Educational: 'Educacion',
  Tools: 'Herramientas',
  System: 'Sistema',
  File: 'Archivos',
  Internet: 'Internet',
  Social: 'Social',
  Media: 'Medios',
  Text: 'Texto',
  Image: 'Imagen',
  Video: 'Video',
  Audio: 'Audio',
  Developer: 'Desarrollo',
  Unsafe: 'No seguro',
  Storage: 'Almacen',
  Streaming: 'Streaming',
  Download: 'Descarga',
  Sites: 'Sitios',
  Clients: 'Clientes',
  Trackers: 'Trackers',
  Learning: 'Aprendizaje',
  Courses: 'Cursos',
  Documentaries: 'Documentales',
  Science: 'Ciencia',
  Math: 'Matematicas',
  History: 'Historia',
  Language: 'Idioma',
  Search: 'Busqueda',
  Engines: 'Buscadores',
  Browser: 'Navegador',
  Extensions: 'Extensiones',
  Android: 'Android',
  iOS: 'iOS',
  Linux: 'Linux',
  macOS: 'macOS',
  Windows: 'Windows'
};

const ES_PHRASES = [
  ['you can also use', 'tambien puedes usar'],
  ['you can also try', 'tambien puedes probar'],
  ['you can block', 'puedes bloquear'],
  ['which you can optionally set up easily', 'que puedes configurar facilmente de forma opcional'],
  ['works on mobile browsers like', 'tambien funciona en navegadores moviles como'],
  ['Using several', 'Usar varios'],
  ['using several', 'usar varios'],
  ['at the same time', 'al mismo tiempo'],
  ['can mess things up', 'puede causar problemas'],
  ['This only happens with regular', 'Esto solo ocurre con bloqueadores normales'],
  ["it's perfectly okay to use", 'no hay problema en usar'],
  ['alongside something like', 'junto con algo como'],
  ['uBO alone', 'uBO por si solo'],
  ['using DNS alongside it', 'usar DNS junto a el'],
  ['the section called browser below', 'la seccion de navegadores mas abajo'],
  ['section called browser below', 'seccion de navegadores mas abajo'],
  ['our recommended ones', 'nuestras recomendaciones'],
  ['Also keep in mind', 'Tambien ten en cuenta'],
  ['also keep in mind', 'tambien ten en cuenta'],
  ['we highly recommend using', 'recomendamos mucho usar'],
  ['highly recommend using', 'recomendamos mucho usar'],
  ['full version', 'version completa'],
  ['rather than lite version', 'en vez de la version lite'],
  ['Before installing any file', 'Antes de instalar cualquier archivo'],
  ["it's recommended to scan", 'se recomienda escanear'],
  ["you're having trouble determining", 'tienes problemas para determinar'],
  ['If you are having trouble determining', 'Si tienes problemas para determinar'],
  ["we'll take a look for you", 'le echaremos un vistazo'],
  ['send it to us', 'envianoslo'],
  ['For Android Apps', 'Para apps de Android'],
  ["it's best to analyze", 'es mejor analizar'],
  ['Most antivirus programs are unnecessary', 'La mayoria de antivirus son innecesarios'],
  ['can cause slowdowns', 'pueden ralentizar el sistema'],
  ['If you use trusted websites', 'Si usas sitios de confianza'],
  ['should be all you need', 'deberia ser todo lo que necesitas'],
  ['to stay safe', 'para mantenerte seguro'],
  ['from time to time', 'de vez en cuando'],
  ['for extra protection', 'como proteccion adicional'],
  ['We recommend looking through', 'Recomendamos revisar'],
  ['to find ways to', 'para encontrar formas de'],
  ['enhance your browser', 'mejorar tu navegador'],
  ['if you prefer Chromium', 'si prefieres Chromium'],
  ['Movies / TV / Anime', 'Peliculas / TV / Anime'],
  ['Movie / TV / Anime', 'Pelicula / TV / Anime'],
  ['Movies / TV', 'Peliculas / TV'],
  ['Movie / TV', 'Pelicula / TV'],
  ['TV Shows', 'Series de TV'],
  ['TV Show', 'Serie de TV'],
  ['Auto-Next', 'Reproduccion automatica del siguiente episodio'],
  ['Auto Next', 'Reproduccion automatica del siguiente episodio'],
  ['Requires Sign-Up', 'Requiere registro'],
  ['Sign-Up Required', 'Requiere registro'],
  ['Requires Login', 'Requiere iniciar sesion'],
  ['Invite Codes', 'Codigos de invitacion'],
  ['Official Frontend', 'Frontend oficial'],
  ['Official Website', 'Sitio oficial'],
  ['Official Site', 'Sitio oficial'],
  ['Official App', 'App oficial'],
  ['Open Source', 'Codigo abierto'],
  ['Source Code', 'Codigo fuente'],
  ['Download Sites', 'Sitios de descarga'],
  ['Download Site', 'Sitio de descarga'],
  ['Download Tool', 'Herramienta de descarga'],
  ['Download Tools', 'Herramientas de descarga'],
  ['Download Manager', 'Gestor de descargas'],
  ['Streaming Sites', 'Sitios de streaming'],
  ['Streaming Site', 'Sitio de streaming'],
  ['Streaming App', 'App de streaming'],
  ['Streaming Apps', 'Apps de streaming'],
  ['Streaming Tool', 'Herramienta de streaming'],
  ['Streaming Tools', 'Herramientas de streaming'],
  ['Torrent Sites', 'Sitios torrent'],
  ['Torrent Site', 'Sitio torrent'],
  ['Torrent Clients', 'Clientes torrent'],
  ['Torrent Client', 'Cliente torrent'],
  ['Torrent Search', 'Busqueda de torrents'],
  ['Torrenting', 'Torrents'],
  ['Track / Discover', 'Seguimiento / descubrimiento'],
  ['Tracking / Databases', 'Seguimiento / bases de datos'],
  ['Tracking', 'Seguimiento'],
  ['Database', 'Base de datos'],
  ['Databases', 'Bases de datos'],
  ['Search Engine', 'Buscador'],
  ['Search Engines', 'Buscadores'],
  ['Search Tool', 'Herramienta de busqueda'],
  ['Search Tools', 'Herramientas de busqueda'],
  ['Search', 'Busqueda'],
  ['Index', 'Indice'],
  ['Indexes', 'Indices'],
  ['Directory', 'Directorio'],
  ['Directories', 'Directorios'],
  ['Guide', 'Guia'],
  ['Guides', 'Guias'],
  ['Tutorial', 'Tutorial'],
  ['Tutorials', 'Tutoriales'],
  ['Course', 'Curso'],
  ['Courses', 'Cursos'],
  ['Learning Resources', 'Recursos de aprendizaje'],
  ['Learning', 'Aprendizaje'],
  ['Educational', 'Educativo'],
  ['Documentaries', 'Documentales'],
  ['Documentary', 'Documental'],
  ['Books', 'Libros'],
  ['Book', 'Libro'],
  ['Comics', 'Comics'],
  ['Manga', 'Manga'],
  ['Magazine', 'Revista'],
  ['Magazines', 'Revistas'],
  ['Newspapers', 'Periodicos'],
  ['Audiobooks', 'Audiolibros'],
  ['Audiobook', 'Audiolibro'],
  ['Music', 'Musica'],
  ['Podcasts', 'Podcasts'],
  ['Podcast', 'Podcast'],
  ['Radio', 'Radio'],
  ['Audio', 'Audio'],
  ['Video', 'Video'],
  ['Image', 'Imagen'],
  ['Images', 'Imagenes'],
  ['Photo', 'Foto'],
  ['Photos', 'Fotos'],
  ['Text', 'Texto'],
  ['File', 'Archivo'],
  ['Files', 'Archivos'],
  ['System', 'Sistema'],
  ['Developer', 'Desarrollo'],
  ['Development', 'Desarrollo'],
  ['Programming', 'Programacion'],
  ['Code', 'Codigo'],
  ['Coding', 'Programacion'],
  ['Game', 'Juego'],
  ['Games', 'Juegos'],
  ['Gaming', 'Juegos'],
  ['Emulation', 'Emulacion'],
  ['Emulators', 'Emuladores'],
  ['Emulator', 'Emulador'],
  ['ROMs', 'ROMs'],
  ['ROM', 'ROM'],
  ['Tools', 'Herramientas'],
  ['Tool', 'Herramienta'],
  ['Extensions', 'Extensiones'],
  ['Extension', 'Extension'],
  ['Userscripts', 'Userscripts'],
  ['Userscript', 'Userscript'],
  ['Browser', 'Navegador'],
  ['Browsers', 'Navegadores'],
  ['Privacy-Focused Browsers', 'Navegadores enfocados en privacidad'],
  ['Privacy', 'Privacidad'],
  ['Security', 'Seguridad'],
  ['Adblocking', 'Bloqueo de anuncios'],
  ['Adblock', 'Bloqueador de anuncios'],
  ['Ad Blocker', 'Bloqueador de anuncios'],
  ['Ad Blockers', 'Bloqueadores de anuncios'],
  ['Antivirus', 'Antivirus'],
  ['Anti-Malware', 'Anti-malware'],
  ['Malware', 'Malware'],
  ['VPN', 'VPN'],
  ['Proxy', 'Proxy'],
  ['Proxies', 'Proxies'],
  ['DNS', 'DNS'],
  ['Email', 'Email'],
  ['Temp Mail', 'Correo temporal'],
  ['Password', 'Contrasena'],
  ['Passwords', 'Contrasenas'],
  ['Messenger', 'Mensajeria'],
  ['Messengers', 'Mensajeria'],
  ['Encrypted', 'Cifrado'],
  ['Fingerprinting', 'Huella digital'],
  ['Open Directories', 'Directorios abiertos'],
  ['Open Directory', 'Directorio abierto'],
  ['File Host', 'Servidor de archivos'],
  ['File Hosts', 'Servidores de archivos'],
  ['Cloud Storage', 'Almacenamiento en la nube'],
  ['Storage', 'Almacenamiento'],
  ['Backup', 'Copia de seguridad'],
  ['Backups', 'Copias de seguridad'],
  ['Subtitle', 'Subtitulo'],
  ['Subtitles', 'Subtitulos'],
  ['Lyrics', 'Letras'],
  ['Player', 'Reproductor'],
  ['Players', 'Reproductores'],
  ['Server', 'Servidor'],
  ['Servers', 'Servidores'],
  ['Frontend', 'Frontend'],
  ['Frontends', 'Frontends'],
  ['Aggregator', 'Agregador'],
  ['Aggregators', 'Agregadores'],
  ['Archive', 'Archivo historico'],
  ['Archives', 'Archivos historicos'],
  ['Public Domain', 'Dominio publico'],
  ['Live TV', 'TV en directo'],
  ['Live Sports', 'Deportes en directo'],
  ['Sports', 'Deportes'],
  ['Drama', 'Drama'],
  ['Cartoon', 'Dibujos animados'],
  ['Cartoons', 'Dibujos animados'],
  ['Anime Streaming', 'Streaming de anime'],
  ['Video Quality', 'Calidad de video'],
  ['Quality', 'Calidad'],
  ['Release Group', 'Grupo de lanzamiento'],
  ['Release Type', 'Tipo de lanzamiento'],
  ['Recommendations', 'Recomendaciones'],
  ['Recommendation', 'Recomendacion'],
  ['Discover', 'Descubrir'],
  ['Calendar', 'Calendario'],
  ['Upcoming', 'Proximos estrenos'],
  ['Status', 'Estado'],
  ['Mirrors', 'Mirrors'],
  ['Mirror', 'Mirror'],
  ['Clones', 'Clones'],
  ['Clone', 'Clon'],
  ['Mostly 3rd Party Hosts', 'Principalmente hosts de terceros'],
  ['3rd Party Hosts', 'Hosts de terceros'],
  ['Third Party Hosts', 'Hosts de terceros'],
  ['Telegram Channels', 'Canales de Telegram'],
  ['Telegram Channel', 'Canal de Telegram'],
  ['Telegram Bots', 'Bots de Telegram'],
  ['Discord Server', 'Servidor de Discord'],
  ['Subreddit', 'Subreddit'],
  ['Forum', 'Foro'],
  ['Forums', 'Foros'],
  ['Android Apps', 'Apps de Android'],
  ['Android App', 'App de Android'],
  ['iOS Apps', 'Apps de iOS'],
  ['Mobile Apps', 'Apps moviles'],
  ['Desktop App', 'App de escritorio'],
  ['Desktop Apps', 'Apps de escritorio'],
  ['CLI', 'CLI'],
  ['GUI', 'Interfaz grafica'],
  ['Web App', 'App web'],
  ['Web Apps', 'Apps web'],
  ['Self-Hosting', 'Autoalojamiento'],
  ['Self Hosting', 'Autoalojamiento'],
  ['Local', 'Local'],
  ['Online', 'Online'],
  ['Offline', 'Offline'],
  ['Free w/ Ads', 'Gratis con anuncios'],
  ['Free with Ads', 'Gratis con anuncios'],
  ['Free', 'Gratis'],
  ['Premium', 'Premium'],
  ['Paid', 'De pago'],
  ['No Ads', 'Sin anuncios'],
  ['Ads', 'Anuncios'],
  ['Accounts', 'Cuentas'],
  ['Account', 'Cuenta'],
  ['Registration', 'Registro'],
  ['Login', 'Inicio de sesion'],
  ['Mostly', 'Principalmente'],
  ['High Quality', 'Alta calidad'],
  ['Low Quality', 'Baja calidad'],
  ['Compare', 'Comparar'],
  ['Converter', 'Convertidor'],
  ['Converters', 'Convertidores'],
  ['Editor', 'Editor'],
  ['Editors', 'Editores'],
  ['Generator', 'Generador'],
  ['Generators', 'Generadores'],
  ['Viewer', 'Visor'],
  ['Viewers', 'Visores'],
  ['Downloader', 'Descargador'],
  ['Downloaders', 'Descargadores'],
  ['Scanner', 'Escaner'],
  ['Scanners', 'Escaneres'],
  ['Monitor', 'Monitor'],
  ['Monitoring', 'Monitorizacion'],
  ['Tracker', 'Tracker'],
  ['Trackers', 'Trackers'],
  ['Client', 'Cliente'],
  ['Clients', 'Clientes'],
  ['Alternative', 'Alternativa'],
  ['Alternatives', 'Alternativas'],
  ['Collection', 'Coleccion'],
  ['Collections', 'Colecciones'],
  ['List', 'Lista'],
  ['Lists', 'Listas'],
  ['Map', 'Mapa'],
  ['Maps', 'Mapas'],
  ['News', 'Noticias'],
  ['Health', 'Salud'],
  ['Food', 'Comida'],
  ['Fun', 'Ocio'],
  ['Science', 'Ciencia'],
  ['Math', 'Matematicas'],
  ['Space', 'Espacio'],
  ['History', 'Historia'],
  ['Humanities', 'Humanidades'],
  ['Language Learning', 'Aprendizaje de idiomas'],
  ['Language', 'Idioma'],
  ['Exam Prep', 'Preparacion de examenes'],
  ['Skills', 'Habilidades'],
  ['Hobbies', 'Aficiones'],
  ['DIY', 'Hazlo tu mismo'],
  ['Design', 'Diseno'],
  ['Fonts', 'Fuentes'],
  ['Icons', 'Iconos'],
  ['Icon', 'Icono'],
  ['Wallpapers', 'Fondos de pantalla'],
  ['Wallpaper', 'Fondo de pantalla'],
  ['AI Chatbots', 'Chatbots de IA'],
  ['Chatbots', 'Chatbots'],
  ['Chatbot', 'Chatbot'],
  ['Text Generators', 'Generadores de texto'],
  ['Image Generators', 'Generadores de imagen'],
  ['Video Generation', 'Generacion de video'],
  ['Image Generation', 'Generacion de imagen'],
  ['Audio Generation', 'Generacion de audio'],
  ['Text to Speech', 'Texto a voz'],
  ['Voice', 'Voz'],
  ['Prompts', 'Prompts'],
  ['Benchmarks', 'Benchmarks'],
  ['Machine Learning', 'Aprendizaje automatico'],
  ['For browsers', 'Para navegadores'],
  ['For mobile', 'Para movil'],
  ['For Android', 'Para Android'],
  ['For iOS', 'Para iOS'],
  ['We recommend', 'Recomendamos'],
  ['recommended', 'recomendado'],
  ['recommend', 'recomendar'],
  ['Use', 'Usa'],
  ['Check', 'Consulta'],
  ['Note that', 'Ten en cuenta que'],
  ['Note', 'Nota'],
  ['Warning', 'Advertencia'],
  ['Before installing', 'Antes de instalar'],
  ['scan', 'escanear'],
  ['false positive', 'falso positivo'],
  ['sandbox', 'sandbox'],
  ['setup', 'instalador'],
  ['install', 'instalar'],
  ['skip annoying countdowns', 'saltar cuentas atras molestas'],
  ['can cause conflicts', 'puede causar conflictos'],
  ['should be enough', 'deberia ser suficiente'],
  ['works on', 'funciona en'],
  ['you can also try', 'tambien puedes probar'],
  ['if you prefer', 'si prefieres'],
  ['look through', 'revisar'],
  ['enhance your browser', 'mejorar tu navegador'],
  ['Need', 'Necesita'],
  ['Requires', 'Requiere'],
  ['No Registration', 'Sin registro'],
  ['No Sign-Up', 'Sin registro'],
  ['Sign-Up', 'Registro'],
  ['Mostly', 'Principalmente'],
  ['Auto', 'Automatico']
];

const ES_WORDS = [
  [' and ', ' y '],
  [' or ', ' o '],
  [' with ', ' con '],
  [' without ', ' sin '],
  [' for ', ' para '],
  [' from ', ' desde '],
  [' via ', ' via '],
  [' by ', ' por '],
  [' in ', ' en '],
  [' of ', ' de '],
  [' too', ' tambien'],
  [' like ', ' como '],
  [' below', ' mas abajo']
];

function replacePhrase(text, from, to) {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundaryStart = /^[A-Za-z0-9]/.test(from) ? '\\b' : '';
  const boundaryEnd = /[A-Za-z0-9]$/.test(from) ? '\\b' : '';
  return text.replace(new RegExp(`${boundaryStart}${escaped}${boundaryEnd}`, 'gi'), to);
}

function translateContextToSpanish(text = '') {
  if (!text) return '';
  let translated = ` ${text} `;
  const sorted = [...ES_PHRASES].sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of sorted) translated = replacePhrase(translated, from, to);
  for (const [from, to] of ES_WORDS) translated = translated.replace(new RegExp(from, 'gi'), to);
  translated = translated
    .replace(/\ba ([A-Z][A-Za-z0-9+.-]*(?:\s+[A-Z][A-Za-z0-9+.-]*)*) to\b/g, '$1 para')
    .replace(/\bto saltar\b/gi, 'para saltar')
    .replace(/\bthe version completa\b/gi, 'la version completa')
    .replace(/\bpara Navegador Bloqueo de anuncios\b/gi, 'para bloqueo de anuncios en navegador')
    .replace(/\bBloqueadores de anuncios Bloqueadores de anuncios\b/gi, 'bloqueadores de anuncios')
    .replace(/\bbloqueadores bloqueadores de anuncios\b/gi, 'bloqueadores de anuncios')
    .replace(/\bnormales Bloqueadores de anuncios\b/gi, 'bloqueadores de anuncios normales')
    .replace(/\bTambien ten en cuenta recomendamos\b/gi, 'Tambien ten en cuenta que recomendamos')
    .replace(/\bso no hay problema\b/gi, 'asi que no hay problema')
    .replace(/\bAnuncios\b/g, 'anuncios')
    .replace(/\btambien funciona en navegadores moviles como ([^.]+) tambien\b/gi, 'tambien funciona en navegadores moviles como $1')
    .replace(/\bRecomendamos\b/g, 'recomendamos');

  return translated
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([([/])\s+/g, '$1')
    .replace(/\s+([)\]/])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function spanishTermHints(...values) {
  const text = values.filter(Boolean).join(' ');
  const hints = new Set();
  for (const [en, es] of Object.entries({ ...ES_TITLES, ...ES_DESCRIPTIONS, ...ES_TERMS })) {
    if (text.toLowerCase().includes(en.toLowerCase())) hints.add(es.toLowerCase());
  }
  return [...hints].join(' ');
}

function buildExportData(pages, links, meta) {
  const byRoute = new Map(pages.map((page) => [page.route, []]));
  for (const link of links) byRoute.get(link.route)?.push(link);

  const totalUnique = new Set(links.map((link) => link.href)).size;
  const generatedAt = new Date().toISOString();
  const exportPages = [];
  const exportLinks = [];

  for (const page of pages) {
    const pageLinks = byRoute.get(page.route) || [];
    const pageId = idFromRoute(page.route);
    const sectionIds = new Map();
    const subsectionIds = new Map();
    const sectionSeen = new Set();
    const sections = [];

    for (const link of pageLinks) {
      const sectionName = link.section || page.title;
      if (!sectionIds.has(sectionName)) {
        const sectionId = uniqueId(slugify(sectionName, 'section'), sectionSeen);
        sectionIds.set(sectionName, sectionId);
        sections.push({
          id: sectionId,
          title: sectionName,
          count: 0,
          subsections: []
        });
      }
      const section = sections.find((entry) => entry.id === sectionIds.get(sectionName));
      section.count += 1;

      let subsectionId = '';
      if (link.subsection) {
        const key = `${sectionName}::${link.subsection}`;
        if (!subsectionIds.has(key)) {
          subsectionId = uniqueId(`${section.id}-${slugify(link.subsection, 'subsection')}`, sectionSeen);
          subsectionIds.set(key, subsectionId);
          section.subsections.push({
            id: subsectionId,
            title: link.subsection,
            count: 0
          });
        }
        subsectionId = subsectionIds.get(key);
        const subsection = section.subsections.find((entry) => entry.id === subsectionId);
        subsection.count += 1;
      }

      exportLinks.push({
        pageId,
        group: page.group,
        page: page.title,
        route: page.route,
        source: page.source,
        section: sectionName,
        sectionId: section.id,
        subsection: link.subsection || '',
        subsectionId,
        subsubsection: link.subsubsection || '',
        text: link.text,
        href: link.href,
        decodedHref: link.decodedHref || '',
        context: link.context || link.text,
        contextEs: translateContextToSpanish(link.context || link.text),
        badges: link.badges,
        search: [
          page.group,
          page.title,
          sectionName,
          link.subsection,
          link.subsubsection,
          link.text,
          link.href,
          link.context,
          translateContextToSpanish(link.context || link.text)
        ].filter(Boolean).join(' ').toLowerCase()
          + ' ' + spanishTermHints(page.group, page.title, sectionName, link.subsection, link.subsubsection, link.context)
      });
    }

    exportPages.push({
      id: pageId,
      group: page.group,
      groupEs: ES_GROUPS[page.group] || page.group,
      route: page.route,
      title: page.title,
      titleEs: ES_TITLES[page.title] || page.title,
      description: page.description || '',
      descriptionEs: ES_DESCRIPTIONS[page.description] || page.description || '',
      source: page.source,
      count: pageLinks.length,
      sections
    });
  }

  return {
    meta: {
      generatedAt,
      commit: meta.commit || '',
      repoPushedAt: meta.repoPushedAt || '',
      totalPages: exportPages.length,
      totalLinks: exportLinks.length,
      uniqueUrls: totalUnique
    },
    pages: exportPages,
    links: exportLinks
  };
}

function renderHtml(data) {
  const dataJson = jsonForScript(data);
  const metaJson = jsonForScript(data.meta);

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FMHY Links Export</title>
  <style>
    :root { color-scheme: light dark; --bg: #f5f6f3; --panel: #ffffff; --panel-2: #eef4f2; --text: #1d2428; --muted: #5c6870; --line: #d9dfdf; --brand: #007c89; --brand-strong: #005b65; --accent: #9b5a1a; --soft: #e8f3f4; --danger-soft: #fff0df; --shadow: 0 18px 40px rgba(27, 36, 40, .10); }
    @media (prefers-color-scheme: dark) { :root { --bg: #101314; --panel: #181d1f; --panel-2: #202729; --text: #edf2f2; --muted: #aebabc; --line: #30383a; --brand: #7bc5e4; --brand-strong: #9fd8ed; --accent: #f3b35f; --soft: #193139; --danger-soft: #342719; --shadow: 0 18px 40px rgba(0, 0, 0, .35); } }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body { margin: 0; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    a { color: var(--brand); }
    button, input { font: inherit; }
    button { cursor: pointer; }
    .app-shell { display: grid; grid-template-columns: 300px minmax(0, 1fr) 260px; min-height: 100vh; }
    .mobile-bar { display: none; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--line); background: var(--panel); position: sticky; top: 0; z-index: 40; }
    .icon-button, .text-button, .filter-button { min-height: 36px; border: 1px solid var(--line); border-radius: 7px; background: var(--panel); color: var(--text); }
    .icon-button { width: 38px; display: inline-grid; place-items: center; }
    .text-button { padding: 0 12px; font-weight: 700; }
    .sidebar { position: sticky; top: 0; height: 100vh; overflow: auto; padding: 18px 14px; border-right: 1px solid var(--line); background: var(--panel); }
    .brand-block h1 { margin: 0; font-size: 22px; letter-spacing: 0; }
    .brand-block p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
    .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 16px 0; }
    .meta-card { padding: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
    .meta-card strong { display: block; font-size: 17px; }
    .meta-card span { color: var(--muted); font-size: 12px; }
    .nav-group { margin-top: 16px; }
    .nav-group-title { margin: 0 0 6px; color: var(--muted); font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: .04em; }
    .page-button { width: 100%; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 8px 10px; margin: 3px 0; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--text); text-align: left; }
    .page-button:hover { background: var(--panel-2); }
    .page-button.active { border-color: var(--brand); background: var(--soft); color: var(--brand-strong); }
    .page-button span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pill-count { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
    .content { min-width: 0; padding: 22px clamp(18px, 4vw, 44px) 48px; }
    .topbar { position: sticky; top: 0; z-index: 20; display: grid; grid-template-columns: minmax(180px, 1fr) auto; gap: 12px; align-items: center; padding: 12px 0 16px; background: linear-gradient(var(--bg) 75%, color-mix(in srgb, var(--bg) 0%, transparent)); }
    .search-wrap { position: relative; }
    #search { width: 100%; min-height: 44px; padding: 0 46px 0 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--text); }
    #clearSearch { position: absolute; right: 5px; top: 4px; }
    .filters { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; justify-content: end; }
    .filter-button { padding: 0 10px; color: var(--muted); }
    .filter-button.active { border-color: var(--brand); background: var(--soft); color: var(--brand-strong); }
    .language-toggle { min-width: 58px; font-weight: 800; color: var(--brand-strong); }
    .view-heading { display: flex; justify-content: space-between; gap: 18px; align-items: start; margin: 8px 0 18px; }
    .eyebrow { color: var(--brand); font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: .04em; }
    .view-heading h2 { margin: 2px 0 4px; font-size: clamp(28px, 4vw, 44px); letter-spacing: 0; }
    .view-heading p { margin: 0; color: var(--muted); max-width: 860px; }
    .view-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: end; }
    .result-summary { color: var(--muted); margin-bottom: 14px; }
    .section-block { scroll-margin-top: 92px; margin: 24px 0; }
    .section-block h3 { margin: 0 0 8px; font-size: 23px; letter-spacing: 0; }
    .section-block h4 { margin: 18px 0 8px; font-size: 17px; color: var(--accent); letter-spacing: 0; }
    .link-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 14px; padding: 12px; margin: 8px 0; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
    .link-title { color: var(--brand); font-weight: 780; font-size: 16px; overflow-wrap: anywhere; }
    .url, .decoded { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    .link-row p { grid-column: 1 / -1; margin: 0; color: var(--text); }
    .badges { display: flex; gap: 4px; flex-wrap: wrap; justify-content: end; align-content: start; }
    .badge { border: 1px solid var(--line); border-radius: 999px; padding: 2px 7px; font-size: 12px; color: var(--muted); background: var(--bg); }
    .badge.starred { color: #6d4b00; background: #fff5ce; border-color: #e8cf75; }
    .badge.internal { color: var(--brand); background: var(--soft); }
    .badge.mirror { color: var(--accent); }
    .section-nav { position: sticky; top: 0; height: 100vh; overflow: auto; padding: 22px 14px; border-left: 1px solid var(--line); background: color-mix(in srgb, var(--panel) 82%, transparent); }
    .section-nav h2 { margin: 0 0 10px; font-size: 14px; }
    .section-link { display: block; padding: 6px 8px; border-left: 2px solid transparent; color: var(--muted); text-decoration: none; font-size: 13px; }
    .section-link:hover, .section-link.active { border-color: var(--brand); color: var(--brand-strong); background: var(--soft); }
    .section-link.sub { padding-left: 18px; font-size: 12px; }
    .empty-state { padding: 24px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--muted); }
    .toast { position: fixed; right: 18px; bottom: 18px; z-index: 60; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--text); box-shadow: var(--shadow); opacity: 0; transform: translateY(12px); transition: .2s ease; pointer-events: none; }
    .toast.show { opacity: 1; transform: translateY(0); }
    @media (max-width: 1180px) { .app-shell { grid-template-columns: 280px minmax(0, 1fr); } .section-nav { display: none; } }
    @media (max-width: 820px) { .mobile-bar { display: flex; } .app-shell { display: block; } .sidebar { position: fixed; inset: 0 auto 0 0; z-index: 50; width: min(86vw, 320px); transform: translateX(-105%); transition: transform .2s ease; box-shadow: var(--shadow); } body.nav-open .sidebar { transform: translateX(0); } body.nav-open::after { content: ""; position: fixed; inset: 0; z-index: 45; background: rgba(0, 0, 0, .45); } .content { padding: 14px 14px 44px; } .topbar { position: static; display: block; } .filters { justify-content: start; margin-top: 10px; } .view-heading { display: block; } .view-actions { justify-content: start; margin-top: 12px; } .link-row { display: block; } .badges { justify-content: start; margin-top: 8px; } }
  </style>
</head>
<body>
  <script>window.FMHY_EXPORT_META = ${metaJson};</script>
  <script type="application/json" id="fmhy-data">${dataJson}</script>
  <div class="mobile-bar">
    <button class="icon-button" id="openNav" aria-label="Abrir navegacion">☰</button>
    <strong data-i18n="appTitle">FMHY Links</strong>
    <button class="icon-button" id="mobileTop" aria-label="Volver arriba">↑</button>
  </div>
  <div class="app-shell">
    <aside class="sidebar" id="sidebar" aria-label="Paginas FMHY">
      <div class="brand-block">
        <h1 data-i18n="appTitle">FMHY Links</h1>
        <p data-i18n="appSubtitle">Explorador local del contenido wiki principal.</p>
      </div>
      <div class="meta-grid">
        <div class="meta-card"><strong id="metaPages">0</strong><span data-i18n="pagesLabel">paginas</span></div>
        <div class="meta-card"><strong id="metaLinks">0</strong><span data-i18n="linksLabel">enlaces</span></div>
        <div class="meta-card"><strong id="metaUnique">0</strong><span data-i18n="uniqueLabel">URLs unicas</span></div>
        <div class="meta-card"><strong id="metaRev">--</strong><span data-i18n="revisionLabel">revision</span></div>
      </div>
      <nav id="pageNav"></nav>
    </aside>
    <main class="content">
      <div class="topbar">
        <div class="search-wrap">
          <input id="search" type="search" placeholder="Buscar en todas las paginas por nombre, URL o descripcion" autocomplete="off">
          <button class="icon-button" id="clearSearch" aria-label="Limpiar busqueda">×</button>
        </div>
        <div class="filters" id="filters" aria-label="Filtros">
          <button class="filter-button" data-filter="starred">Starred</button>
          <button class="filter-button" data-filter="internal">Internal</button>
          <button class="filter-button" data-filter="external">External</button>
          <button class="filter-button" data-filter="mirror">Mirrors</button>
          <button class="filter-button language-toggle" id="languageToggle" type="button" aria-label="Cambiar idioma">ES</button>
        </div>
      </div>
      <section class="view-heading">
        <div>
          <div class="eyebrow" id="viewGroup">FMHY</div>
          <h2 id="viewTitle">Cargando...</h2>
          <p id="viewDescription"></p>
        </div>
        <div class="view-actions">
          <a class="text-button" id="sourceLink" href="https://fmhy.net/" target="_blank" rel="noreferrer" data-i18n="sourceLink">Ver en FMHY</a>
          <button class="text-button" id="copyUrl" data-i18n="copyUrl">Copiar URL</button>
          <button class="text-button" id="backTop" data-i18n="backTop">Arriba</button>
        </div>
      </section>
      <div class="result-summary" id="resultSummary"></div>
      <div id="results"></div>
    </main>
    <aside class="section-nav" aria-label="Secciones">
      <h2 data-i18n="sectionsTitle">Secciones</h2>
      <nav id="sectionNav"></nav>
    </aside>
  </div>
  <div class="toast" id="toast"></div>
  <script>
    const DATA = JSON.parse(document.getElementById('fmhy-data').textContent);
    const pages = DATA.pages;
    const links = DATA.links;
    const pageById = new Map(pages.map((page) => [page.id, page]));
    const linksByPage = new Map(pages.map((page) => [page.id, links.filter((link) => link.pageId === page.id)]));
    const filters = new Set();
    const uiText = {
      es: {
        appTitle: 'FMHY Links',
        appSubtitle: 'Explorador local del contenido wiki principal.',
        pagesLabel: 'paginas',
        linksLabel: 'enlaces',
        uniqueLabel: 'URLs unicas',
        revisionLabel: 'revision',
        sourceLink: 'Ver en FMHY',
        copyUrl: 'Copiar URL',
        backTop: 'Arriba',
        sectionsTitle: 'Secciones',
        searchPlaceholder: 'Buscar en todas las paginas por nombre, URL o descripcion',
        globalSearch: 'Busqueda global',
        groupedResults: 'Resultados agrupados por el orden original de FMHY.',
        exportedContent: 'Contenido exportado desde FMHY.',
        resultsFor: 'Resultados para',
        visibleLinks: 'enlaces visibles de',
        activeFilters: 'con filtros activos',
        noLinks: 'No hay enlaces para esta vista.',
        copied: 'URL copiada',
        copyFailed: 'No se pudo copiar',
        filterLabels: { starred: 'Destacados', internal: 'FMHY', external: 'Externos', mirror: 'Mirrors' },
        badgeLabels: { starred: 'destacado', internal: 'FMHY', external: 'externo', mirror: 'mirror', base64: 'base64' },
        toggleLabel: 'EN',
        locale: 'es-ES'
      },
      en: {
        appTitle: 'FMHY Links',
        appSubtitle: 'Local explorer for the main FMHY wiki content.',
        pagesLabel: 'pages',
        linksLabel: 'links',
        uniqueLabel: 'unique URLs',
        revisionLabel: 'revision',
        sourceLink: 'View on FMHY',
        copyUrl: 'Copy URL',
        backTop: 'Top',
        sectionsTitle: 'Sections',
        searchPlaceholder: 'Search all pages by name, URL, or description',
        globalSearch: 'Global search',
        groupedResults: 'Results grouped by the original FMHY order.',
        exportedContent: 'Content exported from FMHY.',
        resultsFor: 'Results for',
        visibleLinks: 'visible links of',
        activeFilters: 'with active filters',
        noLinks: 'No links for this view.',
        copied: 'URL copied',
        copyFailed: 'Could not copy',
        filterLabels: { starred: 'Starred', internal: 'Internal', external: 'External', mirror: 'Mirrors' },
        badgeLabels: { starred: 'starred', internal: 'internal', external: 'external', mirror: 'mirror', base64: 'base64' },
        toggleLabel: 'ES',
        locale: 'en-US'
      }
    };
    const state = {
      pageId: pages[0]?.id || '',
      q: '',
      section: '',
      lang: localStorage.getItem('fmhy-links-lang') || 'es'
    };
    const els = {
      pageNav: document.getElementById('pageNav'),
      sectionNav: document.getElementById('sectionNav'),
      results: document.getElementById('results'),
      search: document.getElementById('search'),
      clearSearch: document.getElementById('clearSearch'),
      viewGroup: document.getElementById('viewGroup'),
      viewTitle: document.getElementById('viewTitle'),
      viewDescription: document.getElementById('viewDescription'),
      sourceLink: document.getElementById('sourceLink'),
      resultSummary: document.getElementById('resultSummary'),
      languageToggle: document.getElementById('languageToggle'),
      toast: document.getElementById('toast')
    };

    const t = (key) => uiText[state.lang]?.[key] || uiText.es[key] || key;
    const displayGroup = (pageOrGroup) => {
      if (typeof pageOrGroup === 'string') return state.lang === 'es' ? ({ Intro: 'Inicio', Wiki: 'Wiki', Tools: 'Herramientas', More: 'Mas' }[pageOrGroup] || pageOrGroup) : pageOrGroup;
      return state.lang === 'es' ? (pageOrGroup.groupEs || pageOrGroup.group) : pageOrGroup.group;
    };
    const displayPageTitle = (page) => state.lang === 'es' ? (page.titleEs || page.title) : page.title;
    const displayPageDescription = (page) => state.lang === 'es' ? (page.descriptionEs || page.description) : page.description;
    const filterLabel = (filter) => t('filterLabels')[filter] || filter;
    const badgeLabel = (badge) => t('badgeLabels')[badge] || badge;
    const displayContext = (link) => state.lang === 'es' ? (link.contextEs || link.context || link.text) : (link.context || link.text);
    const formatNumber = (value) => Number(value || 0).toLocaleString(t('locale'));
    const escapeHtml = (value = '') => String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
    const normalize = (value = '') => String(value).trim().toLowerCase();
    const termsFor = (query) => normalize(query).split(/\\s+/).filter(Boolean);
    const pageFromLegacyHash = (hash) => {
      const raw = hash.replace(/^#/, '');
      if (!raw || raw.includes('=')) return '';
      return pages.find((page) => page.id === raw || page.route.replace(/^\\//, '').replace(/[#/]+/g, '-') === raw)?.id || '';
    };
    const updateHash = () => {
      const params = new URLSearchParams();
      if (state.pageId) params.set('page', state.pageId);
      if (state.section) params.set('section', state.section);
      if (state.q) params.set('q', state.q);
      if (filters.size) params.set('filters', [...filters].join(','));
      history.replaceState(null, '', '#' + params.toString());
    };
    const parseHash = () => {
      const legacy = pageFromLegacyHash(location.hash);
      if (legacy) {
        state.pageId = legacy;
        state.q = '';
        state.section = '';
        filters.clear();
        return;
      }
      const params = new URLSearchParams(location.hash.replace(/^#/, ''));
      const pageId = params.get('page');
      state.pageId = pageById.has(pageId) ? pageId : state.pageId;
      state.q = params.get('q') || '';
      state.section = params.get('section') || '';
      filters.clear();
      for (const filter of (params.get('filters') || '').split(',').filter(Boolean)) filters.add(filter);
    };
    const passesFilters = (link) => {
      for (const filter of filters) {
        if (!link.badges.includes(filter)) return false;
      }
      return true;
    };
    const matchesSearch = (link, terms) => terms.every((term) => link.search.includes(term));
    const applyLanguage = () => {
      document.documentElement.lang = state.lang === 'es' ? 'es' : 'en';
      document.querySelectorAll('[data-i18n]').forEach((node) => {
        node.textContent = t(node.dataset.i18n);
      });
      els.search.placeholder = t('searchPlaceholder');
      els.languageToggle.textContent = t('toggleLabel');
      els.languageToggle.setAttribute('aria-label', state.lang === 'es' ? 'Switch to English' : 'Cambiar a castellano');
      document.querySelectorAll('.filter-button[data-filter]').forEach((button) => {
        button.textContent = filterLabel(button.dataset.filter);
      });
    };
    const makeBadges = (badges) => badges.map((badge) => '<span class="badge ' + escapeHtml(badge) + '">' + escapeHtml(badgeLabel(badge)) + '</span>').join('');
    const linkRow = (link) => {
      const decoded = link.decodedHref ? '<div class="decoded">decoded: <a href="' + escapeHtml(link.decodedHref) + '" target="_blank" rel="noreferrer">' + escapeHtml(link.decodedHref) + '</a></div>' : '';
      return '<article class="link-row">' +
        '<div class="link-main">' +
          '<a class="link-title" href="' + escapeHtml(link.href) + '" target="_blank" rel="noreferrer">' + escapeHtml(link.text) + '</a>' +
          '<div class="url">' + escapeHtml(link.href) + '</div>' +
          decoded +
        '</div>' +
        '<div class="badges">' + makeBadges(link.badges) + '</div>' +
        '<p>' + escapeHtml(displayContext(link)) + '</p>' +
      '</article>';
    };
    const groupLinks = (sourceLinks) => {
      let html = '';
      let lastPage = '';
      let lastSection = '';
      let lastSubsection = '';
      const globalMode = Boolean(state.q);
      for (const link of sourceLinks) {
        if (globalMode && link.page !== lastPage) {
          if (lastSection) html += '</section>';
          html += '<section class="section-block" id="' + escapeHtml(link.pageId) + '"><h3>' + escapeHtml(link.page) + '</h3>';
          lastPage = link.page;
          lastSection = '';
          lastSubsection = '';
        }
        if (link.section !== lastSection) {
          if (lastSection) html += '</section>';
          if (globalMode) {
            html += '<h4 id="' + escapeHtml(link.sectionId) + '">' + escapeHtml(link.section) + '</h4>';
          } else {
            html += '<section class="section-block" id="' + escapeHtml(link.sectionId) + '"><h3>' + escapeHtml(link.section) + '</h3>';
          }
          lastSection = link.section;
          lastSubsection = '';
        }
        if (link.subsection && link.subsection !== lastSubsection) {
          html += globalMode
            ? '<div class="eyebrow">' + escapeHtml(link.subsection) + '</div>'
            : '<h4 id="' + escapeHtml(link.subsectionId) + '">' + escapeHtml(link.subsection) + '</h4>';
          lastSubsection = link.subsection;
        }
        html += linkRow(link);
      }
      if (lastSection) html += '</section>';
      return html || '<div class="empty-state">' + escapeHtml(t('noLinks')) + '</div>';
    };
    const renderPageNav = () => {
      const groups = [...new Set(pages.map((page) => page.group))];
      els.pageNav.innerHTML = groups.map((group) => {
        const buttons = pages.filter((page) => page.group === group).map((page) =>
          '<button class="page-button' + (page.id === state.pageId ? ' active' : '') + '" data-page="' + escapeHtml(page.id) + '">' +
            '<span>' + escapeHtml(displayPageTitle(page)) + '</span><span class="pill-count">' + formatNumber(page.count) + '</span>' +
          '</button>'
        ).join('');
        return '<section class="nav-group"><h2 class="nav-group-title">' + escapeHtml(displayGroup(group)) + '</h2>' + buttons + '</section>';
      }).join('');
    };
    const renderSectionNav = (page, activeLinks) => {
      if (state.q) {
        els.sectionNav.innerHTML = '<span class="section-link">' + escapeHtml(t('globalSearch')) + '</span>';
        return;
      }
      const activeSectionIds = new Set(activeLinks.map((link) => link.sectionId));
      els.sectionNav.innerHTML = page.sections
        .filter((section) => activeSectionIds.has(section.id))
        .map((section) => {
          const subs = section.subsections.map((sub) => '<a class="section-link sub" href="#page=' + encodeURIComponent(page.id) + '&section=' + encodeURIComponent(sub.id) + '">' + escapeHtml(sub.title) + '</a>').join('');
          return '<a class="section-link" href="#page=' + encodeURIComponent(page.id) + '&section=' + encodeURIComponent(section.id) + '">' + escapeHtml(section.title) + ' <span class="pill-count">' + formatNumber(section.count) + '</span></a>' + subs;
        }).join('');
    };
    const render = () => {
      const page = pageById.get(state.pageId) || pages[0];
      state.pageId = page.id;
      const terms = termsFor(state.q);
      const sourceLinks = state.q ? links : (linksByPage.get(page.id) || []);
      const visibleLinks = sourceLinks.filter((link) => passesFilters(link) && (!terms.length || matchesSearch(link, terms)));
      applyLanguage();
      document.getElementById('metaPages').textContent = formatNumber(DATA.meta.totalPages);
      document.getElementById('metaLinks').textContent = formatNumber(DATA.meta.totalLinks);
      document.getElementById('metaUnique').textContent = formatNumber(DATA.meta.uniqueUrls);
      document.getElementById('metaRev').textContent = DATA.meta.commit ? DATA.meta.commit.slice(0, 8) : 'local';
      els.search.value = state.q;
      els.viewGroup.textContent = state.q ? t('globalSearch') : displayGroup(page);
      els.viewTitle.textContent = state.q ? t('resultsFor') + ' "' + state.q + '"' : displayPageTitle(page);
      els.viewDescription.textContent = state.q ? t('groupedResults') : (displayPageDescription(page) || t('exportedContent'));
      els.sourceLink.href = page.source;
      els.sourceLink.style.display = state.q ? 'none' : 'inline-flex';
      els.resultSummary.textContent = formatNumber(visibleLinks.length) + ' ' + t('visibleLinks') + ' ' + formatNumber(sourceLinks.length) + (filters.size ? ' ' + t('activeFilters') : '');
      document.querySelectorAll('.filter-button').forEach((button) => button.classList.toggle('active', filters.has(button.dataset.filter)));
      renderPageNav();
      renderSectionNav(page, visibleLinks);
      els.results.innerHTML = groupLinks(visibleLinks);
      if (state.section && !state.q) {
        requestAnimationFrame(() => document.getElementById(state.section)?.scrollIntoView({ block: 'start' }));
      }
      updateHash();
    };
    const showToast = (message) => {
      els.toast.textContent = message;
      els.toast.classList.add('show');
      setTimeout(() => els.toast.classList.remove('show'), 1400);
    };

    parseHash();
    render();
    els.pageNav.addEventListener('click', (event) => {
      const button = event.target.closest('[data-page]');
      if (!button) return;
      state.pageId = button.dataset.page;
      state.q = '';
      state.section = '';
      document.body.classList.remove('nav-open');
      scrollTo({ top: 0, behavior: 'smooth' });
      render();
    });
    els.sectionNav.addEventListener('click', (event) => {
      const link = event.target.closest('a[href^="#"]');
      if (!link) return;
      event.preventDefault();
      const params = new URLSearchParams(link.getAttribute('href').replace(/^#/, ''));
      state.pageId = params.get('page') || state.pageId;
      state.section = params.get('section') || '';
      state.q = '';
      render();
    });
    els.search.addEventListener('input', () => {
      state.q = els.search.value.trim();
      state.section = '';
      render();
    });
    els.clearSearch.addEventListener('click', () => {
      state.q = '';
      els.search.value = '';
      els.search.focus();
      render();
    });
    document.getElementById('filters').addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]');
      if (!button) return;
      if (filters.has(button.dataset.filter)) filters.delete(button.dataset.filter);
      else filters.add(button.dataset.filter);
      render();
    });
    els.languageToggle.addEventListener('click', () => {
      state.lang = state.lang === 'es' ? 'en' : 'es';
      localStorage.setItem('fmhy-links-lang', state.lang);
      render();
    });
    document.getElementById('copyUrl').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(location.href);
        showToast(t('copied'));
      } catch {
        showToast(t('copyFailed'));
      }
    });
    document.getElementById('backTop').addEventListener('click', () => scrollTo({ top: 0, behavior: 'smooth' }));
    document.getElementById('mobileTop').addEventListener('click', () => scrollTo({ top: 0, behavior: 'smooth' }));
    document.getElementById('openNav').addEventListener('click', () => document.body.classList.toggle('nav-open'));
    document.addEventListener('click', (event) => {
      if (document.body.classList.contains('nav-open') && !event.target.closest('.sidebar') && !event.target.closest('#openNav')) {
        document.body.classList.remove('nav-open');
      }
    });
    addEventListener('hashchange', () => {
      parseHash();
      render();
    });
  </script>
</body>
</html>
`;
}

async function main() {
  const [homeHtml, sitemapXml, repo, sharedTs] = await Promise.all([
    fetchText(`${BASE_URL}/`),
    fetchText(`${BASE_URL}/sitemap.xml`),
    fetchJson(REPO_API),
    fetchText(RAW_SHARED)
  ]);

  const siteData = extractVpSiteData(homeHtml);
  const pages = flattenSidebar(siteData.themeConfig.sidebar);
  const sitemapUrls = extractSitemapUrls(sitemapXml);
  const sitemapSet = new Set(sitemapUrls);
  const commit = extractCommit(homeHtml);
  const allLinks = [];
  const pageAudits = [];
  const errors = [];

  for (const page of pages) {
    await sleep(75);
    try {
      const url = new URL(page.route, BASE_URL).href;
      const html = await fetchText(url);
      const extracted = extractPage(page, html, sitemapSet);
      allLinks.push(...extracted.links);
      pageAudits.push(extracted.audit);
      console.log(`${page.route}: ${extracted.links.length} links`);
    } catch (error) {
      errors.push({ route: page.route, message: error.message });
      console.error(`${page.route}: ${error.message}`);
    }
  }

  const uniqueUrls = new Set(allLinks.map((link) => link.href));
  const audit = {
    generatedAt: new Date().toISOString(),
    source: {
      site: BASE_URL,
      repo: repo.full_name,
      repoPushedAt: repo.pushed_at,
      repoDefaultBranch: repo.default_branch,
      commit,
      sharedTsBytes: Buffer.byteLength(sharedTs, 'utf8')
    },
    scope: 'FMHY main wiki content pages: beginners guide, Wiki, Tools, and selected More pages.',
    totals: {
      pagesPlanned: pages.length,
      pagesSucceeded: pageAudits.length,
      pagesFailed: errors.length,
      links: allLinks.length,
      uniqueUrls: uniqueUrls.size,
      duplicateUrlCount: duplicateUrls(allLinks).length
    },
    pages: pageAudits,
    duplicates: duplicateUrls(allLinks),
    errors,
    repoWebRouteCheck: {
      includedRoutesMissingFromRepoShared: pages
        .map((page) => page.route)
        .filter((route) => !repoRoutesFromShared(sharedTs).includes(route)),
      repoSharedRoutesNotInScope: repoRoutesFromShared(sharedTs)
        .filter((route) => !pages.some((page) => page.route === route))
    },
    sitemapMissingIncludedRoutes: pages
      .map((page) => new URL(page.route, BASE_URL).href)
      .filter((url) => !sitemapSet.has(new URL(new URL(url).pathname, BASE_URL).href)),
    zeroExportPages: pageAudits.filter((page) => page.exportedLinkCount === 0).map((page) => page.route)
  };

  if (errors.length > 0) {
    await writeFile(OUT_AUDIT, `${JSON.stringify(audit, null, 2)}\n`);
    throw new Error(`Extraction failed for ${errors.length} page(s); see ${OUT_AUDIT}`);
  }

  for (const page of pageAudits) {
    if (page.renderedMainLinkCount !== page.exportedLinkCount) {
      throw new Error(`Count mismatch on ${page.route}`);
    }
  }

  const exportPages = pageAudits.map((auditPage) => ({
      group: pages.find((page) => page.route === auditPage.route)?.group || 'FMHY',
      route: auditPage.route,
      title: auditPage.title,
      description: auditPage.description || '',
      source: auditPage.source
    }));
  const exportData = buildExportData(
    exportPages,
    allLinks,
    { commit, repoPushedAt: repo.pushed_at }
  );
  audit.renderValidation = {
    pagesInData: exportData.pages.length,
    linksInData: exportData.links.length,
    uniqueUrlsInData: exportData.meta.uniqueUrls,
    defaultPageId: exportData.pages[0]?.id || null
  };

  const html = renderHtml(exportData);

  await writeFile(OUT_HTML, html);
  await writeFile(OUT_AUDIT, `${JSON.stringify(audit, null, 2)}\n`);
  console.log(`Wrote ${OUT_HTML}`);
  console.log(`Wrote ${OUT_AUDIT}`);
  console.log(`${allLinks.length} links, ${uniqueUrls.size} unique URLs, ${pages.length} pages`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
