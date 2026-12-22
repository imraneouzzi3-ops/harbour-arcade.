import { DurableObject } from 'cloudflare:workers';
import game from './index.html';
import gulls from './gulls.html';

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST') {
      const text = await req.text();
      let body;
      try { body = JSON.parse(text.length > 2000 ? '' : text) || {}; } catch (e) { return Response.json({}); }
      const stub = env.ARCADE.get(env.ARCADE.idFromName('main'));
      return Response.json(await stub.api(path, body, req.headers.get('cf-connecting-ip') || '?'));
    }
    const page = path === '/' ? game : path === '/gulls' ? gulls : null;
    return page
      ? new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      : new Response('Not found', { status: 404 });
  }
};

export class Arcade extends DurableObject {
  players = new Map();
  fails = new Map();

  async api(path, b, ip) {
    const db = (await this.ctx.storage.get('db')) || { banned: {}, note: null };
    const save = () => this.ctx.storage.put('db', db);
    const now = Date.now(), id = String(b.id || '').slice(0, 64);
    const isBanned = i => Object.hasOwn(db.banned, i);

    if (path === '/api/hello') {
      if (!id) return {};
      let p = this.players.get(id);
      if (!p) {
        if (this.players.size >= 5000) return {};
        this.players.set(id, p = { kick: 0 });
      }
      p.name = String(b.name || '(no name yet)').slice(0, 20);
      p.seen = now;
      return { now, banned: isBanned(id), kicked: b.since > 0 && p.kick > b.since, note: db.note };
    }
    if (path !== '/api/admin') return {};

    const f = this.fails.get(ip) || { n: 0, t: 0 };
    if (f.n >= 5 && now - f.t < 60000) return { error: 'Too many tries. Wait a minute.' };
    if (!this.env.ADMIN_KEY || b.key !== this.env.ADMIN_KEY) {
      this.fails.set(ip, { n: f.n + 1, t: now });
      return { error: 'Wrong password' };
    }
    this.fails.delete(ip);
    const p = this.players.get(id);
    if (b.act === 'announce') {
      const t = String(b.text || '').trim().slice(0, 200);
      db.note = t ? { id: now, text: t } : null;
      await save();
    }
    if (b.act === 'ban' && p) { db.banned[id] = p.name; await save(); }
    if (b.act === 'unban') { delete db.banned[id]; await save(); }
    if (b.act === 'kick' && p) p.kick = now;
    return {
      note: db.note,
      online: [...this.players].filter(([i, p]) => now - p.seen < 25000 && !isBanned(i)).map(([id, p]) => ({ id, name: p.name })),
      banned: Object.entries(db.banned).map(([id, name]) => ({ id, name }))
    };
  }
}
