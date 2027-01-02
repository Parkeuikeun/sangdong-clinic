const PRIMARY_HOST = "khbbclinic.com";
const REDIRECT_HOSTS = new Set([
  "sangdong-clinic.khbb.workers.dev",
  `www.${PRIMARY_HOST}`,
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (REDIRECT_HOSTS.has(url.hostname)) {
      url.protocol = "https:";
      url.hostname = PRIMARY_HOST;
      url.port = "";
      return Response.redirect(url.toString(), 301);
    }

    if (url.pathname === "/pricing/" || url.pathname === "/pricing/index.html") {
      url.pathname = "/pricing";
      return Response.redirect(url.toString(), 301);
    }

    let assetRequest = request;
    if (url.pathname === "/pricing") {
      const pricingAssetUrl = new URL("/pricing/index.html", url.origin);
      assetRequest = new Request(pricingAssetUrl.toString(), request);
    }

    const response = await env.ASSETS.fetch(assetRequest);
    if (response.status === 404) {
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html") || !url.pathname.includes(".")) {
        const notFoundUrl = new URL("/404.html", url.origin);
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

    if (response.ok && request.method === "GET") {
      const headers = new Headers(response.headers);
      const pathname = url.pathname.toLowerCase();
      if (pathname === "/" || pathname === "/pricing" || pathname.endsWith(".html")) {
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
