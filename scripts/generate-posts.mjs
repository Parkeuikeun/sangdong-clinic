import fs from 'node:fs';
import path from 'node:path';

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ENABLE_AI_POSTS = String(process.env.ENABLE_AI_POSTS || 'false').toLowerCase() === 'true';
const MAX_POSTS = Number(process.env.MAX_POSTS || '1');
const SITE_URL = 'https://khbbclinic.com';
const BOOKING_URL = 'https://booking.naver.com/booking/13/bizes/263980';
const CLINIC_PHONE = '032-205-0058';
const KAKAO_URL = 'https://pf.kakao.com/_xjkjxkxj/chat';
const KAKAO_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" style="flex-shrink:0"><path fill="#FEE500" stroke="#C9B000" stroke-width="0.7" d="M12 3.2c-5.3 0-9.6 3.36-9.6 7.5 0 2.66 1.78 4.99 4.46 6.32-.16.58-.59 2.14-.67 2.47-.11.42.15.42.32.3.13-.09 2.09-1.42 2.94-2 .82.13 1.68.2 2.55.2 5.3 0 9.6-3.36 9.6-7.5S17.3 3.2 12 3.2z"/><circle cx="8.5" cy="10.7" r="1.05" fill="#3C1E1E"/><circle cx="12" cy="10.7" r="1.05" fill="#3C1E1E"/><circle cx="15.5" cy="10.7" r="1.05" fill="#3C1E1E"/></svg>';
const TEMP_DIR = process.env.RUNNER_TEMP || '/tmp';
const PROCESSED_FILE = path.join(TEMP_DIR, 'processed-pages.json');
const PR_BODY_FILE = path.join(TEMP_DIR, 'pr-body.md');

const getTodayKST = () => {
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
};

function writeGithubOutput(values) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(values).map(([k, v]) => {
    const clean = String(v ?? '').replace(/\r?\n/g, ' ').trim();
    return `${k}=${clean}`;
  });
  fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

function saveProcessedPages(status, pageIds) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  fs.writeFileSync(PROCESSED_FILE, JSON.stringify({ status, pageIds }), 'utf8');
}

async function markNotionStatus(pageId, statusName) {
  const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      properties: {
        상태: { select: { name: statusName } },
      },
    }),
  });

  if (!res.ok) {
    console.warn(`Notion 상태 변경 실패(${pageId} -> ${statusName}): ${res.status} ${await res.text()}`);
  } else {
    console.log(`Notion 상태 변경 완료: ${pageId} -> ${statusName}`);
  }
}

async function runMarkStatusOnly() {
  if (!NOTION_TOKEN) {
    console.error('NOTION_TOKEN 환경변수가 누락되었습니다.');
    process.exit(1);
  }
  if (!fs.existsSync(PROCESSED_FILE)) {
    console.log('상태 변경 대상 파일이 없습니다.');
    return;
  }
  const { status, pageIds } = JSON.parse(fs.readFileSync(PROCESSED_FILE, 'utf8'));
  for (const pageId of pageIds || []) {
    await markNotionStatus(pageId, status);
  }
}

async function fetchWaitingPages() {
  const res = await fetch(`https://api.notion.com/v1/databases/${NOTION_DATABASE_ID}/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      filter: {
        property: '상태',
        select: { equals: '대기' },
      },
      sorts: [{ property: '발행예정일', direction: 'ascending' }],
      page_size: 100,
    }),
  });

  if (!res.ok) {
    throw new Error(`Notion 조회 실패: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return data.results || [];
}

function getFileNameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    return decodeURIComponent(pathname.split('/').pop() || '');
  } catch {
    return '';
  }
}

function normalizeNotionFile(fileObj) {
  if (!fileObj) return null;
  const url = fileObj.type === 'external' ? fileObj.external?.url : fileObj.file?.url;
  if (!url) return null;
  const caption = Array.isArray(fileObj.caption)
    ? fileObj.caption.map((t) => t.plain_text).join('').trim()
    : '';
  const name = fileObj.name || caption || getFileNameFromUrl(url) || '';
  return { url, name };
}

function extractHtmlFileFromProps(props) {
  const isHtmlName = (name) => /\.html?$/i.test(name || '');
  const htmlProp = props['HTML파일'];
  if (htmlProp?.type === 'files' && htmlProp.files?.length > 0) {
    const files = htmlProp.files.map(normalizeNotionFile).filter(Boolean);
    const htmlMatch = files.find((f) => isHtmlName(f.name) || isHtmlName(getFileNameFromUrl(f.url)));
    if (htmlMatch) return htmlMatch;
    if (files[0]) return files[0];
  }

  for (const prop of Object.values(props || {})) {
    if (prop?.type !== 'files' || !Array.isArray(prop.files)) continue;
    for (const raw of prop.files) {
      const f = normalizeNotionFile(raw);
      if (f && (isHtmlName(f.name) || isHtmlName(getFileNameFromUrl(f.url)))) {
        return f;
      }
    }
  }
  return null;
}

async function fetchPageContent(pageId) {
  const lines = [];
  const fileBlocks = [];
  let cursor = undefined;

  while (true) {
    const url = new URL(`https://api.notion.com/v1/blocks/${pageId}/children`);
    url.searchParams.set('page_size', '100');
    if (cursor) url.searchParams.set('start_cursor', cursor);

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${NOTION_TOKEN}`,
        'Notion-Version': '2022-06-28',
      },
    });

    if (!res.ok) {
      console.warn(`Notion 본문 블록 조회 실패(${pageId}): ${res.status}`);
      break;
    }

    const data = await res.json();
    for (const block of data.results || []) {
      const type = block.type;
      const payload = block[type];

      if (type === 'file') {
        const normalized = normalizeNotionFile(payload);
        if (normalized) fileBlocks.push(normalized);
        continue;
      }

      const text = (payload?.rich_text || []).map((t) => t.plain_text).join('').trim();
      if (!text) continue;

      if (type === 'heading_1') lines.push(`# ${text}`);
      else if (type === 'heading_2') lines.push(`## ${text}`);
      else if (type === 'heading_3') lines.push(`### ${text}`);
      else if (type === 'bulleted_list_item') lines.push(`- ${text}`);
      else if (type === 'numbered_list_item') lines.push(`1. ${text}`);
      else if (type === 'quote' || type === 'callout') lines.push(`> ${text}`);
      else lines.push(text);
    }

    if (!data.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }

  return { bodyText: lines.join('\n\n').trim(), fileBlocks };
}

function findHtmlFileInBlocks(fileBlocks) {
  const isHtmlName = (name) => /\.html?$/i.test(name || '');
  return (
    fileBlocks.find((f) => isHtmlName(f.name) || isHtmlName(getFileNameFromUrl(f.url))) ||
    null
  );
}

function extractText(prop) {
  if (!prop) return '';
  if (prop.type === 'title') return prop.title.map((t) => t.plain_text).join('').trim();
  if (prop.type === 'rich_text') return prop.rich_text.map((t) => t.plain_text).join('').trim();
  if (prop.type === 'select') return prop.select?.name || '';
  return '';
}

