const axios = require('axios');
const mysql = require('mysql2/promise');
const logger = require('./logger');

let pool = null;

function getPool() {
  if (!pool) {
    const config = {
      host: process.env.DB_HOST || '127.0.0.1',
      port: parseInt(process.env.DB_PORT || '3306', 10),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      timezone: '+09:00',
      dateStrings: true
    };
    pool = mysql.createPool(config);
  }
  return pool;
}

/**
 * この失敗は **次の回に自然に治るか**。
 *
 * 🚨 2026-08-14 ユーザー指示:「取得できない時もあるわけだから、エラーにならないようにしとけば？」
 *    通信が一時的に詰まっただけで失敗メールが飛ぶと、**メールを見なくなる**。
 *    そうなると、本当に壊れた日に気づけない。
 *
 * ⚠ ここは**再試行するか**と**メールを出すか**の両方が使う、唯一の判定。
 *    2箇所に別々に書くと、いつか片方だけ直されて食い違う。
 *
 * ⚠ **「返事が来ない＝一時的」だけでは足りない。**
 *    こちらのコードの不具合（TypeError 等）も「返事が来ていない」形をしているので、
 *    素朴に書くと**不具合まで黙って警告に化ける**。
 *    → **通信の失敗であることを先に確かめる**（axios の失敗にだけ code / isAxiosError が付く）。
 *    実測 2026-08-14 (axios 1.19.0): タイムアウト = code:'ECONNABORTED', isAxiosError:true /
 *                                    TypeError   = どちらも undefined
 */
function isTransient(err) {
  if (!err || err.pmServerRejected) return false;     /* 受け口が「だめ」と答えた＝待っても直らない */
  const isComm = err.isAxiosError === true || typeof err.code === 'string';
  if (!isComm) return false;                          /* 通信の失敗ではない＝こちらの不具合。黙らせない */
  const st = err.response && err.response.status;
  return st === undefined || st >= 500;               /* 返事が来ない(タイムアウト等) or サーバ側の一時的失敗 */
}

/**
 * PHP の受け口へ送る。
 *
 * ⚠ 鍵とURLは **必ず環境変数から**。
 *   以前はここに `|| 'pokemimi_secret_api_key_2026_x89a'` と直書きしていた。
 *   このリポジトリは public なので、それは **書き込み用の鍵を全世界に公開している**のと同じ。
 *   Secrets には API_KEY / API_SYNC_URL が登録済みなので、フォールバックは不要。
 *   無ければ **黙って既定で動かず、その場で止める**（間違った鍵で走ると 403 が延々出るだけ）。
 */
/**
 * 受け口へ送る JSON を、サーバーの門番（ロリポップの WAF）に弾かれにくい形にする（2026-10-23）。
 * ⚠ ランキングのマスター 241〜300ページの塊が毎回 403（WAF の画面）で弾かれ、10/20 から先へ進めなかった。
 *   選手の名前に入る記号（< > ' ; ( ) * | ` &）が、攻撃の文字列に見えたと考えられる。
 * → これらを JSON の \uXXXX の形にする。PHP の json_decode で元の文字に戻るので、中身は変わらない。
 *   ⚠ どれも JSON の文字列の中にしか出ない記号（数や区切りには使われない）なので、形を壊さない。
 * 2026-12-24: 選手名の「〜=3」（文字のあとに =数字）で同じ 403 が続き、結果の保存が 15:30 から止まった → = # % も加えた。
 */
