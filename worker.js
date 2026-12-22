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

    return env.ASSETS.fetch(request);
  },
};
