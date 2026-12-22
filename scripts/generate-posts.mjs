import fs from 'node:fs';
import path from 'node:path';

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ENABLE_AI_POSTS = String(process.env.ENABLE_AI_POSTS || 'false').toLowerCase() === 'true';
const MAX_POSTS = Number(process.env.MAX_POSTS || '1');
const SITE_URL = 'https://khbbclinic.com';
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
    .replaceAll('"', '&quot;');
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
    return fallbackMemo.replace(/[#>*\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 95);
  }

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|header|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const pMatches = cleaned.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  for (const m of pMatches) {
    const text = stripTags(m[1]);
    if (text.length >= 15) return text.slice(0, 95);
  }

  const mainMatch = cleaned.match(/<(article|main|body)\b[^>]*>([\s\S]*?)<\/\1>/i);
  if (mainMatch) {
    return stripTags(mainMatch[2]).slice(0, 95);
  }
  return '';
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
      if (block.startsWith('### ')) return `<h3>${escapeHtml(block.slice(4))}</h3>`;
      if (block.startsWith('## ')) return `<h2>${escapeHtml(block.slice(3))}</h2>`;
      if (block.startsWith('# ')) return `<h2>${escapeHtml(block.slice(2))}</h2>`;
      if (block.startsWith('> ')) {
        return `<blockquote>${escapeHtml(block.slice(2)).replaceAll('\n', '<br>')}</blockquote>`;
      }
      if (block.split('\n').every((l) => l.startsWith('- '))) {
        const items = block
          .split('\n')
          .map((l) => `<li>${escapeHtml(l.slice(2))}</li>`)
          .join('');
        return `<ul>${items}</ul>`;
      }
      if (block.split('\n').every((l) => /^\d+\.\s/.test(l))) {
        const items = block
          .split('\n')
          .map((l) => `<li>${escapeHtml(l.replace(/^\d+\.\s*/, ''))}</li>`)
          .join('');
        return `<ol>${items}</ol>`;
      }
      return `<p>${escapeHtml(block).replaceAll('\n', '<br>')}</p>`;
    })
    .join('\n      ');

  const plainSummary = blocks
    .filter((b) => !b.startsWith('#'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, 110);

  const pageUrl = `${SITE_URL}/posts/${slug}.html`;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'MedicalWebPage',
    '@id': `${pageUrl}#webpage`,
    url: pageUrl,
    mainEntityOfPage: pageUrl,
    inLanguage: 'ko-KR',
    headline: title,
    description: plainSummary,
    image: `${SITE_URL}/og-image.jpg`,
    datePublished: today,
    dateModified: today,
    author: {
      '@type': 'Physician',
      '@id': `${SITE_URL}/#physician`,
      name: '박의근',
      jobTitle: '대표원장 / 한방내과 전문의',
      medicalSpecialty: 'Internal Medicine',
    },
    reviewedBy: {
      '@id': `${SITE_URL}/#physician`,
    },
    publisher: {
      '@type': 'MedicalClinic',
      '@id': `${SITE_URL}/#clinic`,
      name: '상동경희부부한의원',
      url: `${SITE_URL}/`,
      telephone: '+82-32-205-0058',
      address: {
        '@type': 'PostalAddress',
        streetAddress: '상동로 105, 현해프라자 3층 301호',
        addressLocality: '부천시 원미구',
        addressRegion: '경기도',
        postalCode: '14543',
        addressCountry: 'KR',
      },
    },
  };

  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} | 상동경희부부한의원</title>
  <meta name="description" content="${escapeHtml(plainSummary)}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${pageUrl}" />
  <meta property="og:type" content="article" />
  <meta property="og:locale" content="ko_KR" />
  <meta property="og:site_name" content="상동경희부부한의원" />
  <meta property="og:title" content="${escapeHtml(title)} | 상동경희부부한의원" />
  <meta property="og:description" content="${escapeHtml(plainSummary)}" />
  <meta property="og:url" content="${pageUrl}" />
  <meta property="og:image" content="${SITE_URL}/og-image.jpg" />
  <script type="application/ld+json">${JSON.stringify(jsonLd).replaceAll('<', '\\u003c')}</script>
  <style>
    :root {
      --bg: #faf9f6; --card: #ffffff; --text: #162330;
      --muted: #5a6570; --accent: #5e7a68; --accent-soft: #eef3f0; --border: #e6e3dc;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Pretendard", "Apple SD Gothic Neo", sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.8; padding-bottom: 84px;
    }
    header {
      position: sticky; top: 0; background: rgba(250,249,246,0.95);
      border-bottom: 1px solid var(--border); padding: 14px 20px; z-index: 10;
    }
    .header-inner {
      max-width: 760px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center;
    }
    .brand { font-weight: 700; color: var(--text); text-decoration: none; font-size: 16px; }
    nav a { margin-left: 14px; color: var(--muted); text-decoration: none; font-size: 14px; }
    main { max-width: 760px; margin: 28px auto; padding: 0 18px; }
    article {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 16px; padding: 28px 22px;
    }
    .meta { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; font-size: 13px; color: var(--muted); }
    .badge { background: var(--accent-soft); color: var(--accent); padding: 3px 10px; border-radius: 999px; font-weight: 600; }
    h1 { font-size: 26px; line-height: 1.38; margin: 0 0 22px; letter-spacing: -0.02em; word-break: keep-all; }
    h2 { font-size: 20px; margin: 30px 0 12px; padding-left: 10px; border-left: 4px solid var(--accent); }
    h3 { font-size: 17px; margin: 22px 0 8px; }
    p { margin: 0 0 16px; word-break: keep-all; }
    ul, ol { margin: 0 0 18px; padding-left: 22px; }
    li { margin-bottom: 6px; }
    blockquote {
      margin: 18px 0; padding: 14px 18px; background: var(--accent-soft);
      border-left: 4px solid var(--accent); border-radius: 8px;
    }
    .author-box {
      margin-top: 32px; padding-top: 20px; border-top: 1px solid var(--border);
      display: flex; gap: 14px; align-items: center; font-size: 14px; color: var(--muted);
    }
    .author-box img { width: 56px; height: 56px; border-radius: 50%; object-fit: cover; border: 1px solid var(--border); }
    .author-box strong { color: var(--text); display: block; margin-bottom: 2px; }
    .notice {
      margin-top: 18px; font-size: 13px; color: var(--muted);
      background: #f5f3ee; padding: 12px 14px; border-radius: 10px;
    }
    .bottom-bar {
      position: fixed; left: 0; right: 0; bottom: 0; background: var(--card);
      border-top: 1px solid var(--border); padding: 10px 16px;
      display: flex; gap: 10px; justify-content: center;
    }
    .bottom-bar a {
      flex: 1; max-width: 240px; text-align: center; padding: 12px 14px;
      border-radius: 10px; font-weight: 700; text-decoration: none; font-size: 14px;
    }
    .btn-call { background: var(--accent-soft); color: var(--accent); }
    .btn-book { background: var(--accent); color: #ffffff; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <a href="/" class="brand">상동경희부부한의원</a>
      <nav>
        <a href="/">홈</a>
        <a href="/posts/index.html">진료 칼럼</a>
        <a href="tel:032-205-0058">전화</a>
      </nav>
    </div>
  </header>
  <main>
    <article>
      <div class="meta">
        <span class="badge">${escapeHtml(category)}</span>
        <span>${dateLabel}</span>
      </div>
      <h1>${escapeHtml(title)}</h1>
      ${bodyHtml}
      <div class="author-box">
        <img src="/doctor.jpg" alt="박의근 대표원장" />
        <div>
          <strong>박의근 대표원장 · 한방내과 전문의</strong>
          경희대학교 한의과대학 졸업 · 경희의료원 한방내과 전문의 · 전 가천대학교 한의과대학 겸임교수<br />
          경기도 부천시 원미구 상동로 105 현해프라자 3층 301호 (상동역 6번출구 30m)
        </div>
      </div>
      <div class="notice">
        본 칼럼은 일반적인 의학 정보 제공을 목적으로 작성되었으며, 개인의 체질과 증상에 따라 진단 및 치료 반응에 차이가 있을 수 있습니다.
      </div>
    </article>
  </main>
  <div class="bottom-bar">
    <a href="tel:032-205-0058" class="btn-call">전화 상담 032-205-0058</a>
    <a href="https://booking.naver.com/booking/13/bizes/263980" target="_blank" rel="noopener noreferrer" class="btn-book">네이버 예약</a>
  </div>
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
- 문장 호흡, 소제목 구조, 모바일 가독성, HTML 디자인(요약 박스·정리 표·FAQ는 원문 근거 내에서만), SEO/GEO 메타 태그만 깔끔하게 다듬어라.
`
      : `
[작업 모드: 진료메모 기반 칼럼 자동 생성]
- 아래 [입력 자료]를 바탕으로 한방내과 전문의가 환자에게 설명하듯 차분하고 근거 중심의 칼럼을 작성해라.
- 고전 한의학 개념(장부변증 등)이 나오면 현대 생리학과 쉬운 비유로 연결해 환자가 이해하기 쉽게 풀어라.
- 입력에 없는 임의의 수치, 가짜 연구 결과, 진료비/비급여 가격을 지어내지 마라.
`;

  const prompt = `
너는 부천 상동경희부부한의원(대표원장 박의근, 한방내과 전문의)의 수석 의료 콘텐츠 에디터이자 웹 퍼블리셔다.
아래 지침과 입력을 바탕으로 홈페이지 칼럼 HTML과 네이버 블로그 리라이팅 원고를 순수 JSON으로 반환해라.

${modeInstruction}

[기관 고정 정보]
- 기관명: 상동경희부부한의원 (대표원장 박의근, 경희대 한의과대학 졸업, 경희의료원 한방내과 전문의, 전 가천대 한의과대학 겸임교수)
- 주소: 경기도 부천시 원미구 상동로 105, 현해프라자 3층 301호 (우편번호 14543, 상동역 6번출구 30m, 지하주차장 90분 지원)
- 전화: 032-205-0058 (+82-32-205-0058) / 예약: https://booking.naver.com/booking/13/bizes/263980
- 진료시간: 평일 밤 9시 야간진료(접수 마감 8시), 토요일 오후 3시(접수 마감 2시 20분, 점심시간 없음)
- 사이트 주소: ${SITE_URL}
- 글 URL: ${SITE_URL}/posts/${slug}.html
- 발행일: ${today}

[품질 · 의료법 · 디자인 원칙]
1. 의료법 준수: "완치", "100%", "무조건", "최고" 같은 단정·과장·최상급·비교 표현 금지. 기질적 질환 우선 감별 신호와 치료 반응 개인차 안내 문구를 자연스럽게 포함.
2. 글 구성: 첫 화면 핵심 요약(3줄 이내) → 환자 증상 공감 → 원인·생리 기전 설명 → 생활 관리/진료 기준 → 정리 표 또는 체크리스트 → 자주 묻는 질문(FAQ) 3개.
3. HTML 디자인: 배경 #faf9f6, 카드 #ffffff, 글자 #162330, 포인트 #5e7a68, 연녹색 #eef3f0, 테두리 #e6e3dc. 반응형 모바일 최적화, 상단 헤더(홈/진료 칼럼/전화), 하단 고정 전화·네이버 예약 바 포함.
4. SEO/GEO: <head>에 canonical·OG 태그·JSON-LD(@graph로 MedicalWebPage + FAQPage 구성, author/reviewedBy @id는 "${SITE_URL}/#physician", publisher @id는 "${SITE_URL}/#clinic", postalCode "14543" 포함). 내부 링크는 상대 경로(/, /posts/index.html, /doctor.jpg) 사용.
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

function updatePostsIndex({ slug, category, today, headline, summary }) {
  const indexPath = path.join('posts', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');

  if (html.includes(`href="${slug}.html"`)) {
    console.log(`posts/index.html에 이미 ${slug}.html 카드가 있어 카드는 유지합니다.`);
    return;
  }

  const marker = '<!-- AUTO-POST-LIST-START -->';
  if (!html.includes(marker)) {
    throw new Error(`posts/index.html에 ${marker} 주석이 없습니다.`);
  }

  const dateLabel = today.replaceAll('-', '.');
  const card = `
      <!-- 자동 배포: ${escapeHtml(headline)} -->
      <a href="${slug}.html" class="post-card" data-category="${escapeHtml(category)}" data-source="site">
        <div class="card-top">
          <div class="card-badges">
            <span class="badge badge-site">홈페이지 칼럼</span>
            <span class="badge badge-cat">${escapeHtml(category)}</span>
          </div>
          <span class="card-date">${dateLabel}</span>
        </div>
        <h2>${escapeHtml(headline)}</h2>
        <p>${escapeHtml(summary)}</p>
        <div class="card-foot">
          <span class="author-label">박의근 원장</span>
          <span>칼럼 읽기 →</span>
        </div>
      </a>
`;

  html = html.replace(marker, `${marker}\n${card}`);
  fs.writeFileSync(indexPath, html, 'utf8');
}

function updateSitemap({ slug, today }) {
  const sitemapPath = 'sitemap.xml';
  let xml = fs.readFileSync(sitemapPath, 'utf8');
  const loc = `${SITE_URL}/posts/${slug}.html`;

  if (xml.includes(`<loc>${loc}</loc>`)) {
    const escapedLoc = loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockRegex = new RegExp(`(<url>\\s*<loc>${escapedLoc}</loc>[\\s\\S]*?<lastmod>)([^<]*)(</lastmod>)`);
    if (blockRegex.test(xml)) {
      xml = xml.replace(blockRegex, `$1${today}$3`);
      fs.writeFileSync(sitemapPath, xml, 'utf8');
      console.log(`sitemap.xml의 ${loc} 수정일(lastmod)을 ${today}로 갱신했습니다.`);
    } else {
      console.log(`sitemap.xml에 이미 ${loc} 주소가 있어 건너뜁니다.`);
    }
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

function updateLlmsTxt({ slug, headline, summary }) {
  const llmsPath = 'llms.txt';
  if (!fs.existsSync(llmsPath)) {
    console.log('llms.txt 파일이 없어 갱신을 건너뜁니다.');
    return;
  }

  let text = fs.readFileSync(llmsPath, 'utf8');
  const loc = `${SITE_URL}/posts/${slug}.html`;
  const cleanTitle = String(headline || slug)
    .replace(/[\r\n\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanSummary = String(summary || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const entry = cleanSummary
    ? `- [${cleanTitle}](${loc}): ${cleanSummary}`
    : `- [${cleanTitle}](${loc})`;

  const escapedLoc = loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existingLineRegex = new RegExp(`^- \\[[^\\]]*\\]\\(${escapedLoc}\\).*$`, 'm');

  if (existingLineRegex.test(text)) {
    text = text.replace(existingLineRegex, entry);
    fs.writeFileSync(llmsPath, text, 'utf8');
    console.log(`llms.txt의 기존 항목(${loc})을 갱신했습니다.`);
    return;
  }

  const marker = '<!-- AUTO-LLMS-POSTS-START -->';
  if (text.includes(marker)) {
    text = text.replace(marker, `${marker}\n${entry}`);
  } else if (text.includes('## 주요 페이지 및 전문 칼럼')) {
    text = `${text.trimEnd()}\n${entry}\n`;
  } else {
    text = `${text.trimEnd()}\n\n## 주요 페이지 및 전문 칼럼\n${entry}\n`;
  }

  fs.writeFileSync(llmsPath, text, 'utf8');
  console.log(`llms.txt에 새 항목(${loc})을 추가했습니다.`);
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
          const html = await downloadHtmlFile(item.htmlFile.url);
          const customTitle = item.rawTitle && item.rawTitle !== '새 칼럼' ? item.rawTitle : '';
          const headline = customTitle || extractTitleFromHtml(html) || slug;
          const summary = extractSummaryFromHtml(html, item.memo);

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
          });
          updateSitemap({ slug, today });
          updateLlmsTxt({ slug, headline, summary });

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
          const summary = content.replace(/[#>*\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 95);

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
          updateSitemap({ slug, today });
          updateLlmsTxt({ slug, headline: item.rawTitle, summary });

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

    fs.writeFileSync(path.join('posts', `${slug}.html`), result.html, 'utf8');
    fs.writeFileSync(path.join('naver-drafts', `${slug}.md`), result.naverMarkdown, 'utf8');
    updatePostsIndex({
      slug,
      category: item.category,
      today,
      headline,
      summary,
    });
    updateSitemap({ slug, today });
    updateLlmsTxt({ slug, headline, summary });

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