function wafSafeJson(obj) {
  return JSON.stringify(obj).replace(/[<>'&;()*|`=#%]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

async function postApiSync(action, payload) {
  const syncUrl = process.env.API_SYNC_URL;
  const apiKey = process.env.API_KEY;
  if (!syncUrl || !apiKey) {
    throw new Error('API_SYNC_URL / API_KEY が設定されていません（GitHub Actions の Secrets を確認）');
  }

  /* ⚠ 1回のタイムアウトで **その実行ぶんが丸ごと無駄になる**（2026-08-07 実測）。
     デッキ222件を取り終わったあとの保存で落ちると、取得の労力が全部消える。
     通信の失敗は起きるものとして、**短く待って数回やり直す**。
     ⚠ やり直すのは「通信の失敗」と「サーバ側の一時的な失敗(5xx)」だけ。
        403(鍵ちがい) / 400(送り方ちがい) は何度やっても同じなので即あきらめる。 */
  const ATTEMPTS = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await axios.post(syncUrl, wafSafeJson({ action, api_key: apiKey, ...payload }), {
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey
        },
        timeout: 60000
      });

      if (res.data && res.data.status === 'ok') {
        if (attempt > 1) logger.info(`API Sync (${action}): ${attempt} 回目で成功`);
        return res.data;
      }
      /* 受け口が 200 で「だめ」と答えた＝送り方かサーバ側の不具合。**待っても直らない**ので
         やり直さず、あとで「メールを出す側」に回す。 */
      {
        const e = new Error(`API Sync returned status error: ${JSON.stringify(res.data)}`);
        e.pmServerRejected = true;
        throw e;
      }
    } catch (err) {
      lastErr = err;
      const retriable = isTransient(err);
      if (!retriable || attempt === ATTEMPTS) break;
      const waitMs = attempt * 4000;
      logger.error(`API Sync failed (${action}) ${attempt}/${ATTEMPTS}: ${err.message} — ${waitMs / 1000}秒待って再試行`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  {
    const err = lastErr;
    /* ⚠ 受け口は失敗の理由を **本文に入れて返す**。
       以前は err.message しか出しておらず「500」としか判らなかったため、
       原因（列名 rank が MySQL8 の予約語で構文エラー）の特定が丸一日遅れた。
       本文を必ず出す。 */
    const body = err.response && err.response.data;
    const detail = body ? ` / 受け口の返事: ${typeof body === 'string' ? body.slice(0, 400) : JSON.stringify(body).slice(0, 400)}` : '';
    logger.error(`API Sync failed (${action}): ${err.message}${detail}`);
    /* 🚩 **次の回で自然に治るかどうか**を、ここで印として付けて渡す。
       受け取るのは index.js（ここで「メールを出すか」を決める）。
       ⚠ 判定は必ず isTransient() ひとつ。上の再試行と別々に書くと、いつか食い違う。 */
    err.pmTransient = isTransient(err);
    throw err;
  }
}

/** 受け口の手前（サーバーの門番）で止められた 403 か。受け口自身の 403（鍵ちがい）は JSON で返るので分けられる。 */
function isGateBlocked(err) {
  const res = err && err.response;
  return !!res && res.status === 403 && typeof res.data === 'string' && /<html/i.test(res.data);
}

/**
 * 行の束を送る。門番に止められたら半分に割って送り直し、止まる1行だけを残す（2026-12-24）。
 * ⚠ 以前は1行が引っかかると、その回の全員ぶんが保存されず、次の回もその次の回も同じ所で落ちた。
 * ⚠ 残った行は黙って捨てない。blocked に入れて返し、呼び出し側が最後に失敗として知らせる。
 * @param {Array<{kind:'players'|'decks', row:object}>} items
 * @param {(res:object)=>void} onSaved 送れた束ごとの返事
 * @returns {Promise<Array<{kind:string,row:object}>>} 止められた行
 */
async function postRowsSplitting(action, items, onSaved) {
  if (items.length === 0) return [];
  const pick = (kind) => items.filter((x) => x.kind === kind).map((x) => x.row);
  try {
    onSaved(await postApiSync(action, { players: pick('players'), decks: pick('decks') }));
    return [];
  } catch (err) {
    if (!isGateBlocked(err)) throw err;
    if (items.length === 1) return items;
    const mid = Math.ceil(items.length / 2);
    const left = await postRowsSplitting(action, items.slice(0, mid), onSaved);
    const right = await postRowsSplitting(action, items.slice(mid), onSaved);
    return [...left, ...right];
  }
}

/** 読むだけの口を叩く（未取得の一覧をもらう）。失敗しても本体を止めない。 */
async function fetchBacklog(action, params = {}) {
  try {
    const res = await postApiSync(action, params);
    return res || null;
  } catch (err) {
    logger.error(`Backlog fetch failed (${action}): ${err.message}`);
    return null;
  }
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  getPool,
  postApiSync,
  wafSafeJson,
  isGateBlocked,
  postRowsSplitting,
  fetchBacklog,
  closePool
};
