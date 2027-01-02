const PRIMARY_HOST = "khbbclinic.com";
const REDIRECT_HOSTS = new Set([
  "sangdong-clinic.khbb.workers.dev",
  `www.${PRIMARY_HOST}`,
]);
const VERIFICATION_HTML_RE = /^\/(?:google[a-z0-9]+|naver[a-z0-9]+)\.html$/i;

function normalizeCleanPath(pathname) {
  if (pathname === "/") return "/";
  if (VERIFICATION_HTML_RE.test(pathname) || pathname === "/404.html") {
    return pathname;
  }

  let normalized = pathname;
  if (/\/index\.html$/i.test(normalized)) {
    normalized = normalized.replace(/\/index\.html$/i, "") || "/";
  } else if (/\.html$/i.test(normalized)) {
    normalized = normalized.replace(/\.html$/i, "") || "/";
  }

  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.replace(/\/+$/, "") || "/";
  }

  return normalized;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isReadMethod = request.method === "GET" || request.method === "HEAD";
    const cleanPath = isReadMethod ? normalizeCleanPath(url.pathname) : url.pathname;
    const needsHostRedirect = REDIRECT_HOSTS.has(url.hostname);
    const needsPathRedirect = isReadMethod && cleanPath !== url.pathname;

    // 1. 단일 홉 301 리디렉션 (호스트 정규화 + .html 및 끝 슬래시 제거)
    if (needsHostRedirect || needsPathRedirect) {
      if (needsHostRedirect) {
        url.protocol = "https:";
        url.hostname = PRIMARY_HOST;
        url.port = "";
      }
      url.pathname = cleanPath;
      return Response.redirect(url.toString(), 301);
    }

    // 2. 검색엔진 소유권 인증 HTML(google*.html, naver*.html)은 리디렉션 없이 200 OK 직접 응답
    let response = await env.ASSETS.fetch(request);
    if (
      VERIFICATION_HTML_RE.test(url.pathname) &&
      response.status >= 300 &&
      response.status < 400
    ) {
      const location = response.headers.get("Location");
      if (location) {
        const resolvedUrl = new URL(location, url.origin);
        response = await env.ASSETS.fetch(new Request(resolvedUrl.toString(), request));
      }
    }

    // 3. 404 커스텀 페이지 응답 (not_found_handling: 404-page 보조)
    if (response.status === 404) {
      const contentType = (response.headers.get("Content-Type") || "").toLowerCase();
      if (contentType.includes("text/html")) {
        return response;
      }
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html") || !url.pathname.includes(".")) {
        const notFoundUrl = new URL("/404", url.origin);
        const notFoundRes = await env.ASSETS.fetch(new Request(notFoundUrl.toString(), request));
        if (notFoundRes.ok) {
          return new Response(notFoundRes.body, {
            status: 404,
            headers: notFoundRes.headers,
          });
        }
      }
      return response;
    }

    // 4. HTML 및 정적 에셋 캐시 헤더
    if (response.ok && request.method === "GET") {
      const headers = new Headers(response.headers);
      const pathname = url.pathname.toLowerCase();
      const contentType = (headers.get("Content-Type") || "").toLowerCase();
      if (contentType.includes("text/html") || pathname === "/" || pathname === "/pricing" || pathname === "/posts") {
        headers.set("Cache-Control", "public, max-age=120, stale-while-revalidate=86400");
      } else if (/\.(css|js|jpg|jpeg|png|webp|svg|ico|woff2)$/i.test(pathname)) {
        headers.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return response;
  },
};
