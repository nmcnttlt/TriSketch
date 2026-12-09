// Real-browser harness: boots the project's server in-process and drives N phone-sized browsers.
const http = require('node:http');
const path = require('node:path');
const PROJECT = process.env.PROJECT || path.join(__dirname, '..', '..');
const express = require(path.join(PROJECT, 'node_modules/express'));
const { Server } = require(path.join(PROJECT, 'node_modules/socket.io'));
const { setupGame } = require(path.join(PROJECT, 'src/socket-server'));
let pw; try { pw = require('playwright'); } catch { pw = require('/opt/npm-tools/node_modules/playwright'); }
const { chromium } = pw;

async function boot(engineConfig = {}) {
  const app = express();
  app.use(express.static(path.join(PROJECT, 'public'), { extensions: ['html'] }));
  const srv = http.createServer(app);
  const io = new Server(srv, { transports: ['websocket'], pingInterval: 5000, pingTimeout: 5000 });
  const runtime = setupGame(io, { tickMs: 100, clockMs: 250, engineConfig });
  await new Promise(r => srv.listen(0, r));
  return { url: `http://localhost:${srv.address().port}`, runtime, io, srv,
    close: async () => { runtime.close(); io.close(); srv.close(); } };
}

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' };

async function newPlayer(browser, url, name, opts = {}) {
  const ctx = await browser.newContext({ ...PHONE, ...opts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url);
  return { name, ctx, page, errors };
}

async function createRoom(p, { minutes = 1, max = 6 } = {}) {
  await p.page.click('#menuStartBtn');
  await p.page.click('[data-mode="layered"]');
  await p.page.fill('#createName', p.name);
  await p.page.fill('#timeSlider', String(minutes));
  await p.page.click('#finalCreateBtn');
  await p.page.waitForSelector('#page3:not([hidden])');
  return (await p.page.textContent('#roomDisplayId')).trim();
}

async function joinRoom(p, code) {
  await p.page.click('#menuJoinBtn');
  await p.page.fill('#username', p.name);
  await p.page.fill('#roomCode', code);
  await p.page.click('#joinBtn');
  await p.page.waitForSelector('#page3:not([hidden])');
}

module.exports = { boot, newPlayer, createRoom, joinRoom, chromium, PHONE };
