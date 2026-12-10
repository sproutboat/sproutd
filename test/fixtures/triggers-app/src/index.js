import { DurableObject } from "cloudflare:workers";

export class Ticker extends DurableObject {
  async fetch(request) {
    const ms = Number(new URL(request.url).searchParams.get("ms") || "1000");
    await this.ctx.storage.setAlarm(Date.now() + ms);
    return new Response(String(await this.ctx.storage.getAlarm()));
  }
  async alarm() {
    await this.env.LOG.put("alarm", String(Date.now()));
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const n = url.searchParams.get("n") || "";
    if (url.pathname === "/send") {
      await env.Q.send({ n, sent: Date.now() }, { delaySeconds: Number(url.searchParams.get("delay") || "0") });
      return new Response("sent");
    }
    if (url.pathname === "/alarm") return env.OBJ.get(env.OBJ.idFromName("t")).fetch("http://do/?ms=" + (url.searchParams.get("ms") || "1000"));
    if (url.pathname === "/later") {
      ctx.waitUntil(new Promise((resolve) => setTimeout(() => { console.log("background done " + n); resolve(); }, 1500)));
      return new Response("scheduled");
    }
    if (url.pathname === "/state")
      return Response.json({ queue: await env.LOG.get("queue"), alarm: await env.LOG.get("alarm"), cron: await env.LOG.get("cron") });
    return new Response("ok");
  },
  async queue(batch, env) {
    for (const m of batch.messages) await env.LOG.put("queue", JSON.stringify({ n: m.body.n, sent: m.body.sent, at: Date.now() }));
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(env.LOG.put("cron", JSON.stringify({ cron: controller.cron, scheduledTime: controller.scheduledTime, at: Date.now() })));
  },
};