function sanitizeSlug(raw) {
  let clean = String(raw || '').trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // 디코딩 실패 시 원본 유지
  }
  clean = path.basename(clean).replace(/\.html?$/i, '');
  clean = clean.replace(/[\/\\?%*:|"<>]/g, '').replace(/\.\.+/g, '').trim();
  return clean;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderInlineMarkdown(str) {
  let safe = escapeHtml(str);
  safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  safe = safe.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );
  return safe;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTags(str) {
  return decodeHtmlEntities(String(str || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitleFromHtml(html) {
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match) {
    const h1 = stripTags(h1Match[1]);
    if (h1) return h1;
  }
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const raw = stripTags(titleMatch[1]).replace(/\s*[|\-–—]\s*상동경희부부한의원.*$/, '').trim();
    if (raw) return raw;
  }
  return '';
}

function extractSummaryFromHtml(html, fallbackMemo) {
  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    if (/\bname\s*=\s*(?:"description"|'description')/i.test(tag)) {
      const m = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const val = decodeHtmlEntities((m?.[1] ?? m?.[2] ?? '').trim());
      if (val) return val;
    }
  }

  if (fallbackMemo) {
    return fallbackMemo.replace(/[#>*\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 110);
  }

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|header|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const pMatches = cleaned.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  for (const m of pMatches) {
    const text = stripTags(m[1]);
    if (text.length >= 15) return text.slice(0, 110);
  }

  const mainMatch = cleaned.match(/<(article|main|body)\b[^>]*>([\s\S]*?)<\/\1>/i);
  if (mainMatch) {
    return stripTags(mainMatch[2]).slice(0, 110);
  }
  return '';
}

function normalizeTag(raw) {
  let text = stripTags(raw);
  if (!text) return '';
  text = text.replace(/^#+/, '').trim();
  // 괄호 부연 설명 제거 (예: "자율신경실조증 (심장·호흡형)" -> "자율신경실조증", "건변성(Tendinosis)" -> "건변성")
  const withoutParen = text.replace(/\s*\([^)]*\)\s*/g, '').trim();
  if (withoutParen.length >= 2) {
    text = withoutParen;
  }
  // 공백·가운뎃점·특수기호 제거해 기존 해시태그 표기(#산후한약, #테니스엘보 등)와 통일
  text = text.replace(/[\s·•,;'"`<>\/?\\|:#~!@%^&*+=[\]{}()]/g, '');
  if (text.length < 2) return '';
  return text;
}

// HTML의 JSON-LD(about · keywords)와 <meta name="keywords">에서 최대 3개 태그 자동 추출
function extractTagsFromHtml(html, category = '', maxTags = 3) {
  const candidates = [];
  const seen = new Set();
  const normalizedCategory = normalizeTag(category);

  const pushTag = (raw, skipIfCategory = false) => {
    const tag = normalizeTag(raw);
    if (!tag) return;
    if (skipIfCategory && normalizedCategory && tag === normalizedCategory) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(tag);
  };

  const pushKeywordsValue = (val) => {
    if (typeof val === 'string') {
      for (const part of val.split(/[,;\n]+/)) {
        pushTag(part);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        pushKeywordsValue(item);
      }
    }
  };

  const pushAboutValue = (val) => {
    if (typeof val === 'string') {
      pushTag(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        pushAboutValue(item);
      }
    } else if (val && typeof val === 'object') {
      const types = Array.isArray(val['@type']) ? val['@type'] : [val['@type'] || ''];
      const isSpecialty = types.includes('MedicalSpecialty');
      if (typeof val.name === 'string') {
        pushTag(val.name, isSpecialty);
      }
    }
  };

  const SKIP_TYPES = new Set([
    'MedicalClinic',
    'Organization',
    'Physician',
    'Person',
    'BreadcrumbList',
    'ListItem',
    'ContactPoint',
    'PostalAddress',
    'FAQPage',
    'Question',
    'Answer',
  ]);
  const PAGE_TYPES = new Set([
    'MedicalWebPage',
    'Article',
    'BlogPosting',
    'NewsArticle',
    'TechArticle',
    'WebPage',
  ]);

  const collectFromNode = (node) => {
    if (!node || typeof node !== 'object') return;
    const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type'] || ''];
    if (types.some((t) => SKIP_TYPES.has(t))) return;
    if ('keywords' in node) pushKeywordsValue(node.keywords);
    if ('about' in node) pushAboutValue(node.about);
  };

  // 1) JSON-LD 블록에서 추출 (페이지 단위 스키마 우선)
  const ldRegex = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const primaryNodes = [];
  const otherNodes = [];
  let ldMatch;
  while ((ldMatch = ldRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(ldMatch[1].trim());
      const nodes = Array.isArray(data)
        ? data
        : data && Array.isArray(data['@graph'])
          ? data['@graph']
          : [data];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type'] || ''];
        if (types.some((t) => PAGE_TYPES.has(t))) primaryNodes.push(node);
        else otherNodes.push(node);
      }
    } catch {
      // 잘못된 JSON-LD 블록은 건너뜀
    }
  }

  for (const node of [...primaryNodes, ...otherNodes]) {
    collectFromNode(node);
  }

  // 2) <meta name="keywords" content="..."> 보조 추출 (속성 순서 무관)
  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tagStr of metaTags) {
    if (/\bname\s*=\s*(?:"keywords"|'keywords')/i.test(tagStr)) {
      const m = tagStr.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (m) {
        pushKeywordsValue(decodeHtmlEntities(m[1] ?? m[2] ?? ''));
      }
    }
  }

  // 10자 이하의 간결한 태그를 우선 채우고 부족할 때만 긴 태그로 보완
  const concise = candidates.filter((t) => t.length <= 10);
  const longer = candidates.filter((t) => t.length > 10);
  return [...concise, ...longer].slice(0, maxTags);
}

// 본문에 Q. / A. 형식의 문답이 있을 때만 FAQ 스키마 추출 (강제 삽입 없음)
function extractFaqsFromContent(content) {
  const faqs = [];
  const lines = String(content || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = 0; i < lines.length; i++) {
    const qMatch = lines[i].match(/^(?:###\s*)?(?:\*\*)?Q\d*[.:]\s*(.+?)(?:\*\*)?$/i);
    if (!qMatch) continue;
    const question = qMatch[1].replace(/\*\*/g, '').trim();

    const answerParts = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (/^(?:#{1,3}\s|(?:\*\*)?Q\d*[.:])/i.test(next)) break;
      const aMatch = next.match(/^(?:\*\*)?A\d*[.:]\s*(.+)$/i);
      if (aMatch) {
        answerParts.push(aMatch[1].replace(/\*\*/g, '').trim());
      } else if (answerParts.length > 0) {
        answerParts.push(next.replace(/\*\*/g, '').trim());
      } else {
        break;
      }
    }

    if (question && answerParts.length > 0) {
      faqs.push({ question, answer: answerParts.join(' ') });
    }
  }
  return faqs;
}

// SEO + AI 검색(GEO) 통합 JSON-LD (@graph) 생성
function buildJsonLdGraph({ title, slug, category, summary, today, faqs = [] }) {
  const pageUrl = `${SITE_URL}/posts/${slug}`;
  const graph = [
    {
      '@type': 'MedicalWebPage',
      '@id': `${pageUrl}#webpage`,
      url: pageUrl,
      name: title,
      headline: title,
      description: summary,
      inLanguage: 'ko-KR',
      datePublished: today,
      dateModified: today,
      about: {
        '@type': 'MedicalSpecialty',
        name: category,
      },
      medicalAudience: {
        '@type': 'Patient',
      },
      author: {
        '@type': 'Physician',
        '@id': `${SITE_URL}/#physician`,
        name: '박의근',
        jobTitle: '대표원장 · 한방내과 전문의',
        alumniOf: {
          '@type': 'CollegeOrUniversity',
          name: '경희대학교 한의과대학',
        },
        worksFor: {
          '@type': 'MedicalClinic',
          '@id': `${SITE_URL}/#clinic`,
          name: '상동경희부부한의원',
          url: `${SITE_URL}/`,
          telephone: '+82-32-205-0058',
          address: {
            '@type': 'PostalAddress',
            streetAddress: '상동로 105 현해프라자 301호',
            addressLocality: '부천시 원미구',
            addressRegion: '경기도',
            postalCode: '14543',
            addressCountry: 'KR',
          },
          geo: {
            '@type': 'GeoCoordinates',
            latitude: 37.506692,
            longitude: 126.752814,
          },
          openingHoursSpecification: [
            {
              '@type': 'OpeningHoursSpecification',
              dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
              opens: '09:30',
              closes: '21:00',
            },
            {
              '@type': 'OpeningHoursSpecification',
              dayOfWeek: ['Saturday'],
              opens: '09:30',
              closes: '15:00',
            },
          ],
          contactPoint: [
            {
              '@type': 'ContactPoint',
              telephone: '+82-32-205-0058',
              contactType: 'customer service',
              areaServed: 'KR',
              availableLanguage: ['Korean'],
            },
            {
              '@type': 'ContactPoint',
              url: KAKAO_URL,
              contactType: 'customer support',
              areaServed: 'KR',
              availableLanguage: ['Korean'],
            },
          ],
          sameAs: [
            'https://blog.naver.com/kmdpek',
            'https://www.instagram.com/sdkhbbhew/',
            KAKAO_URL,
          ],
        },
      },
      reviewedBy: {
        '@id': `${SITE_URL}/#physician`,
      },
      publisher: {
        '@type': 'MedicalClinic',
        '@id': `${SITE_URL}/#clinic`,
        name: '상동경희부부한의원',
        url: `${SITE_URL}/`,
      },
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: '홈', item: `${SITE_URL}/` },
        { '@type': 'ListItem', position: 2, name: '진료 칼럼', item: `${SITE_URL}/posts` },
        { '@type': 'ListItem', position: 3, name: category, item: `${SITE_URL}/posts` },
        { '@type': 'ListItem', position: 4, name: title, item: pageUrl },
      ],
    },
  ];

  if (faqs.length > 0) {
    graph.push({
      '@type': 'FAQPage',
      mainEntity: faqs.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: f.answer,
        },
      })),
    });
  }

  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}

const GTM_CONTAINER_ID = 'GTM-PVLT44WF';
const GTM_HEAD_SNIPPET = `  <!-- Google tag (${GTM_CONTAINER_ID}) -->
  <script async src="https://www.googletagmanager.com/gtm.js?id=${GTM_CONTAINER_ID}"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
  </script>`;
const NAVER_ANALYTICS_ID = '93514e1ca9c5b8';
const NAVER_BODY_SNIPPET = `  <!-- Naver Analytics (non-blocking async) -->
  <script>
    window.wcs_add = window.wcs_add || {};
    window.wcs_add["wa"] = "${NAVER_ANALYTICS_ID}";
  </script>
  <script async src="https://wcs.pstatic.net/wcslog.js" onload="if(window.wcs){window.wcs_do();}"></script>`;

const FAVICON_SNIPPET = `  <link rel="icon" type="image/png" sizes="96x96" href="${SITE_URL}/favicon.png" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 44 44'%3E%3Crect width='44' height='44' rx='10' fill='%23FFFFFF'/%3E%3Cpath d='M22.5 14C22.5 14 23.2 7.2 31.2 6.5C31.2 6.5 30.2 13.8 22.5 14Z' fill='%236B8874'/%3E%3Cpath d='M21 14C21 14 19.2 9.4 13.8 10.2C13.8 10.2 15.8 14.8 21 14Z' fill='%235E7A68'/%3E%3Crect x='13' y='15' width='18' height='3.8' rx='1.9' fill='%232B2E2C'/%3E%3Cpath d='M13.5 21.5C9.5 21.5 7.5 18.8 7 17.2C6.8 16.6 7.5 16.2 8.1 16.5C10 17.5 11.8 18.3 14.5 18.8L13.5 24.5C11.5 23.8 10.2 22.8 9.2 21.5' fill='%232B2E2C'/%3E%3Cpath d='M13.5 19.5H30.5V25.2C30.5 31.2 26.8 35.5 22 35.5C17.2 35.5 13.5 31.2 13.5 25.2V19.5Z' fill='%232B2E2C'/%3E%3C/svg%3E" />`;

// HTML배포 파일의 디자인은 유지하되, GTM / 네이버 애널리틱스 / 파비콘 / 비차단 폰트 / canonical / JSON-LD / @id / geo / analytics.js 보강
function ensureSeoInUploadedHtml(html, { title, slug, category, summary, today }) {
  if (!/<\/head>/i.test(html)) return html;

  let nextHtml = html
    .replaceAll(`${SITE_URL}/#doctor-park`, `${SITE_URL}/#physician`)
    .replaceAll(`${SITE_URL}/posts/index.html`, `${SITE_URL}/posts`)
    .replace(/https:\/\/khbbclinic\.com\/posts\/([a-z0-9-]+)\.html/gi, `${SITE_URL}/posts/$1`)
    .replaceAll('href="/posts/index.html"', 'href="/posts"')
    .replace(/href="\/posts\/([a-z0-9-]+)\.html"/gi, 'href="/posts/$1"')
    .replace(/href="([a-z0-9-]+)\.html"/gi, 'href="/posts/$1"')
    .replaceAll('href="../theme.css"', 'href="/theme.css"');

  // 외부 Pretendard 폰트 스타일시트가 첫 화면 렌더링을 막지 않도록 비차단 로드 처리
  nextHtml = nextHtml.replace(
    /<link\b([^>]*href="https:\/\/cdn\.jsdelivr\.net\/gh\/orioncactus\/pretendard[^"]*"[^>]*)\/?>/gi,
    (match, attrs) => {
      if (/media=["']print["']/i.test(attrs)) return match;
      const cleanAttrs = attrs.replace(/\s*as="style"/i, '').trim();
      return `<link ${cleanAttrs} media="print" onload="this.media='all'" />\n  <noscript><link ${cleanAttrs} /></noscript>`;
    }
  );

  if (!nextHtml.includes(GTM_CONTAINER_ID) && /<head\b[^>]*>/i.test(nextHtml)) {
    nextHtml = nextHtml.replace(/<head\b[^>]*>/i, (m) => `${m}\n${GTM_HEAD_SNIPPET}`);
  }

  const pageUrl = `${SITE_URL}/posts/${slug}`;
  const additions = [];

  if (!/<link\b[^>]*rel\s*=\s*["']icon["']/i.test(nextHtml)) {
    additions.push(FAVICON_SNIPPET);
  }
  if (!/<link\b[^>]*rel\s*=\s*["']canonical["']/i.test(nextHtml)) {
    additions.push(`  <link rel="canonical" href="${pageUrl}" />`);
  }
  if (!/<meta\b[^>]*name\s*=\s*["']robots["']/i.test(nextHtml)) {
    additions.push('  <meta name="robots" content="index, follow" />');
  }
  if (!/<meta\b[^>]*property\s*=\s*["']og:url["']/i.test(nextHtml)) {
    additions.push(`  <meta property="og:url" content="${pageUrl}" />`);
  }
  if (!/<meta\b[^>]*property\s*=\s*["']og:image["']/i.test(nextHtml)) {
    additions.push(`  <meta property="og:image" content="${SITE_URL}/og-image-2026.png" />`);
  }
  if (!/<script\b[^>]*type\s*=\s*["']application\/ld\+json["']/i.test(nextHtml)) {
    const jsonLd = buildJsonLdGraph({ title, slug, category, summary, today });
    additions.push(
      `  <script type="application/ld+json">${JSON.stringify(jsonLd).replaceAll('<', '\\u003c')}</script>`
    );
  }
  if (!/src\s*=\s*["'](?:\.\.\/|\/)?analytics\.js["']/i.test(nextHtml)) {
    additions.push('  <script src="/analytics.js" defer></script>');
  }

  if (additions.length > 0) {
    nextHtml = nextHtml.replace(/<\/head>/i, `${additions.join('\n')}\n</head>`);
  }

  if (!nextHtml.includes(NAVER_ANALYTICS_ID) && /<\/body>/i.test(nextHtml)) {
    nextHtml = nextHtml.replace(/<\/body>/i, `${NAVER_BODY_SNIPPET}\n</body>`);
  }

  return nextHtml;
}

async function downloadHtmlFile(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTML 파일 다운로드 실패: ${res.status}`);
  }
  const text = (await res.text()).replace(/^\uFEFF/, '');
  if (!text.trim() || !text.includes('<')) {
    throw new Error('다운로드한 파일이 비어 있거나 올바른 HTML 형식이 아닙니다.');
  }
  return text;
}

function buildDirectHtml({ title, slug, category, content, today }) {
  const dateLabel = today.replaceAll('-', '.');
  const blocks = content.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

  const bodyHtml = blocks
    .map((block) => {
      if (block.startsWith('### ')) return `<h3>${renderInlineMarkdown(block.slice(4))}</h3>`;
      if (block.startsWith('## ')) return `<h2>${renderInlineMarkdown(block.slice(3))}</h2>`;
      if (block.startsWith('# ')) return `<h2>${renderInlineMarkdown(block.slice(2))}</h2>`;
      if (block.startsWith('> ')) {
        const quoteBody = block
          .split('\n')
          .map((l) => renderInlineMarkdown(l.replace(/^>\s?/, '')))
          .join('<br>');
        return `<blockquote>${quoteBody}</blockquote>`;
      }
      if (block.split('\n').every((l) => l.startsWith('- '))) {
        const items = block
          .split('\n')
          .map((l) => `<li>${renderInlineMarkdown(l.slice(2))}</li>`)
          .join('');
        return `<ul>${items}</ul>`;
      }
      if (block.split('\n').every((l) => /^\d+\.\s/.test(l))) {
        const items = block
          .split('\n')
          .map((l) => `<li>${renderInlineMarkdown(l.replace(/^\d+\.\s*/, ''))}</li>`)
          .join('');
        return `<ol>${items}</ol>`;
      }
      return `<p>${renderInlineMarkdown(block).replaceAll('\n', '<br>')}</p>`;
    })
    .join('\n        ');

  const plainSummary = blocks
    .filter((b) => !b.startsWith('#'))
    .join(' ')
    .replace(/[*_`>#\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);

  const faqs = extractFaqsFromContent(content);
  const jsonLd = buildJsonLdGraph({
    title,
    slug,
    category,
    summary: plainSummary,
    today,
    faqs,
  });

  const pageUrl = `${SITE_URL}/posts/${slug}`;

  return `<!DOCTYPE html>
<html lang="ko">
<head>
${GTM_HEAD_SNIPPET}
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} | 상동경희부부한의원</title>
  <meta name="description" content="${escapeHtml(plainSummary)}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${pageUrl}" />
${FAVICON_SNIPPET}

  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="상동경희부부한의원" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(plainSummary)}" />
  <meta property="og:url" content="${pageUrl}" />
  <meta property="og:image" content="${SITE_URL}/og-image-2026.png" />
  <meta property="article:published_time" content="${today}" />
  <meta property="article:modified_time" content="${today}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="${SITE_URL}/og-image-2026.png" />

  <script type="application/ld+json">${JSON.stringify(jsonLd).replaceAll('<', '\\u003c')}</script>
  <script src="/analytics.js" defer></script>
  <style>
    :root {
      --bg: #faf9f6;
      --card: #ffffff;
      --text: #162330;
      --body: #2c3844;
      --muted: #5a6570;
      --accent: #4e7833;
      --accent-dark: #3b5d25;
      --accent-soft: #eef4ea;
      --ivory: #f5f2ea;
      --border: #e6e3dc;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Pretendard", "Apple SD Gothic Neo", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.82;
      letter-spacing: -0.012em;
      padding-bottom: 48px;
    }
    a { color: inherit; }

    /* 상단 헤더 */
    .site-header {
      position: sticky;
      top: 0;
      background: rgba(250, 249, 246, 0.95);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      padding: 13px 20px;
      z-index: 50;
    }
    .header-inner {
      max-width: 780px;
      margin: 0 auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .brand {
      font-weight: 700;
      color: var(--text);
      text-decoration: none;
      font-size: 16px;
    }
    .header-nav {
      display: flex;
      align-items: center;
      gap: 14px;
      font-size: 14px;
    }
    .header-nav a {
      color: var(--muted);
      text-decoration: none;
    }
    .header-nav a:hover { color: var(--accent); }
    .header-cta {
      background: var(--accent);
      color: #ffffff !important;
      padding: 6px 13px;
      border-radius: 999px;
      font-weight: 600;
      font-size: 13px;
    }

    main {
      max-width: 780px;
      margin: 24px auto 0;
      padding: 0 18px;
    }

    /* 브레드크럼 */
    .breadcrumb {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      color: var(--muted);
      margin-bottom: 14px;
    }
    .breadcrumb a { text-decoration: none; }
    .breadcrumb a:hover { color: var(--accent); text-decoration: underline; }
    .breadcrumb .sep { opacity: 0.5; }

    /* 본문 카드 */
    .post-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: clamp(24px, 4vw, 38px);
    }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
      align-items: center;
      margin-bottom: 14px;
      font-size: 13px;
      color: var(--muted);
    }
    .badge {
      background: var(--accent-soft);
      color: var(--accent);
      padding: 3px 11px;
      border-radius: 999px;
      font-weight: 600;
    }
    h1 {
      font-size: clamp(23px, 4vw, 29px);
      line-height: 1.38;
      margin: 0 0 18px;
      letter-spacing: -0.02em;
      word-break: keep-all;
    }

    /* 자동 목차 (h2 2개 이상일 때만 표시) */
    .toc-box {
      background: #fbfaf7;
      border: 1px solid var(--border);
      border-radius: 12px;
      margin: 0 0 26px;
    }
    .toc-box summary {
      list-style: none;
      cursor: pointer;
      padding: 12px 16px;
      font-size: 14px;
      font-weight: 700;
      color: var(--accent-dark);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .toc-box summary::-webkit-details-marker { display: none; }
    .toc-box summary::after { content: "▾"; }
    .toc-box[open] summary::after { content: "▴"; }
    .toc-list {
      margin: 0;
      padding: 4px 16px 14px 32px;
      border-top: 1px solid var(--border);
      font-size: 14px;
      color: var(--body);
    }
    .toc-list li { margin: 6px 0; }
    .toc-list a { text-decoration: none; }
    .toc-list a:hover { color: var(--accent); text-decoration: underline; }

    /* 본문 타이포그래피 */
    .post-body {
      color: var(--body);
      font-size: 16px;
      word-break: keep-all;
    }
    .post-body h2 {
      font-size: 20px;
      line-height: 1.4;
      color: var(--text);
      margin: 34px 0 12px;
      padding-left: 11px;
      border-left: 4px solid var(--accent);
      scroll-margin-top: 78px;
    }
    .post-body h3 {
      font-size: 17px;
      color: var(--text);
      margin: 24px 0 8px;
    }
    .post-body p { margin: 0 0 16px; }
    .post-body ul, .post-body ol {
      margin: 0 0 18px;
      padding-left: 22px;
    }
    .post-body li { margin-bottom: 6px; }
    .post-body blockquote {
      margin: 20px 0;
      padding: 15px 18px;
      background: var(--ivory);
      border-left: 4px solid var(--accent);
      border-radius: 0 10px 10px 0;
      color: var(--text);
    }
    .post-body a {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 3px;
    }
    .post-body details {
      margin: 22px 0;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--accent-soft);
      overflow: hidden;
    }
    .post-body details summary {
      cursor: pointer;
      padding: 13px 16px;
      font-weight: 700;
      color: var(--accent-dark);
    }
    .post-body details > *:not(summary) {
      background: #ffffff;
      padding: 14px 16px;
      margin: 0;
    }

    /* 신뢰 · 전환 하단 블록 */
    .trust-section {
      margin-top: 22px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: clamp(20px, 3.5vw, 30px);
    }
    .doctor-header {
      display: flex;
      gap: 15px;
      align-items: center;
      padding-bottom: 18px;
      margin-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }
    .doctor-header img {
      width: 62px;
      height: 62px;
      border-radius: 50%;
      object-fit: cover;
      border: 1px solid var(--border);
      flex-shrink: 0;
    }
    .doctor-header h2 {
      margin: 0 0 4px;
      font-size: 17px;
      color: var(--text);
    }
    .doctor-header p {
      margin: 0;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }
    .clinic-info {
      display: grid;
      gap: 8px;
      font-size: 14px;
      color: var(--body);
      margin-bottom: 20px;
    }
    .clinic-info div strong {
      display: inline-block;
      min-width: 70px;
      color: var(--accent-dark);
    }
    .cta-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .btn-primary, .btn-outline {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 13px 16px;
      border-radius: 11px;
      font-weight: 700;
      font-size: 14.5px;
      text-decoration: none;
    }
    .btn-primary {
      background: var(--accent);
      color: #ffffff;
    }
    .btn-primary:hover { background: var(--accent-dark); }
    .btn-outline {
      background: var(--accent-soft);
      color: var(--accent-dark);
      border: 1px solid #d7e4cf;
    }

    /* 작성·검수 원칙 & 공유 영역 */
    .policy-box {
      margin-top: 18px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 13.5px;
      color: var(--muted);
    }
    .policy-box details summary {
      cursor: pointer;
      font-weight: 600;
      color: var(--text);
    }
    .policy-box details p {
      margin: 8px 0 0;
      line-height: 1.65;
    }
    .disclaimer {
      margin: 14px 0 0;
      font-size: 12.5px;
      color: var(--muted);
      background: var(--ivory);
      padding: 11px 14px;
      border-radius: 10px;
      line-height: 1.6;
    }
    .utility-actions {
      margin-top: 16px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .btn-soft {
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--body);
      padding: 8px 14px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    .btn-soft:hover { background: var(--accent-soft); }

    /* 모바일 하단 고정 전환 바 */
    .mobile-bar { display: none; }
    @media (max-width: 820px) {
      body { padding-bottom: 86px; }
      .header-nav a:not(.header-cta) { display: none; }
      .cta-row { grid-template-columns: 1fr; }
      .mobile-bar {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 100;
        background: #ffffff;
        border-top: 1px solid var(--border);
        box-shadow: 0 -4px 14px rgba(0, 0, 0, 0.06);
        padding: 8px 10px calc(8px + env(safe-area-inset-bottom));
        display: grid;
        grid-template-columns: 1fr 1.25fr 1fr;
        gap: 8px;
      }
      .mobile-bar a {
        text-align: center;
        padding: 11px 6px;
        border-radius: 10px;
        font-weight: 700;
        text-decoration: none;
        font-size: 13.5px;
      }
      .m-sub { background: var(--accent-soft); color: var(--accent-dark); }
      .m-main { background: var(--accent); color: #ffffff; }
    }

    /* 카카오톡 편한 문의 버튼 & 박스 */
    .header-kakao {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: #fffdf2;
      color: #222625 !important;
      border: 1px solid #e5d58e;
      padding: 6px 12px;
      border-radius: 999px;
      font-weight: 600 !important;
      font-size: 13px;
      text-decoration: none;
    }
    .header-kakao:hover { background: #fff6cc; }
    .soft-consult-box {
      margin-top: 22px;
      padding: 22px 24px;
      border-radius: 16px;
      background: linear-gradient(135deg, #fffdf5 0%, #faf9f6 58%, #eef4ea 100%);
      border: 1px solid #e5d58e;
    }
    .soft-consult-pill {
      display: inline-block;
      font-size: 12px;
      font-weight: 700;
      color: #6b5614;
      background: #fff6cc;
      border: 1px solid #e5d58e;
      padding: 3px 10px;
      border-radius: 999px;
      margin-bottom: 10px;
    }
    .soft-consult-box h3 {
      margin: 0 0 8px;
      font-size: 18px;
      line-height: 1.4;
      color: var(--text);
    }
    .soft-consult-box p {
      margin: 0 0 14px;
      font-size: 14.5px;
      line-height: 1.72;
      color: var(--body);
    }
    .soft-consult-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .btn-kakao {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      background: #fff8d6;
      color: #222625;
      border: 1px solid #dfc96b;
      padding: 12px 18px;
      border-radius: 11px;
      font-weight: 700;
      font-size: 14.5px;
      text-decoration: none;
    }
    .btn-kakao:hover { background: #fff0ad; }
    .btn-phone-quiet {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: #ffffff;
      color: #222625;
      border: 1px solid var(--border);
      padding: 12px 18px;
      border-radius: 11px;
      font-weight: 600;
      font-size: 14px;
      text-decoration: none;
    }
    .cta-row .btn-kakao { grid-column: 1 / -1; }
    .mobile-bar .m-kakao {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      background: #fffdf2;
      color: #222625;
      border: 1px solid #e5d58e;
    }
    @media (max-width: 820px) {
      .soft-consult-box { padding: 18px 16px; }
      .soft-consult-actions a { flex: 1 1 100%; }
    }
  </style>
</head>
<body>
  <header class="site-header">
    <div class="header-inner">
      <a href="/" class="brand">상동경희부부한의원</a>
      <nav class="header-nav" aria-label="주요 메뉴">
        <a href="/">홈</a>
        <a href="/posts">진료 칼럼</a>
        <a href="/#location">오시는 길</a>
        <a href="${KAKAO_URL}" target="_blank" rel="noopener noreferrer" class="header-kakao">${KAKAO_ICON_SVG}<span>카톡 상담</span></a>
        <a href="${BOOKING_URL}" target="_blank" rel="noopener noreferrer" class="header-cta">네이버 예약</a>
      </nav>
    </div>
  </header>

  <main>
    <nav class="breadcrumb" aria-label="현재 위치">
      <a href="/">홈</a>
      <span class="sep">›</span>
      <a href="/posts">진료 칼럼</a>
      <span class="sep">›</span>
      <span>${escapeHtml(category)}</span>
    </nav>

    <article class="post-card">
      <div class="meta">
        <span class="badge">${escapeHtml(category)}</span>
        <span>작성·검수 <strong>박의근 원장</strong> (한방내과 전문의)</span>
        <span>${dateLabel}</span>
        <span id="readingTime"></span>
      </div>
      <h1>${escapeHtml(title)}</h1>

      <details class="toc-box" id="tocBox" hidden>
        <summary>이 글의 목차</summary>
        <ol class="toc-list" id="tocList"></ol>
      </details>

      <div class="post-body" id="postBody">
        ${bodyHtml}
      </div>
    </article>

    <!-- 편하게 문의하기 안내 -->
    <aside class="soft-consult-box" aria-label="편하게 문의하기 안내">
      <span class="soft-consult-pill">편한 문의 · 예약 전 OK</span>
      <h3>내 상황에 맞는지 궁금하신가요? 어떤 질문이든 편하게 물어보세요</h3>
      <p>예약이나 내원을 결정하기 전이라도 괜찮습니다. 증상, 복용 중인 양약, 진료비·방문 시간 등 사소한 궁금증까지 카카오톡으로 부담 없이 남겨주세요. 진료시간 내 확인 후 차분히 안내해 드리며, 진료 외 시간에 남기신 메시지는 다음 진료 시작 후 순차적으로 답변드립니다.</p>
      <div class="soft-consult-actions">
        <a href="${KAKAO_URL}" target="_blank" rel="noopener noreferrer" class="btn-kakao">${KAKAO_ICON_SVG}<span>카카오톡으로 편하게 물어보기 ↗</span></a>
        <a href="tel:${CLINIC_PHONE}" class="btn-phone-quiet">전화 문의 (${CLINIC_PHONE})</a>
      </div>
    </aside>

    <!-- 신뢰 · 전환 하단 블록 -->
    <section class="trust-section" aria-label="의료진 및 진료 안내">
      <div class="doctor-header">
        <img src="/doctor.jpg" alt="박의근 대표원장" onerror="this.style.display='none'" />
        <div>
          <h2>박의근 대표원장 · 한방내과 전문의</h2>
          <p>경희대학교 한의과대학 졸업 · 경희대학교 한방병원 전문의 수련<br />전 가천대학교 한의과대학 겸임교수 · 현 상동경희부부한의원 대표원장</p>
        </div>
      </div>

      <div class="clinic-info">
        <div><strong>진료시간</strong> 평일 야간진료 ~21:00 (접수 마감 20:00) · 토요일 ~15:00 (접수 마감 14:20, 점심시간 없음)</div>
        <div><strong>오시는 길</strong> 경기도 부천시 원미구 상동로 105 현해프라자 301호 (상동역 6번출구 30m)</div>
        <div><strong>주차안내</strong> 건물 지하주차장 90분 무료 지원</div>
        <div><strong>전화문의</strong> <a href="tel:${CLINIC_PHONE}">${CLINIC_PHONE}</a></div>
      </div>

      <div class="cta-row">
        <a href="${KAKAO_URL}" target="_blank" rel="noopener noreferrer" class="btn-kakao">${KAKAO_ICON_SVG}<span>카카오톡 1:1 편한 상담</span></a>
        <a href="${BOOKING_URL}" target="_blank" rel="noopener noreferrer" class="btn-primary">네이버 예약하기</a>
        <a href="tel:${CLINIC_PHONE}" class="btn-outline">전화 상담 ${CLINIC_PHONE}</a>
      </div>

      <div class="policy-box">
        <details>
          <summary>이 글의 작성 및 검수 원칙 보기</summary>
          <p>본 칼럼은 한방내과 전문의 박의근 원장이 한의표준임상진료지침과 국내외 의학 문헌을 근거로 직접 작성·검수하였습니다. 환자의 이해를 돕기 위한 건강 정보 제공이 목적이며, 개인별 진단과 처방은 내원 진료를 통해 결정됩니다.</p>
        </details>

        <p class="disclaimer">
          ※ 본 글은 일반적인 의학·한의학 정보 제공을 목적으로 작성되었으며, 개인의 체질과 증상에 따라 진단 및 치료 반응에 차이가 있을 수 있습니다.
        </p>

        <div class="utility-actions">
          <button type="button" class="btn-soft" id="copyUrlBtn">링크 복사하기</button>
          <a href="/posts" class="btn-soft">다른 진료 칼럼 보기</a>
        </div>
      </div>
    </section>
  </main>

  <nav class="mobile-bar" aria-label="빠른 상담 및 예약">
    <a href="tel:${CLINIC_PHONE}" class="m-sub">전화 상담</a>
    <a href="${KAKAO_URL}" target="_blank" rel="noopener noreferrer" class="m-kakao">${KAKAO_ICON_SVG}<span>카톡 상담</span></a>
    <a href="${BOOKING_URL}" target="_blank" rel="noopener noreferrer" class="m-main">네이버 예약</a>
  </nav>

  <script>
    (function () {
      const body = document.getElementById('postBody');
      const tocBox = document.getElementById('tocBox');
      const tocList = document.getElementById('tocList');
      const readingEl = document.getElementById('readingTime');

      if (body) {
        const headings = body.querySelectorAll('h2');
        if (headings.length >= 2 && tocBox && tocList) {
          headings.forEach((h2, idx) => {
            const id = h2.id || 'sec-' + (idx + 1);
            h2.id = id;
            const li = document.createElement('li');
            const a = document.createElement('a');
            a.href = '#' + id;
            a.textContent = h2.textContent.trim();
            li.appendChild(a);
            tocList.appendChild(li);
          });
          tocBox.hidden = false;
        }

        const chars = (body.innerText || '').replace(/\s+/g, '').length;
        const mins = Math.max(1, Math.round(chars / 500));
        if (readingEl) readingEl.textContent = '약 ' + mins + '분 읽기';
      }

      const copyBtn = document.getElementById('copyUrlBtn');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(window.location.href);
            copyBtn.textContent = '링크가 복사되었습니다 ✓';
            setTimeout(() => { copyBtn.textContent = '링크 복사하기'; }, 2000);
          } catch {
            alert('주소를 복사해 주세요: ' + window.location.href);
          }
        });
      }
    })();
  </script>
${NAVER_BODY_SNIPPET}
</body>
</html>`;
}

async function generateWithGemini({ title, slug, category, content, mode, today }) {
  if (!GEMINI_API_KEY) {
    throw new Error('생성/다듬기 모드에는 GEMINI_API_KEY가 필요합니다.');
  }

  const modeInstruction =
    mode === '다듬기'
      ? `
[작업 모드: 원장님 초안 다듬기(윤문)]
- 아래 [입력 자료]의 의학적 주장, 진단 포인트, 흐름을 임의로 바꾸거나 없는 처방·수치·논문을 절대 추가하지 마라.
- 문장 호흡, 소제목 구조, 모바일 가독성, SEO/GEO 메타 태그와 신뢰·전환 하단 블록만 깔끔하게 다듬어라.
`
      : `
[작업 모드: 진료메모 기반 칼럼 자동 생성]
- 아래 [입력 자료]를 바탕으로 한방내과 전문의가 환자에게 설명하듯 차분하고 근거 중심의 칼럼을 작성해라.
- 글 주제에 맞는 자연스러운 구조로 전개하되, 고전 한의학 개념이 나오면 현대 생리학과 쉬운 비유로 연결해 풀어라.
- 입력에 없는 임의의 수치, 가짜 연구 결과, 진료비/비급여 가격을 지어내지 마라.
`;

  const prompt = `
너는 부천 상동경희부부한의원(대표원장 박의근, 한방내과 전문의)의 수석 의료 콘텐츠 에디터이자 웹 퍼블리셔다.
아래 지침과 입력을 바탕으로 홈페이지 칼럼 HTML과 네이버 블로그 리라이팅 원고를 순수 JSON으로 반환해라.

${modeInstruction}

[기관 고정 정보]
- 기관명: 상동경희부부한의원 (대표원장 박의근, 경희대 한의과대학 졸업, 경희대 한방병원 전문의 수련, 한방내과 전문의, 전 가천대 한의과대학 겸임교수)
- 주소: 경기도 부천시 원미구 상동로 105 현해프라자 301호 (상동역 6번출구 30m, 지하주차장 90분 무료 지원)
- 전화: ${CLINIC_PHONE} / 예약: ${BOOKING_URL} / 카카오톡 1:1 상담: ${KAKAO_URL}
- 진료시간: 평일 야간진료 ~21:00(접수 마감 20:00), 토요일 ~15:00(접수 마감 14:20, 점심시간 없음)
- 사이트 주소: ${SITE_URL}
- 글 URL: ${SITE_URL}/posts/${slug}
- 발행일: ${today}

[품질 · 의료법 · 디자인 · SEO/GEO 원칙]
1. 의료법 준수: "완치", "100%", "무조건", "최고" 같은 단정·과장·최상급·비교 표현 금지. 기질적 질환 우선 감별 신호와 치료 반응 개인차 안내 문구를 자연스럽게 포함.
2. 자연스러운 글 구성: 억지 박스 남발을 피하고, 주제에 맞게 깔끔하게 전개. FAQ가 자연스럽게 어울릴 때만 2~3개 포함하고 해당 내용을 JSON-LD FAQPage에 반영.
3. HTML 디자인: 배경 #faf9f6, 카드 #ffffff, 글자 #162330, 포인트 #4e7833, 연녹색 #eef4ea, 아이보리 #f5f2ea, 테두리 #e6e3dc. 반응형 모바일 최적화, 브레드크럼(홈 > 진료 칼럼 > 카테고리), 상단 헤더(홈/진료 칼럼/오시는 길/네이버 예약), 하단 신뢰·전환 블록(원장 약력·진료시간·위치·주차·예약/전화 CTA·작성 및 검수 원칙 접기/펼치기·의료 안내 고지), 예약 전에도 편하게 문의할 수 있는 크림·연녹색 톤 카카오톡 안내 박스(카카오톡으로 편하게 물어보기 버튼 + 전화 문의 버튼), 상단 카톡 상담 버튼, 하단 CTA 카톡 버튼, 모바일 하단 고정 3버튼 바(전화 상담·카톡 상담·네이버 예약) 포함.
4. SEO/GEO: <head>에 robots, canonical, OG 태그(og:image는 ${SITE_URL}/og-image-2026.png), JSON-LD @graph(MedicalWebPage에 about·keywords 포함 + Physician + MedicalClinic + BreadcrumbList + FAQ가 있을 경우 FAQPage) 포함. 모든 URL과 내부 링크는 .html 없는 Clean URL(/, /posts, /posts/${slug}, /pricing, /doctor.jpg) 사용.
5. 네이버 블로그 원고(naverMarkdown): 홈페이지 글과 도입부·비유·소제목·표현을 다르게 리라이팅(공감형 구어체 + 모바일 짧은 줄바꿈 + [사진 1: ...] 추천 위치 3곳 표시).

[입력 자료]
- 주제: ${title}
- 파일명: ${slug}.html
- 카테고리: ${category}
- 내용/진료메모:
${content}

[반드시 아래 키만 포함한 순수 JSON으로 응답]
{
  "headline": "최종 홈페이지 칼럼 제목",
  "summary": "목록 카드에 들어갈 2문장 이내 요약",
  "tags": ["공백없는핵심태그1", "공백없는핵심태그2", "공백없는핵심태그3"],
  "html": "<!DOCTYPE html>로 시작하는 완성 HTML 전체 코드",
  "naverMarkdown": "네이버 블로그 병행 발행용 리라이팅 원고"
}
`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: mode === '다듬기' ? 0.3 : 0.55,
        },
      }),
    }
  );

  if (!res.ok) {
    throw new Error(`Gemini API 실패: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error('Gemini 응답이 비어 있습니다.');

  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}

function updatePostsIndex({ slug, category, today, headline, summary, tags = [] }) {
  const indexPath = path.join('posts', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  const postHref = `/posts/${slug}`;

  if (html.includes(`href="${postHref}"`) || html.includes(`href="${slug}.html"`)) {
    console.log(`posts/index.html에 이미 ${postHref} 카드가 있어 카드는 유지합니다.`);
    return;
  }

  const marker = '<!-- AUTO-POST-LIST-START -->';
  if (!html.includes(marker)) {
    throw new Error(`posts/index.html에 ${marker} 주석이 없습니다.`);
  }

  const cleanTags = [];
  const seenTags = new Set();
  for (const raw of Array.isArray(tags) ? tags : []) {
    const t = normalizeTag(raw);
    if (!t || seenTags.has(t.toLowerCase())) continue;
    seenTags.add(t.toLowerCase());
    cleanTags.push(t);
    if (cleanTags.length >= 3) break;
  }
  const tagsAttr = cleanTags.length > 0 ? ` data-tags="${escapeHtml(cleanTags.join(','))}"` : '';

  const dateLabel = today.replaceAll('-', '.');
  const card = `
      <!-- 자동 배포: ${escapeHtml(headline)} -->
      <article class="post-card" data-category="${escapeHtml(category)}" data-source="site"${tagsAttr}>
        <a href="${postHref}" class="card-link">
          <div class="card-top">
            <div class="card-badges">
              <span class="badge badge-site">홈페이지 칼럼</span>
              <span class="badge badge-cat">${escapeHtml(category)}</span>
            </div>
            <span class="card-date">${dateLabel}</span>
          </div>
          <h2>${escapeHtml(headline)}</h2>
          <p>${escapeHtml(summary)}</p>
        </a>
        <div class="card-tags"></div>
        <a href="${postHref}" class="card-foot">
          <span class="author-label">박의근 원장</span>
          <span>칼럼 읽기 →</span>
        </a>
      </article>
`;

  html = html.replace(marker, `${marker}\n${card}`);
  fs.writeFileSync(indexPath, html, 'utf8');
  if (cleanTags.length > 0) {
    console.log(`posts/index.html 자동 태그 반영(${slug}): ${cleanTags.join(', ')}`);
  }
}

// index.html의 정적 칼럼 카드 그리드(AI·비JS 크롤러용) 자동 동기화
function updateMainIndex({ slug, headline, summary }) {
  const mainIndexPath = 'index.html';
  if (!fs.existsSync(mainIndexPath)) {
    console.log('index.html 파일이 없어 정적 칼럼 동기화를 건너뜁니다.');
    return;
  }

  let html = fs.readFileSync(mainIndexPath, 'utf8');
  const postHref = `/posts/${slug}`;
  const marker = '<!-- AUTO-INDEX-COLUMNS-START -->';
  const endMarker = '<!-- AUTO-INDEX-COLUMNS-END -->';

  if (!html.includes(marker) || !html.includes(endMarker)) {
    console.warn(`index.html에 ${marker} ~ ${endMarker} 주석이 없어 정적 칼럼 동기화를 건너뜁니다.`);
    return;
  }

  const startIdx = html.indexOf(marker);
  const endIdx = html.indexOf(endMarker);
  const staticBlock = html.slice(startIdx, endIdx);
  if (staticBlock.includes(`href="${postHref}"`) || staticBlock.includes(`href="posts/${slug}.html"`)) {
    console.log(`index.html 정적 칼럼 그리드에 이미 ${postHref}가 있어 유지합니다.`);
    return;
  }

  const card = `
          <article class="rounded-2xl border border-hairline bg-white p-5">
            <a href="${postHref}">
              <h3 class="font-serif text-[16.5px] font-semibold text-ink mb-2">${escapeHtml(headline)}</h3>
              <p class="text-[13.5px] text-muted">${escapeHtml(summary)}</p>
            </a>
          </article>`;

  html = html.replace(marker, `${marker}${card}`);
  fs.writeFileSync(mainIndexPath, html, 'utf8');
  console.log(`index.html 정적 칼럼 그리드 동기화 완료: ${postHref}`);
}

function updateSitemap({ slug, today }) {
  const sitemapPath = 'sitemap.xml';
  let xml = fs.readFileSync(sitemapPath, 'utf8');
  const loc = `${SITE_URL}/posts/${slug}`;

  const updateLocLastmod = (targetLoc) => {
    const escaped = targetLoc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(<url>\\s*<loc>${escaped}</loc>[\\s\\S]*?<lastmod>)([^<]*)(</lastmod>)`);
    if (regex.test(xml)) {
      xml = xml.replace(regex, `$1${today}$3`);
      return true;
    }
    return false;
  };

  // 메인과 아카이브 수정일도 함께 최신화
  updateLocLastmod(`${SITE_URL}/`);
  updateLocLastmod(`${SITE_URL}/posts`);

  if (xml.includes(`<loc>${loc}</loc>`)) {
    if (updateLocLastmod(loc)) {
      console.log(`sitemap.xml의 ${loc} 수정일(lastmod)을 ${today}로 갱신했습니다.`);
    } else {
      console.log(`sitemap.xml에 이미 ${loc} 주소가 있어 건너뜁니다.`);
    }
    fs.writeFileSync(sitemapPath, xml, 'utf8');
    return;
  }

  const entry = `  <url>
    <loc>${loc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
</urlset>`;

  xml = xml.replace('</urlset>', entry);
  fs.writeFileSync(sitemapPath, xml, 'utf8');
}

// llms.txt가 존재할 때 새 칼럼 URL과 요약을 자동 동기화 (AI 검색 인용용)
function updateLlmsTxt({ slug, category, today, headline, summary }) {
  const llmsPath = 'llms.txt';
  if (!fs.existsSync(llmsPath)) {
    console.log('llms.txt 파일이 없어 갱신을 건너뜁니다.');
    return;
  }

  let content = fs.readFileSync(llmsPath, 'utf8');
  const postUrl = `${SITE_URL}/posts/${slug}`;
  if (content.includes(postUrl)) {
    console.log(`llms.txt에 이미 ${postUrl} 항목이 있어 유지합니다.`);
    return;
  }

  const cleanSummary = String(summary || '').replace(/\s+/g, ' ').trim();
  const entry = `- [${headline}](${postUrl}): ${cleanSummary || `${category} 진료 칼럼`} (${category}, ${today})`;
  const marker = '<!-- AUTO-LLMS-POSTS-START -->';

  if (content.includes(marker)) {
    content = content.replace(marker, `${marker}\n${entry}`);
  } else if (/^##\s*.*칼럼/m.test(content)) {
    content = content.replace(/(^##\s*.*칼럼[^\n]*\n)/m, `$1${entry}\n`);
  } else {
    const trimmed = content.replace(/\s+$/, '');
    content = `${trimmed}\n\n## 진료 칼럼\n${entry}\n`;
  }

  fs.writeFileSync(llmsPath, content, 'utf8');
  console.log(`llms.txt에 새 칼럼 추가 완료: ${postUrl}`);
}

async function main() {
  if (process.argv.includes('--mark-status')) {
    await runMarkStatusOnly();
    return;
  }

  if (!NOTION_TOKEN || !NOTION_DATABASE_ID) {
    console.error('필수 환경변수(NOTION_TOKEN, NOTION_DATABASE_ID)가 누락되었습니다.');
    process.exit(1);
  }

  const pages = await fetchWaitingPages();
  if (pages.length === 0) {
    console.log('노션에 대기 상태인 글이 없습니다. 종료합니다.');
    writeGithubOutput({ mode: 'none', count: 0 });
    return;
  }

  const items = [];
  for (const page of pages) {
    const props = page.properties;
    const rawTitle = extractText(props['제목']);
    const rawSlug = extractText(props['파일명']);
    const category = extractText(props['카테고리']) || '자율신경';
    const rawMode = extractText(props['작성방식']);
    const memo = extractText(props['진료메모']);
    const propHtmlFile = extractHtmlFileFromProps(props);

    let mode = rawMode || (propHtmlFile ? 'HTML배포' : '생성');
    const { bodyText, fileBlocks } = await fetchPageContent(page.id);
    const htmlFile = propHtmlFile || findHtmlFileInBlocks(fileBlocks);

    if (!rawMode && htmlFile) {
      mode = 'HTML배포';
    }

    items.push({ page, rawTitle, rawSlug, category, mode, memo, bodyText, htmlFile });
  }

  const directItems = items.filter((item) => item.mode === 'HTML배포' || item.mode === '원문배포');
  const aiItems = [
    ...items.filter((item) => item.mode === '다듬기'),
    ...items.filter(
      (item) => item.mode !== 'HTML배포' && item.mode !== '원문배포' && item.mode !== '다듬기'
    ),
  ];

  const today = getTodayKST();
  fs.mkdirSync('posts', { recursive: true });

  // 1) HTML배포 또는 원문배포 글이 있으면 모두 바로 배포 (AI 호출 없음)
  if (directItems.length > 0) {
    const processedIds = [];
    const headlines = [];

    for (const item of directItems) {
      try {
        if (item.mode === 'HTML배포') {
          if (!item.htmlFile) {
            console.warn(`HTML파일이 첨부되지 않아 건너뜁니다: ${item.rawTitle || item.page.id}`);
            continue;
          }

          const slug = sanitizeSlug(item.rawSlug || item.htmlFile.name);
          if (!slug) {
            console.warn(`파일명을 확인할 수 없어 건너뜁니다: ${item.rawTitle || item.page.id}`);
            continue;
          }

          console.log(`HTML 배포 준비: ${slug}.html (${item.htmlFile.name})`);
          const rawHtml = await downloadHtmlFile(item.htmlFile.url);
          const customTitle = item.rawTitle && item.rawTitle !== '새 칼럼' ? item.rawTitle : '';
          const headline = customTitle || extractTitleFromHtml(rawHtml) || slug;
          const summary = extractSummaryFromHtml(rawHtml, item.memo);
          const tags = extractTagsFromHtml(rawHtml, item.category);
          const html = ensureSeoInUploadedHtml(rawHtml, {
            title: headline,
            slug,
            category: item.category,
            summary,
            today,
          });

          fs.writeFileSync(path.join('posts', `${slug}.html`), html, 'utf8');

          const noteContent = [item.memo, item.bodyText].filter(Boolean).join('\n\n');
          if (noteContent) {
            fs.mkdirSync('naver-drafts', { recursive: true });
            fs.writeFileSync(path.join('naver-drafts', `${slug}.md`), `# ${headline}\n\n${noteContent}`, 'utf8');
          }

          updatePostsIndex({
            slug,
            category: item.category,
            today,
            headline,
            summary,
            tags,
          });
          updateMainIndex({ slug, headline, summary });
          updateSitemap({ slug, today });
          updateLlmsTxt({ slug, category: item.category, today, headline, summary });

          processedIds.push(item.page.id);
          headlines.push(headline);
          console.log(`HTML 배포 준비 완료: ${slug}.html`);
        } else {
          const slug = sanitizeSlug(item.rawSlug);
          if (!item.rawTitle || !slug) {
            console.warn(`원문배포 글의 제목 또는 파일명이 비어 있어 건너뜁니다: ${item.page.id}`);
            continue;
          }

          const content = [item.memo, item.bodyText].filter(Boolean).join('\n\n');
          if (!content) {
            console.warn(`원문배포 글의 본문과 진료메모가 모두 비어 있어 건너뜁니다: ${item.rawTitle}`);
            continue;
          }

          console.log(`원문 배포 준비: ${slug}.html (${item.rawTitle})`);
          const html = buildDirectHtml({
            title: item.rawTitle,
            slug,
            category: item.category,
            content,
            today,
          });
          const summary = content
            .replace(/[#>*\-`]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 95);

          fs.writeFileSync(path.join('posts', `${slug}.html`), html, 'utf8');
          fs.mkdirSync('naver-drafts', { recursive: true });
          fs.writeFileSync(path.join('naver-drafts', `${slug}.md`), `# ${item.rawTitle}\n\n${content}`, 'utf8');
          updatePostsIndex({
            slug,
            category: item.category,
            today,
            headline: item.rawTitle,
            summary,
          });
          updateMainIndex({ slug, headline: item.rawTitle, summary });
          updateSitemap({ slug, today });
          updateLlmsTxt({
            slug,
            category: item.category,
            today,
            headline: item.rawTitle,
            summary,
          });

          processedIds.push(item.page.id);
          headlines.push(item.rawTitle);
        }
      } catch (err) {
        console.error(`항목 처리 실패(${item.rawTitle || item.page.id}):`, err);
      }
    }

    if (processedIds.length === 0) {
      console.log('배포할 HTML/원문배포 항목이 없어 종료합니다.');
      writeGithubOutput({ mode: 'none', count: 0 });
      return;
    }

    saveProcessedPages('발행완료', processedIds);
    writeGithubOutput({
      mode: 'direct',
      count: processedIds.length,
      headline: headlines.join(' / '),
      post_mode: '직접배포',
    });
    console.log(`직접 배포 준비 완료: 총 ${processedIds.length}건`);
    return;
  }

  // 2) AI 자동 글 작성 일시 중지 체크
  if (!ENABLE_AI_POSTS) {
    console.log('HTML배포/원문배포 대기 글이 없고, AI 자동 글 작성은 일시 중지(ENABLE_AI_POSTS=false) 상태입니다. 종료합니다.');
    writeGithubOutput({ mode: 'none', count: 0 });
    return;
  }

  // 3) AI(다듬기 우선 -> 생성)로 최대 MAX_POSTS(1)건 초안 PR 생성
  fs.mkdirSync('naver-drafts', { recursive: true });
  const processedIds = [];
  const generatedEntries = [];

  for (const item of aiItems) {
    if (processedIds.length >= MAX_POSTS) break;

    const slug = sanitizeSlug(item.rawSlug);
    if (!item.rawTitle || !slug) {
      console.warn(`AI 글의 제목 또는 파일명이 비어 있어 건너뜁니다: ${item.page.id}`);
      continue;
    }

    const content = [item.memo, item.bodyText].filter(Boolean).join('\n\n');
    if (item.mode === '다듬기' && !content) {
      console.warn(`다듬기 글의 본문이 비어 있어 건너뜁니다: ${item.rawTitle}`);
      continue;
    }

    console.log(`[${item.mode}] AI 초안 생성 시작: ${slug}.html (${item.rawTitle})`);
    const result = await generateWithGemini({
      title: item.rawTitle,
      slug,
      category: item.category,
      content,
      mode: item.mode,
      today,
    });

    const headline = result.headline || item.rawTitle;
    const summary = result.summary || '';
    const finalHtml = ensureSeoInUploadedHtml(result.html, {
      title: headline,
      slug,
      category: item.category,
      summary,
      today,
    });

    fs.writeFileSync(path.join('posts', `${slug}.html`), finalHtml, 'utf8');
    fs.writeFileSync(path.join('naver-drafts', `${slug}.md`), result.naverMarkdown, 'utf8');
    const tags = Array.isArray(result.tags) && result.tags.length > 0
      ? result.tags
      : extractTagsFromHtml(finalHtml, item.category);
    updatePostsIndex({
      slug,
      category: item.category,
      today,
      headline,
      summary,
      tags,
    });
    updateMainIndex({ slug, headline, summary });
    updateSitemap({ slug, today });
    updateLlmsTxt({ slug, category: item.category, today, headline, summary });

    processedIds.push(item.page.id);
    generatedEntries.push({ slug, mode: item.mode, headline, summary });
    console.log(`[${item.mode}] AI 초안 생성 완료: ${slug}.html`);
  }

  if (processedIds.length === 0) {
    console.log('처리할 AI 대기 글이 없습니다. 종료합니다.');
    writeGithubOutput({ mode: 'none', count: 0 });
    return;
  }

  const first = generatedEntries[0];
  const fileList = generatedEntries
    .map((e) => `- \`posts/${e.slug}.html\` (${e.mode})\n- \`naver-drafts/${e.slug}.md\``)
    .join('\n');

  const prBody = [
    '@Parkeuikeun',
    '',
    '오늘 노션에 **HTML배포/원문배포** 대기 글이 없어 AI로 칼럼 초안을 생성했습니다. 아래 내용을 확인하시고 **Merge pull request** 버튼을 누르면 홈페이지에 반영됩니다.',
    '',
    `- **작성 방식:** ${first.mode}`,
    `- **제목:** ${first.headline}`,
    first.summary ? `- **요약:** ${first.summary}` : '',
    '',
    '### 생성된 파일',
    fileList,
    '',
    '### 원장님 최종 확인 체크리스트',
    '- [ ] 의학적 내용 정확성 및 진료 기준 확인',
    '- [ ] 의료법 위반 소지(과장·단정·비교 표현) 없는지 확인',
    '- [ ] `posts/파일명.html`, `posts/index.html`, `sitemap.xml`, `llms.txt` 변경 내용 확인',
    '- [ ] 네이버 블로그 병행 원고는 `naver-drafts/` 폴더에서 복사해 사용',
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  fs.mkdirSync(TEMP_DIR, { recursive: true });
  fs.writeFileSync(PR_BODY_FILE, prBody, 'utf8');

  saveProcessedPages('검토중', processedIds);
  writeGithubOutput({
    mode: 'pr',
    count: processedIds.length,
    headline: first.headline,
    post_mode: first.mode,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
