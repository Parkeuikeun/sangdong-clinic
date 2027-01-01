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

    const response = await env.ASSETS.fetch(request);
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
    }

    return response;
  },
};
