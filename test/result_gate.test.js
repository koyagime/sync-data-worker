/**
 * 選手名の記号でサーバーの門番に止められても、結果の保存が全部は止まらないことを確かめる（通信は偽物）
 *
 * なぜ要るか（2026-12-24）:
 *   選手名の「〜=3」（文字のあとに =数字）が攻撃の文字列に見えたと考えられ、受け口の手前で 403。
 *   1行のために、その回の全員ぶんが保存されず、15分ごとに同じ所で落ち続けた。
 *
 * 使い方: node test/result_gate.test.js
 */
const http = require('http');
const assert = require('assert');

(async () => {
  let gate = () => false;
  const saved = [];
  let posts = 0;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      posts++;
      if (gate(b)) { res.writeHead(403, { 'Content-Type': 'text/html' }); return res.end('<!DOCTYPE html><html><title>403 Error - Forbidden</title></html>'); }
      const j = JSON.parse(b);
      if (j.api_key !== 'k') { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"status":"error"}'); }
      saved.push(...(j.players || []).map((p) => p.name));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', players_saved: j.players.length, decks_saved: j.decks.length }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.API_SYNC_URL = `http://127.0.0.1:${srv.address().port}/`;
  process.env.API_KEY = 'k';
  const { postRowsSplitting, wafSafeJson } = require('../src/db');

  let ok = 0;
  const t = async (name, fn) => { saved.length = 0; posts = 0; await fn(); ok++; console.log(`✅ ${name}`); };
  const rows = (names) => names.map((name, i) => ({ kind: 'players', row: { event_holding_id: 1, rank: i + 1, name } }));
  const names = Array.from({ length: 100 }, (_, i) => `選手${i}`);

  await t('記号を \\u の形にしても、受け口で元の名前に戻る', async () => {
    for (const n of ['ひまりん=3', '793/ナナクサ', 'K-T', '(ーωー)', '50%#1', "a'b;c", '"q"\\']) {
      const s = wafSafeJson({ name: n });
      assert.strictEqual(JSON.parse(s).name, n);
      assert.ok(!/[=#%<>'&;()*|`]/.test(s), s);
    }
  });
  await t('「=数字」を止める門番でも、名前の入った束がそのまま通る', async () => {
    gate = (b) => /=\d/.test(b);
    const n = [...names.slice(0, 99), 'ひまりん=3'];
    assert.deepStrictEqual(await postRowsSplitting('result', rows(n), () => {}), []);
    assert.deepStrictEqual(saved, n);
    assert.strictEqual(posts, 1);
  });
  await t('まだ知らない形で止められても、止まるのはその1行だけ', async () => {
    gate = (b) => b.includes('NG');
    const n = [...names]; n[37] = 'NG';
    let count = 0;
    const stopped = await postRowsSplitting('result', rows(n), (r) => { count += r.players_saved; });
    assert.deepStrictEqual(stopped.map((x) => x.row.name), ['NG']);
    assert.strictEqual(count, 99);
    assert.deepStrictEqual(saved, n.filter((x) => x !== 'NG'));
    assert.ok(posts <= 15, `送った回数 ${posts}`);
  });
  await t('鍵ちがいの 403 は割って送り直さず、すぐ失敗にする', async () => {
    gate = () => false; process.env.API_KEY = 'x';
    await assert.rejects(() => postRowsSplitting('result', rows(names), () => {}));
    assert.strictEqual(posts, 1);
    process.env.API_KEY = 'k';
  });
  srv.close();
  console.log(`result_gate: ${ok}/4`);
})().catch((e) => { console.error('❌', e); process.exit(1); });
