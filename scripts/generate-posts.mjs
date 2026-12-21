import fs from 'node:fs';
import path from 'node:path';

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAX_POSTS = Number(process.env.MAX_POSTS || '2');
const SITE_URL = 'https://sangdong-clinic.khbb.workers.dev';

if (!NOTION_TOKEN || !NOTION_DATABASE_ID || !GEMINI_API_KEY) {
  console.error('필수 환경변수(NOTION_TOKEN, NOTION_DATABASE_ID, GEMINI_API_KEY)가 누락되었습니다.');
  process.exit(1);
}

const getTodayKST = () => {
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10); // YYYY-MM-DD
};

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
      page_size: MAX_POSTS,
    }),
  });

  if (!res.ok) {
    throw new Error(`Notion 조회 실패: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return data.results || [];
}

async function markNotionAsReviewing(pageId) {
  const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      properties: {
        상태: { select: { name: '검토중' } },
      },
    }),
  });

  if (!res.ok) {
    console.warn(`Notion 상태 변경 실패(${pageId}): ${res.status}`);
  }
}

function extractText(prop) {
  if (!prop) return '';
  if (prop.type === 'title') return prop.title.map((t) => t.plain_text).join('').trim();
  if (prop.type === 'rich_text') return prop.rich_text.map((t) => t.plain_text).join('').trim();
  if (prop.type === 'select') return prop.select?.name || '';
  return '';
}

async function generateWithGemini({ title, slug, category, memo, today }) {
  const prompt = `
너는 부천 상동경희부부한의원(대표원장 박의근, 한방내과 전문의)의 의료 콘텐츠 에디터이자 웹 퍼블리셔다.
아래 입력을 바탕으로 홈페이지 칼럼 HTML과 네이버 블로그 리라이팅 원고를 JSON 형식으로 반환해라.

[기관 고정 정보]
- 기관명: 상동경희부부한의원 (대표원장 박의근, 경희대 한의과대학 졸업, 한방내과 전문의, 전 가천대 한의과대학 겸임교수)
- 주소: 경기도 부천시 원미구 상동로 105 현해프라자 301호 (상동역 6번출구 30m, 지하주차장 90분 지원)
- 전화: 032-205-0058 / 예약: https://booking.naver.com/booking/13/bizes/263980
- 진료시간: 평일 밤 9시 야간진료(접수 마감 8시), 토요일 오후 3시(접수 마감 2시 20분, 점심시간 없음)
- 사이트 주소: ${SITE_URL}
- 글 URL: ${SITE_URL}/posts/${slug}.html
- 발행일: ${today}

[작성 원칙]
1. 의료법 준수: 치료 효과 단정·과장·최상급·비교 표현 금지. 생리 기전과 진료 기준 중심으로 작성하고 기질적 질환 우선 감별 신호와 개인차 안내 문구 포함.
2. HTML 디자인: 배경 #faf9f6, 카드 #ffffff, 글자 #162330, 포인트 #4e7833, 연녹색 #eef4ea, 테두리 #e6e3dc. 반응형 모바일 최적화, 상단 헤더(홈/진료 칼럼/전화), 하단 고정 전화·네이버 예약 바 포함.
3. AI 검색(GEO) 최적화: 첫 화면 핵심 요약 박스, 목차, 표 또는 정리 카드, FAQ 3~4개, <head>에 canonical·OG 태그·JSON-LD(MedicalWebPage + FAQPage) 포함. 내부 링크는 상대 경로(/, /posts/index.html, /doctor.jpg) 사용.
4. 네이버 블로그 원고(naverMarkdown): 홈페이지 글과 비유·도입부·소제목·문장 표현을 다르게 리라이팅(공감형 구어체 + 모바일 짧은 줄바꿈 + [사진 1: ...] 추천 위치 3~4곳 표시).

[입력 데이터]
- 주제: ${title}
- 파일명: ${slug}.html
- 카테고리: ${category}
- 진료 메모: ${memo}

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
          temperature: 0.6,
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
  return JSON.parse(rawText);
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function updatePostsIndex({ slug, category, today, headline, summary }) {
  const indexPath = path.join('posts', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');

  if (html.includes(`href="${slug}.html"`)) {
    console.log(`posts/index.html에 이미 ${slug}.html 카드가 있어 건너뜁니다.`);
    return;
  }

  const marker = '<!-- AUTO-POST-LIST-START -->';
  if (!html.includes(marker)) {
    throw new Error(`posts/index.html에 ${marker} 주석이 없습니다.`);
  }

  const dateLabel = today.replaceAll('-', '.');
  const card = `
      <!-- 자동 생성: ${escapeHtml(headline)} -->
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

  if (xml.includes(loc)) {
    console.log(`sitemap.xml에 이미 ${loc} 주소가 있어 건너뜁니다.`);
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

async function main() {
  const pages = await fetchWaitingPages();
  if (pages.length === 0) {
    console.log('노션에 대기 상태인 글이 없습니다. 종료합니다.');
    return;
  }

  const today = getTodayKST();
  fs.mkdirSync('posts', { recursive: true });
  fs.mkdirSync('naver-drafts', { recursive: true });

  for (const page of pages) {
    const props = page.properties;
    const title = extractText(props['제목']);
    const slug = extractText(props['파일명']).replace(/\.html$/i, '').trim();
    const category = extractText(props['카테고리']) || '자율신경';
    const memo = extractText(props['진료메모']);

    if (!title || !slug) {
      console.warn(`제목 또는 파일명이 비어 있어 건너뜁니다: ${page.id}`);
      continue;
    }

    console.log(`생성 시작: ${slug}.html (${title})`);
    const result = await generateWithGemini({ title, slug, category, memo, today });

    fs.writeFileSync(path.join('posts', `${slug}.html`), result.html, 'utf8');
    fs.writeFileSync(path.join('naver-drafts', `${slug}.md`), result.naverMarkdown, 'utf8');
    updatePostsIndex({
      slug,
      category,
      today,
      headline: result.headline || title,
      summary: result.summary || '',
    });
    updateSitemap({ slug, today });

    await markNotionAsReviewing(page.id);
    console.log(`생성 완료: ${slug}.html`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
